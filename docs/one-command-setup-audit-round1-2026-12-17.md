# Audit round 1: one setup line covers uploads, lights and mics (2026-12-17)

Run on Sonnet in a fresh chat (`--model sonnet`). Read only. Give one verdict: GO, GO WITH CAVEATS or NO-GO, with evidence (file:line, command output). Never fix, push or release.

## Why this change exists
At The Florence (florence-1), Robbie set the room up with the one setup line (`curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --code`). Afterwards:
1. **Nothing uploaded.** The setup code brings `S3_BUCKET`, `S3_REGION` and the keys but no `S3_ENDPOINT`. `server.js` `isStorageConfigured()` needs an endpoint, so the agent never uploaded (0 `recordings` rows ever).
2. **The lights never came on with an on-demand session.** The power strip address was typed as a bare IP. `power.js` `parseBaseUrl` silently dropped anything not starting `http://`, so the agent had no strip (diag: `configured: false`, auth configured). The prompt also sat behind a "type yes" gate.
3. **Mics:** `AUDIO_MICS` (2026.12.16-2) could only be set with `install.sh --set` afterwards.

Anna's ask: the one command should cover all of that.

## Branch
es-mini-agent `claude/es-one-command-setup-20261217`. Base: `claude/es-install-easier-20261214` (134b099, itself on top of PR #32 setup page), with `origin/main` (3cb2352) merged in. Diff to review: `git diff 134b099..HEAD` excluding the main merge, or `git diff origin/main...HEAD` for the whole branch (it also carries PR #32 and install-easier, which had their own audits).

## What changed (claims to check)
- `bootstrap.sh`
  - `boot_strip_url`: accepts `192.168.1.40`, `http://…`, a port; trims spaces; requires a dotted address; refuses `https://` and other schemes; prints `http://host[:port]`.
  - `boot_mic_list`: same rule as `audio-check.js` `parseMicList` (1-4 names, commas, ≤64 chars, no `; | " '` or control characters, empty parts and repeats dropped).
  - After the code is accepted: if `S3_BUCKET` came and no `S3_ENDPOINT`, writes `S3_ENDPOINT=https://s3.<S3_REGION or us-east-1>.amazonaws.com`. Stops (code used up) if the region is not an AWS region shape. Warns "uploads: missing" when no bucket came.
  - Power strip: no "type yes" gate. Asks for the address directly (Return = skip), re-asks up to 3 times on a bad one, then the user and the hidden password.
  - Mics: asks once (Return = the default four), re-asks up to 3 times.
  - Report: three new lines, `uploads:`, `lights:` and `mics:`, read back from the installed plist (never a password or key), each with a state (on / missing / not usable / not checked).
- `power.js`: bare address gets `http://`; `readPowerConfig` adds `address: set|missing|not_usable` and WARNs when set but unusable; `describePower` reports `address` (an additive diag field).
- `storage-upload.js` `defaultAwsEndpoint`; `server.js` uses it when neither `S3_ENDPOINT` nor `R2_ENDPOINT` is set, and logs it. Never for R2, never without `S3_BUCKET`.
- `docs/setup/index.html`: 9 steps. New "One track per mic" OBS step. "Get these ready" has the strip and the mics. The questions list has the strip (numbers are enough) and the mics. "Check it worked" names the three report lines and what to do on missing / not usable.
- `README.md`: `S3_ENDPOINT` row, `POWER_STRIP_URL` row.
- Tests: bootstrap (updated + 4 new), power (1 new), agent-power (1 new), storage-upload (1 new), setup-page (step count + a page/starter sync test).

## Check especially
1. No secret reaches stdout, a command line or the report. The strip password and S3 keys stay hidden (`noSecrets`, `allPs` in the bootstrap tests). The report reads only `S3_ENDPOINT/R2_ENDPOINT/S3_BUCKET/R2_BUCKET/S3_REGION/POWER_STRIP_URL/POWER_STRIP_USER (presence)/AUDIO_MICS`.
2. `defaultAwsEndpoint` can never point an R2 Mini (bench-1?) at AWS. Read bench-1's live settings shape from docs only (no production reads without Anna).
3. A region value from the cloud cannot inject into the endpoint (regex in both places).
4. `server.js` `resolveRegion` with the derived endpoint and an explicit `S3_REGION`.
5. State walks for the starter: no strip, strip with https three times, strip ok + no user, mics wrong then right, mics wrong three times, dry run, rollback, update with no plist values, update with a bare-IP strip (The Florence today).
6. The release path: these files reach a Mini only through a new release (`build-mini-package`, GitHub release, `fleet_releases` row, install pin). Nothing here changes a live Mini by itself. `server.js`, `power.js` and `storage-upload.js` are in `modules.txt`; `bootstrap.sh` is not.
7. Page step order equals the order the starter asks in: code, folder, OBS password, camera login, strip, strip user, strip password, mics, then install.sh's `yes`.

## Known limits (not in this change)
- The cloud lights list: Trigger `ES_ROOM_POWER_BUILDINGS` still needs each room added by hand (SOP step 5.9, Anna). PROPOSAL: es-room-power reads rooms from `fleet_buildings`.
- The heartbeat `power` block stays `null` when the strip is not configured; only the diag carries `address`.
- es-os-app `/api/mini-enroll` still sends no `S3_ENDPOINT`; the Mini side fills it.

## Tests the builder ran
See the session log `ab-wiki/Clients/ES/Session Logs/2026-12-17-one-command-setup.md`.
