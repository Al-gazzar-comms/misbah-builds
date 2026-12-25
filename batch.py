#!/usr/bin/env python3
"""Misbah storage batch job — GitHub Actions side of the relay's queue contract (v1).

Triggered by repository_dispatch event_type "msbstore" with client_payload
{jobId, kind}; kind is upload | restore | delete.

KV keys (namespace d048738a44af4e05be75bf5a7258eb27):
  job:<jobId>          job JSON, written by the relay
  blob:<jobId>:<i>     part bytes (relay writes for upload, this job writes for restore)
  blob:<jobId>         single-chunk path only (no parts array)
  job:<jobId>:result   result JSON — written exactly once, on every path

Secrets: TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_SESSION_STRING,
CF_API_TOKEN, CF_ACCOUNT_ID.
"""

import hashlib
import inspect
import json
import os
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

from telethon import TelegramClient
from telethon.sessions import StringSession
from telethon.tl import types

API_ID = int(os.environ["TELEGRAM_API_ID"])
API_HASH = os.environ["TELEGRAM_API_HASH"]
SESSION = os.environ["TELEGRAM_SESSION_STRING"]
CF_TOKEN = os.environ["CF_API_TOKEN"]
CF_ACCOUNT = os.environ["CF_ACCOUNT_ID"]

NS = "d048738a44af4e05be75bf5a7258eb27"
PEER = os.environ.get("TELEGRAM_STORAGE_CHANNEL", "self")
KV_BASE = f"https://api.cloudflare.com/client/v4/accounts/{CF_ACCOUNT}/storage/kv/namespaces/{NS}/values"
TTL = 24 * 60 * 60
PART_MAX = 19 * 1024 * 1024


def log(msg):
    sys.stderr.write("[batch] %s\n" % msg)


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def kv_get(key):
    req = urllib.request.Request(f"{KV_BASE}/{urllib.parse.quote(key, safe=':')}")
    req.add_header("Authorization", f"Bearer {CF_TOKEN}")
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.read()


def kv_put(key, data, ttl=TTL):
    req = urllib.request.Request(
        f"{KV_BASE}/{urllib.parse.quote(key, safe=':')}?expiration_ttl={ttl}",
        data=data, method="PUT")
    req.add_header("Authorization", f"Bearer {CF_TOKEN}")
    req.add_header("Content-Type", "application/octet-stream")
    with urllib.request.urlopen(req, timeout=180) as r:
        if r.status not in (200, 201):
            raise RuntimeError(f"kv_put_failed:{key}:{r.status}")


def write_result(job_id, payload):
    payload["v"] = 1
    payload["jobId"] = job_id
    payload.setdefault("finishedAt", now_iso())
    kv_put(f"job:{job_id}:result", json.dumps(payload).encode())


def _await(client, value):
    """Telethon sometimes hands back a plain value where a coroutine is expected."""
    if inspect.isawaitable(value):
        return client.loop.run_until_complete(value)
    return value


def connect():
    client = TelegramClient(StringSession(SESSION), API_ID, API_HASH)
    _await(client, client.connect())
    if not _await(client, client.is_user_authorized()):
        raise RuntimeError("session_not_authorized")
    return client


def parts_of(job):
    """Normalise the job into a list of parts. `parts` wins; otherwise the single-chunk fields."""
    if isinstance(job.get("parts"), list) and job["parts"]:
        return sorted(job["parts"], key=lambda p: int(p.get("partIndex", 0)))
    return [{
        "partIndex": int(job.get("partIndex", 0)),
        "blobKey": f"blob:{job['jobId']}",
        "fileName": job["fileName"],
        "caption": job["caption"],
        "sha256": job["sha256"],
        "bytes": int(job["bytes"]),
    }]


