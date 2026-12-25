'use strict';

/**
 * The index. Telegram holds bytes; Firestore holds what each design is, who owns
 * it, its size, hash and date, and which Telegram messages carry its parts.
 *
 * Collections are namespaced under `storage*` on purpose: the admin panel keeps
 * its own encrypted records in `designs`, and this backend must never touch or
 * reshape those documents.
 */

const COLLECTIONS = {
  sources: 'storageSources',
  hashes: 'storageHashes',
  usage: 'storageUsage',
  sessions: 'storageSessions',
};

class MemoryIndex {
  constructor() {
    this.sources = new Map();
    this.hashes = new Map();
    this.usage = new Map();
    this.sessions = new Map();
  }

  async putSession(session) {
    this.sessions.set(session.id, { ...session, parts: [...(session.parts || [])] });
    return session;
  }

  async getSession(id) {
    const s = this.sessions.get(id);
    return s ? { ...s, parts: [...s.parts] } : null;
  }

  async listAll({ limit = 50 } = {}) {
    const rows = [...this.sources.values()]
      .filter((d) => d.status === 'stored')
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, limit);
    return { items: rows, next: null };
  }

  async globalUsage() {
    let bytes = 0;
    let designs = 0;
    for (const row of this.usage.values()) {
      bytes += row.bytes;
      designs += row.designs;
    }
    return { bytes, designs };
  }

  async getSource(id) {
    return this.sources.get(id) || null;
  }

  async putSource(doc) {
    this.sources.set(doc.id, { ...doc });
    return { ...doc };
  }

  async patchSource(id, patch) {
    const current = this.sources.get(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.sources.set(id, next);
    return next;
  }

  async getHash(owner, sha256) {
    return this.hashes.get(`${owner}:${sha256}`) || null;
  }

  async setHash(owner, sha256, id) {
    this.hashes.set(`${owner}:${sha256}`, id);
  }

  async clearHash(owner, sha256) {
    this.hashes.delete(`${owner}:${sha256}`);
  }

  async listByOwner(owner, { limit = 50, cursor = null } = {}) {
    const rows = [...this.sources.values()]
      .filter((d) => d.owner === owner && d.status === 'stored')
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    const start = cursor ? rows.findIndex((d) => d.id === cursor) + 1 : 0;
    const page = rows.slice(start, start + limit);
    return { items: page, next: start + limit < rows.length ? page[page.length - 1].id : null };
  }

  async getUsage(owner) {
    return this.usage.get(owner) || { bytes: 0, designs: 0 };
  }

  async addUsage(owner, bytesDelta, designsDelta) {
    const current = await this.getUsage(owner);
    const next = {
      bytes: Math.max(0, current.bytes + bytesDelta),
      designs: Math.max(0, current.designs + designsDelta),
      updatedAt: new Date().toISOString(),
    };
    this.usage.set(owner, next);
    return next;
  }
}

class FirestoreIndex {
  constructor({ projectId, serviceAccount, logger = console }) {
    this.projectId = projectId;
    this.serviceAccount = serviceAccount;
    this.logger = logger;
    this.db = null;
  }

  init() {
    if (this.db) return this.db;
    // Required lazily so tests and the login tool never need firebase-admin.
    const admin = require('firebase-admin');
    if (!admin.apps.length) {
      if (this.serviceAccount) {
        const credentials = typeof this.serviceAccount === 'string'
          ? JSON.parse(this.serviceAccount)
          : this.serviceAccount;
        admin.initializeApp({ credential: admin.credential.cert(credentials), projectId: this.projectId });
      } else {
        admin.initializeApp({ projectId: this.projectId });
      }
    }
    this.db = admin.firestore();
    this.db.settings({ ignoreUndefinedProperties: true });
    return this.db;
  }

  async getSource(id) {
    const snap = await this.init().collection(COLLECTIONS.sources).doc(id).get();
    return snap.exists ? { id: snap.id, ...snap.data() } : null;
  }

  async putSource(doc) {
    await this.init().collection(COLLECTIONS.sources).doc(doc.id).set(doc);
    return doc;
  }

  async patchSource(id, patch) {
    await this.init().collection(COLLECTIONS.sources).doc(id).set(patch, { merge: true });
    return this.getSource(id);
  }

  async getHash(owner, sha256) {
    const snap = await this.init().collection(COLLECTIONS.hashes).doc(`${owner}_${sha256}`).get();
    return snap.exists ? snap.data().designId : null;
  }

  async setHash(owner, sha256, designId) {
    await this.init()
      .collection(COLLECTIONS.hashes)
      .doc(`${owner}_${sha256}`)
      .set({ owner, sha256, designId, at: new Date().toISOString() });
  }

  async clearHash(owner, sha256) {
    await this.init().collection(COLLECTIONS.hashes).doc(`${owner}_${sha256}`).delete();
  }

  async listByOwner(owner, { limit = 50, cursor = null } = {}) {
    const base = this.init()
      .collection(COLLECTIONS.sources)
      .where('owner', '==', owner)
      .where('status', '==', 'stored')
      .orderBy('createdAt', 'desc')
      .limit(limit + 1);
    let query = base;
    if (cursor) {
      const anchor = await this.getSource(cursor);
      if (anchor) query = base.startAfter(anchor.createdAt);
    }
    const snap = await query.get();
    const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const items = rows.slice(0, limit);
    return { items, next: rows.length > limit ? items[items.length - 1].id : null };
  }

  async getUsage(owner) {
    const snap = await this.init().collection(COLLECTIONS.usage).doc(owner).get();
    return snap.exists ? { bytes: snap.data().bytes || 0, designs: snap.data().designs || 0 } : { bytes: 0, designs: 0 };
  }

  async putSession(session) {
    await this.init().collection(COLLECTIONS.sessions).doc(session.id).set(session);
    return session;
  }

  async getSession(id) {
    const snap = await this.init().collection(COLLECTIONS.sessions).doc(id).get();
    return snap.exists ? { id: snap.id, ...snap.data() } : null;
  }

  async listAll({ limit = 50 } = {}) {
    const snap = await this.init()
      .collection(COLLECTIONS.sources)
      .where('status', '==', 'stored')
      .orderBy('createdAt', 'desc')
      .limit(limit)
      .get();
    return { items: snap.docs.map((d) => ({ id: d.id, ...d.data() })), next: null };
  }

  async globalUsage() {
    const snap = await this.init().collection(COLLECTIONS.usage).get();
    let bytes = 0;
    let designs = 0;
    snap.forEach((doc) => {
      bytes += doc.data().bytes || 0;
      designs += doc.data().designs || 0;
    });
    return { bytes, designs };
  }

  async addUsage(owner, bytesDelta, designsDelta) {
    const ref = this.init().collection(COLLECTIONS.usage).doc(owner);
    await this.init().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.exists ? snap.data() : { bytes: 0, designs: 0 };
      tx.set(ref, {
        bytes: Math.max(0, (current.bytes || 0) + bytesDelta),
        designs: Math.max(0, (current.designs || 0) + designsDelta),
        updatedAt: new Date().toISOString(),
      });
    });
    return this.getUsage(owner);
  }
}

module.exports = { MemoryIndex, FirestoreIndex, COLLECTIONS };
