# Runbook: switch on the one-line Mini install (2026-11-09)

Anna runs these steps **only after a round-1 audit GO, and a yes for each step**. One command per step. Each step has a readback and a rollback. Nothing here was run by the build session.

Plan: [mini-one-stop-install-build-plan-2026-11-09.md](mini-one-stop-install-build-plan-2026-11-09.md). How it works for Robbie: [INSTALL.md](INSTALL.md) "One line".

**Order change from the plan:** the release assets (step 4) go up **before** the short URL (step 5). That way `https://evrybdystudios.com/install/mini` never points at a missing file.

## Values

| Item | Value (read-only, 2026-11-09) |
|---|---|
| Mini build branch | `claude/es-mini-one-stop-install-20261109`, base `09df80f`, contains PR #28 (`b2be8ff`) |
| es-os-app branch | `claude/es-mini-enroll-20261109`, base `fde3769` |
| ab-wiki branch | `claude/es-install-url-20261109`, base `523e8eb8` |
| es-os-app live version (rollback target) | `2e1b0676-1fae-4246-b338-ca83a50d3bd0` (2026-11-07) |
| es-site-edge live version (rollback target) | `72dd9eb8-8921-4e88-be0a-be9c313439ac` (2026-10-19) |
| GitHub release | `v2026.11.05-1` (Latest): tar `a62d02a7…c802`, `install.sh` `8caa2507…242f`, sums |
| New rate limiter | `ENROLL_RATE_LIMITER`, namespace_id **`20261109`**, 10 per 60 s per IP (both blocks of `worker/wrangler.jsonc`) |
| New Worker secrets (B3) | `MINI_S3_ACCESS_KEY_ID`, `MINI_S3_SECRET_ACCESS_KEY`, `MINI_S3_BUCKET`, `MINI_S3_REGION` |

---

## 0. Open the three PRs (Anna merges each after its review passes)

