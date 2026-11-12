# RESULT S08 — es-mini-agent: capture timing through pauses (ES unified next build)

Lane: ES-UNIFIED-S08, session annabui-10 (c4ed9e3a-df63-4b18-8dac-dda782f42148), coordinator ES-UNIFIED-C00. Local commits only: nothing pushed, nothing installed on a Mini, no OBS/EVO command.

## 1. Requirements

| ID | Status in this repo | Evidence |
|---|---|---|
| R41 repeated pause/resume sync | **Implemented + locally verified** (Mini side). Field: pending | §4: per-part `segment_list` with its own offset; 0/1/3+ pauses, uneven reconnect, duplicates, stop-while-paused, failed OBS pause, header-only part, Source Record; end-to-end agent tests |
| R42 unknown/failed sync can't auto-publish | Mini side: unknown parts are marked `unknown` and never get an offset. The publication gate lives in es-editing-agent (sync-quality/1) | `timing_status: incomplete`, `pauses_complete:false` |
| R43 Nov 4 + fresh two-person proof | Not in this repo (agent replay). The fresh take is a **field gate: PENDING** | — |
| R44 frame rate/export | Not in this repo (agent). The Mini reports frame counts per part | `frames`, `duration_basis` |
| R51 EVO/mic warning root cause | **Procedure written; diagnostic NOT run (field gate PENDING)**. Logic review: the screenshot state is consistent with the EVO being detached from USB. The warning is kept | `docs/unified-next-build/R51-IDLE-ROOM-AUDIO-DIAGNOSTIC.md` |

## 2. Repository

- Repo es-mini-agent, branch `claude/es-unified-s08-timing-20261112`, worktree `/Users/annabui/code/_worktrees/es-unified/s08-mini`.
- Base `d63bf49cec644b4304c9a7db903cb45915d50722` (origin/main = the 2026.11.09-1 runtime). Tip: see §8 (the final SHA is in the A01 request).
- Tree clean at the tip except this file before its own commit.

## 3. Changed files

| File | Change |
|---|---|
| `rtsp-capture.js` | Per-part `segment_list` in the stop summary: anchor, end anchor/drift, final `frames` from `progress=end`, `out_time_ms`, bytes, kept, gap/resume wait, `join`. New `waitForVideo`. **capture-timing/1 builder** (`createTakeTiming`, `buildCaptureTiming`, `buildOccupancy`, `masterPosAt`, …), kept in this already-listed module, so **no new runtime module** |
| `server.js` | Command ids through `handleOp(op, body, ctx)`. The take timing recorder at start/pause/resume/stop. `buildTiming` delegates. A pause with no take no longer sets `paused`. Duplicate pause/resume no longer call OBS/ffmpeg. **Pause:** OBS (Source Record + master) before the RTSP parts end. **Resume:** RTSP cameras first, wait ≤ `RESUME_VIDEO_WAIT_MS` (5000) for video, then Source Record unpause + master ResumeRecord. The watch job carries `segments` |
| `watch-rendition.js` (lease granted by C00) | `segmentPlan` / `segmentedShift`: a multi-part camera gets the mic mix placed per part. A take with no pause keeps the exact old filter |
| `upload-queue.js` | 2-line pass-through of `segments`, plus `watch_sync` in the watch meta. Reported to C00 |
| `test/capture-timing.test.js` (new), `test/agent-master.test.js` (+2), `test/fake-ffmpeg-rtsp.js` (`FAKE_RTSP_FRAMES`) | Tests |
| `docs/unified-next-build/R51-IDLE-ROOM-AUDIO-DIAGNOSTIC.md`, this file | Docs |

Contract: **capture-timing/1**, ab-wiki `…/contracts/capture-timing-v1.md`, sha256 `84afad89e74ac8b134e8aa1efa9df90eaf89225c081d6eb924978aa17280eff1` (resume-order wording revised 14:20; schema unchanged since the frozen `4361030…`). The occupancy field names were agreed with S03. No migrations. modules.txt: unchanged, nothing for S09 to add.

## 4. Before / after

**Reproduced at base d63bf49:**
- `buildTiming` (server.js:1399–1428) keeps the first camera offset and a segment count only (`sync: "first_segment"`).
- The watch copy applies that one delay to the whole joined file, so after every pause the audio drifts by the resume wait.
- A stray pause with no take set `paused=true`, and the next resume turned that into a fake recording.
- Master resumed before the cameras, which left 1–4 s of master audio with no camera picture after each resume.

