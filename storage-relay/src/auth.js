'use strict';

/**
 * Firebase identity, without a second auth path.
 *
 * The app and the admin panel already hold Firebase ID tokens (anonymous for
 * the app, email/password for the owner). The relay checks them against
 * Identity Toolkit with the project's public Web API key, so no service account
 * is needed just to know who is calling.
 */

const { AppError, unauthorized } = require('./errors');

function createFirebaseAuth({ apiKey, projectId, logger = console, cacheTtlMs = 60000, fetchImpl = globalThis.fetch }) {
  if (!apiKey) throw new Error('FIREBASE_WEB_API_KEY is required');
  const cache = new Map();

  async function lookup(idToken) {
    const cached = cache.get(idToken);
    if (cached && cached.until > Date.now()) return cached.identity;
    const res = await fetchImpl(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!res.ok) {
      logger.warn?.(`firebase lookup failed: ${res.status}`);
      throw unauthorized('invalid_token');
    }
    const body = await res.json();
    const user = body && body.users && body.users[0];
    if (!user || !user.localId) throw unauthorized('invalid_token');
    const identity = {
      uid: user.localId,
      email: user.email || null,
      anonymous: Boolean(user.providerUserInfo && user.providerUserInfo.length === 0) || !user.email,
      projectId,
    };
    cache.set(idToken, { identity, until: Date.now() + cacheTtlMs });
    return identity;
  }

  return { lookup };
}

function parseList(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function createAdminPolicy({ ownerUids, ownerEmails }) {
  const uids = new Set(parseList(ownerUids));
  const emails = new Set(parseList(ownerEmails));
  return {
    isAdmin(identity) {
      if (!identity) return false;
      if (uids.has(String(identity.uid).toLowerCase())) return true;
      if (identity.email && emails.has(String(identity.email).toLowerCase())) return true;
      return false;
    },
    describe() {
      return { ownerUids: uids.size, ownerEmails: emails.size };
    },
  };
}

function bearer(req) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) throw unauthorized('missing_token');
  return match[1].trim();
}

module.exports = { createFirebaseAuth, createAdminPolicy, bearer, AppError };
