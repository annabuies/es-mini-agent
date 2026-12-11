# ES Mac mini one-line install: audit round 1

You are auditing the one-line install for the studio Mac mini. It spans three repos:

- **es-mini-agent:** `bootstrap.sh`, the packaging stamps, the relay kit;
- **es-os-app:** setup codes (migration `0127`) and `POST /api/mini-enroll`;
- **ab-wiki:** the es-site-edge `/install/mini` redirect.

It also covers the docs, the SOP step 5, the runbook and the Robbie drafts. This is the first round; there is no earlier verdict.

**Give one verdict: GO or NO-GO for "Anna opens the three PRs and runs `docs/RUNBOOK-one-stop-install.md` steps 0–8, one yes per step"**, with the evidence for it. The gates that are not code are listed at the end. Do not re-decide them.

## Where

| Repo | Worktree | Branch | Audit range |
|---|---|---|---|
| es-mini-agent | `/Users/annabui/build/es-mini-one-stop-20261109-mini` | `claude/es-mini-one-stop-install-20261109` | `09df80f..HEAD`. `3643140` is a merge of PR #28 (`b2be8ff`, the relay installer, audited separately). Audit `3643140..HEAD` for code, and `09df80f..HEAD` for docs |
| es-os-app | `/Users/annabui/build/es-mini-enroll-20261109-app` | `claude/es-mini-enroll-20261109` | `fde3769..HEAD` |
| ab-wiki | `/Users/annabui/build/es-install-url-20261109-wiki` | `claude/es-install-url-20261109` | `523e8eb8..HEAD` |

All local; nothing was pushed. Read first:

- `docs/mini-one-stop-install-build-plan-2026-11-09.md` (Build status at the top lists every change from the plan);
- `docs/INSTALL.md` "One line" and Known limits 6–10;
- `docs/RUNBOOK-one-stop-install.md`;
- es-os-app `docs/MINI-ENROLL.md`.

Files changed:

- **es-mini-agent:**
  - `bootstrap.sh` (new; everything inside `main()`; `boot_cleanup`, `ask_line`);
  - `scripts/stamp-bootstrap.sh` (new);
  - `scripts/build-mini-package.sh` (5th argument, the tools commit; `install.sh`, `relay-kit-<V>.tar` and the stamped `bootstrap.sh` next to the tar; `RELEASE.txt` keys);
  - `scripts/install-preview-relay.sh` (`ES_RELAY_SRC`, undo line, version `2026.11.09-1`);
  - tests: `test/bootstrap.test.js` (new), `test/build-package.test.js`, `test/install-preview-relay.test.js`;
  - docs: `docs/INSTALL.md`, `docs/NEW-PROPERTY.md`, `docs/RUNBOOK-one-stop-install.md`, `docs/ROBBIE-MESSAGES-2026-11-09.md`, `CLAUDE.md`, `SETUP-MAC-MINI.md`, the plan.
- **es-os-app:**
  - `supabase/migrations/0127_mini_enroll.sql`;
  - `api/mini-enroll.js`;
  - `worker/src/worker.mjs` (route, `ENROLL_RATE_LIMITER`, 1 KB body cap);
  - `worker/wrangler.jsonc` (limiter in both blocks);
  - tests: `scripts/test-mini-enroll.sh`, `test/mini-enroll.test.js`, `test/mini-enroll-migration.test.js`, `worker/test/adapter.test.mjs`;
  - `docs/MINI-ENROLL.md`.
- **ab-wiki:**
  - es-site-edge: `Clients/ES/cloudflare/es-site-edge/src/index.js`, `test/index.test.mjs`, `package.json` (new), `wrangler.jsonc` (new);
  - `Clients/ES/SOP-NEW-PROPERTY-ONBOARDING-2026-11-06.md` step 5;
  - `LEARNINGS/tools/{github-releases (new), macos-launchd, cloudflare, supabase}.md`.

## What changed

