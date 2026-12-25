'use strict';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Re-cut an incoming byte stream into fixed-size buffers, so a design is never
// held in memory whole and each piece stays well under Telegram's per-file cap.
async function* readChunks(stream, chunkSize) {
  let pending = [];
  let pendingLen = 0;
  for await (const raw of stream) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    let offset = 0;
    while (offset < buf.length) {
      const room = chunkSize - pendingLen;
      const take = Math.min(room, buf.length - offset);
      pending.push(buf.subarray(offset, offset + take));
      pendingLen += take;
      offset += take;
      if (pendingLen === chunkSize) {
        yield Buffer.concat(pending, pendingLen);
        pending = [];
        pendingLen = 0;
      }
    }
  }
  if (pendingLen > 0) yield Buffer.concat(pending, pendingLen);
}

async function collect(iterable) {
  const out = [];
  for await (const piece of iterable) out.push(Buffer.isBuffer(piece) ? piece : Buffer.from(piece));
  return Buffer.concat(out);
}

function isFloodWait(err) {
  if (!err) return false;
  if (typeof err.seconds === 'number') return true;
  const text = `${err.className || ''} ${err.message || ''} ${err.errorMessage || ''}`;
  return /FLOOD_WAIT|FLOOD_PREMIUM_WAIT|flood/i.test(text);
}

function floodSeconds(err) {
  if (err && typeof err.seconds === 'number' && err.seconds > 0) return err.seconds;
  const m = /(\d+)/.exec(String(err && (err.message || err.errorMessage) || ''));
  return m ? Number(m[1]) : 5;
}

// Telegram answers bulk or fast traffic with FLOOD_WAIT_X; honour it exactly
// instead of hammering, and back off on transport errors. Client errors are not
// retried: a rejected part will be rejected again.
async function withRetry(fn, options = {}) {
  const attempts = options.attempts || 5;
  const baseMs = options.baseMs || 500;
  const maxFloodMs = options.maxFloodMs || 120000;
  const onRetry = options.onRetry || (() => {});
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (err && err.status >= 400 && err.status < 500 && !isFloodWait(err)) throw err;
      if (attempt === attempts) break;
      const waitMs = isFloodWait(err)
        ? Math.min(floodSeconds(err) * 1000, maxFloodMs)
        : baseMs * 2 ** (attempt - 1);
      onRetry({ attempt, waitMs, error: err, label: options.label });
      await sleep(waitMs);
    }
  }
  throw lastError;
}

module.exports = { sleep, readChunks, collect, withRetry, isFloodWait, floodSeconds };