**Tests (after):**
- `test/capture-timing.test.js`: **12/12 pass**.
  - No pause.
  - Three pauses + uneven reconnect, checked against wall-clock ground truth every 250 ms (> 200 points per camera, ≤ 5 ms).
  - Cameras-first resume mapping.
  - Duplicates/retries.
  - Stop while paused.
  - Failed OBS pause → later parts unknown.
  - Header-only part.
  - Source Record (master gap − camera gap).
  - `masterPosAt`/`unionMs`.
  - The real capture module with the fake camera (4 parts, frames from progress=end).
  - Watch filter graph.
  - **Real ffmpeg 8.1.2 watch copy:** a beep after a pause lands at camera 7.5 s. The old single delay would put it at 8.0 s.
- `test/agent-master.test.js` S08 tests: **2/2 pass**.
  - Duplicate pause/resume call OBS once each.
  - A stray pause + resume stays idle (fail-before: d63bf49 returned `recording:true`).
  - The occupancy block and ignored_commands are in the stop result.
  - The RTSP camera is back before ResumeRecord, and part 2's master start equals part 1's end.
- **Full suite** (`node --test --test-concurrency=2 test/*.test.js`, nice 10, heavy-cpu-2 lease): see §8.

## 5. Evidence labels

All media in these tests is synthetic or fake-ffmpeg output. Nothing here was measured on a real Mini, camera, OBS or EVO.

## 6. Remaining decisions, field checks, rollback

- **Field gates (PENDING, not claimed):**
  - an authorised idle-room R51 run;
  - a real Mini take with ≥ 3 pauses and a slate clap after each resume, to observe the `segment_list` and occupancy and the resume wait in practice;
  - Premiere import (agent).
- **Behaviour change to review:** a resume now returns after the cameras are back (typically 1–4 s, at most 5 s). The kiosk waits for that answer.
- **Rollback:** reverting the branch restores the old single-offset block. Readers of capture-timing/1 fall back to their legacy path. Nothing persistent changes on the Mini.
- **Not done:** OBS `RecordStateChanged` PAUSED/RESUMED event times (would mean editing `audio-check.js`, outside this lane). The request/answer midpoint is used, with its uncertainty reported.
- **Cross-lane:** S09 asked for `performUpdate`/`busyReason` patches in server.js. They are not received yet; S09 owns them through C00.

## 7. A01 audit request

Sent to C00 with the final SHA (§8).

## 8. Final state and suite results

**Code tip:** `0b666a6a48f36c1f35e23a1d52333fe18159abc7`. The later commits are docs/evidence only:
- `9c1ea25` R51 procedure
- the docs commit that carries this file

The full SHA of the final commit is in the A01 request.

| Run | Where / when | Result |
|---|---|---|
| Full suite `nice -n 10 node --test --test-concurrency=2 test/*.test.js` | HEAD 9c1ea25 (code = 0b666a6), heavy-cpu-2 lease 14:19–14:33 ICT, 1-min load 8–45 | **301 tests: 299 pass, 1 fail, 1 skip.** Skip: "Take 1 replay" (media not on this machine). Fail: "a resume that drops before any video…" (see below). `evidence/mini-suite.out` |
| `test/rtsp-capture.test.js`, base d63bf49 vs tip | Same lease, load ~14–45 | Base 22/23 (fails "join … comes out short"); tip 21/23. `evidence/mini-base-rtsp.out`, `evidence/mini-tip-rtsp.out` |
| The 3 load-sensitive tests ×3, base vs tip | Load ~13–15 | Base: "resume drops before video" fails 3/3. Tip: it fails 3/3, and "reconnect reports" fails 1/3. `evidence/rtsp-isolated.out` |
| Same ×3, base vs tip | Load 7.5–9.4 | **Base:** "resume drops" 2/3 pass, others 3/3. **Tip:** all 3 tests 3/3 pass. `evidence/rtsp-isolated-lowload.out` |
| `test/capture-timing.test.js` | Tip | 12/12 |
| `test/agent-master.test.js` S08 tests | Tip | 2/2 |

**Ruling on the two flagged tests: (b) load-only, not a base bug and not an S08 regression.**

- "a resume that drops before any video is an outage counted from the resume, and WARNs" asserts the log line `video back after 1.x s (segment 3, reconnect)`. The fake camera's timeline gives about 1.7 s: 600 ms drop + 50 ms restart + 20 ms header + 1000 ms video. Each segment spawns a new node process for the fake ffmpeg, and two spawns sit on that path. At load ≥ 13 they add ~300 ms, so the line reads 2.0–2.1 s and the regex fails. At base and tip alike, it passes at load < 9.
- "a reconnect reports the footage it lost" is a similar timing assertion. 1/3 at the tip under load 13; 3/3 on both at load < 9.
- S08 can't affect either. They drive `rtsp-capture.js` directly, where S08 only added per-segment counters and records plus `waitForVideo` (not called there). The resume-order change is in `server.js`, which these tests don't load.
