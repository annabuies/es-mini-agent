# Audit round 1: easier Mini install (2026-12-14)

Run in a fresh chat, Sonnet, read-only. Verdict: GO / GO WITH CAVEATS / NO-GO, findings ranked P1/P2/P3 with file:line evidence. Do not fix anything.

## Scope
es-mini-agent, branch `claude/es-install-easier-20261214`, worktree `~/code/_worktrees/es-install-easier/mini`.
Diff: `git diff origin/claude/es-setup-steps-20261214...HEAD` (this branch sits on PR #32, which is still open).

## Why (Robbie's first real install, florence-1, 12-14)
From the call: he was told to call Anna for the code but wanted to paste it from Slack; he typed and read aloud a long OBS WebSocket password; he did not know the camera login; "bench Form 4" meant nothing to him; after the OBS stop he asked "what am I doing now?".

## What changed
1. `bootstrap.sh`: `boot_obs_ws_password` reads `server_password` from `~/Library/Application Support/obs-studio/plugin_config/obs-websocket/config.json` when `auth_required` is true and the password is set; then the OBS password question is skipped and the report says `read from OBS (names only): OBS_WS_PASSWORD`. Otherwise it asks as before.
2. `bootstrap.sh`: a `NEXT:` line after `STOPPED HERE`; the code prompt says to message Anna on Slack; camera login prompt explains what it is; power strip prompt drops "bench Form 4".
3. `docs/setup/index.html`: code by Slack direct message instead of a phone call; OBS password usually not asked; camera login explained. Docs INSTALL, RUNBOOK 8.2, NEW-PROPERTY match.
4. Tests: three new in `test/bootstrap.test.js`, one assertion in `test/bootstrap-prep.test.js`, setup page test updated.

## Check these
- The password never reaches the screen, a command line (`ps`), a log, or the report. `plutil -extract ... raw` on JSON: what does it print for a boolean, for a password with `=`, quotes, spaces, unicode, a trailing newline? Does a password with special characters survive into the settings file the same way a typed one does?
- `set -euo pipefail`: can any new line stop the script on a Mini with no `config.json`, an unreadable one, a broken JSON file, or `auth_required` missing?
- The report line under `set -u` when the script stops before `OBS_PW_READ` is set.
- A stale password: OBS's file says one thing, OBS's running server another (changed without saving). What does Robbie see, and is it worse than today?
- obs-websocket source (`src/Config.cpp`, `GetModuleConfigPath("config.json")`): is the path right for OBS 32 on macOS? Older 5.0 kept it in `global.ini`: does that matter for the release Homebrew installs?
- Code by Slack: the page, docs and prompts agree everywhere; no place still says phone or "never Slack" (the florence-1 worksheet is a historical record of a finished install and was left alone on purpose: say if you disagree).
- The bootstrap change only reaches a Mini through a new release (re-stamp, new GitHub release, move `INSTALL_MINI_RELEASE` in es-site-edge). Is that written anywhere a reader would find it?

## Tests
`npm test` (full suite; long). Report counts and any failure in full.

Builder's run (2026-12-14, machine load 20–160 from other sessions): touched files `bootstrap.test.js`, `bootstrap-prep.test.js`, `setup-page.test.js` run one at a time: 60 tests, 59 pass, 0 fail (1 skipped). Full suite in parallel: 10 fail. Two of those were in `bootstrap.test.js`: the ps check reads every process on the machine, and another worktree's `bootstrap-prep` run had `--code K7QP-4M2X` on its command line. The new OBS test also passed `--code CODE` itself; it now types the code. The other eight (agent-*, digest-auth, rtsp-capture) are timing tests that change between runs. `a forced RTSP outage mid-take…` fails on the clean base commit too. Check: do these pass on a quiet machine? Is the machine-wide ps check a known weakness to note?
