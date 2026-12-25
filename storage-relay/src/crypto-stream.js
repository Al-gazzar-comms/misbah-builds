'use strict';

const crypto = require('node:crypto');

const IV_LEN = 12;
const TAG_LEN = 16;
const MIN_BLOB = IV_LEN + TAG_LEN;

// The storage key is derived once from the operator secret (env). Nothing on
// Telegram is readable without it: what the channel holds is ciphertext.
function deriveKey(secret) {
  if (!secret || String(secret).length < 16) {
    throw new Error('STORAGE_SECRET must be at least 16 characters');
  }
  return crypto.createHash('sha256').update(String(secret), 'utf8').digest();
}

// blob = iv(12) || tag(16) || ciphertext
function encryptChunk(key, plaintext, aad) {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function decryptChunk(key, blob, aad) {
  if (!Buffer.isBuffer(blob) || blob.length < MIN_BLOB) {
    throw new Error('ciphertext too short');
  }
  const iv = blob.subarray(0, IV_LEN);
  const tag = blob.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const body = blob.subarray(IV_LEN + TAG_LEN);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

module.exports = { deriveKey, encryptChunk, decryptChunk, sha256Hex, IV_LEN, TAG_LEN };
