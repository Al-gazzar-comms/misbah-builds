# misbah-storage

The storage backend for «مصباح الجرافيك ديزاين»: every design made in the app is
saved to the server automatically, with no paid plan and no card.

**How it reaches 100 GB, 1 TB and beyond for free:** the bytes live in Telegram.
Telegram keeps an unlimited number of files, each up to 2 GB on a free account
(4 GB with Premium), and charges nothing for storage — "share an unlimited
number of photos, videos and files … of up to 2 GB each"
(<https://telegram.org/faq>). The relay in this repo is the only moving part: it
authenticates the caller with their existing Firebase account, splits the design
into parts, uploads each part as a document into one private channel, and records
what it stored in Firestore. Files are AES-256-GCM encrypted before they leave
the relay, so the channel holds ciphertext.

No server can hand out storage for free, but this one hands out Telegram's.

## Capacity, in designs

| Design size | 100 GB holds | 1 TB holds |
| --- | --- | --- |
| 5 MB | 20,480 | 204,800 |
| 15 MB | 6,826 | 68,266 |
| 30 MB | 3,413 | 34,133 |

Telegram's limit is not space, it is rate. The relay honours `FLOOD_WAIT_X`
exactly (retries after the number of seconds Telegram names) instead of hammering.

## What is where

| Piece | Service | Cost | Card |
| --- | --- | --- | --- |
| File bytes | Telegram (one private channel) | free, unlimited | no |
| Index: id, owner, size, sha256, date, parts | Firestore `storage*` collections | free tier | no |
| Identity | Firebase Auth (existing project `gazzar-design`) | free | no |
| Relay process | Render free web service | free, 750 h/month | no |

The relay sleeps after 15 idle minutes and wakes in about a minute
(<https://render.com/docs/free>). Its disk is ephemeral, which does not matter:
the Telegram session lives in an environment variable, and the index lives in
Firestore.

## HTTP contract

Auth on every call: `Authorization: Bearer <Firebase ID token>`. The app sends
its anonymous token; the admin panel sends the owner's email/password token.
There is no second login.

| Call | Body | Answers |
| --- | --- | --- |
| `POST /upload` | raw bytes, headers `X-File-Name`, optional `X-File-Id`, `X-File-Hash` (sha256 hex), `X-File-Mime` | `{fileId, size, sha256, url, parts}` |
| `POST /upload?part=N&of=M[&uploadId=…]` | raw bytes of one part | `{uploadId, fileId, part, of, receivedBytes}` |
| `POST /upload/complete` | `{uploadId, sha256?}` | `{fileId, size, sha256, url}` |
| `GET /file/:id` | — (Bearer, or `?t=` signed link) | the bytes |
| `DELETE /file/:id` | — | `{ok:true, deletedParts}` |
| `GET /usage` | — | `{usedBytes, designs, capBytes, unlimited, capacity:"unlimited", scope}` |
| `GET /files?limit=&cursor=` | — | `{items:[…], next}` |
| `POST /link` | `{fileId, ttlSeconds}` | `{url, expiresAt, size}` — a short-lived link that needs no header |
| `GET /healthz` | — | `{ok:true}` |

Errors are `{error, message}` with a matching status. Capacity exhaustion is
`507 {"error":"no_space"}` so the panel's queue picks the design up instead of
losing it. Telegram has no quota, so that only fires if `CAP_BYTES_PER_USER` is
set.

Sizes: one request may carry up to `MAX_REQUEST_BYTES` (default 64 MB); a whole
design may reach `MAX_DESIGN_BYTES` (default 2 GB); larger designs are sent as
parts. Each part becomes one Telegram message, so nothing is buffered whole.

### The panel's four functions

`uploadSource` → `POST /upload` (or the part calls for anything over 64 MB).
`downloadSource` → `GET /file/:id`, or `POST /link` then open the returned URL.
`removeSource` → `DELETE /file/:id`.
`usage` → `GET /usage`.

The panel encrypts client-side before upload, which is fine: the relay treats the
bytes as opaque and its own at-rest layer simply wraps them again. Two
consequences worth knowing: a design's `sha256` in the panel is the hash of the
ciphertext (so the relay's dedupe will not match the same design encrypted
twice), and downloads come back as the same ciphertext the panel sent, ready for
the panel's existing decrypt step.

## Run it

```bash
npm install
npm test                  # 14 tests, no network, no credentials
npm start                 # needs the env below
```

### One-time Telegram login

1. The owner opens <https://my.telegram.org> → **API development tools** → creates
   an app → gets `api_id` and `api_hash`. One `api_id` per phone number.
2. `TELEGRAM_API_ID=… TELEGRAM_API_HASH=… TELEGRAM_PHONE=+20… node tools/tg-login.js --create-channel`
3. Enter the code Telegram sends **inside the app** (not SMS), and the 2FA
   password if the account has one.
4. The script writes the session to `/tmp/tg-session.txt` (never printed) and
   prints `TELEGRAM_CHANNEL=-100…`. Copy both into the relay's env and delete the
   file.

### Environment

| Name | What |
| --- | --- |
| `STORAGE_SECRET` | ≥16 chars. Signs download links and derives the at-rest key. Rotating it makes stored files unreadable, so set it once and keep it. |
| `FIREBASE_PROJECT_ID` | `gazzar-design` |
| `FIREBASE_WEB_API_KEY` | the project's public Web API key, used to verify ID tokens |
| `FIREBASE_SERVICE_ACCOUNT` | service-account JSON for Firestore writes (server-side only) |
| `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION`, `TELEGRAM_CHANNEL` | from the login step |
| `OWNER_EMAILS` / `OWNER_UIDS` | who may read and delete any design. Everyone else only sees their own. |
| `PUBLIC_BASE_URL` | e.g. `https://misbah-storage.onrender.com`, used to build link URLs |
| `ALLOWED_ORIGINS` | `https://misbah-admin.surge.sh` |
| `MAX_REQUEST_BYTES`, `MAX_DESIGN_BYTES`, `CAP_BYTES_PER_USER`, `LINK_TTL_SECONDS` | optional overrides |

### Deploy on Render (free, no card)

`render.yaml` is ready: New → Blueprint → pick this repo → fill the `sync: false`
values. Then `RELAY_URL=https://… FIREBASE_ID_TOKEN=… node tools/relay-selftest.js`
proves upload, download, link, usage and delete against the live relay.

## Security model

- **Identity** is a Firebase ID token, verified against Identity Toolkit. No new
  accounts, no shared relay password.
- **Ownership**: a caller only reads or deletes designs whose `owner` is their
  uid. The owner's account is listed in `OWNER_EMAILS`/`OWNER_UIDS` and may read
  and delete anything, which is what the panel needs.
- **Download links** are HMAC-signed over `fileId.uid.expiry`, short-lived
  (10 minutes by default) and useless for any other file.
- **At rest**: every part is AES-256-GCM encrypted with a key derived from
  `STORAGE_SECRET`, with the part's own hash in the AAD, so a swapped or
  truncated part fails authentication on read instead of returning wrong bytes.
- **The session string is the account.** It never goes into the app, the panel or
  a log. If it leaks, whoever holds it controls that Telegram account.

## Risks, stated plainly

1. **Whose account.** On a personal Telegram account, the `api_hash` plus one
   login code is full control of that account — every chat. A dedicated account
   on a spare number is safer and costs nothing.
2. **Unofficial clients.** Telegram says accounts signing in through unofficial
   API clients are put under observation, and API abuse is a permanent ban
   (<https://core.telegram.org/api/obtaining_api_id>). Storing files is a
   documented, supported use, but the account is not disposable.
3. **Cold start.** The free relay wakes in about a minute. The app should treat
   the first upload after a quiet period as slow, not failed, and retry.
4. **One relay, one session.** If the relay is down, uploads queue. Nothing is
   lost: the app keeps the source locally and marks it for retry.

## Status

- 14 automated tests pass: chunking, encryption round-trip, dedupe, per-owner
  isolation, delete, cap → `no_space`, `FLOOD_WAIT` retry, hash mismatch cleanup,
  out-of-order parts, signed links (valid / tampered / expired), and the HTTP
  contract end to end including the chunked path.
- Verified against the installed `telegram` (GramJS) API: `sendFile`,
  `iterDownload`, `getMessages`, `deleteMessages`, `CustomFile`, `StringSession`.
- Not yet run against a live Telegram account: that needs the owner's `api_id`,
  `api_hash` and one login code.
