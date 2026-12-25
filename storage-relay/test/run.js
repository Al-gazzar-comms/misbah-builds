'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');

const { DesignStore } = require('../src/design-store');
const { MemoryIndex } = require('../src/index-store');
const { deriveKey, decryptChunk } = require('../src/crypto-stream');
const { createHttpServer } = require('../src/http');
const { createAdminPolicy } = require('../src/auth');
const { FakeTelegram, fakeAuth, sha256, randomBytes } = require('./fakes');

const SECRET = 'test-secret-0123456789';
const quiet = { info() {}, warn() {}, error() {} };
const KB = 1024;
const MB = 1024 * KB;

function makeStore({ limits = {}, telegram, key = SECRET } = {}) {
  const tg = telegram || new FakeTelegram();
  const index = new MemoryIndex();
  const store = new DesignStore({
    telegram: tg,
    index,
    secret: SECRET,
    key: key ? deriveKey(key) : null,
    logger: quiet,
    retry: require('../src/util').withRetry,
    limits: { partSize: 1 * MB, maxRequestBytes: 8 * MB, maxDesignBytes: 16 * MB, ...limits },
  });
  return { store, tg, index };
}

async function readAll(iterable) {
  const out = [];
  for await (const piece of iterable) out.push(piece);
  return Buffer.concat(out);
}

test('single upload: chunked into parts, encrypted at rest, byte-identical on read', async () => {
  const { store, tg } = makeStore();
  const data = randomBytes(2 * MB + 123);
  const hash = sha256(data);

  const result = await store.putSingle({
    uid: 'uid-a',
    name: 'بوستر.opera',
    mime: 'application/octet-stream',
    sha256: hash,
    declaredSize: data.length,
    stream: Readable.from([data]),
  });

  assert.equal(result.size, data.length);
  assert.equal(result.sha256, hash);
  assert.equal(result.parts, 3, '2.0 MB + 123 bytes at a 1 MB part size is three parts');
  assert.equal(result.deduped, false);

  // What sits in the channel is ciphertext, not the design.
  for (const blob of tg.docs.values()) {
    assert.notEqual(sha256(blob), hash);
    assert.ok(blob.length > 0);
  }

  const back = await readAll(store.read({ uid: 'uid-a', fileId: result.fileId }));
  assert.equal(back.length, data.length);
  assert.equal(sha256(back), hash, 'the stored copy round-trips byte for byte');

  const usage = await store.usage({ uid: 'uid-a' });
  assert.equal(usage.usedBytes, data.length);
  assert.equal(usage.designs, 1);
  assert.equal(usage.unlimited, true);
});

test('plaintext is not stored when at-rest encryption is on', async () => {
  const { store, tg } = makeStore();
  const data = Buffer.from('تصميم سري '.repeat(5000), 'utf8');
  const result = await store.putSingle({ uid: 'uid-a', sha256: sha256(data), stream: Readable.from([data]) });
  const stored = Buffer.concat([...tg.docs.values()]);
  assert.equal(stored.includes(Buffer.from('تصميم سري', 'utf8')), false);
  // Decrypting with the wrong key must fail, not silently return garbage.
  assert.throws(() => decryptChunk(deriveKey('another-secret-000000'), stored, `${result.fileId}|0|${sha256(data)}`));
});

test('dedupe: the same bytes from the same owner are not uploaded twice', async () => {
  const { store, tg } = makeStore();
  const data = randomBytes(300 * KB);
  const first = await store.putSingle({ uid: 'uid-a', sha256: sha256(data), stream: Readable.from([data]) });
  const uploadsAfterFirst = tg.uploads;
  const second = await store.putSingle({ uid: 'uid-a', sha256: sha256(data), stream: Readable.from([data]) });
  assert.equal(second.deduped, true);
  assert.equal(second.fileId, first.fileId);
  assert.equal(tg.uploads, uploadsAfterFirst, 'no new Telegram upload');
});

