# Install or update a Mac mini

One line in Terminal installs a fresh Mac mini or updates an existing one. Underneath it is installer v2: a **pinned, hash-verified release** in its own folder. It keeps every setting, backs up first, checks the result, and can roll back.

- New property, from "signed" to "first take": [NEW-PROPERTY.md](NEW-PROPERTY.md).
- The setup page for the person in the room: [setup/index.html](setup/index.html).
- Cameras, OBS scenes and plugins (GUI steps a person does): [../SETUP-MAC-MINI.md](../SETUP-MAC-MINI.md) steps 2–5.
- Live steps for Anna (release, codes, deploys): [RUNBOOK-one-stop-install.md](RUNBOOK-one-stop-install.md).

**Never** use the old `bash <(curl …/main/install.sh)` one-liner, `update`, or self-update to switch runtimes. `main` is only what the `update` op would pull, and `update` is never queued (see Known limits).

> **Proposed, not agreed yet:** allow one reviewed exception. `update` may be queued when `main` differs from what the Mini runs only by a reviewed change, bench-1 has taken it first, and nothing is booked. It is how [remote access](REMOTE-ACCESS.md) reaches a Mini without a visit. It still never switches runtimes.

---

## One line

Do this in **Terminal on the Mac mini itself** (not over SSH). For an update, pick a time with **nothing booked for about 30 minutes**.

**Update an existing Mini:**

```bash
curl -fsSL https://evrybdystudios.com/install/mini | bash
```

**Brand-new Mini.** Anna adds the room in the cloud first.

```bash
curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --code
```

The first run does the Mac's prep: it asks for the Mac password once, then installs what is missing (Homebrew, Node 22 or higher, ffmpeg, the OBS app) and sets the Mini to start again after a power cut. It prints one `ok`, `warn` or `missing` line per need. If OBS's own setup is missing, it stops there (`STOPPED HERE`) with three by-hand steps: the two plugins (Source Record, DistroAV) and the NDI runtime DistroAV loads (`libndi.dylib`), the WebSocket password on port 4455, and the camera sources. No setup code is used yet.