1. **The line.** `curl -fsSL https://evrybdystudios.com/install/mini | bash` (update) and `… | bash -s -- --code` (new Mini). es-site-edge answers `/install/mini` (exact path, GET/HEAD) with a 302 to `github.com/annabuies/es-mini-agent/releases/latest/download/bootstrap.sh`, `x-es-edge: install`, `cache-control: no-store`. This happens before the kill switch and the apex→www redirect.
2. **`bootstrap.sh`.**
   - It is stamped with version, commit, tar, installer and relay-kit hashes. Unstamped, it refuses.
   - Preflight: Darwin, arm64, not root, `/dev/tty` readable.
   - It downloads `install.sh` from `releases/download/v<V>/` and refuses on a hash mismatch.
   - **New Mini:**
     - The code goes as `{"code":…}` on curl's stdin to `/api/mini-enroll`.
     - 404/429/503/000/other each stop with nothing installed.
     - The answer is parsed with `plutil`: key names validated against a client allow-list of 8; string type only; line breaks refused; `BUILDING_ID` must match `building_id`.
     - It writes a mode-600 file in a mode-700 `mktemp -d` folder, then asks the room settings on fd 3 from `/dev/tty`:
       - `OBS_RECORD_DIR` (default `~/es-mini-recordings`);
       - `OBS_WS_PASSWORD` (hidden);
       - `PTZ_HTTP_USER`, then `PTZ_HTTP_PASS` (hidden);
       - the power strip trio only on "yes".
   - **Update** (a plist exists): no code (refused before it is sent), no questions, no settings file, no `--obs-launcher`.
   - Then: `ES_MINI_* /bin/bash install.sh [--dry-run] [--obs-launcher] </dev/null | tee log`, and the result is mapped from the log.
   - Relay: exactly one `*.crt` + `*.key` pair in `~/es-preview-certs-inbox` → download `relay-kit-<V>.tar`, check its hash and an exact entry list, extract to `~/es-mini-agent-runtimes/relay-kit-<V>/`, and run it with `ES_RELAY_HOST` (from the cert file name), `ES_RELAY_ROOM` (the code's building, or the plist's `BUILDING_ID`) and `ES_RELAY_SRC`.
   - Exit codes: 0 done, 1 stopped, 2 install failed, 3 agent done but relay failed. The trap removes the temp folder and restores `stty echo` on every exit.