test('a second owner is not shown the first owner’s file, and dedupe is per owner', async () => {
  const { store } = makeStore();
  const data = randomBytes(120 * KB);
  const mine = await store.putSingle({ uid: 'uid-a', sha256: sha256(data), stream: Readable.from([data]) });

  await assert.rejects(() => store.get({ uid: 'uid-b', fileId: mine.fileId }), /file_not_found/);
  await assert.rejects(async () => {
    for await (const _ of store.read({ uid: 'uid-b', fileId: mine.fileId })) {
      // draining must fail on the first part lookup
    }
  }, /file_not_found/);

  const theirs = await store.putSingle({ uid: 'uid-b', sha256: sha256(data), stream: Readable.from([data]) });
  assert.equal(theirs.deduped, false);
  assert.notEqual(theirs.fileId, mine.fileId);

  const adminView = await store.get({ uid: 'uid-owner', fileId: mine.fileId, admin: true });
  assert.equal(adminView.owner, 'uid-a');

  const list = await store.list({ uid: 'uid-b' });
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].id, theirs.fileId);
});

test('delete removes every part from Telegram and corrects usage', async () => {
  const { store, tg } = makeStore();
  const data = randomBytes(2 * MB + 5);
  const put = await store.putSingle({ uid: 'uid-a', sha256: sha256(data), stream: Readable.from([data]) });
  const removed = await store.remove({ uid: 'uid-a', fileId: put.fileId });
  assert.equal(removed.deletedParts, 3);
  assert.equal(tg.docs.size, 0);
  const usage = await store.usage({ uid: 'uid-a' });
  assert.equal(usage.usedBytes, 0);
  assert.equal(usage.designs, 0);
  await assert.rejects(() => store.get({ uid: 'uid-a', fileId: put.fileId }), /file_not_found/);
});

test('capacity cap answers 507 no_space so the panel can queue instead of losing the design', async () => {
  const { store, tg } = makeStore({ limits: { capBytesPerUser: 1 * MB } });
  const data = randomBytes(2 * MB);
  await assert.rejects(
    () => store.putSingle({ uid: 'uid-a', sha256: sha256(data), stream: Readable.from([data]) }),
    (err) => err.status === 507 && err.code === 'no_space'
  );
  assert.equal(tg.docs.size, 0, 'the part uploaded before the cap tripped is cleaned up');
});

test('oversized single request is refused before anything is uploaded', async () => {
  const { store, tg } = makeStore({ limits: { maxRequestBytes: 64 * KB } });
  const data = randomBytes(200 * KB);
  await assert.rejects(
    () => store.putSingle({ uid: 'uid-a', declaredSize: data.length, stream: Readable.from([data]) }),
    (err) => err.status === 413 && err.code === 'use_chunks'
  );
  assert.equal(tg.uploads, 0);
});

test('FLOOD_WAIT is honoured and the upload still lands', async () => {
  const tg = new FakeTelegram({ floodTimes: 2 });
  const { store } = makeStore({ telegram: tg });
  const data = randomBytes(400 * KB);
  const result = await store.putSingle({ uid: 'uid-a', sha256: sha256(data), stream: Readable.from([data]) });
  assert.equal(result.size, data.length);
  assert.equal(tg.uploads, 3, 'two refusals then the real upload');
  const back = await readAll(store.read({ uid: 'uid-a', fileId: result.fileId }));
  assert.equal(sha256(back), sha256(data));
});

test('a hash mismatch is rejected and the uploaded parts are cleaned up', async () => {
  const { store, tg } = makeStore();
  const data = randomBytes(500 * KB);
  await assert.rejects(
    () => store.putSingle({ uid: 'uid-a', sha256: 'deadbeef', stream: Readable.from([data]) }),
    /hash_mismatch/
  );
  assert.equal(tg.docs.size, 0, 'nothing is left behind in the channel');
  const usage = await store.usage({ uid: 'uid-a' });
  assert.equal(usage.designs, 0);
});

