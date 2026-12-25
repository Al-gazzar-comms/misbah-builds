'use strict';

/**
 * The storage service. Transport-agnostic: it takes byte streams, writes them
 * to Telegram through one or more documents, and keeps the index in Firestore.
 *
 * Limits, and why:
 *  - A free Telegram account uploads files up to 2 GB each and keeps an
 *    unlimited number of them. Our own part size (64 MB) stays far below that
 *    and keeps memory flat on a 512 MB free host.
 *  - The client may send a design in one request, or in parts when it is larger
 *    than MAX_REQUEST_BYTES. Each part becomes one Telegram message, so nothing
 *    is ever buffered whole on the relay.
 */

const crypto = require('node:crypto');
const { AppError, badRequest, notFound, tooLarge, conflict, unprocessable, unauthorized } = require('./errors');
const { encryptChunk, decryptChunk, sha256Hex } = require('./crypto-stream');
const { readChunks, collect, withRetry } = require('./util');

const DEFAULTS = {
  partSize: 64 * 1024 * 1024, // one Telegram message per part
  maxRequestBytes: 64 * 1024 * 1024, // largest single HTTP request accepted
  maxDesignBytes: 2 * 1024 * 1024 * 1024, // whole design, across parts
  capBytesPerUser: 0, // 0 = no cap (Telegram has none); set to enable "no_space"
  linkTtlSeconds: 600,
};

class DesignStore {
  constructor({ telegram, index, key = null, secret, logger = console, limits = {}, retry = withRetry }) {
    this.telegram = telegram;
    this.index = index;
    this.key = key; // AES key for at-rest encryption; null = store as received
    this.secret = secret; // used to sign download links
    this.logger = logger;
    this.retry = retry;
    this.limits = { ...DEFAULTS, ...limits };
    if (!this.secret) throw new Error('a signing secret is required');
  }

  // ---------- write ----------

  async putSingle({ uid, fileId, name, mime, sha256, declaredSize, stream }) {
    if (!uid) throw unauthorized();
    const id = fileId || `f_${crypto.randomUUID()}`;
    if (declaredSize && declaredSize > this.limits.maxDesignBytes) throw tooLarge(this.limits.maxDesignBytes);
    if (declaredSize && declaredSize > this.limits.maxRequestBytes) {
      throw new AppError(413, 'use_chunks', `send in parts; max request ${this.limits.maxRequestBytes}`);
    }

    if (sha256) {
      const existingId = await this.index.getHash(uid, sha256);
      if (existingId) {
        const existing = await this.index.getSource(existingId);
        if (existing && existing.status === 'stored') {
          return { ...this.present(existing), deduped: true };
        }
      }
    }

    const prior = await this.index.getSource(id);
    if (prior && prior.status === 'stored') throw conflict('already_stored', id);

    await this.assertCapacity(uid, declaredSize || 0);
    const cap = this.limits.capBytesPerUser;
    const usedBytes = cap ? (await this.index.getUsage(uid)).bytes : 0;

    const parts = [];
    const hasher = crypto.createHash('sha256');
    let total = 0;
    let index = 0;
    try {
      for await (const chunk of readChunks(stream, this.limits.partSize)) {
        total += chunk.length;
        if (total > this.limits.maxDesignBytes) throw tooLarge(this.limits.maxDesignBytes);
        // The cap is enforced per chunk as well as up front, because a client
        // may stream without a Content-Length.
        if (cap && usedBytes + total > cap) {
          throw new AppError(507, 'no_space', `cap ${cap} bytes, used ${usedBytes}`);
        }
        hasher.update(chunk);
        parts.push(await this.storePart({ id, index, plaintext: chunk }));
        index += 1;
      }
      if (!parts.length) throw badRequest('empty_body');
      const actual = hasher.digest('hex');
      if (sha256 && sha256.toLowerCase() !== actual) throw unprocessable('hash_mismatch');
      if (declaredSize && declaredSize !== total) throw unprocessable('size_mismatch', `${declaredSize} != ${total}`);
      return { ...this.present(await this.finalize({ id, uid, name, mime, parts, size: total, sha256: actual })), deduped: false };
    } catch (err) {
      await this.discardParts(parts);
      throw err;
    }
  }