**Run the same line again** after that. Now it asks for the code. Anna makes it for that room and sends it in a Slack direct message; it works once and expires (24 hours unless she sets another time; she uses 1 hour). Then it asks for the room settings: the OBS recording folder, the OBS WebSocket password (not asked when OBS has one saved: the starter reads it from OBS's own `plugin_config/obs-websocket/config.json`), the camera web login, and the power strip only if Anna set one up with you. Passwords are typed hidden. Press Return to skip one. You can also put the code after `--code`; it works only once, so it being in Terminal history is harmless.

**See what a Mac has and lacks** (changes nothing, needs no code, no password):

```bash
curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --check
```

Then, on an install or update:

1. Read the plan it prints, **type `yes`**, press Return.
2. Wait about a minute. If macOS asks whether Terminal may control System Events, click **Allow** (the line waits 30 seconds, then goes on without it). The end says `DONE` and then one block, `ES MINI STARTER REPORT`.
3. **Send Anna everything between `===== ES MINI STARTER REPORT =====` and `===== END OF REPORT =====`.** The `rollback:` line is inside it. It has names, versions and folders only, never a password, key or code.

| It ends with | Means | Do |
|---|---|---|
| `DONE` | the agent is installed (or already was); the relay line says what happened to the preview relay | send Anna the report |
| `STOPPED: nothing was changed` | a check failed before anything was touched (busy room, bad code, no internet, password not accepted) | read the `[error]` line, fix it, run the same line again |
| `STOPPED: the agent was not installed` | the prep installed something, or the cloud accepted the setup code, and then a check failed. If it also says the setup code is used up, get a new one | read the `[error]` line, fix it, run the same line again |
| `STOPPED HERE` | new Mini: OBS still needs its own setup. The code was not used | do the three steps it prints, run the same line again |
| `INSTALL FAILED` | the agent did not read back; it was put back on the old version automatically | send Anna the whole window |
| `AGENT DONE, RELAY FAILED` | the agent is fine; only the preview relay failed (it never touches the agent) | send Anna the whole window |

**The read-back lines.** After a finished install or update, `ES MINI STARTER REPORT` ends with one line per thing a visit used to find by eye, read by the installed agent's `room-report.js` (it changes nothing): OBS version, how OBS last started, macOS, the audio interface and both sample rates, the mics OBS has against the room's list, the NDI runtime, whether the recording shares the stream's encoder, restart after a power cut, and the boot job. Each says `ok`, `wrong`, `missing` or `not checked`. `ok` covers only what was read: sound is proven by the test take, never by this report. The room's people limit is set in the app and always reads `not checked`. With OBS closed, its three lines read `not checked`: open OBS and run the line again. The stream server and key are never asked for.

**Sound speed and Login Items.** A finished install or update also sets the audio interface to 48000 Hz when it differs (`sound speed:`), and takes OBS out of Login Items (`login items:`), because only the launcher may open OBS. Where macOS does not allow that, the line names the clicks. A dry run, a rollback or a stopped install touches neither.

Other options (after `bash -s --`): `--check` (above). `--dry-run` checks everything and changes nothing (it uses no code). `--no-relay` skips the relay. A Mini that runs a newer agent than the release is left alone (`STOPPED: nothing was changed`); `--allow-older` installs over it, only when Anna says so. `--rollback` puts the previous agent back. `--help` lists them.

**Put OBS settings back.** Every install or update of a set-up Mini saves a verified copy of OBS's settings first. A brand-new install has nothing to save yet, so run the update line once more after the test take. When OBS was changed by hand or lost its settings, quit OBS, then:

```bash
curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --list-obs-backups
curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --restore-obs
```

The first lists the copies (folder, date, room, whether each checks out). The second shows that list, then puts back the newest install copy that checks out, or the folder you name after `--restore-obs`. **Every run saves what is there, good or not**, so a copy saved after OBS was already wrong is wrong too: name an older one then. It asks for `yes`. It refuses while something is recording, paused or uploading, while OBS is open or its launcher is at work, or when the copy fails its hashes. While it copies it holds the launcher's lock, so no login or Recover OBS run opens OBS; if OBS was opened anyway, it says `NOT RESTORED` and gives the line to run again. Do not open OBS until it says `OBS SETTINGS RESTORED`. The settings from just before are saved to `~/es-backups/obs-<time>/` first, and the report names that folder: the same command with it undoes the restore. Nothing is deleted, plugins and logs are left as they are, and no file contents are printed. A copy from another room brings that room's cameras and stream settings (it warns). An OBS WebSocket password changed since the copy comes back old.

**A Mini without the OBS login launcher** saves no copy on a second run: it says `ALREADY INSTALLED`. A copy is there only when the report says `OBS settings backup: copied and verified`.

**What happens underneath.** The line fetches `bootstrap.sh`: `evrybdystudios.com/install/mini` redirects to the `bootstrap.sh` of **one pinned release** (`INSTALL_MINI_RELEASE` in the es-site-edge Worker, changed only in a reviewed release step; never GitHub's "latest"). The release's values are stamped into it. It:

1. checks macOS, Apple silicon, not sudo, and a terminal to answer in;
2. on a new Mini only, does the prep above. Homebrew's installer comes from Homebrew's own address (`raw.githubusercontent.com/Homebrew/install/HEAD/install.sh`): it is the one download the release does not pin. Everything else comes through `brew` or the release;
3. downloads that release's `install.sh` and refuses it unless its SHA-256 matches;
4. on a new Mini, trades the code once at `POST https://api.evrybdystudios.com/api/mini-enroll` for the room's settings, written to a mode-600 temp file that is deleted on every exit;
5. runs `install.sh` (with `--obs-launcher` on a new Mini), whose report is unchanged;
6. installs the preview relay if Anna has copied its certificate into `~/es-preview-certs-inbox`;
7. prints one summary.

Exit codes: 0 done, 1 stopped before the agent was installed, 2 install failed, 3 agent done but relay failed, 4 OBS still needs its setup. With `--check`: 0 nothing missing, 1 something missing.

A code on a Mini that is already set up is refused before it is sent. An update installs nothing new on the Mac and asks no room settings: `install.sh` keeps every existing one.

**If the short address is down or blocked:** the same starter is at `https://github.com/annabuies/es-mini-agent/releases/download/v<VERSION>/bootstrap.sh` (same `| bash`), where `<VERSION>` is the pinned release Anna names. Do not use `releases/latest`. Without GitHub, use the long line or "No GitHub at the property" below.

---

## Fallback: the long line (no starter)

### For Robbie: update the Mini in 3 steps

Do this in **Terminal on the Mac mini itself** (not over SSH, not from another computer). Pick a time with **nothing booked for about 30 minutes**.

1. **Paste the one line Anna sends you** into Terminal and press Return. It looks like this (Anna fills in the values):

   ```bash
   cd ~/Downloads && curl -fsSLO https://github.com/annabuies/es-mini-agent/releases/download/v<VERSION>/install.sh && echo "<INSTALLER_SHA256>  install.sh" | shasum -a 256 -c && ES_MINI_VERSION=<VERSION> ES_MINI_COMMIT=<COMMIT> ES_MINI_TAR_SHA256=<TAR_SHA256> /bin/bash install.sh
   ```

   If macOS asks "Terminal would like to access files in your Documents folder", click **Allow**. That lets the installer back up the old version.

2. **Read the plan it prints, then type `yes`** and press Return. Then wait about a minute. The last lines must say:

   ```
   SUCCESS: agent <VERSION> is running from /Users/<you>/es-mini-agent-runtimes/<VERSION>-<commit>
   ===== ES MINI INSTALL REPORT =====
   (the block's lines, down to the closing =====)
   ```

   If it says **STOPPED**, nothing was changed. Read the line above it (for example "the agent is RECORDING": wait for the room to be free) and run the same line again. If it says **FAILURE, ROLLED BACK**, the Mini is back on the old version: send Anna the whole window.

3. **Send Anna everything from `===== ES MINI INSTALL REPORT =====` to the closing `=====`.** It contains names, versions and folders only, never a password or key.

**To undo** (any time later, when nothing is recording), paste the `rollback:` line from the report. It looks like:

```bash
/bin/bash ~/es-backups/mini-<time>/install.sh --rollback ~/es-backups/mini-<time>
```

It must end with `ROLLED BACK` and the old version number.

---

## For Anna: produce the command

1. **Package** (repo, no network). For the current release, 2026.11.09-1 (agent `d63bf49`), from a checkout of the reviewed commit:

   ```bash
   /bin/bash scripts/build-mini-package.sh "$PWD" "$HOME/code/_worktrees/es-mini-pkg" d63bf49 2026.11.09-1 HEAD && cat "$HOME/code/_worktrees/es-mini-pkg/RELEASE.txt"
   ```

   Expect `files=29 modules=23` and `tar_sha256=550e4f55a3e77e73829962ccf4f8400cdd5e27dffe8886c0e2a7a8b05cc50291` (the published asset's hash, rebuilt 2026-12-07). The script refuses a version that is not the commit's `package.json` / `AGENT_VERSION`.

2. **Release** (after an audit GO): a GitHub release `v<VERSION>` on the package commit with the tar, `SHA256SUMS-files-<VERSION>.txt` and `install.sh` from the reviewed installer commit, plus `bootstrap.sh` and `relay-kit-<VERSION>.tar` for the one line ([RUNBOOK-one-stop-install.md](RUNBOOK-one-stop-install.md) step 4). The repo is public, so the assets need no login.

3. **Fill the command** from step 1 above:
   - `<VERSION>` = `version=` from `RELEASE.txt`.
   - `<COMMIT>` = the full `commit=` value.
   - `<TAR_SHA256>` = the `tar_sha256=` value.
   - `<INSTALLER_SHA256>` = `shasum -a 256 install.sh` of the exact file uploaded as the release asset.

   The installer itself is pinned too: the `shasum -c` step refuses a changed `install.sh` before it runs.

4. **Check the report** Robbie sends back:

   | Line | Must show |
   |---|---|
   | `result:` | `SUCCESS` |
   | `agent:` | `<old> -> <VERSION>` |
   | `commit:` | the full commit you filled in |
   | `folder:` | `~/es-mini-agent-runtimes/<VERSION>-<c7>` (never under `~/Documents`) |
   | `env keys (N):` | the same names (and count) as before the install; for bench-1 on 2026-11-06 that is the 22 names in the S6 runbook V5 list |
   | `env keys changed:` | `none` (or exactly the keys you asked to change) |
   | `plist fields changed:` | `StandardErrorPath StandardOutPath WorkingDirectory` (plus `ProgramArguments` only if Node moved) |
   | `old runtime backup:` | `copied and verified (…)`. "not readable" means it ran over SSH or Robbie clicked Don't Allow: the plist is still backed up, rollback still works |
   | `warnings:` | read each one |

   Then confirm in the cloud: `sb os "select building_id, agent_version, agent_commit, last_seen_at from studios.fleet_buildings order by 1"` shows the new `agent_version` and the full `agent_commit` within 2 minutes. The installer writes `update-state.json` in the new folder, so the heartbeat reports the real commit instead of the stale `05e659ca…`.

### No GitHub at the property

Copy `install.sh`, the tar and `SHA256SUMS-files-<VERSION>.txt` to the Mini's `~/Downloads` (AirDrop or USB), then in Terminal:

```bash
cd ~/Downloads && echo "<INSTALLER_SHA256>  install.sh" | shasum -a 256 -c && ES_MINI_VERSION=<VERSION> ES_MINI_COMMIT=<COMMIT> ES_MINI_TAR_SHA256=<TAR_SHA256> ES_MINI_TAR=$HOME/Downloads/es-mini-agent-<VERSION>-<c7>.tar /bin/bash install.sh
```

The same hash checks apply. The sums file is found next to the tar.

### Fresh Mini

Put the property's values in a file (from the worksheet; see [NEW-PROPERTY.md](NEW-PROPERTY.md)), one `KEY=VALUE` per line, then `chmod 600` it. The installer reads it literally (it is never run as shell code, so `$` and backticks in a password are safe) and never prints a value.

```bash
chmod 600 ~/es-mini.env && ES_MINI_CONFIG=$HOME/es-mini.env ES_MINI_VERSION=<VERSION> ES_MINI_COMMIT=<COMMIT> ES_MINI_TAR_SHA256=<TAR_SHA256> /bin/bash ~/Downloads/install.sh --obs-launcher
```

Required: `BUILDING_ID`, `RECORD_CONTROL_KEY`. Defaults added when absent: `PORT=8787`, `RECORD_POLL_URL=https://api.evrybdystudios.com`, `OBS_WS_URL=ws://127.0.0.1:4455`, `FFMPEG_BIN` (where ffmpeg was found). Delete the file after a SUCCESS; the values now live only in the plist (mode 600).

---

## What the installer does

| Step | What | Stops when |
|---|---|---|
| Preflight | macOS, arch, Homebrew, Node ≥ 22 (plist node first, then `/opt/homebrew/bin`, `/usr/local/bin`, PATH), ffmpeg/ffprobe, OBS version, `source-record` + `distroav` plugins, FileVault, `pmset` autorestart, free disk ≥ 20 GiB | Node missing (and Homebrew can't install it); Homebrew, OBS, a plugin or disk space missing (unless `--advise-only`). Missing ffmpeg is installed with Homebrew, otherwise a warning. FileVault and auto-restart are only reported. |
| Busy guard | `GET /health` → `ok:true`, `recording:false`, `paused:false`; authenticated `POST /record/status` → `uploads.queued == 0`, `uploads.active == null`, `uploads.proxies_pending == 0`. Runs at the start **and again just before the swap** | any of those; a plist with no agent answering (`--agent-down-ok` overrides, Anna only); something on the port with no plist |
| Verify | tar SHA-256 = `ES_MINI_TAR_SHA256`; every entry under `es-mini-agent-<V>-<c7>/`, no `..`; file count = sums lines; every file `shasum -c` OK; `node --check` every module in `modules.txt`; `server.js` declares `AGENT_VERSION = '<V>'` | any mismatch. Nothing has been written yet. |
| Plan | plist → JSON (`plutil`), keep **every** key, set `WorkingDirectory`, `StandardOutPath`, `StandardErrorPath`, `ProgramArguments[0]`, apply `ES_MINI_CONFIG` then `--set`; back to XML, `plutil -lint`; diff old vs new | a key would be dropped, a key not asked for would change, any other plist field would change, `BUILDING_ID`/`RECORD_CONTROL_KEY` empty |
| Confirm | prints the plan; asks for `yes` (`--yes` skips) | anything but `yes` |
| Backup | `~/es-backups/mini-<UTC>/` (mode 700): both LaunchAgent plists + `plists.sha256`, the launcher script, the old runtime folder (`live.sha256`, logs copied not hashed), `~/Library/Application Support/obs-studio` (`obs-studio.sha256`, logs/crashes/sentinels not hashed), a copy of `install.sh`, `MANIFEST.txt` | a plist or runtime copy fails `shasum -c` |
| Place | `~/es-mini-agent-runtimes/<V>-<c7>/` (an older folder of that name is set aside, never deleted); `.cam-golden.json` carried over; `update-state.json` written with the commit. Not carried: `.r2-uploads`, the old `update-state.json`, logs | |
| Swap | `launchctl unload`, new plist (mode 600, temp file + `mv`), `launchctl load`; `--obs-launcher` refreshes the launcher from the new folder | `load` fails → automatic rollback |
| Readback | within 60 s `/health` ok; `diag` `version.agent == V` and `version.commit == ES_MINI_COMMIT`; exactly one `node server.js` with cwd = new folder and none left in the old; `launchctl list` shows `com.es.mini-agent` (and `com.es.obs-launcher` if its plist exists); same pid after 10 s; `agent.error.log` has no `Cannot find module`/`SyntaxError`/`ReferenceError`; `agent.log` has the `relay: polling` start line and no `poll GET 401/403` | any failure → automatic rollback to the backup just made, then exit 1. A relay 5xx/network error is a warning only. |
| Report | key **names**, versions, folders, backup path, warnings, the rollback line; saved as `REPORT.txt` in the backup | |

Same version already running from the same folder, no `--set`, no `--obs-launcher`: it reads back and prints `ALREADY INSTALLED`, with no backup and no restart. `--dry-run` runs preflight, busy guard, verify and plan in a temp folder and writes nothing.

`--rollback [dir]`: busy guard (an agent that is down is allowed), restore that backup's plist byte for byte (and the OBS launcher's plist and script, each if it differs), reload, read back the version recorded in `MANIFEST.txt`. The old folder was never touched, so this is enough. What stays: the boot cleanup job (`com.es.obs-preboot`), the locked reopen lists, session restore off, and the OBS settings (`--restore-obs`).

`--local` (Anna's bench only): packages this checkout's committed HEAD with `scripts/build-mini-package.sh` and installs that, pinned to its own hash. It never touches the network and never reads `main`.

**TCC (macOS privacy).** Bash started over SSH, or by launchd, cannot read `~/Documents`. Over SSH the installer still backs up the plist (always readable) and records `old runtime folder not readable`, and rollback still works. For the full backup, run it in Terminal on the Mini and click Allow.

---

## Compatibility: Mini 2026.11.05-1 on the live backend (checked 2026-11-06)

Live, read-only: Worker version `266905e7-ccda-4330-9337-63106428d263` (2026-11-05 12:11Z, `cf es wrangler deployments list`). The deployment has no commit message; the post-TF48 ledger maps it to es-os-app `477be4e`, which is what was read below. Honeybook Trigger `20261105.1` = `df7d1aa`.

| Check | Result | Evidence |
|---|---|---|
| Every op the live Worker can enqueue is handled by the Mini | **Yes.** The Worker inserts into `record_commands` in two places only: `api/record.js:1967` (after the allowlist at `:1551`: `start stop cancel status pause resume preview_start preview_stop preview_cam1-3 diag look`, with `start_check` answered at `:1596-1625` and never inserted) and `lib/auto-stop.js:124` (`op: 'stop'`, `:117`). All of these are in the Mini's `VALID_OPS` (`server.js:2305` at `20230f2`). | `git show 477be4e:api/record.js`, `git grep record_commands 477be4e` |
| Other live enqueuers | Honeybook `src/lib/room-power.ts:105` enqueues `op: "power"` for agents ≥ `MIN_POWER_AGENT_VERSION = "2026.09.28-2"` (`:24`); `2026.11.05-1` passes, and `power` is in `VALID_OPS`. | `git show df7d1aa:src/lib/room-power.ts` |
| `mic_check` | **Never enqueued** by the live Worker: it is not in the `:1551` allowlist and not in any other insert. On 2026.11.05-1 it stays inert until app #72 and migration 0124 are live. Nothing else in the Mini depends on them. | same |
| Heartbeat `last_state` stays under 2048 bytes | **Yes, by construction.** The Worker drops a `state` over 2048 bytes (`api/record.js:974`, stores `{}`). The Mini's `heartbeatStateJson` (`heartbeat-state.js:122-135`, cap `:8`) drops routes, then per-channel detail, then per-mic detail to fit. The 11-05 ledger measured 2024 bytes worst case. | code |
| Heartbeat version/commit | `server.js:2646-2647` sends `v=<AGENT_VERSION>` and `c=<update-state.json commit>`; the Worker PATCHes `agent_version`/`agent_commit` (`api/record.js:979-987`). The plan cited `:657-661`; at `477be4e` it is `:965-990`. | code |
| `update` op | Still pulls GitHub `main` (`self-update.js`). It refuses while recording or uploading (`server.js:1413-1418`). **Never queue it.** It is not in the Worker allowlist, so only a manual SQL insert could queue it. | code |

Proposed, not agreed yet: the "never queue" in the `update` row above is about unpinned code from `main`, not about the package install, where `update` does work ([REMOTE-ACCESS.md](REMOTE-ACCESS.md), "Self-update on a package-installed Mini").

## Known limits

1. **The shared `RECORD_CONTROL_KEY`** is used by `bench-1` (set up before room keys) and by ops. A Mini set up with a code gets its **own** room key, and the Worker refuses the shared key for that building from then on (es-os-app `api/mini-enroll.js`, `api/record.js`). So **never redeem a code for a room whose Mini runs on the shared key**: that Mini stops taking commands until it is set up again. Rotating the shared key means re-running the installer on every Mini that uses it, with the new key in `ES_MINI_CONFIG` (mode 600; never on the command line).
2. **Login policy.** A user LaunchAgent runs only while that user is logged in. After a power cut, `autorestart 1` boots the Mini, but recording resumes only after login (FileVault off + automatic login, or a person). The installer reports FileVault and auto-restart; it never changes them.
3. **TCC** as above.
4. **`update` still pulls `main`.** Until it is redesigned, merge Mini PRs only after the package install is verified, and never queue `update`. *Proposed, not agreed yet:* the exception under the title of this page. After an `update`, running the old release's installer again stops with "no longer matches the package".
5. `install.sh` installs only Node and ffmpeg through Homebrew. Homebrew itself and the OBS app are installed by the one line's prep on a new Mini (`bootstrap.sh`), not by the long line. The OBS plugins, WebSocket and sources are always by hand (`SETUP-MAC-MINI.md`).

### One-line starter (2026-11-09)

6. **A code is used up as soon as the cloud answers.** If `install.sh` then stops (for example under 20 GB free), ask for a new code.
7. **A second live room** still meets these in the es-os-app Worker (checked 2026-12-07): one booking calendar for all rooms (`lib/availability.js:65-69`); `RECORD_TARGET_BUILDING_ID` is one value, used for the ops key (`lib/authz.js:177-184`); and once there are two physical rooms, a member with no booking resolves to no room (`lib/authz.js:197-199`). Each is Anna's decision ([setup/florence-1-WORKSHEET.md](setup/florence-1-WORKSHEET.md)).
8. **The downgrade stop is in the starter only.** On a set-up Mini the starter reads the installed agent's version from its own `server.js` and stops, before any download, when its release is older (`--allow-older` goes back on purpose). When the version cannot be read it warns `installed version: not checked` and goes on. It cannot protect a Mini from a starter released before it (the pinned release must never be older than what the Minis run), nor the long `install.sh` line, which installs whatever it is given. `fleet_releases.is_latest` is set separately, by hand.
9. **The starter itself has no hash check.** Trust comes from HTTPS to `evrybdystudios.com` and `github.com`, as with Homebrew or Claude Code. Everything it downloads is checked against hashes stamped at release.
10. **A code typed after `--code` sits in shell history and in `ps`** until the run ends (the prep can take many minutes first). It works once and expires. Bare `--code` (it asks) keeps it out of both; every command on the setup page is the bare form.
11. **The prep is proven with stubs only** until the first new Mini is set up ([RUNBOOK-one-stop-install.md](RUNBOOK-one-stop-install.md) step 8).
12. **Restoring OBS settings** (`--restore-obs`). Files added after the copy stay. A person opening and quitting OBS again during the copy is not seen. Ctrl-C or a closed window part way leaves the settings mixed with no message (run the same command again). If the copy fails part way and the undo fails too (disk still full), the second message names the mixed copy: use the first `obs-` folder. A settings file that is a symlink is replaced by a plain file and is not in the saved copy. A file where a folder should be, or the reverse, stops part way and can leave a `.es-new.<number>` file. A settings file with a backslash in its name blocks every restore.
13. **The report's read-back** knows the Audient EVO only, never checks the people limit and never proves sound.
14. **Ctrl-C while the starter waits for the remote access sign-in** ends it with no report; on a new Mini it may not say that the setup code is used up. Press Return instead.
15. **A plain update on a Mini that needs a sign-in** (or was blocked for a wrong account) shows the link again and waits up to 5 minutes. Press Return to go on.
16. **Another account or tailnet on a signed-in Mini** changes nothing from the starter. That includes naming its own tailnet for the first time: give `--remote-tailnet` at the first set-up. Remove remote access first ([REMOTE-ACCESS.md](REMOTE-ACCESS.md)).
