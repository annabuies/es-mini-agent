# The room comes back by itself after a power cut

Nothing here is proven on a real Mini yet.

## What happens

1. **At boot, before login:** `obs-preboot.sh` (LaunchDaemon `com.es.obs-preboot`, runs as the Mini's user, not root) moves OBS crash markers from before this boot into the archive. Nothing is deleted.
2. **Only the launcher opens OBS:** the installer empties and locks both macOS "apps to reopen" lists.
3. **At a cold login** the launcher waits for the audio devices OBS opened last time, then opens OBS anyway. The limit is 90 s of waiting, device listings included (about 95 s at most when macOS does not answer). The time is added up step by step, so if the Mac's clock jumps during the wait, OBS is not held closed and the wait does not end early (a jump forward of 5 s or less still counts as waiting).
4. **If OBS is still at the Safe Mode question** at a cold login: normal quit, then force quit, only while the logs show it has not finished starting (below). Then one launch.
5. **The agent checks the sound speed** and sets the interface back to 48000 Hz if it came back different (below).
6. **The heartbeat reports it.**
7. **A camera that comes back gets preset 1** (look `1`), that camera only.
8. **If OBS still does not answer**, the op `obs_recover` runs the launcher again without a visit.

## Sound speed (`audio-rate.js`)

On bench-1 the interface came back at 96000 Hz after a power cut with Loopback at 48000 Hz, minutes after it had been set to 48000 by hand (29 Dec 2026). So the agent does not set it once. It reads both rates every 10 s for the first 3 minutes, then about every minute (so also after the interface reappears), when a preview starts, and when the install line runs (with the agent running, the line leaves the change to the agent and waits for it, up to 65 s). Only the Audient interface is ever written.

The `diag` op answers `audio_rate.state`. The heartbeat adds `iface.fix` only while something is wrong (`waiting`, `stuck`, `unsupported`), and `iface.set_at` once the agent has changed it back.

| State | Meaning |
| --- | --- |
| `ok` | The interface is at 48000 Hz |
| `set` | The agent changed it back; `iface.set_at` says when |
| `waiting` | It differs, but a take is on, or OBS runs and could not be asked whether it records (not reachable, wrong password, or master recording off and no take stopped since the agent started) |
| `stuck` | Something keeps putting it back. The agent stops after 6 changes in an hour |
| `unsupported`, `no_interface`, `unreadable` | It cannot be set to 48000, is not connected, or macOS did not answer |

A Start does not wait for this: a change that is still on its way is stopped. A take that starts while the speed is changing carries `sound_switching` in its `audio_health` (plus `sound_not_48000` if it did not come back), and the start reply says `mics_switching_speed`. `AUDIO_RATE_FIX=0` in the agent's environment switches it off. Not proven on hardware: that macOS lets the agent change the rate under launchd, and whether OBS has to reopen its inputs afterwards.

## Restart the sound from far away

The op `audio_evo` with `{"action":"restart"}` changes the interface to another speed and back, which restarts its USB stream. It is refused during a take. It answers with the speeds before and after and the mic check. Not proven on a stuck interface. The app has no button for it yet, so it is queued by hand.

## Preset 1 when a camera comes back (`camera-comeback.js`)

The camera check runs about every 60 s. A camera that goes from down (or unknown: the first check after the agent starts) to answering gets look `1`, through the same queue as people's looks. A camera that was answering counts as down only after two checks in a row miss it, at least 30 s apart; the heartbeat still reports a single miss.

| Case | What happens |
| --- | --- |
| A take is starting, running or paused | Nothing, and nothing is saved up for after the take |
| A Start arrives while the recall is on the wire or the camera is still travelling | The take begins after the recall answers (on the relay, also any recall already queued behind it) plus the look settle time (`LOOK_SETTLE_MS`, default 4 s, at most 15 s). No settle wait if no camera answered the recall with ok |
| OBS says it is recording (the agent can restart in the middle of a take) | Nothing |
| OBS gives no answer (still starting after a power cut) | Nothing yet. Asked again at each check, for up to 10 minutes |
| A person's look in the last 2 minutes | Nothing. The room iPad's own automatic look counts as a person's; the comeback recall does not |
| The looks config has not arrived | The camera is held until it does |
| No looks, or no look `1` | Nothing. `last_state.look_skipped` = `no_looks` until look `1` exists |

A recall or a look takes 3 s at most, connecting included. A relay Start first holds the relay loop until the recalls and looks already queued have answered. While it then waits for the camera to settle, status, previews and a person's look are answered at once, until a Stop, cancel or pause is queued behind the Start: from then on they wait too. A look moves the camera, and the Start waits for its answer (not its settle time), so each shot tapped can add up to 3 s. Stop, cancel and pause stay behind the Start. A relay Start can then take longer than the 6.5 s the relay waits: the app shows "Checking Start" and picks up the take if the Mini answers within 3 minutes; after that it says unavailable. It does not start a second one.

A comeback recall is not refused while a take is uploading (a person's look is): after a power cut the last take is often still uploading.

## Op `obs_recover` (`obs-recover.js`)

Relay queue only, like `remote_access`: the local HTTP route answers `not_found`. No payload. It runs off the poll loop, one run at a time (a second request gets the same answer), for at most 4 minutes. The database change that lets the app queue it (0169) is separate.

Answer: `{ ok: true, result }` or `{ ok: false, error }`.

| Value | Meaning |
| --- | --- |
| `already_ready` | OBS answers, or the launcher left a started OBS running and it then answered. Nothing was stopped |
| `started` | OBS was not open; it is now |
| `recovered`, `force_quit_recovered` | OBS was stuck at the Safe Mode question; it was quit and opened again |
| `recording`, `paused`, `uploading` | Refused, nothing run |
| `stuck_dialog`, `safe_mode` | Someone has to answer OBS at the Mini |
| `not_found` | OBS is not installed (or this is a machine without OBS) |
| `unsupported` | The installed launcher is missing or has no `--recover`: run the one-line update on the Mini. The agent also answers this to any relay op it does not know, and runs nothing. An app without the matching change shows a plain failure |
| `busy` | Another launcher run (the login one) is in progress; try again |
| `failed` | Ran out of time, or OBS is open but does not answer. See `obs-launcher.log` on the Mini |

The launcher's own proofs still apply: before the normal quit, and again before a force quit, OBS's own log (found by its name, the time OBS opened it, up to 30 s after it started) and every log written since OBS started must show the Safe Mode question and nothing past it. A log that is past it, or cannot be read, leaves OBS running. While it runs, the op `update` is refused (`obs_recover_running`).

## Heartbeat

`last_state.obs = { ws, st, aud, at, v, mac }` and `last_state.iface = { ok, r, l, fix, set_at }`. Both are absent until the first sample (15 s after the agent starts); `at`, `v`, `mac` are left out when unknown.

- `obs.at` is the time of the launcher's **last start check**, not the moment OBS opened.
- `obs.st` is what that check found. It is not refreshed afterwards: read `ws` for whether OBS answers now.
- `obs.aud` is null when the launcher did not wait (not a cold login, or no device names known yet).

The Worker drops a `last_state` over 2048 bytes. When it gets close, blocks go in this order: `remote_access`, the sound speed fields (`iface.fix`, `iface.set_at`), mic routes, signal channels, per-mic detail. `obs` and `iface` are never dropped. In the tested worst case (1945 bytes) `remote_access` and the mic routes are dropped.

## How each file reaches a Mini

| File | New install | Mini already installed | Mac password |
| --- | --- | --- | --- |
| `server.js`, `heartbeat-state.js`, `room-state.js`, `camera-comeback.js`, `obs-recover.js` | release package | one-line update, or op `update` once on `main` | no |
| `audio-rate.js`, `mic-watch.js`, the other agent modules | release package | op `update` once on `main`, or the one-line update | no |
| `obs-launcher.sh` | release package (`--obs-launcher`) | one-line update only. `update` never copies it | no |
| `obs-preboot.sh`, `com.es.obs-preboot.plist` | release package, installer | one-line update, typed in Terminal on the Mini (Screen Sharing works) | yes |
| Locking the reopen lists | installer | same one-line update | yes |
| `bootstrap.sh` (now refreshes an existing launcher) | release asset | release asset | no |

All of it needs a new release (version bump, package, `bootstrap.sh`, install pin). After `update` alone, a Mini keeps its old launcher and `obs.st` stays null.

## Pull-the-plug test (every new Mini, and after this release)

With nothing booked: leave OBS open and idle, unplug the Mini and the cameras, plug them back in, touch nothing. Pass, within 3 minutes: `obs.ws` is 1, `obs.st` is `started`, `recovered` or `force_quit_recovered`, `obs.aud` is not `missing`, `iface.ok` is 1. Within about 2 minutes of OBS answering, every camera is at preset 1.

The sound passes only when both are true:

1. `iface.r` equals `iface.l` in a heartbeat sent after the power came back, and there is no `iface.fix`.
2. Someone speaks into each mic and it is heard: a short test recording played back, or each mic's live level moving as they talk. `iface.ok` is 1 while the interface is listed, even when it sends nothing.

## Known limits

- FileVault on: the boot job cannot run before login; the launcher's force quit still covers it.
- macOS 27's reopen list may need Full Disk Access for Terminal; the install report says so.
- A stuck OBS is left for someone at the Mini when its logs cannot prove it. After the Mini's clock has been set back, that is while a healthy run's log still carries a time after this OBS started, or when OBS deleted its own new log (it keeps 10 and drops the first by name). It is also the case after a time zone change since OBS started.
- Audio device names come from OBS's last logs, so the first boot after an install may not wait, and a replaced device is waited for (90 s) until old logs age out.
- A device that is missing is named in `obs-launcher.log` and its state file, not in the heartbeat.
- The EVO 8 keeps its gain, so nothing here touches gain.
- A camera-only power cut under about a minute does not get preset 1 back. The check runs about every 60 s and a camera counts as gone only after two misses, so with the Mini still on, that camera stays at its home position until a shot is recalled. Between about one and two minutes it depends on when the checks fall; from about two minutes the cut is always noticed. When the Mini loses power too, every camera in look 1 gets preset 1, unless a case in the table applies.
- Two missed checks in a row in an idle room, for example a longer network blip, move that camera back to preset 1.
- A recall that timed out on every camera counts as failed: a Start does not wait, although a camera may still have received it.
- A camera that answers before it has finished homing may not hold the preset; a failed recall is not retried.
- The agent does not remember a person's look across its own restart.
- With `MASTER_RECORD=0` OBS cannot confirm that nothing is recording, so no comeback recall happens.
- An agent restart during `obs_recover` ends the run, and that request gets no answer.
