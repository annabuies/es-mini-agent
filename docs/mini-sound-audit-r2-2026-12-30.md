# Audit round 2: the fixes after round 1 (2026-12-30)

Run on Sonnet in a fresh chat (`--model sonnet`). Read only. Give one verdict: GO, GO WITH CAVEATS or NO-GO, with evidence (file:line, command output). Never fix, push or release.

Safety for the auditor: never change the sound settings of the Mac you run on (a read is fine), never run `bootstrap.sh` or `install.sh` against a real HOME (not even `--check`), run tests on a clone with `nice -n 10`, one heavy job at a time.

## Goal of the product
Nobody drives to a room to fix sound. A good recording is never called bad without cause. A dead one is never called ok. Record is never blocked or slowed. Where two of these pull against each other: never call a dead recording ok first, then never fail a good one, and use `warn` for the unsure middle.

## Scope
es-mini-agent `claude/mini-sound-1229-20261229`. Two questions:
1. `git diff 8c63440..HEAD`: does anything in it break the goal or something that worked?
2. Is each round 1 finding closed? Reports: `~/code/ab-wiki/Clients/ES/AUDITS/mini-sound-1229/AUDIT-es-mini-sound-r1.md` and `HUNT-es-mini-sound-r1.md`. Give a line for each: closed, partly, or open.

Version stays 2026.12.29-1.

## Findings and what was done (claims to check)

| Finding | Claimed fix |
|---|---|
| H1 gated mics failed by a shared zero pause | A gated mic heard at least once counts as alive for a shared flat stretch under 25% of the take that did not run to the end. `mic-watch.js duringStretch`, `reviewFile` |
| P2-2 / H4 good start cancels a dead-mic verdict | One byte per recorded second and mic; a flat stretch is taken back only when every listed mic was above -82 dB in every second of it (1 s edges not asked). A missed second keeps the verdict |
| P2-1 / H6 / check 11 unreachable OBS counted as idle | `audio-rate.js obsHoldsTake`: only no OBS process is a no. `MASTER_RECORD=0` is no proof until this process stopped a take. The install line writes only when no agent answers on its port; otherwise it waits up to 65 s for the agent |
| H2 / P3-2 quadratic scan | `audio-health.js flatTogether` is one pass with min and max queues |
| H3 short dropout failed the take | Came back, under 25% of the take (`FAIL_SHARE`, the same line a silent span fails at): `warn` with `live_dead_spans`. Dead at stop, or 25% and over: `fail` |
| H5 cut-off update cannot start | `modules.txt` lists every module after what it requires, `server.js` last; a test checks the whole list |
| H7 report block lost lines | Allow-list in `bootstrap.sh` keeps `reopen lists:`, `obs boot cleanup:` and the rollback report's `agent:` |
| H9 Start during a sound change said nothing | Start reply: `mics_switching_speed`, `sound_switching`; the take: `sound_switching`, plus `sound_not_48000` or `sound_speed_unknown`, level at least `warn`. The write back repeats only while 48000 does not read back |
| H10 unused input warned every take | `not_in_use` on the track, level unchanged, when another mic was heard. All quiet still warns or fails |
| H11 dead mics ok with no live watch | One track clearly loud (3 s at -45 dB or more) then one steady floor to the end: `mic_dropout`, `warn`. `live_watch: false` or `partial` on the finished take |
| H8 pre-take very quiet on gated mics | Filters are read and gated mics left out |
| P3-1 test fails on Node 22 | The test holds the event loop open |
| P3-3 stray pause left the guard busy | The guard reads `recording` or a start in flight only |
| P3-4 failed read-back skipped the mic read | `onChange` runs after any write |
| P2-3 first change on the bench unproven, recovery thin | Not a code change. Still open |