def do_upload(client, job):
    done = []
    for part in parts_of(job):
        idx = int(part["partIndex"])
        blob = kv_get(part["blobKey"])
        if len(blob) != int(part["bytes"]):
            raise PartError(idx, "blob_size_mismatch",
                            f"part {idx}: {len(blob)} != {part['bytes']}", done)
        digest = hashlib.sha256(blob).hexdigest()
        if digest != part["sha256"]:
            raise PartError(idx, "sha256_mismatch",
                            f"part {idx}: {digest[:12]} != {part['sha256'][:12]}", done)
        msg = _await(client, client.send_file(
            PEER,
            file=blob,
            caption=part["caption"],
            attributes=[types.DocumentAttributeFilename(file_name=part["fileName"])],
            force_document=True,
            part_size_kb=512,
        ))
        log("part %d uploaded as message %d (%d bytes)" % (idx, msg.id, len(blob)))
        done.append({"partIndex": idx, "messageId": msg.id,
                     "fileIdOnTelegram": str(msg.document.id),
                     "bytes": len(blob), "sha256": digest})
    return {"ok": True, "kind": "upload", "parts": done}


def do_restore(client, job):
    done = []
    for part in parts_of(job):
        idx = int(part["partIndex"])
        mid = int(part["messageId"])
        msg = _await(client, client.get_messages(PEER, ids=mid))
        if msg is None or msg.document is None:
            raise PartError(idx, "message_not_found", f"part {idx}: message {mid}", done)
        blob = _await(client, client.download_media(msg, file=bytes))
        digest = hashlib.sha256(blob).hexdigest()
        # bytes land before the result: a restore result never exists without its blob
        kv_put(f"blob:{job['jobId']}:{idx}" if job.get("parts") else f"blob:{job['jobId']}", blob)
        done.append({"partIndex": idx, "bytes": len(blob), "sha256": digest})
    return {"ok": True, "kind": "restore", "parts": done}


def do_delete(client, job):
    ids = [int(i) for i in job.get("messageIds", [])]
    deleted = 0
    for mid in ids:
        try:
            _await(client, client.delete_messages(PEER, [mid]))
            deleted += 1
        except Exception as exc:  # "message not found" and friends are not fatal
            log("delete %s ignored: %s" % (mid, type(exc).__name__))
    return {"ok": True, "kind": "delete", "deleted": deleted}


class PartError(Exception):
    """A part failed; the parts that already landed travel with it for cleanup."""

    def __init__(self, part_index, code, detail, done):
        super().__init__(code)
        self.part_index = part_index
        self.code = code
        self.detail = detail
        self.done = done


def run(job_id):
    job = json.loads(kv_get(f"job:{job_id}"))
    kind = job.get("kind")
    if kind not in ("upload", "restore", "delete"):
        raise RuntimeError(f"bad_kind:{kind}")
    client = connect()
    try:
        if kind == "upload":
            return do_upload(client, job)
        if kind == "restore":
            return do_restore(client, job)
        return do_delete(client, job)
    finally:
        try:
            _await(client, client.disconnect())
        except Exception as exc:  # cleanup must never fail a good job
            log("disconnect ignored: %s" % type(exc).__name__)


def main():
    payload = {}
    event_path = os.environ.get("GITHUB_EVENT_PATH")
    if event_path and os.path.exists(event_path):
        with open(event_path) as fh:
            payload = json.load(fh).get("client_payload", {})
    job_id = payload.get("jobId") or os.environ.get("JOB_ID")
    if not job_id:
        sys.stderr.write("no jobId in dispatch payload\n")
        raise SystemExit(2)

    started = time.time()
    try:
        result = run(job_id)
        result["elapsedSeconds"] = round(time.time() - started, 1)
        write_result(job_id, result)
        log("done %s in %.1fs" % (job_id, time.time() - started))
    except PartError as exc:
        body = {"ok": False, "error": exc.code, "detail": exc.detail,
                "partial": [{"partIndex": d["partIndex"], "messageId": d["messageId"],
                             "fileIdOnTelegram": d["fileIdOnTelegram"]} for d in exc.done]}
        _write_failure(job_id, body)
        raise SystemExit(1)
    except Exception as exc:  # noqa: BLE001 — every path must write a result
        detail = traceback.format_exc().strip().splitlines()[-1][:300]
        err = str(exc)
        body = {"ok": False, "error": err.split(":")[0][:40] or type(exc).__name__, "detail": detail}
        if "flood" in err.lower() or "FloodWait" in detail:
            body["retryAfter"] = 60
        _write_failure(job_id, body)
        raise SystemExit(1)


def _write_failure(job_id, body):
    try:
        write_result(job_id, body)
    except Exception:
        log("could not write failure result for %s" % job_id)


if __name__ == "__main__":
    main()