  async putPart({ uid, uploadId, fileId, name, mime, partIndex, of, stream }) {
    if (!uid) throw unauthorized();
    const total = Number(of);
    const at = Number(partIndex);
    if (!Number.isInteger(total) || total < 1 || total > 512) throw badRequest('bad_of');
    if (!Number.isInteger(at) || at < 1 || at > total) throw badRequest('bad_part');

    let session;
    if (!uploadId) {
      if (at !== 1) throw badRequest('missing_upload_id');
      const id = fileId || `f_${crypto.randomUUID()}`;
      session = {
        id: `u_${crypto.randomUUID()}`,
        fileId: id,
        owner: uid,
        name: name || `design-${id}`,
        mime: mime || 'application/octet-stream',
        of: total,
        received: 0,
        parts: [],
        status: 'open',
        createdAt: new Date().toISOString(),
      };
      await this.index.putSession(session);
    } else {
      session = await this.index.getSession(uploadId);
      if (!session) throw notFound('upload_not_found');
      if (session.owner !== uid) throw notFound('upload_not_found');
      if (session.status !== 'open') throw conflict('upload_closed');
      if (session.of !== total) throw conflict('part_count_mismatch');
      if (at !== session.received + 1) throw conflict('out_of_order', `expected part ${session.received + 1}`);
    }

    let bytes = 0;
    const buffered = [];
    for await (const chunk of readChunks(stream, this.limits.partSize)) {
      bytes += chunk.length;
      if (bytes > this.limits.maxRequestBytes) throw tooLarge(this.limits.maxRequestBytes);
      buffered.push(chunk);
    }
    if (!bytes) throw badRequest('empty_part');
    await this.assertCapacity(uid, bytes);

    const plaintext = Buffer.concat(buffered, bytes);
    const stored = await this.storePart({ id: session.fileId, index: at - 1, plaintext });
    session.parts.push(stored);
    session.received = at;
    session.bytes = (session.bytes || 0) + bytes;
    session.status = at === total ? 'parts_complete' : 'open';
    await this.index.putSession(session);
    return { uploadId: session.id, fileId: session.fileId, part: at, of: total, receivedBytes: session.bytes };
  }

  async complete({ uid, uploadId, sha256 }) {
    const session = await this.index.getSession(uploadId);
    if (!session) throw notFound('upload_not_found');
    if (session.owner !== uid) throw notFound('upload_not_found');
    if (session.received !== session.of) throw conflict('upload_incomplete', `${session.received}/${session.of}`);
    if (session.status === 'done') {
      const existing = await this.index.getSource(session.fileId);
      return this.present(existing);
    }
    const combined = sha256Hex(Buffer.from(session.parts.map((p) => p.sha256).join(''), 'utf8'));
    const doc = await this.finalize({
      id: session.fileId,
      uid,
      name: session.name,
      mime: session.mime,
      parts: session.parts,
      size: session.parts.reduce((sum, p) => sum + p.bytes, 0),
      sha256: sha256 ? sha256.toLowerCase() : combined,
      hashVerified: false,
    });
    await this.index.putSession({ ...session, status: 'done', completedAt: new Date().toISOString() });
    return this.present(doc);
  }

  async storePart({ id, index, plaintext }) {
    const partSha = sha256Hex(plaintext);
    const aad = `${id}|${index}|${partSha}`;
    const blob = this.key ? encryptChunk(this.key, plaintext, aad) : plaintext;
    const uploaded = await this.retry(
      () =>
        this.telegram.uploadPart({
          buffer: blob,
          filename: `${id}.p${String(index).padStart(3, '0')}.bin`,
          caption: `mds:${id}:${index}`,
        }),
      { label: `upload ${id} part ${index}`, onRetry: (info) => this.logger.warn?.(`retry ${info.label} in ${info.waitMs}ms`) }
    );
    return {
      index,
      messageId: uploaded.messageId,
      fileId: uploaded.fileId || null,
      bytes: plaintext.length,
      storedBytes: blob.length,
      sha256: partSha,
      encrypted: Boolean(this.key),
    };
  }

  async finalize({ id, uid, name, mime, parts, size, sha256, hashVerified = true }) {
    const now = new Date().toISOString();
    const doc = {
      id,
      owner: uid,
      name: name || `design-${id}`,
      mime: mime || 'application/octet-stream',
      size,
      storedBytes: parts.reduce((sum, p) => sum + (p.storedBytes || p.bytes), 0),
      sha256,
      hashVerified,
      parts,
      status: 'stored',
      encryptedAtRest: Boolean(this.key),
      createdAt: now,
      updatedAt: now,
    };
    await this.index.putSource(doc);
    if (hashVerified) await this.index.setHash(uid, sha256, id);
    await this.index.addUsage(uid, size, 1);
    return doc;
  }