## Check especially
1. The order of trust in `reviewFile`: find a take where mics are dead and the result is `ok`. Gated rooms, pauses, a late or lost meter connection, fewer file tracks than listed mics, more than one flat stretch.
2. The reverse: a good take that now reads `fail`. A muted mic, a quiet guest, a gate, a one-mic room, a take that ends in 20 s or more of silence.
3. The clock: meter seconds against file seconds across pause and resume.
4. `obsHoldsTake` in both places that use it, and `askAgent` / `waitForAgent`: any path left that writes during a take. Anything that now never writes although the room is idle, and whether that is said.
5. `server.js`: `soundSwitch` across start, stop, cancel, a failed start and a second delivery of the same start. Nothing may make Start wait.
6. `bootstrap.sh`: the sound step can now take over a minute (bound 120 s). The `ES_PGREP` test hook is honoured only with `ES_BOOT_TEST=1`.
7. `modules.txt`: cut an update at every file and boot the agent.

## Known limits / not proven
- No rate change has ever been made by this code on real hardware. Not proven under launchd or on macOS 15.
- The -82 dB line rests on one measured reading. A moving floor above -82 dB while the file is flat is still taken back as a quiet room. The bench failure read digital zero.
- A gated mic that dies part way and comes back, or is dead for under 25% at the end while other mics carry on, reads ok: it cannot be told from a person not talking.
- A gated take that ends in 20 s or more of shared silence reads `warn` (`fail` at 25% or more).
- A dead tail under 20 s is not seen by the file.
- Without the live watch a muted mic reads the same as a dead one, hence `warn`.
- An unused input whose file is under -90 dB is still failed by the older file rule. What an empty EVO input reads is unproven.
- An idle gated room reading digital zero still gets the older pre-take `mic_silent` fail.
- With `MASTER_RECORD=0` the speed is not fixed after an agent restart while OBS runs, until one take has been stopped. OBS running with its websocket off or a wrong password: never written while OBS runs (`iface.fix: waiting`).
- Today's app (es-os-app `210a750`): unknown codes read as words or as "mic check failed"; it drops the new fields; on a `pending` take with level `warn` or `fail` it shows that verdict and does not poll for the file's.
- A Start during a restart still records while the interface switches back; it now says so.
- If GitHub's API does not answer, `update` refuses.
- The Login Items removal has not run on a Mini.
- The install line's steps reach a Mini only through a new release; `update` alone brings the agent parts.

## Tests the builder ran
On a clean clone, macOS, Node 24, `nice -n 10`. This Mac's `ffmpeg` 8 does not start (a missing x265 library), so `ffmpeg@5` was put first on PATH. Under ffmpeg 5 the watch-copy encodes never end (`apad` with `-shortest`), so those tests were left out by name:

`node --test --test-timeout=120000 --test-skip-pattern="sync on synthetic media" --test-skip-pattern="hardware path keeps sync" --test-skip-pattern="camera upload makes its watch copy" --test-skip-pattern="watch gate on synthetic" --test-skip-pattern="watch gate: quiet talkers" test/*.test.js`

`watch-rendition.js` is not changed here. A plain `npm test` on this Mac skips those tests too, for want of a working ffmpeg.

On `7f1bd59`: 621 tests, 614 pass, 5 fail, 2 skipped (no Take 1 media; `ES_SITE_EDGE_SRC` not set). The same command on `8c63440`: 597 run, 9 failures (two of them the watch gate tests, whose hung encoders were stopped by hand).

The 5 failures:
- `room-report.test.js` starter read-back: caused by this change (the test copied `mic-watch.js` without `audio-health.js`). Fixed in `ddc169f`, 6 of 6 pass.
- `agent-master.test.js` `DELETE_AFTER_UPLOAD`: passed 3 of 3 run alone.
- `agent-master.test.js` forced RTSP outage and `rtsp-capture.test.js` resume drop: camera timing, both also fail on `8c63440`.
- `watch-rendition.test.js` hardware fit: ffmpeg 5 has no `-display_rotation`; also fails on `8c63440`.

`mic-watch.test.js` and `audio-rate.test.js` on Node 22.22.0: 45 of 45.

The two recordings of the bench evening (not in the repo): the bad take is still flagged from second 19 for 59 s on all four mics, the good take is clean.
