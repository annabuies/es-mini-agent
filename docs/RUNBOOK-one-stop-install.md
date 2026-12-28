# Runbook: switch on the one-line Mini install (updated 2026-12-07)

Anna runs these steps **only after the 2026-12-07 audit says GO, and with one yes for each step**. One command per step. Each step has a readback and a rollback. Nothing here was run by the build session.

Audit: [room-setup-audit-round1-2026-12-07.md](room-setup-audit-round1-2026-12-07.md). How it works for Robbie: [setup/index.html](setup/index.html) and [INSTALL.md](INSTALL.md) "One line". The Florence rows: [setup/florence-1-WORKSHEET.md](setup/florence-1-WORKSHEET.md).

> ## STOP: never mint or redeem a setup code for `bench-1`
>
> **bench-1 is the live room in Charlotte.** Redeeming a code gives that building its own room key, and from that moment the Worker **refuses the shared key for it** (403 `room_key_required`, es-os-app `api/record.js:758-780`, `:885-892`). bench-1's Mini runs on the shared key, so it would stop recording on command until it was set up again at the Mini.
>
> No step below uses a code for bench-1. The probe (step 6) runs on `florence-1`. Step 7 on bench-1 uses **no code**. If any message, page or older document says to probe `bench-1`, it is wrong.

## Values (read 2026-12-07, read-only)