0.1 Mini, **against `main`** (it contains #28's six commits). On 11-09 the stacked PRs #26/#27 merged into their parents and needed catch-up PR #29, and `gh pr edit --base` failed with a GraphQL error. If #28 merges first, this PR's diff shrinks to this build by itself.
```
cd /Users/annabui/build/es-mini-one-stop-20261109-mini && git push -u origin claude/es-mini-one-stop-install-20261109 && gh pr create --base main --head claude/es-mini-one-stop-install-20261109 --title "One-line Mini install: bootstrap.sh (setup code, hidden room passwords, bundled relay), packaging stamps (contains #28)" --body "See docs/mini-one-stop-install-build-plan-2026-11-09.md and docs/RUNBOOK-one-stop-install.md. Contains PR #28 (merge 3643140)."
```
Mini `main` needs an approving review. Approve it as `GH_TOKEN=$(gh auth token -u annabuies) gh pr review <N> --approve -R annabuies/es-mini-agent`. To retarget, use REST (`gh api -X PATCH repos/annabuies/es-mini-agent/pulls/<N> -f base=main`), never `gh pr edit --base`.
0.2 es-os-app:
```
cd /Users/annabui/build/es-mini-enroll-20261109-app && git push -u origin claude/es-mini-enroll-20261109 && gh pr create --base main --head claude/es-mini-enroll-20261109 --title "Mini setup codes: migration 0127 + POST /api/mini-enroll (not applied)" --body "See docs/MINI-ENROLL.md. Pairs with es-mini-agent bootstrap.sh."
```
0.3 ab-wiki:
```
cd /Users/annabui/build/es-install-url-20261109-wiki && git push -u origin claude/es-install-url-20261109 && gh pr create --base main --head claude/es-install-url-20261109 --title "es-site-edge /install/mini redirect + SOP step 5 setup-code flow (not deployed)" --body "es-site-edge: exact-match 302 to the latest es-mini-agent bootstrap.sh. SOP new property step 5."
```
Readback: each PR shows its review check. **Mini merges change nothing live**: the `update` op is never queued.
Rollback: close the PR.

## 1. Apply migration 0127 (Supabase `os`)

```
cd /Users/annabui/code/es-os-app && git fetch -q && git show origin/main:supabase/migrations/0127_mini_enroll.sql > /private/tmp/0127_mini_enroll.sql && sb os -f /private/tmp/0127_mini_enroll.sql
```
Readback (three objects, security definer, no grant for anon/authenticated):
```
sb os "select (select relrowsecurity from pg_class where oid='studios.mini_enroll_codes'::regclass) rls, (select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='studios' and p.proname like '%mini_enroll_code' and p.prosecdef) fns, has_function_privilege('anon','studios.redeem_mini_enroll_code(text)','execute') anon_exec, has_table_privilege('authenticated','studios.mini_enroll_codes','select') auth_sel"
```
Expect `rls true, fns 3, anon_exec false, auth_sel false`.
Rollback: the commented block at the end of `0127_mini_enroll.sql` (`sb os -` with those five lines). Nothing else uses these objects.

## 2. Worker secrets for Mini uploads (B3), one per command

Each asks for the value in a hidden prompt. Paste it from 1Password item **`<B3 item name>`**. `secret put` makes a new Worker version with the **current** code (`2e1b0676`), which ignores these names, so nothing changes live.
```
cd ~/code/es-os-app && cf es wrangler secret put MINI_S3_ACCESS_KEY_ID --config worker/wrangler.jsonc
```
```
cd ~/code/es-os-app && cf es wrangler secret put MINI_S3_SECRET_ACCESS_KEY --config worker/wrangler.jsonc
```
```
cd ~/code/es-os-app && cf es wrangler secret put MINI_S3_BUCKET --config worker/wrangler.jsonc
```
```
cd ~/code/es-os-app && cf es wrangler secret put MINI_S3_REGION --config worker/wrangler.jsonc
```
Readback (names only):
```
cf es wrangler secret list --name es-os-app | grep -o '"MINI_S3_[A-Z_]*"'
```
Expect the four names. Rollback: `cf es wrangler secret delete <NAME> --name es-os-app` per name.

## 3. Deploy es-os-app (one deploy, from a clean main worktree)

3.1 Record the rollback target (the newest code version before this deploy; the step 2 secret versions carry the same code):
```
cd ~/code/es-os-app && cf es wrangler deployments list --config worker/wrangler.jsonc | tail -4
```
3.2 Clean worktree and build:
```
git -C ~/code/es-os-app worktree add --detach /private/tmp/es-app-release-enroll origin/main && cd /private/tmp/es-app-release-enroll && SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm ci && npm run build:www
```
3.3 Deploy:
```
cd /private/tmp/es-app-release-enroll && cf es wrangler deploy --config worker/wrangler.jsonc
```
Expect `env.ENROLL_RATE_LIMITER` in the bindings and the URL `es-os-app.crmes.workers.dev`. **If it says `annabui.workers.dev`, it went to the wrong account: roll that back and stop.**

Readback: a well-formed, unknown code must give 404. That proves the route, the limiter and the 0127 functions. 503 `unavailable` means 0127 is missing; 503 `not_configured` means a secret is missing.
```
curl -s -X POST https://api.evrybdystudios.com/api/mini-enroll -H 'Content-Type: application/json' -d '{"code":"ZZZZ-ZZZZ"}' -w ' HTTP %{http_code}\n'
```
Expect `{"error":"invalid_code"} HTTP 404`.

Rollback:
```
cd ~/code/es-os-app && cf es wrangler rollback 2e1b0676-1fae-4246-b338-ca83a50d3bd0 --config worker/wrangler.jsonc
```

## 4. Release assets: `bootstrap.sh` + relay kit (B4)

**Recommended, B4 "add":** add two assets to the existing `v2026.11.05-1`. Same agent, same tar, same `install.sh` (this branch's `install.sh` is byte-identical to the release asset `8caa2507…`). `fleet_releases` needs no change: `2026.11.05-1` already has `is_latest`. A new tag would need an `AGENT_VERSION` bump commit, because the package script and `install.sh` both require version = `AGENT_VERSION`.

4.1 Package from merged Mini `main`: the agent is still `20230f2`; the tools commit is main's HEAD.
```
git -C ~/code/es-mini-agent fetch -q && git -C ~/code/es-mini-agent worktree add --detach /private/tmp/es-mini-release-1109 origin/main && cd /private/tmp/es-mini-release-1109 && rm -rf /private/tmp/es-mini-pkg-1109 && /bin/bash scripts/build-mini-package.sh "$PWD" /private/tmp/es-mini-pkg-1109 20230f2 2026.11.05-1 HEAD && cat /private/tmp/es-mini-pkg-1109/RELEASE.txt
```
Check, and **stop if either differs**:
- `tar_sha256=a62d02a7d2d1a1c24f61383f5361a42f1a7a22c87da969af4f09addf8ab3c802`;
- `installer_sha256=8caa2507aae966a40bd48bb38da104ca67421248daf2ffe85c8c815b1dd2242f`.

The starter refuses any other installer. Write down `bootstrap_sha256` and `relay_sha256`.

4.2 Upload:
```
gh release upload v2026.11.05-1 -R annabuies/es-mini-agent /private/tmp/es-mini-pkg-1109/bootstrap.sh /private/tmp/es-mini-pkg-1109/relay-kit-2026.11.05-1.tar
```
Readback: the latest-release URL serves the stamped starter. Expect the `bootstrap_sha256` from 4.1.
```
curl -fsSL https://github.com/annabuies/es-mini-agent/releases/latest/download/bootstrap.sh | shasum -a 256
```
Rollback:
```
gh release delete-asset v2026.11.05-1 bootstrap.sh -R annabuies/es-mini-agent -y && gh release delete-asset v2026.11.05-1 relay-kit-2026.11.05-1.tar -R annabuies/es-mini-agent -y
```

_B4 "new" instead:_ a commit bumping `package.json` and `server.js` `AGENT_VERSION` to `2026.11.<dd>-1`, merged. Then build with `<that commit> 2026.11.<dd>-1` (no 5th argument) and `gh release create v2026.11.<dd>-1` with all six assets. Then, in one sitting, mark it latest on GitHub and in `fleet_releases`: insert the row with `is_latest`, after clearing the old one (unique index `fleet_releases_one_latest_uidx`).

## 5. Deploy es-site-edge (`/install/mini`)

5.1 Upload a version (routes are not touched):
```
cd /Users/annabui/build/es-install-url-20261109-wiki/Clients/ES/cloudflare/es-site-edge && git fetch -q origin && git diff --quiet origin/main -- . && cf es wrangler versions upload --config wrangler.jsonc
```
The `git diff` guard stops the step if this folder differs from merged main. Expect bindings `MODE ("on")` and `NETLIFY_HOST ("evrybdy-main.netlify.app")`, and a new Version ID.

5.2 Send all traffic to it:
```
cd /Users/annabui/build/es-install-url-20261109-wiki/Clients/ES/cloudflare/es-site-edge && cf es wrangler versions deploy <new-version-id>@100% --config wrangler.jsonc
```
Readback (the redirect, then the end of the chain):
```
curl -sI https://evrybdystudios.com/install/mini | grep -iE '^(HTTP|location|x-es-edge|cache-control)'; curl -fsSL https://evrybdystudios.com/install/mini | shasum -a 256; curl -sI https://www.evrybdystudios.com/ | grep -i x-es-edge
```
Expect `302`, location `…/releases/latest/download/bootstrap.sh`, `x-es-edge: install`, `cache-control: no-store`. Then the 4.1 `bootstrap_sha256`. Then the home page still `x-es-edge: netlify`.

Rollback:
```
cd /Users/annabui/build/es-install-url-20261109-wiki/Clients/ES/cloudflare/es-site-edge && cf es wrangler versions deploy 72dd9eb8-8921-4e88-be0a-be9c313439ac@100% --config wrangler.jsonc
```

## 6. End-to-end probe for bench-1 (a real code, used at once, values never shown)

This mints a 5-minute code and uses it from Anna's Mac. It prints only the HTTP status and the setting **names**, then tries the same code again (it must fail). The answer file sits in `$TMPDIR` for a moment and is deleted.
```
C="$(sb os "select studios.mint_mini_enroll_code('bench-1','anna-probe', interval '5 minutes') as c" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["c"])')" && printf '{"code":"%s"}' "$C" | curl -sS -X POST -H 'Content-Type: application/json' --data-binary @- -o "$TMPDIR/enroll-probe.json" -w 'HTTP %{http_code}\n' https://api.evrybdystudios.com/api/mini-enroll && plutil -extract settings raw -o - "$TMPDIR/enroll-probe.json"; rm -f "$TMPDIR/enroll-probe.json"; printf '{"code":"%s"}' "$C" | curl -sS -X POST -H 'Content-Type: application/json' --data-binary @- -o /dev/null -w 'again HTTP %{http_code}\n' https://api.evrybdystudios.com/api/mini-enroll; unset C
```
Expect:
- `HTTP 200`;
- the names `BUILDING_ID OBS_SOURCES RECORD_CONTROL_KEY S3_ACCESS_KEY_ID S3_BUCKET S3_REGION S3_SECRET_ACCESS_KEY UPLOAD_CONFIRMED_WEBHOOK_URL`, one per line;
- `again HTTP 404`.

`HTTP 503` means a setting is missing. The Worker log `mini_enroll` event names it (names only), and the code was **not** used.

Readback:
```
sb os "select building_id, created_by, created_at, used_at is not null as used from studios.mini_enroll_codes order by created_at desc limit 3"
```
Rollback: none needed. The code is used up and holds no secret.

## 7. Field test: Robbie runs the update line on bench-1 (no code)

Robbie, in Terminal on the Mini, with nothing booked for 30 minutes:
```
curl -fsSL https://evrybdystudios.com/install/mini | bash
```
Expect:
- `agent: ALREADY INSTALLED (no change)` (bench-1 runs `2026.11.05-1` from its runtime folder);
- `starter release: 2026.11.05-1  commit: 20230f2…`;
- the preview relay line.

**Before sending:** if Anna has already copied bench-1's certificate into `~/es-preview-certs-inbox`, this run also installs the relay (PR #28's pending step; `LOCAL_PREVIEW_ROOMS` stays off, so nothing uses it). To keep the relay out of this test, send `curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --no-relay` instead.

Readback: Robbie's pasted report, plus
```
sb os "select building_id, agent_version, agent_commit, last_seen_at from studios.fleet_buildings order by 1"
```
Rollback: none for the agent (nothing changed). A relay install: `--uninstall` with the `undo:` line from the relay report.

## 8. First brand-new Mini (a code)

1. Step 3a row exists with `upload_webhook_url`.
2. Mint a 1-hour code right before the run. Say it by phone or in person, never in Slack (SOP step 5.6):
   ```
   sb os "select studios.mint_mini_enroll_code('<building_id>', 'anna', interval '1 hour')"
   ```
3. Robbie runs:
   ```
   curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --code
   ```
4. Readback: `setup code: used for building <building_id>`, `agent: SUCCESS`, then the heartbeat SELECT above shows the new row's version and a fresh `last_seen_at`.

Rollback: the install report's `rollback:` line puts the Mini back. On a brand-new Mini there's nothing to roll back to. `/bin/bash ~/es-mini-agent-runtimes/<V>-<c7>/uninstall.sh` stops the agent and removes its LaunchAgent (folder and logs kept). Then mint a new code.
