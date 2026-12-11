# Room setup (one-line Mini install): audit round 1, 2026-12-07

Run this in a **new chat on Opus** (`/model opus`). Paste the whole file.

You are auditing the room setup work for EVRYBDY OS "The Studio": the one line that sets up a studio Mac mini, the page the person in the room follows, and the go-live runbook. Nothing has been pushed or deployed. This is round 1 for this version; the 11-09 round was never run to a go-live.

**Give one verdict: GO or NO-GO for "Anna starts `docs/RUNBOOK-one-stop-install.md` at step 2, one yes per step".**

## Where

| Repo | Worktree | Branch | Audit range |
|---|---|---|---|
| es-mini-agent | `/Users/annabui/code/_worktrees/es-b62/mini` | `claude/es-mini-one-stop-install-20261109` | `d63bf49..HEAD` |
| ab-wiki | `/Users/annabui/code/_worktrees/es-b62/wiki-install` | `claude/es-install-url-20261109` | `523e8eb8..HEAD` |
| es-os-app (reference only, not under audit) | `/Users/annabui/code/_worktrees/es-b62/app` | | `api/mini-enroll.js`, `api/record.js`, `lib/authz.js`, `lib/availability.js`, `supabase/migrations/0127_mini_enroll.sql`, `scripts/os-room-setup-sql.mjs` |

The mini range holds three things: PR #28's relay installer (merge `3643140`, its own PR, still open), the 11-09 one-line build (up to `c2b719f`), and today's work (merge `82b5a8c`, then C2 to C6). Look hardest at `82b5a8c..HEAD`.

Read first: `docs/RUNBOOK-one-stop-install.md`, `docs/INSTALL.md` "One line" and "Known limits", `bootstrap.sh`, `docs/setup/index.html`, `docs/setup/florence-1-WORKSHEET.md`. The plan is es-os-app `docs/build62-robbie-1207-build-plan-2026-12-07.md`, "Work package C" and decisions P16 and P19. es-os-app `docs/MINI-ENROLL.md` was rewritten from the code on the Build 62 branch (the worktree in the table): check it, and trust the code if they differ. Live es-os-app is `861b7a36` (passcode hotfix).

## What changed today

1. `bootstrap.sh`: on a brand-new Mini (no agent plist) with `--code`, a **prep** before the installer download and before the code is sent: reach check, `sudo -v` once when Homebrew or auto-restart is needed, Homebrew (from its own address, `NONINTERACTIVE=1`), `brew install node` (then `upgrade` if still old), `ffmpeg`, `--cask obs`, `sudo -n pmset -a autorestart 1`, `sudo -k`. Then one `ok` / `warn` / `missing` line per need. OBS's plugins or WebSocket missing: three by-hand steps, exit 4. macOS version and wired network are warnings only (decided). New `--check`.
2. Also in `bootstrap.sh`: a mistyped code on the command line is refused before the prep; the stop messages say when the prep had installed something; when `install.sh` stops after the code was used, the summary says to get a new code.
3. The test sandbox moved to `test/helpers/boot-sandbox.js` and gained stubs; new `test/bootstrap-prep.test.js` and `test/setup-page.test.js`.
4. `docs/setup/index.html` (one static file), screenshots in `docs/setup/screens/`, the Florence worksheet.
5. The runbook rewritten, stale lines fixed in `INSTALL.md`, `NEW-PROPERTY.md` and one line of the 11-09 plan.
6. ab-wiki: `INSTALL_MINI_RELEASE` pinned to `v2026.11.09-1`; one comment corrected.

## What to check

1. **bench-1 can never get a code (blocking if it can).** Redeeming a code binds a per-room key, and `api/record.js` then refuses the shared key for that building. bench-1's live Mini uses the shared key. Confirm that from the code. Then grep both ranges: no command in the runbook, worksheet, page, INSTALL, NEW-PROPERTY or the scripts mints or redeems a code for `bench-1`. The probe is on `florence-1`, only after its building row exists, with its own yes. The warning is impossible to miss. Is there an older document in the repo someone could still follow into this?
2. **The line alone can never set up a room.** A new Mini without a code stops. A code on a Mini that is already set up is refused before it is sent. An update installs nothing new, asks for no password and shows no prep. `--dry-run` installs nothing and uses no code.
3. **A code is single use and never logged.** It goes to the endpoint on curl's stdin only. It is never in output, a file, a URL or a child's argv, on any prep exit path. The prep runs and stops before the code is sent. Known and accepted unless you disagree: a code typed after `--code` stays in bash's argv for the whole run and in shell history, also when the run stops at OBS (the page uses the bare form).
4. **`--check` changes nothing.** No file or folder (it runs before `mktemp`), no password, no `brew`, no download, no code. Its only requests are two GETs (github.com, the API). It needs no terminal and refuses `--code` and `--rollback`.
5. **The prep.**
   - `curl | bash`: can `sudo`, `brew`, Homebrew's installer or anything else read the rest of the piped script from stdin?
   - One password: read Homebrew's real installer (read it, never run it). Does it work under `NONINTERACTIVE=1` with the ticket from `sudo -v` in the same terminal? Does it drop that ticket?
   - The keep-alive loop: is it killed on success, on every stop, on Ctrl-C and on SIGHUP? Is `sudo -k` right?
   - Installs run with umask 022 and a UTF-8 locale, not the script's 077 and `C`.
   - Each step is skipped when done; running twice is safe; a half-finished Homebrew is handled.
   - Stop messages are true: "nothing was changed" only when nothing was.
   - The node, plugin and ffmpeg checks agree with `install.sh`'s preflight (so a code is not used and then refused by `install.sh`). Free disk is checked only by `install.sh`: a known limit.
   - bash 3.2 under `set -euo pipefail`.
   - The only download the release does not pin is Homebrew's installer.
