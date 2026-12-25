'use strict';

/**
 * HTTP contract. This is the shape the admin panel's telegram() driver already
 * expects, kept exactly:
 *
 *   POST   /upload            raw body + X-File-Name   -> {fileId, size, url}
 *   POST   /upload?part&of&uploadId                    -> {uploadId, part, of}
 *   POST   /upload/complete   {uploadId, sha256}       -> {fileId, size, url}
 *   GET    /file/:id          bytes (Bearer, or ?t= signed link)
 *   DELETE /file/:id          -> {ok: true}
 *   GET    /usage             -> {usedBytes, capBytes, unlimited, designs}
 *   GET    /files             -> {items: [...], next}
 *   POST   /link              {fileId, ttlSeconds} -> {url, expiresAt}
 *   GET    /healthz
 *
 * Capacity exhaustion answers 507 with {"error":"no_space"}; the panel maps
 * that to its queue. Telegram itself has no quota, so this only fires when a
 * per-user cap is configured.
 */

const http = require('node:http');
const { AppError, badRequest, unauthorized, notFound } = require('./errors');
const { bearer } = require('./auth');

const JSON_LIMIT = 1024 * 1024;

function json(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > JSON_LIMIT) {
        reject(new AppError(413, 'json_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(badRequest('bad_json'));
      }
    });
    req.on('error', reject);
  });
}

function header(req, name) {
  const value = req.headers[name.toLowerCase()];
  if (!value) return null;
  try {
    return decodeURIComponent(String(value));
  } catch {
    return String(value);
  }
}

