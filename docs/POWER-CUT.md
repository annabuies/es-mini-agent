# The room comes back by itself after a power cut

Nothing here is proven on a real Mini yet.

## What happens

1. **At boot, before login:** `obs-preboot.sh` (LaunchDaemon `com.es.obs-preboot`, runs as the Mini's user, not root) moves OBS crash markers from before this boot into the archive. Nothing is deleted.
2. **Only the launcher opens OBS:** the installer empties and locks both macOS "apps to reopen" lists.
3. **At a cold login** the launcher waits up to 90 s for the audio devices OBS opened last time, then opens OBS anyway.
4. **If OBS is still at the Safe Mode question** at a cold login: normal quit, then force quit, only while its log shows it has not finished starting. Then one launch.
5. **The heartbeat reports it.**

## Heartbeat

`last_state.obs = { ws, st, aud, at, v, mac }` and `last_state.iface = { ok, r, l }`. Both are absent until the first sample (15 s after the agent starts); `at`, `v`, `mac` are left out when unknown.

- `obs.at` is the time of the launcher's **last start check**, not the moment OBS opened.
- `obs.st` is what that check found. It is not refreshed afterwards: read `ws` for whether OBS answers now.
- `obs.aud` is null when the launcher did not wait (not a cold login, or no device names known yet).

The Worker drops a `last_state` over 2048 bytes. When it gets close, blocks go in this order: `remote_access`, mic routes, signal channels, per-mic detail. `obs` and `iface` are never dropped. In the tested worst case (1945 bytes) `remote_access` and the mic routes are dropped.

## How each file reaches a Mini

| File | New install | Mini already installed | Mac password |
| --- | --- | --- | --- |
| `server.js`, `heartbeat-state.js`, `room-state.js` | release package | one-line update, or op `update` once on `main` | no |
| `obs-launcher.sh` | release package (`--obs-launcher`) | one-line update only. `update` never copies it | no |
| `obs-preboot.sh`, `com.es.obs-preboot.plist` | release package, installer | one-line update, typed in Terminal on the Mini (Screen Sharing works) | yes |
| Locking the reopen lists | installer | same one-line update | yes |
| `bootstrap.sh` (now refreshes an existing launcher) | release asset | release asset | no |

All of it needs a new release (version bump, package, `bootstrap.sh`, install pin). After `update` alone, a Mini keeps its old launcher and `obs.st` stays null.

## Pull-the-plug test (every new Mini, and after this release)

With nothing booked: leave OBS open and idle, unplug the Mini and the cameras, plug them back in, touch nothing. Pass, within 3 minutes: `obs.ws` is 1, `obs.st` is `started`, `recovered` or `force_quit_recovered`, `obs.aud` is not `missing`, `iface.ok` is 1. Camera presets are **not** recalled by this version: recall preset 1 by hand.

## Known limits

- FileVault on: the boot job cannot run before login; the launcher's force quit still covers it.
- macOS 27's reopen list may need Full Disk Access for Terminal; the install report says so.
- Audio device names come from OBS's last logs, so the first boot after an install may not wait, and a replaced device is waited for (90 s) until old logs age out.
- A device that is missing is named in `obs-launcher.log` and its state file, not in the heartbeat.
- The EVO 8 keeps its gain, so nothing here touches gain.
- Not built yet: preset 1 when a camera comes back, the remote `obs_recover` op (the launcher has `--recover` for it; it will need migration 0169), and `look_skipped`.