test('chunked upload: parts, then complete, then a byte-identical read', async () => {
  const { store } = makeStore();
  const data = randomBytes(2 * MB + 77);
  const partA = data.subarray(0, 1 * MB);
  const partB = data.subarray(1 * MB, 2 * MB);
  const partC = data.subarray(2 * MB);

  const p1 = await store.putPart({ uid: 'uid-a', name: 'big.opera', partIndex: 1, of: 3, stream: Readable.from([partA]) });
  assert.ok(p1.uploadId);
  const p2 = await store.putPart({ uid: 'uid-a', uploadId: p1.uploadId, partIndex: 2, of: 3, stream: Readable.from([partB]) });
  assert.equal(p2.receivedBytes, 2 * MB);
  await store.putPart({ uid: 'uid-a', uploadId: p1.uploadId, partIndex: 3, of: 3, stream: Readable.from([partC]) });

  await assert.rejects(() => store.putPart({ uid: 'uid-b', uploadId: p1.uploadId, partIndex: 4, of: 4, stream: Readable.from([partC]) }), /upload_not_found/);

  const done = await store.complete({ uid: 'uid-a', uploadId: p1.uploadId });
  assert.equal(done.size, data.length);
  const back = await readAll(store.read({ uid: 'uid-a', fileId: done.fileId }));
  assert.equal(sha256(back), sha256(data));
});

test('out-of-order parts are refused', async () => {
  const { store } = makeStore();
  const p1 = await store.putPart({ uid: 'uid-a', partIndex: 1, of: 2, stream: Readable.from([randomBytes(KB)]) });
  await assert.rejects(
    () => store.putPart({ uid: 'uid-a', uploadId: p1.uploadId, partIndex: 1, of: 2, stream: Readable.from([randomBytes(KB)]) }),
    /out_of_order/
  );
});

test('signed download links: valid, tampered and expired', async () => {
  const { store } = makeStore();
  const data = randomBytes(50 * KB);
  const put = await store.putSingle({ uid: 'uid-a', sha256: sha256(data), stream: Readable.from([data]) });

  const link = store.signLink({ fileId: put.fileId, uid: 'uid-a', ttlSeconds: 60 });
  const ok = store.verifyLink({ fileId: put.fileId, token: link.token });
  assert.equal(ok.uid, 'uid-a');

  assert.throws(() => store.verifyLink({ fileId: put.fileId, token: `${link.token.slice(0, -2)}xx` }), /bad_link/);
  assert.throws(() => store.verifyLink({ fileId: 'other-file', token: link.token }), /bad_link/);

  const exp = Math.floor(Date.now() / 1000) - 5;
  const uidPart = Buffer.from('uid-a').toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(`${put.fileId}.uid-a.${exp}`).digest('base64url');
  assert.throws(() => store.verifyLink({ fileId: put.fileId, token: `${exp}.${uidPart}.${sig}` }), /link_expired/);
});

