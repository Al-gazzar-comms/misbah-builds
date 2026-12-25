'use strict';

const crypto = require('node:crypto');
const { unauthorized } = require('../src/errors');

/** In-memory stand-in for the Telegram channel: same three methods the relay uses. */
class FakeTelegram {
  constructor({ floodTimes = 0, failUploads = 0 } = {}) {
    this.docs = new Map();
    this.seq = 1;
    this.uploads = 0;
    this.deleted = [];
    this.floodTimes = floodTimes;
    this.failUploads = failUploads;
  }

  async uploadPart({ buffer, filename, caption }) {
    this.uploads += 1;
    if (this.floodTimes > 0) {
      this.floodTimes -= 1;
      const err = new Error('FLOOD_WAIT_1');
      err.seconds = 0.01;
      throw err;
    }
    if (this.failUploads > 0) {
      this.failUploads -= 1;
      const err = new Error('ECONNRESET');
      err.status = 503;
      throw err;
    }
    const id = this.seq;
    this.seq += 1;
    this.docs.set(id, Buffer.from(buffer));
    return { messageId: id, fileId: String(900000 + id), bytes: buffer.length };
  }

  async *downloadPart({ messageId }) {
    const blob = this.docs.get(messageId);
    if (!blob) {
      const err = new Error(`missing ${messageId}`);
      err.status = 502;
      throw err;
    }
    const step = Math.max(1, Math.ceil(blob.length / 3));
    for (let offset = 0; offset < blob.length; offset += step) {
      yield blob.subarray(offset, Math.min(offset + step, blob.length));
    }
  }

  async deleteParts(ids) {
    for (const id of ids) {
      this.deleted.push(id);
      this.docs.delete(id);
    }
  }
}

function fakeAuth() {
  const identities = {
    'token-a': { uid: 'uid-a', email: null, anonymous: true },
    'token-b': { uid: 'uid-b', email: null, anonymous: true },
    'token-owner': { uid: 'uid-owner', email: 'owner@example.com', anonymous: false },
  };
  return {
    async lookup(token) {
      const identity = identities[token];
      if (!identity) throw unauthorized('invalid_token');
      return identity;
    },
  };
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function randomBytes(n) {
  return crypto.randomBytes(n);
}

module.exports = { FakeTelegram, fakeAuth, sha256, randomBytes };
