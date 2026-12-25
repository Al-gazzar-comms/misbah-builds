# Deploying from misbah-builds

This folder belongs at `storage-relay/` in `Al-gazzar-comms/misbah-builds`.

Put it on a branch called **`storage`**, not `main`. The repository's
`.github/workflows/android.yml` runs a full Android APK build on every push to
`main`, so a relay commit on `main` would rebuild the app for nothing. That
workflow only listens to `main`, so a `storage` branch stays quiet.

Render service settings (a manual service, not a blueprint, because blueprints
are only read from the repository root):

| Field | Value |
| --- | --- |
| Repository | `Al-gazzar-comms/misbah-builds` |
| Branch | `storage` |
| Root Directory | `storage-relay` |
| Runtime | Node |
| Build Command | `npm install --omit=dev` |
| Start Command | `node src/server.js` |
| Plan | Free |
| Health Check Path | `/healthz` |

Then fill the environment variables listed in `README.md`. `render.yaml` here
documents the same settings; it is not read automatically from a subdirectory.
