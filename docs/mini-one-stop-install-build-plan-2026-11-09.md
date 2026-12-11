# ES Mac mini: one-stop install, one line to paste (build plan, 2026-11-09)

This is the context and plan for the session that turns the Mini install into **one line you paste into Terminal**, the way Claude Code or Homebrew install. Read it top to bottom before touching anything. The jump-start prompt is at the end.

## Build status (2026-11-09, build session; local only, nothing live touched)

- **A0–A10 built.** Commits: es-mini-agent `09df80f..HEAD`, es-os-app `fde3769..HEAD` (branch `claude/es-mini-enroll-20261109`, worktree `/Users/annabui/build/es-mini-enroll-20261109-app`), ab-wiki `523e8eb8..HEAD` (branch `claude/es-install-url-20261109`, worktree `/Users/annabui/build/es-install-url-20261109-wiki`). Round-1 audit prompt: [mini-one-stop-install-audit-round1-2026-11-09.md](mini-one-stop-install-audit-round1-2026-11-09.md). Runbook: [RUNBOOK-one-stop-install.md](RUNBOOK-one-stop-install.md).
- **A0 drift and corrections (verified read-only 2026-11-09):**
  - Live-state rows held: origin/main `09df80f`, PUBLIC, release `v2026.11.05-1` → `20230f2`, `fleet_releases` 1 row `is_latest`, bench-1 heartbeat fresh (agent `2026.11.05-1`), PR #28 open, es-os-app main `fde3769`, ab-wiki main `523e8eb8`. `releases/latest/download/install.sh` → 302 to the `v2026.11.05-1` asset.
  - `0127` is free. `0126_ops_identity.sql` is on **local** branch `claude/es-ops-phase1-dedupe-20261109` only (not on origin, as the plan said).
  - Worker secret names also include `R2_*`, `ADMIN_PASSWORD`, `SESSION_SECRET` etc.; no `MINI_S3_*` (B3 holds).
  - **`RECORD_TARGET_BUILDING_ID` is not read in `api/record.js`.** It is read in `lib/authz.js:111` (bearer/member command target), `api/membership.js:186`, `:330`, `api/reserve.js:160`, `:252`, `api/unreserve.js:99`. The Mini's own poll/heartbeat uses `req.query.building_id` (`api/record.js:984`). Documented as known limit 7 in INSTALL.md.
  - **pgcrypto is in schema `extensions`** on the live project, so 0127 calls `extensions.digest` / `extensions.gen_random_bytes` (the plan's `digest(...)` would fail under the pinned search_path).
  - **No camera-host env:** the Mini reads cameras from the cloud poll, so the endpoint sends no camera keys.
  - **The relay installer exists only on PR #28's branch.** This branch merges `b2be8ff` (`3643140`), so the Mini PR is stacked on #28.
  - es-site-edge had **no wrangler config** in the repo (live `72dd9eb8`: compat 2026-10-01, `MODE`, `NETLIFY_HOST`), and its tests **could not load in-tree** (root `package.json` type commonjs). Both fixed on the wiki branch.
  - Offline baselines: Mini at `3643140` (main + #28) **300 tests / 297 pass / 2 fail (RTSP timing) / 1 skip**. es-os-app `fde3769`: `npm test` 1387 / 1385 / 1 fail (needs `node_modules/@capacitor/ios`, absent in a fresh worktree) / 1 skip; `test:worker` 42/42. es-site-edge: 20/20 out of tree, 0 loadable in-tree. The plan's `node --test test/` form fails on Node 24 (use `test/*.test.mjs`).
- **Changes from this plan:**
  - `peek_mini_enroll_code` added: a 503 for a room missing its webhook URL needs the building before redeeming.
  - Exit code 3 = agent done, relay failed.
  - `OBS_RECORD_DIR` is asked (default `~/es-mini-recordings`).
  - A client-side allow-list of the 8 cloud setting names.
  - `build-mini-package.sh` takes an optional tools commit.
  - B4 "new tag" needs an `AGENT_VERSION` bump commit, so the runbook recommends "add".
  - Release assets go up before the edge redirect.
  - Setup codes are said by phone or in person, never Slack (until used they unlock the shared key).

## Goal

**Build, locally, a one-line installer for the studio Mac mini: a short public URL that serves a starter script, one-time setup codes so a brand-new Mini gets its settings without anyone typing a secret, and the preview relay bundled into the same run. Then hand Anna a round-1 audit prompt.**

The two lines this build must make real:

```bash
# brand-new Mini (Anna or a signed-in installer creates the code for that room)
curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --code K7QP-4M2X

# update an existing Mini
curl -fsSL https://evrybdystudios.com/install/mini | bash
```

By the end of the session:

1. **es-mini-agent** branch `claude/es-mini-one-stop-install-20261109` (worktree `/Users/annabui/build/es-mini-one-stop-20261109-mini`, base `09df80f`) has local commits A1–A3, A6, A8 and A9. `node --test test/*.test.js` passes except the known flaky RTSP timing tests, which must pass when run alone (see Rules). The new installer tests run under `/bin/bash` 3.2.
2. **`bootstrap.sh`** exists. It is stamped with one release's values, verifies `install.sh` by SHA-256, redeems a setup code, runs `install.sh`, runs the relay installer when a certificate is waiting, and prints one combined report. It is proven by tests using a stubbed `curl` and a fake HOME, piped through `bash` exactly as `curl … | bash` would run it.
3. **es-os-app** branch `claude/es-mini-enroll-20261109` (new worktree off `origin/main` `fde3769`) has migration `0127_mini_enroll.sql` and `api/mini-enroll.js`, wired into `worker/src/worker.mjs` with a rate limiter. The migration is tested on a disposable local Postgres. The endpoint is tested with a stub Supabase. **Nothing is applied or deployed.**
4. **es-site-edge** (in ab-wiki, `Clients/ES/cloudflare/es-site-edge`) has the `/install/mini` redirect plus a test, on a new ab-wiki branch in its own worktree. Do not use `~/code/ab-wiki` directly (see Access). It is not deployed.
5. Docs are updated:
   - `docs/INSTALL.md` "One line";
   - `docs/NEW-PROPERTY.md`;
   - the wiki SOP step 5;
   - `docs/RUNBOOK-one-stop-install.md`, which lists every live step as one command;
   - a Robbie message draft.
6. Tool notes, memory and the Obsidian session log are updated, and the **round-1 audit prompt** is in the repo and shown to Anna in full.

**Nothing live changes in this session.** That means:

- no push, PR or GitHub release;
- no Worker deploy (es-os-app, es-site-edge) and no Worker secret;
- no migration applied and no `sb` write;
- no DNS change and no Netlify change;
- no Slack message;
- no SSH write to the Mini.

All of that waits until Anna returns a round-1 **GO** and says yes to **each** runbook step. Read-only access is allowed: `sb os "select …"` (shapes and counts, never secret values), `cf es wrangler secret list` (names only), `gh release view`, `dig` and `curl -I`.

## Decisions already made (do not reopen)

| Decision | Source |
| --- | --- |
| Install should feel like Claude Code or Homebrew: copy one terminal command, run it, and it installs everything | Anna, 2026-11-09 |
| The command is public. **Getting a setup code needs a signed-in account** ("people have to sign up"). The command alone can never set up a room | Anna, 2026-11-09 ("maybe here the web to hold it but people have to sign up?") |
| Where the page and URL live is to be talked through with Robbie. Build host-agnostic: any host only has to redirect to the release's `bootstrap.sh` | Anna, 2026-11-09 ("we can talk more with robbie") |
| Releases stay **pinned and hash-verified**. There is never a download from `main`, and the `update` op is never queued | installer v2 header `install.sh:43-44`; audit round 1 GO 2026-11-06 |
| Kept as they are: busy guard, backup, readback and automatic rollback in `install.sh`. The starter script wraps the installer and never replaces it | installer v2 build plan `docs/mini-one-command-install-build-plan-2026-11-06.md` |
| Run in Terminal on the Mini itself, not over SSH (TCC blocks `~/Documents` reads over SSH) | `LEARNINGS/tools/macos-launchd.md` (2026-11-06) |
| No secret in Slack, argv, shell history, the wiki or a repo. Secrets reach the Mini over HTTPS from the setup code, or are typed with hidden input | SOP "Secrets rule"; `ab-wiki` AGENTS.md (2026-11-09) |
| The relay's TLS certificate is issued on Anna's Mac (lego) and copied to `~/es-preview-certs-inbox`. The DNS token is never on the Mini | local-preview plan 2026-11-07 (B1) |
| `pmset`, FileVault and the login policy are **advised, never set** by an installer | `macos-launchd.md` 2026-11-06; SOP step 1 |

**Plan default (Anna may overturn in B1):** the URL lives at `https://evrybdystudios.com/install/mini` on es-site-edge, which Anna already controls. That needs no DNS change. `studio.evrybdystudios.com` is a DNS-only CNAME to Netlify (Robbie's site), so a `/install` there would be one Netlify redirect line that **Robbie** adds. It's an open question for him, not something this build does.

**Plan default (B2):** for this build, **Anna mints the setup codes** with one `sb os` command. An "Add a room → get the install line" button for signed-in owner and operator users belongs in the ES Ops dashboard (es-crm), and it waits for Phase 1 and the sign-in decision (B4 there). See Out of scope.

## Live state, verified read-only on 2026-11-09

| Item | Value |
| --- | --- |
| es-mini-agent `origin/main` | `09df80f` (merge of #29; contains `9e2bbf4` Build 46, `20230f2` agent 2026.11.05-1, `6feb8bd` installer v2) |
| Repo visibility | **PUBLIC** (release assets need no login) |
| Latest GitHub release | `v2026.11.05-1`, tag → `20230f2`, published 2026-11-06 09:14 UTC |
| `studios.fleet_releases` | columns `version, commit, tar_sha256, installer_sha256, released_at, is_latest`; 1 row: `2026.11.05-1` / `20230f2` / tar `a62d02a7…` / installer `8caa2507…`; RLS on, service role only (0125 `:124-135`, `:216-221`) |
| `studios.fleet_buildings` | 1 row (bench-1), heartbeat fresh |
| Open PR | #28 local-preview relay installer (base now `main`, 6 commits ahead), waiting on Robbie's report |
| es-os-app `origin/main` | `fde3769`. Migrations on main end at `0125_fleet_ops.sql`; `0126_ops_identity.sql` is on the unmerged dedupe branch → **this build uses `0127`** (re-check in A0) |
| es-os-app Worker secrets (names) | has `RECORD_CONTROL_KEY`, `ES_SUPABASE_URL/KEY`, `RECORD_TARGET_BUILDING_ID`, `S3_PREVIEW_*`. **No Mini upload S3 keys** → B3 |
| es-os-app Worker host | `api.evrybdystudios.com` (`LEARNINGS/tools/cloudflare.md`); handlers are imported in `worker/src/worker.mjs:1-17`, rate-limiter map `:166` |
| es-site-edge | source `ab-wiki/Clients/ES/cloudflare/es-site-edge/src/index.js` (122 lines), tests `test/index.test.mjs`; apex answers `x-es-edge` (live) |
| `studio.evrybdystudios.com` | CNAME `stunning-fenglisu-41ce91.netlify.app`, `server: Netlify`, public marketing site "The Studio by EVRYBDY" (no sign-in) |
| ab-wiki `origin/main` | `523e8eb8`; the pre-commit and pre-push secret guard is installed in the shared `.git/hooks` |
| Offline checks (es-mini-agent @ `09df80f`) | `node --test test/*.test.js` → **285 tests, 281 pass, 3 fail, 1 skipped**. The 3 failures are RTSP timing tests in `test/rtsp-capture.test.js`, which passes **23/23 alone** (known flaky under load) |

## How it works today, and what changes

| Step | Today (installer v2) | After this build |
| --- | --- | --- |
| Get the command | Anna fills 3 values plus the installer hash into a long line (`docs/INSTALL.md` "For Anna") | One fixed line. The release values are stamped into `bootstrap.sh` when it's packaged |
| Fresh-Mini settings | `nano ~/es-mini.env`, about 10 secrets typed by hand, `chmod 600` (SOP step 5.6) | `--code XXXX-XXXX`. The Mini trades it once for its settings over HTTPS. Room-local passwords are typed with hidden input |
| Verify | `shasum -c` on `install.sh`; `install.sh` checks the tar and every file (`install.sh:7-9`, `:570`) | Same checks. `bootstrap.sh` does the `install.sh` check itself with its stamped hash |
| Confirm | `install.sh` asks on `/dev/tty` (`install.sh:410-412`), so it **already works under `curl … \| bash`** | Unchanged |
| Preview relay | separate: git checkout plus `scripts/install-preview-relay.sh` (PR #28) | Bundled. It runs when `~/es-preview-certs-inbox` has the room's certificate, and otherwise prints "skipped" |
| Report | `===== ES MINI INSTALL REPORT =====` | The same block, then a relay block, then one summary line |

The chain for a fresh Mini:

1. Anna runs `select studios.mint_mini_enroll_code('<building_id>', 'anna')`. It returns the plain code **once**; only its SHA-256 is stored.
2. The installer pastes the line.
3. `curl` follows the es-site-edge 302 to `github.com/annabuies/es-mini-agent/releases/latest/download/bootstrap.sh`.
4. `bash` runs it, and `bootstrap.sh` does the following:
   1. Preflight: arm64, macOS, not root, `/dev/tty` readable.
   2. Download `install.sh` from `releases/download/v<V>/` and check it against the stamped `INSTALLER_SHA256`.
   3. `POST https://api.evrybdystudios.com/api/mini-enroll {code}`. Send the code in the body, never in the URL.
   4. Write the answer to a `mktemp` file with mode 600.
   5. Prompt for room-local secrets with hidden input.
   6. Run `ES_MINI_VERSION/COMMIT/TAR_SHA256 + ES_MINI_CONFIG=<tmp> /bin/bash install.sh --obs-launcher`.
   7. Delete the temp file on every exit path (trap).
   8. Run the relay installer if a certificate is waiting.
   9. Print the report.
5. The endpoint `api/mini-enroll.js` hashes the code and calls `studios.redeem_mini_enroll_code(hash)`. That call is atomic: unused, unexpired → mark used, return `building_id`; anything else → null. The endpoint then builds the settings:
   - `BUILDING_ID`;
   - `RECORD_CONTROL_KEY` (Worker env; one shared key, SOP "Known limit 1");
   - `OBS_SOURCES` and camera hosts from `fleet_buildings`;
   - `UPLOAD_CONFIRMED_WEBHOOK_URL` from `fleet_buildings.upload_webhook_url`;
   - S3 upload settings from the new Worker secrets (B3).

   If anything required is missing, it returns 503 `not_configured` **and does not burn the code**. It never answers with partial settings.

**Known limits (document, don't fix):**

1. **One shared `RECORD_CONTROL_KEY` for every Mini.** A code hands that key to the room. A per-room key is a separate Worker change (SOP open question 7).
2. **`RECORD_TARGET_BUILDING_ID` is a single value** in the Worker env. A0 reads what it gates in `api/record.js` and documents whether a second room needs a change. This build doesn't change it.
3. **GitHub `releases/latest` and `fleet_releases.is_latest` are set by hand, separately.** The runbook publishes both in one step. `bootstrap.sh` prints its own version so a mismatch is visible in the report.
4. **The starter script itself has no hash check.** Trust comes from HTTPS to our domain and to github.com, the same as Claude Code and Homebrew. Everything it downloads is checked.

## Tool notes checked

| Tool | Notes file (Last checked) | Applies to this build | How the plan handles it |
|---|---|---|---|
| macOS launchd / TCC / Homebrew | `LEARNINGS/tools/macos-launchd.md` (2026-11-06) | bash 3.2 only; no launchd scripts in `~/Documents`; `pmset` needs sudo (advise only); `defaults` ignores `$HOME` in tests; bearer token via `printf … \| curl -H @-`; `pipefail` + `grep -q` SIGPIPE | Bootstrap tests run under `/bin/bash`. Send the code and any token through stdin or a header file, never argv. Use `grep >/dev/null`, never `grep -q`, in pipes. No `defaults write` in any test |
| Cloudflare | `LEARNINGS/tools/cloudflare.md` (2026-10-19) | es-os-app top-level and `--env custom_domain` are ONE script (shared secrets); never use `*.evrybdystudios.com/*` routes (hijacked `api.` on 10-16); `cf`/`sb` caches can't refresh | The runbook deploys once with `--config worker/wrangler.jsonc`. The edge change is a path inside the existing Worker, so there's no new route. On a token-cache miss, stop and ask Anna |
| Supabase | `LEARNINGS/tools/supabase.md` (2026-11-06) | service-role-only tables (RLS on, no policies, revoke); `verify_jwt` reset on deploy is for edge functions (none here) | 0127 follows 0125's pattern (`:216-221`). Functions are `security definer`, `set search_path = studios, pg_temp`, and revoke execute from public, anon and authenticated |
| GitHub releases | none (no tool file) | `releases/latest/download/<asset>` redirects to the newest non-prerelease | A0 confirms with `curl -sI`. A10 creates `LEARNINGS/tools/github-releases.md` from `_template.md` |
| MediaMTX | `LEARNINGS/tools/mediamtx.md` on wiki branch `claude/es-local-preview-20261107-wiki` (not on main) | v1.21.3 darwin_arm64 sha `bc1a0762…`; the CORS and forward PATCH were proven 11-08 | The relay stays pinned exactly as in PR #28. Only how it's invoked changes |

Client stack: `~/code/ab-wiki/Clients/ES/stack.md`. Its "Watch first" item 6 (header-only recordings, missing `modules.txt` → crash loop) is already guarded by installer v2's file check. New gotchas go into the tool file before the session ends.

## Out of scope (document, don't build)

- **"Add a room" in the ES Ops dashboard** (es-crm, owner and operator roles). It waits for Phase 1 slice 1 (currently under audit on `claude/es-ops-phase1-build-20261109`; **do not touch that branch**) and the sign-in decision (es-crm B4). This build must keep it easy to add later: the mint function takes `p_actor`, so a dashboard can call it as the signed-in email.
- **Sign-up accounts on studio.evrybdystudios.com.** That's Robbie's Netlify marketing site with no backend. If a public "Install" page is wanted there, it shows the command only; codes still come from a signed-in place.
- **Relay certificate automation.** It stays Anna's lego step per room. Bootstrap only detects the inbox.
- **OBS scene templates per room type** (Creator / Conversation). Needs Robbie's standard scenes first (open question).
- **FileVault, `pmset`, login policy.** Advise only, as today.
- **The `update` op and self-update.** Never queued; bootstrap never calls them.
- **Per-room `RECORD_CONTROL_KEY`** (known limit 1).

## Work package A: Claude builds, local only

Commit each item separately. Never push. After every code change, run the offline checks of that repo.

### A0. Re-verify before building
- Re-read every row of "Live state" and record any drift in the plan's Build status (add the section).
- `curl -sI https://github.com/annabuies/es-mini-agent/releases/latest/download/install.sh`: expect 302 to the `v2026.11.05-1` asset.
- Check that `0127` is still free on `origin/main` **and** on `origin/claude/es-ops-phase1-dedupe-20261109`.
- Read `api/record.js` for `RECORD_TARGET_BUILDING_ID` and write down what it gates (known limit 2).
- Why: the plan was written while two other ES builds were moving.

### A1. `bootstrap.sh` (es-mini-agent root)
- bash 3.2, `set -euo pipefail`, `LC_ALL=C` (same reason as `install-preview-relay.sh:31-32`).
- Stamped block at the top: `ES_BOOT_VERSION`, `ES_BOOT_COMMIT`, `ES_BOOT_TAR_SHA256`, `ES_BOOT_INSTALLER_SHA256`. Unstamped placeholders make it refuse to run.
- Flags:
  - `--code XXXX-XXXX` (also read from `/dev/tty` if `--code` is given with no value);
  - `--dry-run` (passes `--dry-run` to `install.sh`, redeems nothing);
  - `--no-relay`;
  - `--rollback` (passes through);
  - `--help`.
- Order:
  1. Preflight.
  2. Download `install.sh` to a temp dir and verify its hash.
  3. Redeem the code (if given).
  4. Room-local prompts (A6).
  5. `install.sh`, with `--obs-launcher` when no `~/Library/LaunchAgents/com.es.mini-agent.plist` exists.
  6. Relay (A3).
  7. Summary.
- Never print a setting value, only key names, as `install.sh` does. The temp settings file is mode 600 and removed by `trap … EXIT`.
- Exit codes: 0 = success; 1 = stopped, nothing changed; 2 = install failed and rolled back (mirror `install.sh` wording).
- Tests (`test/bootstrap.test.js`):
  - shim `curl` and fake HOME;
  - run as `cat bootstrap.sh | /bin/bash -s -- …` to prove the pipe path, with `/dev/tty` replaced via an env hook used only by tests;
  - a wrong installer hash stops the run;
  - an unstamped script refuses;
  - the settings file is gone after both success and failure;
  - no secret appears in stdout, stderr or argv (`ps` snapshot through the shim).

### A2. Packaging stamps and ships the starter
- `scripts/build-mini-package.sh` writes a stamped `bootstrap.sh` next to the tar.
- `RELEASE.txt` gains `installer_sha256=` and `bootstrap_sha256=`.
- The same package must still reproduce tar `a62d02a7…c802` for `20230f2 2026.11.05-1`, so the stamping must not enter the tar.
- Tests: the stamped values equal `RELEASE.txt`, and the rebuilt tar hash is unchanged.
- `bootstrap.sh` must **not** be added to `modules.txt` (`CLAUDE.md`: a non-`.js` entry makes the live self-update reject the whole update). Add a test for that.

### A3. Relay as a bundled component
- `scripts/install-preview-relay.sh` must run from the release, not only from a git clone. It should take `relay/mediamtx.yml` and the plist from a folder given by `ES_RELAY_SRC`, and ship as release assets (or a small `relay-<V>.tar` plus a hash stamped into bootstrap).
- Bootstrap runs it only when `~/es-preview-certs-inbox` holds the cert and key files the relay installer expects. Otherwise it prints `preview relay: skipped (no certificate yet)` and still succeeds.
- Tests: certificate present → relay invoked with the right env; absent → skipped; relay failure → bootstrap reports it but does **not** roll back the agent.
- Why: Robbie's relay line needs a git checkout today.

### A4. Setup codes in the database (es-os-app `supabase/migrations/0127_mini_enroll.sql`, not applied)
- Table `studios.mini_enroll_codes`:
  - `id`;
  - `code_hash text unique not null`;
  - `building_id text not null` (FK `fleet_buildings`);
  - `created_by text`, `created_at`;
  - `expires_at` (default now + 24 h);
  - `used_at`.

  RLS on, no policies, revoke all from anon and authenticated.
- `studios.mint_mini_enroll_code(p_building_id text, p_actor text, p_ttl interval default '24 hours') returns text`:
  - alphabet without 0/O/1/I/L, format `XXXX-XXXX`;
  - stores `encode(digest(upper(code),'sha256'),'hex')`;
  - refuses an unknown `building_id`;
  - one unused, unexpired code per building (minting a new one expires the old).
- `studios.redeem_mini_enroll_code(p_code_hash text) returns text`: a single `update … where used_at is null and expires_at > now() returning building_id`.
- Every function is `security definer`, uses `set search_path = studios, pg_temp`, and revokes execute from public, anon and authenticated. Include a Rollback block.
- Tests on a disposable local Postgres:
  - mint → redeem once ok, twice null;
  - expired → null;
  - unknown building refused;
  - two parallel redeems (two sessions) → exactly one wins;
  - plain codes are never stored (scan the table).

### A5. `POST /api/mini-enroll` (es-os-app `api/mini-enroll.js`, wired in `worker/src/worker.mjs`)
- New rate limiter `ENROLL_RATE_LIMITER` in `worker/wrangler.jsonc`, in both the top-level and `custom_domain` blocks, same shape as `RECORD_RATE_LIMITER`. Use a new `namespace_id`, and record it in the runbook.
- Body `{ code }` only. Normalize to upper case without spaces.
- Status codes:
  - bad, used or expired → **404** `{error:"invalid_code"}`, the same body for all three;
  - over the limit → 429;
  - a required setting missing → **503** `not_configured`, checked **before** redeeming so the code isn't burned.
- On success, return `{ building_id, settings: {KEY: value…} }`, keys only from an allow-list constant, with `Cache-Control: no-store`.
- Never log the code or a value.
- Tests with a stub Supabase:
  - each status;
  - the allow-list (an extra column in `fleet_buildings` never leaks);
  - a 503 doesn't burn the code;
  - no `console.*` call contains the code.

### A6. Room-local secrets on the Mini
- Bootstrap asks for the values that only exist in the room: `OBS_WS_PASSWORD`, `PTZ_HTTP_USER`/`PTZ_HTTP_PASS`, and the optional power strip trio (only if Form 4 passed; default skip).
- Read from `/dev/tty` with `stty -echo` and restore on every exit path.
- An update run (an existing plist) skips the prompts, because `install.sh` keeps every existing key (`install.sh:10-11`).
- Tests: hidden input never echoes; an update path asks nothing; an empty answer for an optional value omits the key.

### A7. Short URL on es-site-edge (ab-wiki, new branch `claude/es-install-url-20261109` in its own worktree)
- In `src/index.js`: an exact match on `/install/mini` (GET and HEAD) returns 302 to `https://github.com/annabuies/es-mini-agent/releases/latest/download/bootstrap.sh` with `x-es-edge: install` and `cache-control: no-store`.
- Leave every other path untouched. `MODE=origin` must still send everything to the origin (`:86`), so decide and document whether `/install/mini` survives the kill switch (recommended: yes, it doesn't depend on SiteGround).
- Tests in `test/index.test.mjs`:
  - redirect target and headers;
  - `/install/mini/` and `/install/minix` do not match;
  - other paths behave as before.

### A8. Docs
- `docs/INSTALL.md`: a new top section "One line", with update and fresh variants. Keep the long line as the fallback for a Mini without our domain.
- `docs/NEW-PROPERTY.md` and wiki `Clients/ES/SOP-NEW-PROPERTY-ONBOARDING-2026-11-06.md` step 5: replace 5.6–5.8 with the code flow; keep 5.1–5.5.
- `docs/RUNBOOK-one-stop-install.md`: the live steps in order, one command each, with a readback and a rollback:
  1. apply 0127;
  2. set the Worker secrets (B3);
  3. deploy es-os-app;
  4. deploy es-site-edge;
  5. package and publish release `v<next>` with `bootstrap.sh` + relay assets **and** set `fleet_releases.is_latest`;
  6. mint a code for bench-1 (**withdrawn 2026-12-07: never do this**, it would lock the live Mini out; see RUNBOOK-one-stop-install.md);
  7. Robbie runs the update line (no code) as the field test;
  8. the first fresh-Mini install uses a code.
- `docs/ROBBIE-MESSAGES-2026-11-09.md`: a draft for the new flow. Short lines, no em dashes, never sent by Claude.

### A9. Tool notes, memory, session log
- `LEARNINGS/tools/github-releases.md` (new, from `_template.md`) and any new macOS or Cloudflare gotcha.
- Project memory `es-mini-one-command-install-2026-11-06.md` gets a dated line, and the `MEMORY.md` hook is updated.
- Obsidian `~/Documents/Obsidian/AB Playground/Session Logs/2026-11-<dd>-es-mini-one-stop-install-build.md`.

### A10. Round-1 audit prompt (the session's deliverable)
- Write `docs/mini-one-stop-install-audit-round1-<date>.md` in the format of `docs/mini-one-command-install-audit-round1-2026-11-06.md`.
- Scope: es-mini-agent `09df80f..HEAD`, es-os-app `fde3769..HEAD`, ab-wiki es-site-edge `523e8eb8..HEAD`.
- Checks:
  - the pipe path really reads `/dev/tty`;
  - the hash refusal;
  - the code can't leak (argv, logs, URL, report);
  - single use under a race;
  - 503 doesn't burn the code;
  - the allow-list;
  - the temp file is removed on every path;
  - relay failure doesn't roll back the agent;
  - the tar is reproducible;
  - the redirect is exact-match;
  - nothing live touched (`gh release list`, `cf es wrangler deployments list --name es-os-app`, a `pg_class` check that `mini_enroll_codes` doesn't exist live).
- The auditor works read-only and gives one verdict. **Show the full prompt inline to Anna.**

## Work package B: needs Anna (ask early, don't let it block A)

1. **B1 URL host.** Keep the default `https://evrybdystudios.com/install/mini` (your Worker, no DNS change)? A `studio.evrybdystudios.com/install` alias is one line on Robbie's Netlify site, so it goes to Robbie.
2. **B2 Who makes codes for now.** Default: you, with one `sb os` command from the runbook. The dashboard button comes later, after es-ops Phase 1 sign-in.
3. **B3 Mini upload storage keys.** Do all Minis use one shared S3 upload key (which 1Password item)? After the GO, the runbook sets `MINI_S3_ACCESS_KEY_ID`, `MINI_S3_SECRET_ACCESS_KEY`, `MINI_S3_BUCKET` and `MINI_S3_REGION` on es-os-app, one `cf es wrangler secret put … --config worker/wrangler.jsonc` per name. If each Mini has its own key, say so: then a code stores an encrypted per-room key instead, and the plan changes.
4. **B4 Release number.** The next release with `bootstrap.sh` is `2026.11.<dd>-1` from `main` after this merges. It needs a new `AGENT_VERSION` only if agent code changes (it shouldn't). Confirm that packaging the same agent under a new release tag is fine, or keep `2026.11.05-1` and add the assets to it.

## Access

- **Works:**
  - `sb os "select …"` (read-only);
  - `cf es wrangler secret list --name es-os-app` (names);
  - `gh release view -R annabuies/es-mini-agent`;
  - `dig`, `curl -sI`;
  - `node --test`;
  - a local Postgres via `docker run --rm -d -p 55432:5432 -e POSTGRES_PASSWORD=x postgres:17` (or whatever the 0126 build used; read its OPS-IDENTITY.md test section).
- **Do not use the `~/code/ab-wiki` working tree.** It holds about 490 uncommitted changes from other sessions. Make an ab-wiki worktree from `origin/main` (`git -C ~/code/ab-wiki worktree add -b claude/es-install-url-20261109 ~/build/es-install-url-20261109-wiki origin/main`). The secret-guard hooks apply there automatically.
- **Blocked or forbidden:**
  - any `sb` write;
  - Worker deploys and secrets;
  - DNS and Cloudflare route changes (the classifier blocked these on 10-16 and 11-08);
  - GitHub release creation, pushes and PRs;
  - SSH writes to bench-1;
  - Slack posts;
  - the es-ops Phase 1 branches (another session's audit is in flight).

## Rules

- Verify every claim against code and live data before relying on it.
- Any bug fix needs a fail-before test.
- Offline checks:
  ```
  cd /Users/annabui/build/es-mini-one-stop-20261109-mini && node --test test/*.test.js     # baseline 285/281/3/1
  node --test test/rtsp-capture.test.js                                                     # must be 23/23 alone
  cd <es-os-app worktree> && npm test                                                       # record the baseline in A0
  cd <ab-wiki worktree>/Clients/ES/cloudflare/es-site-edge && node --test test/              # record the baseline in A0
  ```
- Repo rules (`es-mini-agent/CLAUDE.md`): after the GO, changes land as a pushed branch + PR. The automatic `review` check must pass with no Must Fix, and **Anna merges**. The runbook's first step is opening the PRs, not merging them.
- bash 3.2 for every script that runs on the Mini. Test under `/bin/bash`, never Homebrew bash.
- Never `defaults write` in a test (it hits Anna's real prefs).
- No secrets in tests: synthetic values only (`TEST-KEY-…`). The ab-wiki pre-commit hook will block real-looking keys. Don't use `--no-verify`.
- Anna's style: plain words, short lines, one command per step. Robbie messages are drafts and never sent. No em dashes in anything Robbie reads.

## Open questions for Robbie (go in the message pack, don't block the build)

1. Should studio.evrybdystudios.com get an "Install" page (your Netlify), or is a link from us enough?
2. Who runs installs: only you, or also the property's IT or other installers? That decides who needs a sign-in to make codes.
3. For upcoming installs: does the property buy the Minis, or do you set them up on your bench and ship them?
4. Is there a standard OBS scene set per room type (Creator, Conversation)? If so, we can install it automatically later.
5. Which camera models and admin users will the new rooms use?
6. Does the property's IT allow the Mini to reach github.com and api.evrybdystudios.com?

## Session return format

1. **Goal status:** each A item marked done or not done, with evidence (hash, test count, command output).
2. **Branch tips and commits:** es-mini-agent since `09df80f`, es-os-app since `fde3769`, ab-wiki since `523e8eb8`.
3. **What Anna needs to do:** B items still open, and the runbook steps as one command each (not to be run before the GO).
4. **The audit prompt, in full.**
5. **Anything that changes the plan** (A0 drift, a B answer that changes the design).

---

## Jump-start prompt (paste into the next session)

```
ES Mac mini one-stop install: one line to paste into Terminal (curl … | bash), setup codes for new rooms, preview relay bundled. This session is for building.

Read /Users/annabui/build/es-mini-one-stop-20261109-mini/docs/mini-one-stop-install-build-plan-2026-11-09.md top to bottom, then docs/INSTALL.md, docs/mini-one-command-install-build-plan-2026-11-06.md, ~/code/ab-wiki/LEARNINGS/tools/macos-launchd.md (git show origin/main:… if the working tree is behind), cloudflare.md and supabase.md, and the plan's "How it works" and "Out of scope" sections.

Goal: finish work package A (A0–A10) in this session. When you're done, bootstrap.sh, the packaging stamps and the bundled relay are built and tested on es-mini-agent branch claude/es-mini-one-stop-install-20261109; migration 0127 and POST /api/mini-enroll are built and tested on a new es-os-app branch (not applied, not deployed); the /install/mini redirect is built and tested on a new ab-wiki branch in its own worktree; INSTALL/NEW-PROPERTY/SOP/RUNBOOK and a Robbie draft are written; and the round-1 audit prompt is in the repo and shown to me in full.

Ground rules:
- Local commits only. No push, PR, release, deploy, Worker secret, migration, sb write, DNS/Netlify change, SSH write or Slack post until I return a round-1 GO and say yes to each runbook step.
- Read-only allowed: sb os selects (no secret values), cf es wrangler secret list (names), gh release view, dig, curl -I.
- Don't touch ~/code/ab-wiki's working tree or the es-ops Phase 1 branches.
- Send me the work package B asks (B1–B4) in one short message early, one command per step, then keep building while I answer.
- Verify everything in the plan against code and live data before relying on it.

Finish with the return format at the end of the plan.
```
