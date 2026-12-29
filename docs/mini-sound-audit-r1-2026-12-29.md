# Audit round 1: six sound fixes for a Mini nobody is standing next to (2026-12-29)

Run on Sonnet in a fresh chat (`--model sonnet`). Read only. Give one verdict: GO, GO WITH CAVEATS or NO-GO, with evidence (file:line, command output). Never fix, push or release.

Safety for the auditor: never change the sound settings of the Mac you run on (a read is fine), never run `bootstrap.sh` or `install.sh` against a real HOME (not even `--check`), run tests on a clone with `nice -n 10`, one heavy job at a time.

## Why this change exists
Bench-1, 29 Dec 2026:
1. A take was near silent from the start (live peak about -88 dB) and was marked ok.
2. All four mics died together about 20 s into a take. The live check said so (`mic_silent`), the file held a steady floor near -69 dB peak, and the finished take was marked ok because the silent line is -90 dB.
3. The interface still listed as present, OBS restart did not help, unplugging its USB cable did.
4. The interface ran at 96000 Hz and Loopback at 48000. Set by hand to 48000, it was back at 96000 after a power cut. That the mismatch caused the dead mics is NOT proven.

Goal: nobody has to drive to a room to fix sound.

## Branch
es-mini-agent `claude/mini-sound-1229-20261229`, base `d7d761b` (v2026.12.28-1). Diff: `git diff d7d761b..HEAD`. Version 2026.12.29-1 (server.js, package.json, preview relay script, two tests).

## What changed (claims to check)
- `audio-rate.js` (new): reads rates and sets the Audient interface to 48000 Hz through `/usr/bin/osascript` (CoreAudio), no root, nothing installed. Never while a take is starting, running, paused or stopping, or when OBS is up and does not say. A starting take kills a pending write and never waits. Read back after 3 s; 3 tries a check, 6 writes an hour, then `stuck`. Checks every 10 s for 3 minutes after the agent starts, then every 60 s, and on `preview_start`. `audio_evo {"action":"restart"}`: another speed and back, then the mic check. `AUDIO_RATE_FIX=0` switches it off. Under `node --test` nothing runs unless `ES_OSASCRIPT` names a stand-in.
- `mic-watch.js` (new): from the live meters of a take, marks mics that read zero or an unchanging value for 5 s (`mic_dropout` if heard before, else `mic_silent`), and a whole take under -82 dB. Takes a flat-floor file verdict back only when the meters saw every mic alive for at least 90% of the take.
- `audio-health.js`: all tracks on one steady floor (under -65 dB RMS, moving at most 0.5 dB, within 1 dB of each other) for 20 s or more is `mic_dropout`, fail.
- `audio-check.js`: feeds the watch; `mics_very_quiet` (warn) before a take when every mic is under -82 dB; a mic behind a gate or suppression filter is not judged by the watch.
- `server.js`: the above wired in; `diag` gets `audio_rate` and `mac`; a queued restart runs off the poll loop.
- `room-state.js`, `heartbeat-state.js`: Mac facts for `diag`; `iface.fix` / `iface.set_at`, dropped second when the state is over 2048 bytes.
- `self-update.js`: the newest commit is read first and every file is fetched from it; if it cannot be read, nothing changes (`stage: commit`).
- `bootstrap.sh`: step 9 sets the sound speed with the installed agent and removes OBS from Login Items (AppleScript, bounded at 30 s); one report block. `install.sh`: writes its report to `ES_MINI_REPORT_OUT` when set; straight-quoted rollback line.
- Docs: `README.md`, `docs/POWER-CUT.md` (the power test now needs both rates equal and a spoken test heard), `docs/INSTALL.md`, `docs/setup/index.html` (what to send back).

## Check especially
1. Can any path write the sound speed while audio is being recorded? Walk: agent restart mid-take, pause, a stop still finalising, OBS up but not answering, OBS closed, a relay Start queued behind a restart, a Start in the middle of a restart (the write back is deliberately not abortable), the install line during a take.
2. Can anything here delay or block `start`, `pause`, `resume` or `stop`?
3. False alarms of the dead-mic rules: a silent countdown, one person who never talks, unused inputs in a four-mic room, the hardware mute button, a gate on the OBS source, pause and resume, a room with one or two mics.
4. Misses: a dead path that still makes the live meter move (the file verdict is then taken back: `flat_together.quiet_room`). The brief asked for "live watch OR file floor"; this override is the builder's choice and needs a yes or no.
5. The updater: the first delivery runs the OLD updater. Failed, rate-limited or odd commit answers; an unchanged guard order (busy, syntax, boot test, backup, rollback).
6. The JXA in `SCRIPT`: only the matched uid is written; nothing from OBS or the network reaches its arguments.
7. No secret on stdout, a command line or in the report (`audio-rate.js --fix` reads the plist).
8. `bootstrap.sh` under `/bin/bash` 3.2 with `set -u`; a Mac that asks for permission with nobody there; a Mini with an older agent installed.
9. Old Worker, old database, old app: nothing may need them changed. New code `mics_very_quiet` and `mic_dropout` must read sensibly in the app (es-os-app `lib/audio-status.js`, `index.html audioHealthIssues`).
10. Shared with `claude/es-camera-nudge-20261229`: `server.js`, `heartbeat-state.js`, `test/agent-master.test.js`, `test/heartbeat-state.test.js`.

11. `recordingElsewhere` / `obsRecording`: `getObsClient()` or `ensureConnected()` failing counts as "not recording". Can OBS be recording while its websocket refuses, times out or rejects the password (agent restarted mid-take, OBS busy, wrong password)? If so the interface is changed during a take.
12. The bench stands at 96000 right now and the room is empty. After `update` the agent changes a live interface within seconds, with OBS and Loopback open. What would the heartbeat show if that killed the sound, and what are the steps to get back from far away?

## Known limits / not proven
- No rate change has ever been made by this code on real hardware. Not proven under launchd or on macOS 15; proven on the builder's Mac only for reading (and that a write request for a device that does not exist reaches CoreAudio).
- Not proven that the mismatch caused the freeze, that the restart revives a stuck interface, or that Loopback reopens the interface by itself after a change. OBS 32.1 does not listen for a nominal rate change.
- Why the speed goes back to 96000 is unknown.
- The -82 dB line rests on one measured reading (about -88 dB at volume zero).
- The Login Items removal has not run on a Mini. The AppleScript compiles.
- A Start pressed during the few seconds of a restart records while the interface switches back.
- If GitHub's API does not answer (down, or over its hourly limit for that network), `update` now refuses. Before, it installed from the branch without knowing the commit.
- In a four-mic room, an input whose volume is at zero or that has nothing plugged in can now read as a warning for the take.
- A take with one mic has no file-floor rule, only the live watch.
- The Login Items and sound speed steps of the install line reach a Mini only through a new release; `update` alone brings the agent parts.

## Tests the builder ran
On a clean clone of `d874030`, macOS, Node 24, `nice -n 10 npm test`: 606 tests, 602 pass, 2 fail, 2 skipped (no Take 1 media; `ES_SITE_EDGE_SRC` not set).

The 2 failures are camera (RTSP) timing tests (`agent-master.test.js` forced outage, `rtsp-capture.test.js` resume drop). Both files run one test at a time pass 64 of 64 on this branch, and the parent `d7d761b` fails 5 or more tests in the same two files, so the timing is not from this change. Check that for yourself.

The detector was also run on the two recordings of that evening (not in the repo): the bad take is flagged from second 19 for 59 s, the good take is clean. The first recording of the day was not available as audio.
