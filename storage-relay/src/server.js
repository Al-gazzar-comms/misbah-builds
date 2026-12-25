'use strict';

const { createHttpServer } = require('./http');
const { createFirebaseAuth, createAdminPolicy } = require('./auth');
const { DesignStore } = require('./design-store');
const { FirestoreIndex } = require('./index-store');
const { TelegramStorage } = require('./telegram');
const { deriveKey } = require('./crypto-stream');

function env(name, { required = true, fallback = undefined } = {}) {
  const value = process.env[name];
  if (value === undefined || value === '') {
    if (fallback !== undefined) return fallback;
    if (required) throw new Error(`missing env ${name}`);
    return undefined;
  }
  return value;
}

function num(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function build() {
  const logger = console;
  const secret = env('STORAGE_SECRET');
  const index = new FirestoreIndex({
    projectId: env('FIREBASE_PROJECT_ID', { fallback: 'gazzar-design' }),
    serviceAccount: env('FIREBASE_SERVICE_ACCOUNT', { required: false, fallback: null }),
    logger,
  });
  const telegram = new TelegramStorage({
    apiId: env('TELEGRAM_API_ID'),
    apiHash: env('TELEGRAM_API_HASH'),
    session: env('TELEGRAM_SESSION'),
    channel: env('TELEGRAM_CHANNEL'),
    logger,
  });
  // Only pass limits that are actually configured, so DesignStore's defaults win.
  const limits = {};
  const limit = (key, value) => {
    if (value !== undefined) limits[key] = value;
  };
  limit('partSize', num('PART_BYTES', undefined));
  limit('maxRequestBytes', num('MAX_REQUEST_BYTES', undefined));
  limit('maxDesignBytes', num('MAX_DESIGN_BYTES', undefined));
  limit('capBytesPerUser', num('CAP_BYTES_PER_USER', undefined));
  limit('linkTtlSeconds', num('LINK_TTL_SECONDS', undefined));

  const store = new DesignStore({
    telegram,
    index,
    secret,
    key: deriveKey(secret),
    logger,
    limits,
  });

  const auth = createFirebaseAuth({
    apiKey: env('FIREBASE_WEB_API_KEY'),
    projectId: env('FIREBASE_PROJECT_ID', { fallback: 'gazzar-design' }),
    logger,
  });
  const adminPolicy = createAdminPolicy({
    ownerUids: env('OWNER_UIDS', { required: false, fallback: '' }),
    ownerEmails: env('OWNER_EMAILS', { required: false, fallback: '' }),
  });

  const server = createHttpServer({
    store,
    auth,
    adminPolicy,
    logger,
    publicBaseUrl: env('PUBLIC_BASE_URL', { fallback: '' }),
    allowedOrigins: (env('ALLOWED_ORIGINS', { required: false, fallback: '*' }) || '*')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  });

  return { server, store, telegram, index, adminPolicy };
}

if (require.main === module) {
  const { server, store, adminPolicy } = build();
  const port = num('PORT', 8080);
  server.listen(port, () => {
    console.log(
      JSON.stringify({
        event: 'listening',
        port,
        partBytes: store.limits.partSize,
        maxRequestBytes: store.limits.maxRequestBytes,
        maxDesignBytes: store.limits.maxDesignBytes,
        capBytesPerUser: store.limits.capBytesPerUser || 'unlimited',
        atRest: store.key ? 'aes-256-gcm' : 'off',
        admins: adminPolicy.describe(),
      })
    );
  });
  const shutdown = (signal) => {
    console.log(JSON.stringify({ event: 'shutdown', signal }));
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { build };