| Item | Value |
|---|---|
| Mini build branch | `claude/es-mini-one-stop-install-20261109` (contains `origin/main` `d63bf49` and PR #28) |
| ab-wiki branch | `claude/es-install-url-20261109` (pins `INSTALL_MINI_RELEASE` to `v2026.11.09-1`) |
| GitHub release | `v2026.11.09-1` (Latest): tag `d63bf49`; tar `550e4f55…0291`, `install.sh` `8caa2507…242f`, sums; `bootstrap.sh` (sha256 `40e2e5f8…7b4c`) and the relay kit added 12-11 |
| es-os-app live version | `861b7a36-e460-4af9-8062-013d464e532a` (passcode hotfix, 12-07). `/api/mini-enroll` is live. It changes with each Build 62 deploy or `secret put` |
| es-os-app Worker secrets | the four `MINI_S3_*` are **missing** |
| es-site-edge live version (rollback target) | `72dd9eb8-8921-4e88-be0a-be9c313439ac` (10-19). `/install/mini` is not live |
| bench-1 agent | `2026.11.09-1` (`d63bf49`) |
| `fleet_releases` latest | `2026.11.05-1`: behind GitHub. This runbook does not change it (Anna decides) |
| Setup codes and room keys | none |

If any of these has changed on the day, stop and re-check before the step that uses it.

---

## 1. Migration 0127: DONE

Nothing to run. Read 2026-12-07: `studios.mini_enroll_codes` and `studios.mini_room_credentials` exist and are empty, and the mint, peek, redeem and revoke functions exist. The es-os-app deploy the 11-09 runbook asked for is also done (the endpoint is in the live Worker).

## 2. The four Worker secrets for Mini uploads (Anna only)

Four yeses can be one: same kind of write. Each command asks for the value in a hidden prompt. Take it from the password manager. **Never paste a value into chat, Slack or a file.**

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

Readback (names only; expect all four):
```
cf es wrangler secret list --name es-os-app | grep -o '"MINI_S3_[A-Z_]*"'
```
Rollback, per name: `cf es wrangler secret delete <NAME> --name es-os-app`. Each `secret put` makes a new Worker version with the code that is already live, so nothing else changes.

## 3. The Mini PR

Mini `main` is protected. A merge changes nothing on a Mini: the `update` op is never queued.

3.1 Tests first (the repo's rule; nothing leaves the Mac):
```
cd ~/code/_worktrees/es-b62/mini && npm test
```
3.2 Push and open the PR:
```
cd ~/code/_worktrees/es-b62/mini && git push -u origin claude/es-mini-one-stop-install-20261109 && gh pr create --base main --head claude/es-mini-one-stop-install-20261109 --title "One-line Mini install: prep for a new Mini, --check, setup page (contains #28)" --body "See docs/RUNBOOK-one-stop-install.md and docs/room-setup-audit-round1-2026-12-07.md."
```
3.3 After the review check passes, approve (`GH_TOKEN=$(gh auth token -u annabuies) gh pr review <N> --approve -R annabuies/es-mini-agent`) and **Anna merges**. It contains PR #28, so check afterwards whether #28 still shows open.

Readback: `git -C ~/code/es-mini-agent fetch -q && git -C ~/code/es-mini-agent log --oneline -1 origin/main` shows the merge.
Rollback: close the PR (before merge), or revert the merge in a new PR.

## 4. The release gets `bootstrap.sh` and the relay kit

Two assets are **added** to `v2026.11.09-1`. Same agent, same tar, same `install.sh`. No new tag.

4.1 Build from the merged `main` (nothing is uploaded):
```
git -C ~/code/es-mini-agent fetch -q && git -C ~/code/es-mini-agent worktree add --detach ~/code/_worktrees/es-b62/_release origin/main && cd ~/code/_worktrees/es-b62/_release && /bin/bash scripts/build-mini-package.sh "$PWD" ~/code/_worktrees/es-b62/_release-pkg d63bf49 2026.11.09-1 HEAD && cat ~/code/_worktrees/es-b62/_release-pkg/RELEASE.txt
```
**Stop if either differs** (these are the published assets' hashes):
- `tar_sha256=550e4f55a3e77e73829962ccf4f8400cdd5e27dffe8886c0e2a7a8b05cc50291`
- `installer_sha256=8caa2507aae966a40bd48bb38da104ca67421248daf2ffe85c8c815b1dd2242f`

Write down `bootstrap_sha256` and `relay_sha256`.

4.2 Upload:
```
gh release upload v2026.11.09-1 -R annabuies/es-mini-agent ~/code/_worktrees/es-b62/_release-pkg/bootstrap.sh ~/code/_worktrees/es-b62/_release-pkg/relay-kit-2026.11.09-1.tar
```
Readback (expect the `bootstrap_sha256` from 4.1):
```
curl -fsSL https://github.com/annabuies/es-mini-agent/releases/download/v2026.11.09-1/bootstrap.sh | shasum -a 256
```
Rollback (**if step 5 is live, roll back step 5 first**, or `/install/mini` points at a missing file):
```
gh release delete-asset v2026.11.09-1 bootstrap.sh -R annabuies/es-mini-agent -y && gh release delete-asset v2026.11.09-1 relay-kit-2026.11.09-1.tar -R annabuies/es-mini-agent -y
```

## 5. The short address: es-site-edge

Only after step 4, so the address never points at a missing file.

5.1 The wiki PR. `origin/main` was merged into the branch on 12-11. First boot the Worker on this Mac: Node tests accept code that a Worker refuses to start (found 12-14). In `Clients/ES/cloudflare/es-site-edge` run `npx -y wrangler dev --local --config wrangler.jsonc --port 8799`. In a second window, `curl -sI http://127.0.0.1:8799/install/mini` must show `302`. Then:
```
cd ~/code/_worktrees/es-b62/wiki-install && git push -u origin claude/es-install-url-20261109 && gh pr create --base main --head claude/es-install-url-20261109 --title "es-site-edge /install/mini pinned to v2026.11.09-1 (not deployed)" --body "Exact-match 302 to the pinned release's bootstrap.sh. See es-mini-agent docs/RUNBOOK-one-stop-install.md step 5."
```
5.2 After the merge, upload a version (routes are not touched; the guard stops if this folder differs from `main`):
```
cd ~/code/_worktrees/es-b62/wiki-install/Clients/ES/cloudflare/es-site-edge && git fetch -q origin && { git diff --quiet origin/main -- . || { echo 'STOPPED: this folder differs from origin/main'; false; }; } && cf es wrangler versions upload --config wrangler.jsonc
```
Expect the vars `MODE ("on")`, `NETLIFY_HOST`, `INSTALL_MINI_RELEASE ("v2026.11.09-1")` and a new Version ID.

5.3 Send traffic to it:
```
cd ~/code/_worktrees/es-b62/wiki-install/Clients/ES/cloudflare/es-site-edge && cf es wrangler versions deploy <new-version-id>@100% --config wrangler.jsonc
```
Readback (the redirect, the end of the chain, and the home page):
```
curl -sI https://evrybdystudios.com/install/mini | grep -iE '^(HTTP|location|x-es-edge|cache-control)'; curl -fsSL https://evrybdystudios.com/install/mini | shasum -a 256; curl -sI https://www.evrybdystudios.com/ | grep -i x-es-edge
```
Expect `302`, location `…/releases/download/v2026.11.09-1/bootstrap.sh`, `x-es-edge: install`, `cache-control: no-store`; then the 4.1 `bootstrap_sha256` (`40e2e5f83e6f3f2c2250a139f9fa57482925c9ed963c15d5368ea41a9bcb7b4c`); then the home page still `x-es-edge: netlify`.

Rollback:
```
cd ~/code/_worktrees/es-b62/wiki-install/Clients/ES/cloudflare/es-site-edge && cf es wrangler versions deploy 72dd9eb8-8921-4e88-be0a-be9c313439ac@100% --config wrangler.jsonc
```

## 6. The probe, on `florence-1` only

**Never `bench-1`** (see the box at the top). Needs step 2 and the `florence-1` building row first: worksheet **step A** (its own yes). Check it:
```
sb os "select building_id, (upload_webhook_url is not null) has_webhook from studios.fleet_buildings where building_id = 'florence-1'"
```
Expect one row, `has_webhook` true. No row: stop.

This mints a 5-minute code for `florence-1` and uses it at once from Anna's Mac. It prints only the HTTP status and the setting **names**, then tries the same code again, which must fail.
```
C="$(sb os "select studios.mint_mini_enroll_code('florence-1','anna-probe', interval '5 minutes') as c" | python3 -I -c 'import json,sys;print(json.load(sys.stdin)[0]["c"])')" && printf '{"code":"%s"}' "$C" | curl -sS -X POST -H 'Content-Type: application/json' --data-binary @- -o "$TMPDIR/enroll-probe.json" -w 'HTTP %{http_code}\n' https://api.evrybdystudios.com/api/mini-enroll && plutil -extract settings raw -o - "$TMPDIR/enroll-probe.json" && printf '{"code":"%s"}' "$C" | curl -sS -X POST -H 'Content-Type: application/json' --data-binary @- -o /dev/null -w 'again HTTP %{http_code}\n' https://api.evrybdystudios.com/api/mini-enroll; rm -f "$TMPDIR/enroll-probe.json"; unset C
```
Expect:
- `HTTP 200`;
- the names `BUILDING_ID`, `OBS_SOURCES`, `RECORD_CONTROL_KEY`, `S3_ACCESS_KEY_ID`, `S3_BUCKET`, `S3_REGION`, `S3_SECRET_ACCESS_KEY`, `UPLOAD_CONFIRMED_WEBHOOK_URL`;
- `again HTTP 404`.

The second try runs only after the first answer had settings, so it can never be the one that uses the code. No `again` line means the first try failed: stop.

`HTTP 503` means a setting is missing; the Worker log event `mini_enroll` names it, and the code was **not** used.

Readback (only `florence-1` may appear; **if `bench-1` is listed, tell Anna at once**):
```
sb os "select building_id, created_at, revoked_at from studios.mini_room_credentials"
```
Rollback: none needed. The code is used up. The `florence-1` room key this made is thrown away, and the real Mini's code replaces it.

## 7. Robbie's update line on bench-1 (no code)

With nothing booked for 30 minutes, Robbie in Terminal on the Mini:
```
curl -fsSL https://evrybdystudios.com/install/mini | bash
```
Expect:
- `agent: ALREADY INSTALLED (no change)` (bench-1 already runs `2026.11.09-1`);
- `starter release: 2026.11.09-1  commit: d63bf49…`;
- `setup code: not used`;
- `prep installed: not run (this Mini is already set up)`;
- the preview relay line.

If a preview certificate is waiting in `~/es-preview-certs-inbox`, this run also installs the relay. To keep the relay out of the test, send `curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --no-relay`.

Readback: Robbie's pasted report, plus
```
sb os "select building_id, agent_version, agent_commit, last_seen_at from studios.fleet_buildings order by 1"
```
Rollback: none for the agent (nothing changed). A relay install: the `undo:` line in its report.

## 8. The first new Mini (the prep's only real proof)

With Robbie on the phone. A spare Mac is better if one is free before then.

Before: steps 2 to 6 done; the worksheet's steps A, C and D run (read its "What a second live room still needs" before C); the Mini on a network cable, signed in to an administrator user.

8.1 Robbie runs the line (the first run, no code is needed yet):
```
curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --code
```
Watch for, and write down:
- the Mac password is asked **once**; Homebrew does not ask again;
- Homebrew, Node, ffmpeg and OBS install without help (Homebrew may first install Apple's command line tools);
- the "What this Mac has" list is true, including the network line;
- it stops with `OBS NEEDS ITS OWN SETUP` and `STOPPED HERE`.

Robbie then does the three OBS steps ([setup/index.html](setup/index.html)). Note where the two plugins landed if the list still says `missing`.

8.2 Mint the code right before the second run, and send it to Robbie in a Slack direct message (it works once, for 1 hour):
```
sb os "select studios.mint_mini_enroll_code('florence-1', 'anna', interval '1 hour')"
```
8.3 Robbie runs the same line again, and types the code when asked.

Readback: `setup code: used for building florence-1`, `agent: SUCCESS`; then the heartbeat SELECT from step 7 shows `florence-1` with a fresh `last_seen_at`; then `curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --check` ends with `CHECK: nothing is missing`.

Rollback: on a brand-new Mini there is no older agent to go back to. `/bin/bash ~/es-mini-agent-runtimes/<V>-<c7>/uninstall.sh` stops the agent and removes its LaunchAgent (folder and logs kept). Homebrew, the tools and OBS stay. Then a new code.

---

## What the tests cannot prove

The prep and `--check` are tested only with stand-ins for `brew`, Homebrew's installer, `sudo`, `pmset`, `curl` and OBS, in a temp HOME. Not proven until step 8:

- that Homebrew's real installer accepts the one password already given (it runs `sudo` without asking);
- the real `brew` and cask installs, their prompts and how long they take;
- the password prompt in a real Terminal under `curl | bash`;
- what real `route`, `networksetup` and `pmset` print on a Mini;
- where the real plugin installers put `source-record.plugin` and `distroav.plugin`. DistroAV also needs the NDI runtime: on florence-1 (2026-12-14) OBS showed "NDI Library not loaded, need 6.3.0+". The starter now reports it as missing when `libndi.dylib` is not in `/usr/lib`, `/usr/lib64` or `/usr/local/lib`, the folders DistroAV loads it from. The package at https://distroav.org/ndi/redist-macos (inspected 2026-12-14: version 6.4.0) installs it in `/usr/local/lib`. Not yet proven on a Mini: after installing it, `--check` should print `ok NDI runtime found` and OBS should show no NDI message. The starter checks the file, not its version.
- the real OBS WebSocket answering on 4455;
- the setup page's Copy button in Safari, and its time estimates;
- Apple's Command Line Tools install under `NONINTERACTIVE`: with stdin `/dev/null` Homebrew skips its pop-up fallback, and if `softwareupdate` offers none it stops with "A usable Git is required";
- whether the keep-alive's `sudo -n -v` finds the terminal's password ticket with its input and output on `/dev/null`;
- whether ops alerts flag `florence-1` after worksheet step A while it has no Mini (es-crm was not read);
- a broken, half-installed Homebrew: the starter only says that Node did not install.

Known limits: Homebrew's installer is the one download the release does not pin. A code is used up as soon as the cloud answers, so a later stop (for example under 20 GB free) needs a new code. The starter has no downgrade guard: pin only a release that is not older than what the Minis run.
