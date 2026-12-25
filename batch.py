#!/usr/bin/env python3
"""Misbah storage batch job — GitHub Actions side of the relay's queue contract.

Triggers on repository_dispatch event_type "msbstore" with client_payload {jobId, kind}.
Everything else lives in Workers KV:

  job:<jobId>          job JSON written by the relay (read here)
  blob:<jobId>         raw bytes (relay writes for upload, this job writes for restore)
  job:<jobId>:result   result JSON written by this job — exactly once, on every path

Kinds: upload | restore | delete.

Secrets (repository secrets): TELEGRAM_API_ID, TELEGRAM_API_HASH,
TELEGRAM_SESSION_STRING, CF_API_TOKEN (Workers KV Storage: Edit), CF_ACCOUNT_ID.
The KV namespace id is fixed below.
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


def log(msg):
    sys.stderr.write("[batch] %s\n" % msg)


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def kv_key(name):
    return urllib.parse.quote(name, safe=":")


def kv_get(key):
    req = urllib.request.Request(f"{KV_BASE}/{kv_key(key)}")
    req.add_header("Authorization", f"Bearer {CF_TOKEN}")
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()


def kv_put(key, data, ttl=TTL):
    req = urllib.request.Request(f"{KV_BASE}/{kv_key(key)}?expiration_ttl={ttl}", data=data, method="PUT")
    req.add_header("Authorization", f"Bearer {CF_TOKEN}")
    req.add_header("Content-Type", "application/octet-stream")
    with urllib.request.urlopen(req, timeout=120) as r:
        if r.status not in (200, 201):
            raise RuntimeError(f"kv put {key} -> {r.status}")


def write_result(job_id, payload):
    payload.setdefault("v", 1)
    payload["jobId"] = job_id
    payload.setdefault("finishedAt", now_iso())
    kv_put(f"job:{job_id}:result", json.dumps(payload).encode())


def _await(client, value):
    """Telethon sometimes returns a plain value where a coroutine is expected."""
    if inspect.isawaitable(value):
        return client.loop.run_until_complete(value)
    return value


def connect():
    client = TelegramClient(StringSession(SESSION), API_ID, API_HASH)
    _await(client, client.connect())
    if not _await(client, client.is_user_authorized()):
        raise RuntimeError("session_not_authorized")
    return client


def do_upload(client, job):
    blob = kv_get(f"blob:{job['jobId']}")
    if len(blob) != int(job["bytes"]):
        raise RuntimeError(f"blob_size_mismatch:{len(blob)}!={job['bytes']}")
    digest = hashlib.sha256(blob).hexdigest()
    if digest != job["sha256"]:
        raise RuntimeError(f"sha256_mismatch:{digest[:12]}!={job['sha256'][:12]}")
    msg = _await(client, client.send_file(
        PEER,
        file=blob,
        caption=job["caption"],
        attributes=[types.DocumentAttributeFilename(file_name=job["fileName"])],
        force_document=True,
        part_size_kb=512,
    ))
    return {"ok": True, "kind": "upload", "messageId": msg.id,
            "fileIdOnTelegram": str(msg.document.id), "bytes": len(blob), "sha256": digest}


def do_restore(client, job):
    mid = int(job["messageId"])
    msg = _await(client, client.get_messages(PEER, ids=mid))
    if msg is None or msg.document is None:
        raise RuntimeError("message_not_found")
    blob = _await(client, client.download_media(msg, file=bytes))
    digest = hashlib.sha256(blob).hexdigest()
    # never leave a restore result without its blob
    kv_put(f"blob:{job['jobId']}", blob)
    return {"ok": True, "kind": "restore", "messageId": mid,
            "fileIdOnTelegram": str(msg.document.id), "bytes": len(blob), "sha256": digest}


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


def run(job_id):
    job = json.loads(kv_get(f"job:{job_id}"))
    kind = job.get("kind")
    if kind not in ("upload", "restore", "delete"):
        raise RuntimeError(f"bad_kind:{kind}")
    client = connect()
    try:
        if kind == "upload":
            result = do_upload(client, job)
        elif kind == "restore":
            result = do_restore(client, job)
        else:
            result = do_delete(client, job)
    finally:
        # cleanup must never turn a successful job into a failed one
        try:
            _await(client, client.disconnect())
        except Exception as exc:  # noqa: BLE001
            log("disconnect ignored: %s" % type(exc).__name__)
    return result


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
    except Exception as exc:  # noqa: BLE001 — every path must write a result
        detail = traceback.format_exc().strip().splitlines()[-1][:300]
        err = str(exc)
        code = err.split(":")[0][:40] or type(exc).__name__
        body = {"ok": False, "error": code, "detail": detail}
        if "flood" in err.lower() or "FloodWait" in detail:
            body["retryAfter"] = 60
        try:
            write_result(job_id, body)
        except Exception:
            log("could not write failure result for %s" % job_id)
        log("failed %s: %s" % (job_id, err[:200]))
        raise SystemExit(1)


if __name__ == "__main__":
    main()
