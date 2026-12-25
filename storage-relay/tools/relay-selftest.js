'use strict';

/**
 * Contract self-test for a deployed relay. Same shape the panel's driver uses,
 * so a green run here means the panel will work.
 *
 *   RELAY_URL=https://misbah-storage.onrender.com \
 *   FIREBASE_ID_TOKEN=<owner or app id token> \
 *     node tools/relay-selftest.js
 */

const crypto = require('node:crypto');

const RELAY = (process.env.RELAY_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.FIREBASE_ID_TOKEN || '';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function main() {
  if (!RELAY || !TOKEN) throw new Error('RELAY_URL and FIREBASE_ID_TOKEN are required');
  const H = { authorization: `Bearer ${TOKEN}` };
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  };

  let health = await fetch(`${RELAY}/healthz`);
  check('healthz', health.ok, `${health.status}`);

  const data = crypto.randomBytes(1024 * 1024 + 7);
  const name = `selftest-${Date.now()}.opera`;
  const started = Date.now();
  let res = await fetch(`${RELAY}/upload`, {
    method: 'POST',
    headers: { ...H, 'x-file-name': encodeURIComponent(name), 'x-file-hash': sha256(data), 'content-type': 'application/octet-stream' },
    body: data,
  });
  const uploadMs = Date.now() - started;
  const uploaded = res.ok ? await res.json() : null;
  check('upload', res.status === 201 && uploaded && uploaded.size === data.length, `status ${res.status}, ${uploadMs} ms, ${Math.round(data.length / 1024 / Math.max(uploadMs, 1))} KB/ms`);
  if (!uploaded) {
    console.log(JSON.stringify(await res.text()));
    process.exit(1);
  }

  const t0 = Date.now();
  res = await fetch(`${RELAY}/file/${uploaded.fileId}`, { headers: H });
  const back = Buffer.from(await res.arrayBuffer());
  const downloadMs = Date.now() - t0;
  check('download byte-identical', sha256(back) === sha256(data), `${downloadMs} ms`);

  res = await fetch(`${RELAY}/usage`, { headers: H });
  const usage = await res.json();
  check('usage', typeof usage.usedBytes === 'number', JSON.stringify(usage));

  res = await fetch(`${RELAY}/link`, {
    method: 'POST',
    headers: { ...H, 'content-type': 'application/json' },
    body: JSON.stringify({ fileId: uploaded.fileId, ttlSeconds: 60 }),
  });
  const link = res.ok ? await res.json() : null;
  check('short-lived link', Boolean(link && link.url), link ? link.expiresAt : `status ${res.status}`);
  if (link) {
    const viaLink = await fetch(link.url);
    check('link works without a header', viaLink.ok, `${viaLink.status}`);
  }

  res = await fetch(`${RELAY}/file/${uploaded.fileId}`, { method: 'DELETE', headers: H });
  check('delete', res.ok, `${res.status}`);

  res = await fetch(`${RELAY}/file/${uploaded.fileId}`, { headers: H });
  check('deleted file is gone', res.status === 404, `${res.status}`);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