test('http: the panel contract end to end', async () => {
  const { store } = makeStore({ limits: { maxRequestBytes: 64 * KB } });
  const auth = fakeAuth();
  const adminPolicy = createAdminPolicy({ ownerEmails: 'owner@example.com' });
  const server = createHttpServer({ store, auth, adminPolicy, logger: quiet, publicBaseUrl: 'https://relay.test', allowedOrigins: ['*'] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = (token, extra = {}) => ({ authorization: `Bearer ${token}`, ...extra });

  try {
    const data = randomBytes(48 * KB);

    // no token -> 401
    let res = await fetch(`${base}/upload`, { method: 'POST', headers: { 'x-file-name': 'x' }, body: data });
    assert.equal(res.status, 401);

    // upload
    res = await fetch(`${base}/upload`, {
      method: 'POST',
      headers: H('token-a', {
        'x-file-name': encodeURIComponent('ملصق.opera'),
        'x-file-hash': sha256(data),
        'content-type': 'application/octet-stream',
      }),
      body: data,
    });
    assert.equal(res.status, 201);
    const uploaded = await res.json();
    assert.ok(uploaded.fileId);
    assert.equal(uploaded.size, data.length);

    // too large for one request -> 413 use_chunks
    const big = randomBytes(100 * KB);
    res = await fetch(`${base}/upload`, { method: 'POST', headers: H('token-a'), body: big });
    assert.equal(res.status, 413);
    assert.equal((await res.json()).error, 'use_chunks');

    // usage
    res = await fetch(`${base}/usage`, { headers: H('token-a') });
    const usage = await res.json();
    assert.equal(usage.usedBytes, data.length);
    assert.equal(usage.unlimited, true);

    // owner-only download
    res = await fetch(`${base}/file/${uploaded.fileId}`, { headers: H('token-b') });
    assert.equal(res.status, 404);

    res = await fetch(`${base}/file/${uploaded.fileId}`, { headers: H('token-a') });
    assert.equal(res.status, 200);
    const downloaded = Buffer.from(await res.arrayBuffer());
    assert.equal(sha256(downloaded), sha256(data));

    // short-lived link, then the same bytes with no header at all
    res = await fetch(`${base}/link`, {
      method: 'POST',
      headers: H('token-owner', { 'content-type': 'application/json' }),
      body: JSON.stringify({ fileId: uploaded.fileId, ttlSeconds: 60 }),
    });
    assert.equal(res.status, 200);
    const link = await res.json();
    assert.ok(link.url.startsWith('https://relay.test/file/'));
    const viaLink = await fetch(link.url.replace('https://relay.test', base));
    assert.equal(viaLink.status, 200);
    assert.equal(sha256(Buffer.from(await viaLink.arrayBuffer())), sha256(data));

    // list
    res = await fetch(`${base}/files`, { headers: H('token-a') });
    const files = await res.json();
    assert.equal(files.items.length, 1);
    assert.equal(files.items[0].fileId, uploaded.fileId);

    // delete
    res = await fetch(`${base}/file/${uploaded.fileId}`, { method: 'DELETE', headers: H('token-a') });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
    res = await fetch(`${base}/file/${uploaded.fileId}`, { headers: H('token-a') });
    assert.equal(res.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('http: chunked upload through the panel contract', async () => {
  const { store } = makeStore({ limits: { maxRequestBytes: 64 * KB } });
  const server = createHttpServer({
    store,
    auth: fakeAuth(),
    adminPolicy: createAdminPolicy({}),
    logger: quiet,
    publicBaseUrl: 'https://relay.test',
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { authorization: 'Bearer token-a' };

  try {
    const data = randomBytes(150 * KB);
    const chunks = [data.subarray(0, 50 * KB), data.subarray(50 * KB, 100 * KB), data.subarray(100 * KB)];

    let res = await fetch(`${base}/upload?part=1&of=3`, { method: 'POST', headers: { ...H, 'x-file-name': 'x.opera' }, body: chunks[0] });
    assert.equal(res.status, 201);
    const first = await res.json();
    assert.ok(first.uploadId);

    res = await fetch(`${base}/upload?part=2&of=3&uploadId=${first.uploadId}`, { method: 'POST', headers: H, body: chunks[1] });
    assert.equal(res.status, 201);
    res = await fetch(`${base}/upload?part=3&of=3&uploadId=${first.uploadId}`, { method: 'POST', headers: H, body: chunks[2] });
    assert.equal(res.status, 201);

    res = await fetch(`${base}/upload/complete`, {
      method: 'POST',
      headers: { ...H, 'content-type': 'application/json' },
      body: JSON.stringify({ uploadId: first.uploadId }),
    });
    assert.equal(res.status, 200);
    const done = await res.json();
    assert.equal(done.size, data.length);

    res = await fetch(`${base}/file/${done.fileId}`, { headers: H });
    assert.equal(sha256(Buffer.from(await res.arrayBuffer())), sha256(data));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
