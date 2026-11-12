# R51 — idle-room EVO / four-mic diagnostic (procedure; NOT yet run)

Status: **pending field gate.** Nothing below has been run. Running it needs Anna's explicit yes through C00, plus someone in the room (Robbie). The Mini agent, OBS and the EVO are not touched remotely by this lane.

## What the screenshot showed, and what the code says it means

V1 (phone recording 2026-11-11 21:28) shows "Audio interface (EVO) not detected" and Mic 1–4 with no signal. A mic check then went from listening to no signal on all four.

From `audio-check.js` at d63bf49 (logic review, no hardware read):

- `evo_missing` (shown as "EVO not detected") is set only when the CoreAudio device list that OBS offers for Mic N **has no `AppleUSBAudioEngine:Audient:EVO…` entry**. That entry exists only while the EVO 8 is attached over USB.
- The Loopback "EVO Ch1-4" devices that OBS Mic 1–4 point at persist without the EVO. So OBS still shows four inputs, but they carry digital silence or a floor below −90 dBFS. That is `mic_silent` / no signal on all four.
- The screenshot is therefore **consistent with the EVO being detached from the Mini's USB (or powered off)**. It does not look like a UI bug. The same pattern was seen on 2026-10-14: the inspect showed no EVO8 device, and the 10-01→10-11 masters had identical silent tracks.
- A missing interface and intentional silence are distinguished by `evo_present` (`interface_present`), not by the meters. Silence and a wrong input are distinguished only by a **spoken mic check** (`mic_check`), one person per mic.
- The warning must stay. Nothing in S08 hides or downgrades it.

Unverified until the room run: whether the EVO was actually unplugged, was powered from a hub that slept, or the Mac enumerated it differently.

## Preconditions (all must hold, or do not start)

1. Anna's yes for this run, recorded by C00 with the date/time and who is in the room.
2. The room is **idle**: no booking for at least 2 h, kiosk status `recording: false`, no upload in progress (`uploads` 0 in status/heartbeat), no paused take.
3. The Mini runs a known agent version. Read it, don't change it: status `version` should say `2026.11.09-1` (d63bf49), or the release C00 names.
4. No install, update, restart, OBS profile change or `audio_evo` **apply** during this run. Read-only ops and physical checks only, with one exception: step 4's USB replug, which is a physical action by Robbie, and only if step 3 shows the EVO missing.

**Stop at once** (and report) if:
- a booking or client arrives;
- OBS shows Safe Mode or a crash dialog;
- any step needs a settings change to continue;
- the Mini or OBS becomes unreachable.

## Steps, in order, with expected readings

| # | Who / how | What | Expected when healthy | If not |
|---|---|---|---|---|
| 1 | Robbie, eyes | EVO 8 front panel: power ring lit, USB-C cable seated into the **Mini's own port** (not a hub), each of channels 1–4: not muted (button not blinking), 48V as configured for the SM7B chain, gain ring not at minimum | Lit; cable in Mini; no blinking channel | Photograph the panel. Do not change gain/48V yet (that is a separate decision) |
| 2 | Anna runs the read-only relay op `diag` (C00 provides the exact command; no insert by S08) | `diag` result `audio` block | `level: ok`, `evo_present: true`, codes `[]` (idle: `signal` 0 active is normal) | Record `codes`, `evo_present`, per-mic `peak_db`, `route.tracks`, `rec_tracks` |
| 3 | Anna, read-only `audio_evo` with `{"action":"inspect"}` | `result.mics['Mic 1'].devices` list | Contains `AppleUSBAudioEngine:Audient:EVO8:…` | **EVO missing confirmed** → step 4 |
| 4 | Robbie | Only if step 3 shows it missing: unplug the EVO USB, wait 10 s, plug it into the same Mini port | Front panel re-initialises | Still missing: try another Mini port and another cable, one at a time. Note which |
| 5 | Anna, read-only `audio_evo` inspect again | Device list | EVO8 entry present | Stop: hardware/USB fault, Robbie + Anna decide on a replacement |
| 6 | Anna, `mic_check` op while Robbie speaks into **one mic at a time** (Mic 1, then 2, 3, 4), ~3 s each, others silent | Per-mic `signal` / `peak_db` | Only the spoken mic active each time; peak about −35…−20 dBFS RMS; idle floors −75…−84 | No signal on a spoken mic = cable/mute/48V/gain on that channel. Two mics active together = `mics_identical` / wrong routing |
| 7 | Robbie starts a **30-second test take** (no client), saying "mic one", "mic two", … into each mic in turn, then a slate clap in view of all cameras, then Stop | Stop result `audio_health` and `timing` | `audio_health.level ok`; `timing.schema capture-timing/1` (after the S08 release only) | Record the take stamp |
| 8 | Anna / C00, read-only S3 listing + local ffprobe/volumedetect of that take's `audio/<stamp>-mic1..4.m4a` | Four separate files, distinct md5, each with speech only in its own slot | Distinct md5; mean ≈ −40 dB, max during own words ≈ −20 dB; others near the floor then | Identical md5s or one signal in all four = routing fault |
| 9 | Anna / Zach | Play each mic file and the master mix | Each voice clear on its own file; mix has all four | Note which channel fails |

## Evidence to save (to `_scratch` or the pack, never to client-facing places)

- Photos of the EVO front panel (step 1) and the cable end at the Mini.
- The JSON results of `diag` and `audio_evo` inspect before and after step 4, with secrets redacted.
- The test-take stamp, the four mic md5s and volumedetect lines, and the stop result `audio_health`.
- A written outcome:
  - missing interface → fixed by replug (or not);
  - per-channel fault → which channel, with the suspected cause;
  - all healthy → the screenshot condition was transient.

## What this procedure does not do

- It does not change OBS sources, Loopback routing, the EVO's gain or 48V, or the agent's warning thresholds.
- It does not suppress `evo_missing` or `mic_silent`.
- It does not claim R51 passes until steps 6–9 have actually been observed.