function createHttpServer({ store, auth, adminPolicy, logger = console, publicBaseUrl = '', allowedOrigins = ['*'] }) {
  const allowOrigin = allowedOrigins.includes('*') ? '*' : null;

  function setCors(req, res) {
    const origin = req.headers.origin;
    if (allowOrigin) res.setHeader('access-control-allow-origin', allowOrigin);
    else if (origin && allowedOrigins.includes(origin)) res.setHeader('access-control-allow-origin', origin);
    res.setHeader('access-control-allow-headers', 'authorization, content-type, x-file-name, x-file-id, x-file-hash, x-file-mime');
    res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('access-control-max-age', '600');
  }

  async function identify(req, { optional = false } = {}) {
    const token = req.headers.authorization ? bearer(req) : null;
    if (!token) {
      if (optional) return null;
      throw unauthorized('missing_token');
    }
    return auth.lookup(token);
  }

  const server = http.createServer(async (req, res) => {
    setCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url, 'http://relay.local');
    } catch {
      json(res, 400, { error: 'bad_url' });
      return;
    }
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (path === '/healthz' && req.method === 'GET') {
        json(res, 200, { ok: true, storage: 'telegram', capacity: 'unlimited', time: new Date().toISOString() });
        return;
      }

      if (path === '/upload' && req.method === 'POST') {
        const identity = await identify(req);
        const part = url.searchParams.get('part');
        const of = url.searchParams.get('of');
        const uploadId = url.searchParams.get('uploadId');
        const name = header(req, 'x-file-name') || null;
        const fileId = header(req, 'x-file-id') || null;
        const mime = header(req, 'x-file-mime') || req.headers['content-type'] || 'application/octet-stream';
        const declared = Number(req.headers['content-length'] || 0) || null;

        if (part || of) {
          if (!part || !of) throw badRequest('part_and_of_required');
          const result = await store.putPart({
            uid: identity.uid,
            uploadId,
            fileId,
            name,
            mime,
            partIndex: part,
            of,
            stream: req,
          });
          json(res, 201, result);
          return;
        }

        const hash = (header(req, 'x-file-hash') || '').toLowerCase() || null;
        const stored = await store.putSingle({
          uid: identity.uid,
          fileId,
          name,
          mime,
          sha256: hash,
          declaredSize: declared,
          stream: req,
        });
        json(res, 201, stored);
        return;
      }

      if (path === '/upload/complete' && req.method === 'POST') {
        const identity = await identify(req);
        const body = await readJson(req);
        if (!body.uploadId) throw badRequest('upload_id_required');
        const result = await store.complete({ uid: identity.uid, uploadId: body.uploadId, sha256: body.sha256 });
        json(res, 200, result);
        return;
      }

      if (path === '/files' && req.method === 'GET') {
        const identity = await identify(req);
        const admin = adminPolicy.isAdmin(identity);
        const limit = Math.min(Number(url.searchParams.get('limit') || 50), 200);
        const page = await store.list({ uid: identity.uid, admin, limit, cursor: url.searchParams.get('cursor') });
        json(res, 200, {
          items: page.items.map((doc) => ({
            fileId: doc.id,
            name: doc.name,
            size: doc.size,
            sha256: doc.sha256,
            owner: admin ? doc.owner : undefined,
            parts: doc.parts ? doc.parts.length : 0,
            createdAt: doc.createdAt,
          })),
          next: page.next || null,
        });
        return;
      }

      if (path === '/usage' && req.method === 'GET') {
        const identity = await identify(req);
        const admin = adminPolicy.isAdmin(identity);
        json(res, 200, await store.usage({ uid: identity.uid, admin }));
        return;
      }

      if (path === '/link' && req.method === 'POST') {
        const identity = await identify(req);
        const admin = adminPolicy.isAdmin(identity);
        const body = await readJson(req);
        if (!body.fileId) throw badRequest('file_id_required');
        const doc = await store.get({ uid: identity.uid, fileId: body.fileId, admin });
        const signed = store.signLink({ fileId: doc.id, uid: doc.owner, ttlSeconds: body.ttlSeconds });
        const absolute = `${publicBaseUrl.replace(/\/+$/, '')}${signed.url}`;
        json(res, 200, { fileId: doc.id, url: absolute, expiresAt: signed.expiresAt, size: doc.size });
        return;
      }

      const fileMatch = /^\/file\/([A-Za-z0-9_.:-]{1,200})$/.exec(path);
      if (fileMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const fileId = fileMatch[1];
        let uid = null;
        let admin = false;
        if (url.searchParams.get('t')) {
          const verified = store.verifyLink({ fileId, token: url.searchParams.get('t') });
          uid = verified.uid;
        } else {
          const identity = await identify(req);
          uid = identity.uid;
          admin = adminPolicy.isAdmin(identity);
        }
        const doc = await store.get({ uid, fileId, admin });
        const filename = encodeURIComponent(doc.name || `${doc.id}.bin`);
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': doc.size,
          'content-disposition': `attachment; filename*=UTF-8''${filename}`,
          'cache-control': 'private, max-age=0, no-store',
          'x-design-sha256': doc.sha256,
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        for await (const chunk of store.read({ uid, fileId, admin })) {
          if (!res.write(chunk)) await new Promise((resolve) => res.once('drain', resolve));
        }
        res.end();
        return;
      }

      if (fileMatch && req.method === 'DELETE') {
        const identity = await identify(req);
        const admin = adminPolicy.isAdmin(identity);
        const result = await store.remove({ uid: identity.uid, fileId: fileMatch[1], admin });
        json(res, 200, result);
        return;
      }

      json(res, 404, { error: 'no_route' });
    } catch (err) {
      const status = err instanceof AppError ? err.status : 500;
      const code = err instanceof AppError ? err.code : 'internal_error';
      if (status >= 500) logger.error?.(`${req.method} ${path} -> ${status} ${code}: ${err.stack || err.message}`);
      if (!res.headersSent) {
        json(res, status, { error: code, message: err.detail || undefined });
      } else {
        res.destroy(err);
      }
      // Never leave an unread request body hanging on an early error.
      if (!req.readableEnded) req.destroy();
    }
  });

  return server;
}

module.exports = { createHttpServer };