6. **Every command on the setup page matches the scripts.** Each copy block is in `bootstrap.sh`'s usage text. The quoted output strings are really printed. The OBS steps are right and a person could follow them. The iPad wording matches the app that will be installed (the idle screen changes in Build 62, A14: check the final `index.html`, not df2c0ee). Plain words, "I" and never "we". Open the screenshots and say what they show.
7. **No secret** in either diff, the page, the screenshots or the worksheet: no key, passcode, real code, token or email.
8. **Tests exist and are stubbed.** No test can reach the real `sudo`, `pmset`, `brew`, `defaults`, `launchctl`, the network or this Mac's HOME. Check the `ES_BOOT_*` hooks work only with `ES_BOOT_TEST=1`. The 18 prep tests fail on `82b5a8c`. The moved `bootstrap.test.js` lost no assertion. Do the stubs model reality (`pmset -g`, `route`, `networksetup`, `nc`, `sudo`)?
9. **The route and the release.** `/install/mini` is exact-match, GET and HEAD, 302 to one pinned tag, never `releases/latest`; unset or malformed is 503. Rebuild the package (command below): `tar_sha256=550e4f55…0291` and `installer_sha256=8caa2507…242f`. The starter has no downgrade guard: is pinning `v2026.11.09-1` safe for bench-1 (agent `2026.11.09-1`, `d63bf49`)?
10. **The runbook.** One command per step, one yes each, a readback and a rollback. Step order cannot leave a broken public link. Are the commands right as written (paths, flags, the probe's pipeline)? The "What the tests cannot prove" list: what is missing from it?
11. **The worksheet.** The SQL equals today's output of `scripts/os-room-setup-sql.mjs` with those arguments. Cameras 2 and mics 3 are marked unconfirmed. Each second-room item has a true file and line and "Anna decides". Is anything about a second live room missing (for example what STEP 3d changes for bench-1 members)?
12. **The agent is unchanged:** the diff command below prints nothing.

## Rules

- Read-only. No commits or repo edits; scratch files go outside the repos. **No push, deploy, live call, Slack or email.** No `sb`, no `cf`, no `gh` writes.
- Never run `bootstrap.sh` or `install.sh` on this Mac outside the test sandbox, not even `--check` or `--dry-run` against the real HOME.
- A claimed bug needs a reproduction against the real files in a sandbox. Otherwise write **unproven**.
- Verify claims against the code, not the docs.

## Commands

```
export PATH=$HOME/.nvm/versions/node/v22.22.0/bin:$PATH
M=$HOME/code/_worktrees/es-b62/mini; W=$HOME/code/_worktrees/es-b62/wiki-install
git -C $M log --oneline d63bf49..HEAD; git -C $W log --oneline 523e8eb8..HEAD
git -C $M diff --stat d63bf49..HEAD -- '*.js' ':!test/*' modules.txt obs-launcher.sh install.sh
cd $M && /bin/bash -n bootstrap.sh scripts/stamp-bootstrap.sh scripts/build-mini-package.sh
cd $M && ES_SITE_EDGE_SRC=$W/Clients/ES/cloudflare/es-site-edge/src/index.js node --test --test-concurrency=1 --test-timeout=900000 test/bootstrap.test.js test/bootstrap-prep.test.js test/setup-page.test.js test/build-package.test.js
cd $M && node --test --test-concurrency=1 --test-timeout=900000 test/install-v2.test.js test/install-scripts.test.js test/install-preview-relay.test.js
D=$(mktemp -d) && git -C $M archive 82b5a8c | tar -x -C $D && cp $M/test/bootstrap-prep.test.js $D/test/ && cp $M/test/helpers/boot-sandbox.js $D/test/helpers/ && (cd $D && node --test --test-concurrency=1 test/bootstrap-prep.test.js)
P=$(mktemp -d) && cd $M && /bin/bash scripts/build-mini-package.sh "$PWD" $P d63bf49 2026.11.09-1 HEAD && cat $P/RELEASE.txt
cd $W/Clients/ES/cloudflare/es-site-edge && node --test test/*.test.mjs
```

The `82b5a8c` run must show 18 failures. Machine load makes `rtsp-capture`, `watch-rendition` and the relay readback tests time out: rerun a failing file alone before calling it a regression. `timeout(1)` does not exist on macOS. Kill only processes you started.

## Gates that are not code (do not re-decide)

- Anna's yes for each runbook step, and the four `MINI_S3_*` values.
- The room id (`florence-1` here, `the-florence-room-1` on the 12-04 setup sheet), camera and mic counts.
- The second live room: booking calendar, `RECORD_TARGET_BUILDING_ID`, members with no booking.
- Where the setup page lives and when it goes public (P16).
- `fleet_releases` still says `2026.11.05-1` is latest while GitHub says `2026.11.09-1`.

## Return format

1. **Verdict:** GO or NO-GO, one line.
2. **Blocking findings**: file and line, the sequence, your reproduction (or "unproven"), the smallest fix.
3. **C1 to C6**, each met / partly / not met, with evidence.
4. **Non-blocking findings and accepted limits.**
5. **Checks you ran**, with results. Confirm that you changed nothing.