  async assertCapacity(uid, incomingBytes) {
    const cap = this.limits.capBytesPerUser;
    if (!cap) return; // Telegram imposes no cap; nothing to enforce
    const used = await this.index.getUsage(uid);
    if (used.bytes + incomingBytes > cap) {
      throw new AppError(507, 'no_space', `cap ${cap} bytes, used ${used.bytes}`);
    }
  }

  async discardParts(parts) {
    try {
      await this.telegram.deleteParts(parts.map((p) => p.messageId));
    } catch (err) {
      this.logger.error?.(`cleanup after failed upload left ${parts.length} part(s): ${err.message}`);
    }
  }

  // ---------- read ----------

  async get({ uid, fileId, admin = false }) {
    const doc = await this.index.getSource(fileId);
    if (!doc || doc.status !== 'stored') throw notFound('file_not_found');
    if (!admin && doc.owner !== uid) throw notFound('file_not_found');
    return doc;
  }

  async *read({ uid, fileId, admin = false }) {
    const doc = await this.get({ uid, fileId, admin });
    for (const part of doc.parts) {
      const blob = await this.retry(
        () => collect(this.telegram.downloadPart({ messageId: part.messageId })),
        { label: `download ${doc.id} part ${part.index}` }
      );
      const plaintext = part.encrypted ? decryptChunk(this.key, blob, `${doc.id}|${part.index}|${part.sha256}`) : blob;
      if (sha256Hex(plaintext) !== part.sha256) {
        throw new AppError(502, 'corrupt_part', `${doc.id} part ${part.index}`);
      }
      yield plaintext;
    }
  }

  async list({ uid, admin = false, limit = 50, cursor = null }) {
    if (admin) return this.index.listAll({ limit, cursor });
    return this.index.listByOwner(uid, { limit, cursor });
  }

  async usage({ uid, admin = false }) {
    const scope = admin ? 'all' : 'own';
    const totals = admin ? await this.index.globalUsage() : await this.index.getUsage(uid);
    return {
      usedBytes: totals.bytes,
      designs: totals.designs,
      capBytes: this.limits.capBytesPerUser || null,
      unlimited: !this.limits.capBytesPerUser,
      capacity: 'unlimited',
      scope,
    };
  }

  async remove({ uid, fileId, admin = false }) {
    const doc = await this.get({ uid, fileId, admin });
    await this.telegram.deleteParts(doc.parts.map((p) => p.messageId));
    await this.index.patchSource(doc.id, { status: 'deleted', updatedAt: new Date().toISOString() });
    await this.index.clearHash(doc.owner, doc.sha256);
    await this.index.addUsage(doc.owner, -doc.size, -1);
    return { ok: true, fileId: doc.id, deletedParts: doc.parts.length };
  }

  // ---------- short-lived download links ----------

  // token = <exp>.<uid base64url>.<hmac of fileId.uid.exp>
  signLink({ fileId, uid, ttlSeconds }) {
    const exp = Math.floor(Date.now() / 1000) + (ttlSeconds || this.limits.linkTtlSeconds);
    const uidPart = Buffer.from(String(uid), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', this.secret).update(`${fileId}.${uid}.${exp}`).digest('base64url');
    return {
      fileId,
      expiresAt: new Date(exp * 1000).toISOString(),
      token: `${exp}.${uidPart}.${sig}`,
      url: `/file/${fileId}?t=${exp}.${uidPart}.${sig}`,
    };
  }

  verifyLink({ fileId, token }) {
    const pieces = String(token || '').split('.');
    if (pieces.length !== 3) throw unauthorized('bad_link');
    const [expRaw, uidPart, sig] = pieces;
    const exp = Number(expRaw);
    if (!Number.isInteger(exp) || exp * 1000 < Date.now()) throw unauthorized('link_expired');
    const uid = Buffer.from(uidPart, 'base64url').toString('utf8');
    const expected = crypto.createHmac('sha256', this.secret).update(`${fileId}.${uid}.${exp}`).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw unauthorized('bad_link');
    return { uid, exp };
  }

  present(doc) {
    return {
      fileId: doc.id,
      size: doc.size,
      sha256: doc.sha256,
      name: doc.name,
      mime: doc.mime,
      parts: doc.parts.length,
      createdAt: doc.createdAt,
      url: `/file/${doc.id}`,
    };
  }
}

module.exports = { DesignStore, DEFAULTS };