3. **Packaging.** `build-mini-package.sh <repo> <out> <commit> <version> [<tools-commit>]`. The agent tar is unchanged (`20230f2` → `a62d02a7…c802`). `install.sh`, `relay-kit-<V>.tar` (git archive, byte-stable) and the stamped `bootstrap.sh` come from the tools commit. `RELEASE.txt` gains `tools_commit`, `installer_sha256`, `relay_kit`, `relay_sha256`, `bootstrap_sha256`.
4. **0127.**
   - `studios.mini_enroll_codes` stores the SHA-256 only, with an FK to `fleet_buildings`, RLS on, no policies, revoked from anon/authenticated.
   - `mint` (31-character alphabet, rejection sampling, advisory lock, expires that building's other unused codes, ttl 5 min to 7 days), `peek` (uses nothing), `redeem` (one UPDATE … RETURNING).
   - All three are security definer with `search_path = studios, pg_temp`, pgcrypto schema-qualified (`extensions`), and EXECUTE revoked from public/anon/authenticated.
5. **`/api/mini-enroll`.**
   - Order: shape → env (`REQUIRED_ENV`) → peek → building row → settings → redeem.
   - 404 `invalid_code` has one body for every case. 503 `not_configured` or `unavailable` happen before redeem. 502 `redeem_failed`. 200 `{building_id, settings}` from `SETTINGS_ALLOW`. Every answer is no-store.
   - Logs carry the outcome, the building id and names only. Rate limit is 10/60 s per IP; the body cap is 1 KB.

## What to check

1. **The pipe path.**
   - Run the stamped script exactly as `cat bootstrap.sh | /bin/bash -s -- …`. Does every prompt and `install.sh`'s `yes` really read the terminal and never stdin?
   - Can any child (`install.sh`, `brew`, `tar`, the relay installer) read the rest of the piped script?
   - Does a truncated download run nothing? Check the claim that `main "$@"` is last and only assignments and functions sit above it.
   - Try it with a real terminal if you can: `script -q /dev/null bash -c 'cat <stamped> | /bin/bash -s -- --dry-run'` in a fake HOME. The tests use `ES_BOOT_TTY`.
2. **Hash refusal.**
   - A changed `install.sh`, a changed relay kit, a relay kit with an extra or renamed entry, a symlink entry or `..`: does any of these reach execution?
   - Is the stamp check complete: placeholders, wrong shapes, `none` for the relay?
   - The starter itself has no hash (known limit 9): agree or object.
3. **The code can't leak.** Check argv (`ps` while curl and `install.sh` run), the URL, stdout/stderr, the report, the install log, the temp files, the Worker logs, the response to a second use, and timing differences between 404 cases.
   - Known: a code typed after `--code` is in bash's argv and shell history until used (known limit 10). Is that acceptable for a single-use code with a 5 min–7 day life?
   - The plain code is printed once by `mint` in Anna's terminal (runbook step 6 pipes it straight into curl).
4. **Single use under a race.**
   - Re-run `scripts/test-mini-enroll.sh`, then try to break it: peek/redeem interleavings, two codes for one building minted in parallel (advisory lock), a redeem at the exact expiry.
   - Endpoint side: peek ok → another client redeems → this redeem gets null → 404. Is there any path that returns settings without a successful redeem?
5. **503 never burns a code.**
   - Every `REQUIRED_ENV` name missing, the building row missing, `upload_webhook_url` null, a value with a line break, Supabase down at peek or at the building read: confirm redeem is never called.
   - 502 after a failed redeem call is the only "maybe used" answer. Does bootstrap tell Robbie the right thing for each (404 / 503 / 502 / 000)?
6. **The allow-list.**
   - Server: can any `fleet_buildings` column or other Worker secret reach the body?
   - Client: can any key outside the 8 reach the plist (`NODE_OPTIONS`, `PATH`, `DYLD_*`, `KeepAlive`-like names)?
   - Do the two lists match (`api/mini-enroll.js` `SETTINGS_ALLOW` vs `bootstrap.sh` `BOOT_CLOUD_KEYS`)? Nothing tests that across repos; say whether that is a risk.
   - Can a value with `$`, backticks, quotes, `&`, `<` or unicode survive to the plist literally? `install.sh` reads `ES_MINI_CONFIG` literally.
7. **The temp file is removed on every path:** success, each `stop`, install failure, relay failure, Ctrl-C at a hidden prompt (echo restored?), SIGTERM, SIGHUP (window closed). Check `$TMPDIR/es-mini-start.*` afterwards. Is the answer file (`enroll.json`) ever left behind?
8. **Relay failure does not roll back the agent.**
   - Exit 3, `install.sh` called once, the agent untouched.
   - On an update with a waiting certificate, the relay is installed without a question (runbook step 7 warns). Is that acceptable?
   - Is the relay's room right when the cert host and `BUILDING_ID` disagree?
9. **The tar is reproducible.** Rebuild `20230f2 2026.11.05-1` with and without a tools commit: tar `a62d02a7…c802`, sums `3151edba…`.
   - Is the stamped `bootstrap.sh` byte-identical across two builds?
   - Does `installer_sha256` from HEAD equal the live release asset `8caa2507…`? `curl -fsSL https://github.com/annabuies/es-mini-agent/releases/download/v2026.11.05-1/install.sh | shasum -a 256`.
   - Is `bootstrap.sh` kept out of `modules.txt`?
10. **The redirect is exact-match.** `/install/mini/`, `/install/minix`, `/install/Mini`, other methods and `MODE=origin` all behave as designed. Are all other paths unchanged?
    - Does the new `wrangler.jsonc` match the live version? `cf es wrangler versions view 72dd9eb8-8921-4e88-be0a-be9c313439ac --name es-site-edge`, read-only.
    - Do `versions upload` / `versions deploy` really leave the two routes alone?
    - Does the new `package.json` (`"type": "module"`) change the deployed bundle? `npx wrangler@4.158.0 deploy --dry-run --outdir /private/tmp/x` bundles locally only.
11. **Worker wiring.**
    - `handlers`, `RATE_LIMIT_BINDINGS`, `BODY_LIMITS`.
    - The limiter in both wrangler blocks with a namespace id (`20261109`) not used elsewhere.
    - The route is not gated by the property pilot.
    - No CORS: only a Mini calls it.
    - Does any existing route change?
12. **bash 3.2** under `/bin/bash` (3.2.57 on the Mini). Look for empty arrays under `set -u`, `read -u`, `=~` with a variable regex, `${var:0:7}`, process substitution inside `( set -e … )`, and `pipefail` with `grep -q` (none should exist).
13. **Docs match the code.** Every flag, message, exit code, setting name and default in `INSTALL.md`, `NEW-PROPERTY.md`, the SOP step 5, the runbook, `MINI-ENROLL.md` and the Robbie drafts matches `bootstrap.sh` / `api/mini-enroll.js` / 0127.
    - Is every runbook step one command with a readback and a rollback?
    - Are the rollback IDs right: `2e1b0676…` for es-os-app, `72dd9eb8…` for es-site-edge?
    - Does the runbook step 6 probe never print a value?
    - Robbie drafts: no secrets, no client names, no em dashes, nothing promised that the code doesn't do.
14. **Nothing live was touched by the build.**
    - `gh release view v2026.11.05-1 -R annabuies/es-mini-agent --json assets -q '[.assets[].name]'` → only the tar, `install.sh`, sums.
    - `cf es wrangler deployments list --name es-os-app | tail -4` → newest `2e1b0676…` (2026-11-07).
    - `cf es wrangler deployments list --name es-site-edge | tail -4` → `72dd9eb8…`.
    - `sb os "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='studios' and c.relname='mini_enroll_codes'"` → 0.
    - `curl -sI https://evrybdystudios.com/install/mini` → `301 redirect-www`, still the old behaviour.
    - `git -C <each worktree> status --short` → clean; nothing pushed (`git branch -r --contains HEAD` empty).
15. **No agent regressions.** `git diff --stat 3643140..HEAD -- '*.js' ':!test/*' modules.txt obs-launcher.sh install.sh` must be empty (the agent and `install.sh` are unchanged).
16. **Tests.** Do the stubs model reality? Check:
    - the stub `install.sh` vs the real exit and output strings that bootstrap greps (`ALREADY INSTALLED`, `DRY RUN: nothing was written`, `result: ROLLED BACK`, `result: SUCCESS`, `FAILURE, ROLLED BACK`, `automatic rollback did not read back`, `fresh install did not read back`);
    - the curl shim's argv parsing vs real curl;
    - the stub Supabase's RPC scalar JSON vs PostgREST.

    The fail-before claims:
    - `OBS_RECORD_DIR`: `c90aeec`;
    - the allow-list, exit 0 mapping and 404 text: `6fb26b8`;
    - the es-site-edge in-tree load: `523e8eb8`.

    Is anything important untested? A real-terminal run, a run on macOS 15.3 (bench-1's version) for `plutil -extract raw`, the real relay installer behind bootstrap, and the real `install.sh` behind bootstrap end to end.

## Rules

- Read-only. Make no commits and no repo edits; scratch files go outside the repos. No push, PR, release, deploy, Worker secret, migration, `sb` write, DNS/Netlify change, SSH or Slack message.
- Never touch Robbie's Mini, the real `~/Library/LaunchAgents`, launchd or `defaults` on this Mac. Use a fake HOME and PATH shims, as the tests do.
- You may run the offline tests, `/bin/bash -n`, the package script into `/private/tmp`, `scripts/test-mini-enroll.sh` (it makes and deletes its own Postgres cluster), `wrangler deploy --dry-run`, and the read-only `gh` / `cf … deployments list|versions view|secret list` / `sb os "select …"` / `curl -sI` / `dig` commands above.
- If you claim a bug, reproduce it against the real files in a sandbox. Otherwise mark it **unproven**.
- Verify claims against the code, not the docs.

## Commands

```
M=/Users/annabui/build/es-mini-one-stop-20261109-mini; A=/Users/annabui/build/es-mini-enroll-20261109-app; W=/Users/annabui/build/es-install-url-20261109-wiki
git -C $M log --oneline 09df80f..HEAD; git -C $A log --oneline fde3769..HEAD; git -C $W log --oneline 523e8eb8..HEAD
git -C $M diff --stat 3643140..HEAD -- '*.js' ':!test/*' modules.txt obs-launcher.sh install.sh     # empty
cd $M && /bin/bash -n bootstrap.sh scripts/stamp-bootstrap.sh scripts/build-mini-package.sh scripts/install-preview-relay.sh install.sh
cd $M && node --test test/bootstrap.test.js test/build-package.test.js test/install-preview-relay.test.js test/install-v2.test.js
cd $M && node --test test/*.test.js           # full suite; RTSP timing tests can flake under load: rerun test/rtsp-capture.test.js alone (23/23)
rm -rf /private/tmp/es-audit-pkg && cd $M && /bin/bash scripts/build-mini-package.sh "$PWD" /private/tmp/es-audit-pkg 20230f2 2026.11.05-1 HEAD && cat /private/tmp/es-audit-pkg/RELEASE.txt
cd $A && bash scripts/test-mini-enroll.sh     # ALL 29 CHECKS PASSED
cd $A && node --test test/mini-enroll.test.js test/mini-enroll-migration.test.js && npm run test:worker
cd $A && npm test                             # needs node_modules (symlinked to ~/code/es-os-app/node_modules); rewrites PNG artifacts: git checkout -- '*.png' after
cd $W/Clients/ES/cloudflare/es-site-edge && node --test test/*.test.mjs     # 24/24
```

`timeout(1)` does not exist on macOS. Kill only PIDs you started.

## Gates that are not code (do not re-decide)

- B1 URL host (default `evrybdystudios.com/install/mini`), B2 who mints codes (Anna, by `sb os`), B3 the shared Mini S3 key and its 1Password item, B4 release number (runbook recommends adding the assets to `v2026.11.05-1`). Anna answers.
- One shared `RECORD_CONTROL_KEY` (known limit 6), single `RECORD_TARGET_BUILDING_ID` (limit 7), latest vs `is_latest` set by hand (limit 8): documented, not fixed here.
- The "Add a room" dashboard button, sign-up on studio.evrybdystudios.com, relay certificate automation, OBS scene templates, FileVault/pmset, the `update` op: out of scope.
- PR #28 (relay installer) is reviewed on its own; this build only adds `ES_RELAY_SRC`.
- Robbie runs the line in Terminal on the Mini, in a window with nothing booked for 30 minutes; Anna approves each window.

## Return format

1. **Verdict:** GO or NO-GO, in one line.
2. **Blocking findings**, if any. For each: file and line, the concrete sequence, your reproduction (or "unproven"), and the smallest fix.
3. **Prior-round items:** none (round 1). List instead the plan's A1–A10, each with status (met / partly / not met) and evidence.
4. **Non-blocking findings and accepted limits.**
5. **Checks you ran,** with results. Confirm that you changed nothing.
