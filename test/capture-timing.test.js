'use strict';

// capture-timing/1 (ES unified next build S08): per-segment camera timing and the
// occupancy block S03 bills from. Pure numbers first, then the real capture module
// with the fake camera, then the watch copy's per-segment mix (real ffmpeg if present).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  createTakeTiming, buildCaptureTiming, masterPosAt, unionMs, createRtspCapture, CAPTURE_TIMING_SCHEMA,
} = require('../rtsp-capture');
const { offsetFromTiming, segmentPlan, watchArgs } = require('../watch-rendition');

const FAKE = path.join(__dirname, 'fake-ffmpeg-rtsp.js');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A clock the test moves by hand. */
function clock(start) {
  let t = start;
  const now = () => t;
  now.set = (v) => { t = v; };
  return now;
}

const T0 = Date.parse('2026-11-12T05:00:00.000Z');

/** Pause/resume/stop the recorder at given wall times, as server.js does (master ack = request + rtt). */
function drive(now, events, rtt) {
  const tt = createTakeTiming({ now, sessionRef: 'sess-1', sourceVersion: 'test', masterActive: true });
  const r = rtt === undefined ? 4 : rtt;
  tt.start('cmd-start');
  tt.masterStartRequested(T0 - 30);
  tt.masterStartResponded(T0, true);
  for (const e of events) {
    now.set(e.at);
    if (e.op === 'pause') {
      const p = tt.pauseBegin(e.id);
      if (p) tt.pauseApplied(p, { masterRequestedMs: e.at, masterAckedMs: e.at + r, ok: e.ok !== false, vendor: e.vendor || {} });
    } else if (e.op === 'resume') {
      const p = tt.resumeBegin(e.id);
      if (p) tt.resumeApplied(p, { masterRequestedMs: e.at, masterAckedMs: e.at + r, ok: e.ok !== false, vendor: e.vendor || {} });
    } else if (e.op === 'stop') {
      tt.stopBegin(e.id);
      now.set(e.at + 20);
      tt.stopApplied({ ackedMs: e.at + 20, ok: true });
    }
  }
  return tt;
}

/** An RTSP stop summary: parts with anchors (wall ms) and durations (ms), 30 fps frames. */
function rtspSummary(parts, extra) {
  return Object.assign({
    ok: true, segments: parts.length, restarts: parts.filter((p) => p.cause === 'reconnect').length,
    first_packet_ms: parts[0].anchor, first_packet_basis: 'progress',
    segment_list: parts.map((p, i) => ({
      index: i + 1, id: 'cam-s' + (i + 1), cause: p.cause || (i === 0 ? 'start' : 'resume'),
      anchor_ms: p.anchor, anchor_basis: 'progress', first_video_ms: p.anchor + 30, last_video_ms: p.anchor + p.dur,
      frames: Math.round(p.dur * 30 / 1000), out_time_ms: p.dur, duration_basis: 'progress_end',
      bytes: p.kept === false ? 1024 : 1e6, kept: p.kept !== false, ended: 'quit', gap_before_ms: p.gap || 0, resume_wait_ms: p.wait || 0,
    })),
  }, extra || {});
}

function block(tt, cams, rtspBySource) {
  return buildCaptureTiming({
    timing: { obs_start_requested_ms: T0 - 30, obs_start_responded_ms: T0, cameras: cams },
    takeTiming: tt, rtspBySource, recordStarted: { recordStartedAtMs: T0 }, adjustMs: 0, offsetFromTiming,
  });
}

/** Where an event at wall time w appears in the master file and in a camera file (ground truth). */
function truthMasterPos(w, pauses) {
  let removed = 0;
  for (const [a, b] of pauses) { if (w >= b) removed += b - a; else if (w >= a) return null; }
  return w - T0 - removed;
}
function truthCameraPos(w, parts) {
  let pos = 0;
  for (const p of parts) {
    if (p.kept === false) continue;
    if (w >= p.anchor && w < p.anchor + p.dur) return pos + (w - p.anchor);
    pos += p.dur;
  }
  return null;
}

test('no pause: one segment, offset_s equals the old first-packet offset, occupancy has no pauses', () => {
  const now = clock(T0);
  const tt = drive(now, [{ op: 'stop', at: T0 + 60000 }]);
  const parts = [{ anchor: T0 - 1084, dur: 61084 }];
  const out = block(tt, { cam1: { basis: 'rtsp_first_video', started_ms: T0 - 1084 } }, new Map([['cam1', rtspSummary(parts)]]));
  assert.equal(out.schema, CAPTURE_TIMING_SCHEMA);
  const cam = out.cameras.cam1;
  assert.equal(cam.offset_s, 1.084);
  assert.equal(cam.segment_list.length, 1);
  assert.equal(cam.segment_list[0].offset_s, 1.084, 'segment 1 offset is the legacy offset');
  assert.equal(cam.segment_list[0].status, 'ok');
  assert.equal(cam.timing_status, 'per_segment');
  assert.equal(cam.sync, undefined, 'a one-part take carries no legacy first_segment flag');
  assert.deepEqual(out.occupancy.pauses, []);
  assert.equal(out.occupancy.elapsed_ms, 60020);
  assert.equal(out.occupancy.paused_ms, 0);
  assert.equal(out.occupancy.active_ms, 60020);
  assert.equal(out.occupancy.session_ref, 'sess-1');
  assert.equal(out.occupancy.pauses_complete, true);
});

test('three pauses + an uneven camera reconnect: every segment maps an event to the right camera time (no first-offset reuse)', () => {
  const now = clock(T0);
  const pausesWall = [[10000, 15000], [30000, 31000], [50000, 70000]].map(([a, b]) => [T0 + a, T0 + b]);
  const events = [];
  pausesWall.forEach(([a, b], i) => { events.push({ op: 'pause', at: a, id: 'p' + i }); events.push({ op: 'resume', at: b, id: 'r' + i }); });
  events.push({ op: 'stop', at: T0 + 90000, id: 'stop' });
  const tt = drive(now, events, 0);
  // cam1 resumes 1.1 s after each master resume; cam2 1.9 s, and drops at 40 s for 2.5 s (a reconnect).
  // Parts end 300 ms after each pause (ffmpeg quits after PauseRecord): the tail must be clamped.
  const mk = (wait, drops) => {
    const starts = [T0 - 1000, ...pausesWall.map(([, b]) => b + wait)];
    const ends = [...pausesWall.map(([a]) => a + 300), T0 + 90000];
    const parts = [];
    starts.forEach((from, k) => {
      let a = from;
      let cause = k === 0 ? 'start' : 'resume';
      for (const d of drops.filter((x) => x.at > from && x.at < ends[k])) {
        parts.push({ anchor: a, dur: d.at - a, cause });
        a = d.at + d.lost;
        cause = 'reconnect';
      }
      parts.push({ anchor: a, dur: ends[k] - a, cause });
    });
    return parts;
  };
  const cam1 = mk(1100, []);
  const cam2 = mk(1900, [{ at: T0 + 40000, lost: 2500 }]);
  const out = block(tt, { cam1: { basis: 'rtsp_first_video', started_ms: T0 - 1000 }, cam2: { basis: 'rtsp_first_video', started_ms: T0 - 1000 } },
    new Map([['cam1', rtspSummary(cam1)], ['cam2', rtspSummary(cam2)]]));
  assert.equal(out.master.pauses.length, 3);
  for (const [name, parts] of [['cam1', cam1], ['cam2', cam2]]) {
    const list = out.cameras[name].segment_list;
    assert.equal(list.length, parts.length, name + ' one entry per part');
    assert.ok(list.every((s) => s.status === 'ok'), name + ' every segment timed');
    const offsets = new Set(list.map((s) => s.offset_s));
    assert.ok(offsets.size >= 4, name + ' offsets differ after every pause: ' + [...offsets]);
    // Ground truth: sample events every 250 ms; where both files have the moment, camera_t = master_t + offset of that segment.
    let checked = 0;
    for (let w = T0; w < T0 + 90000; w += 250) {
      const m = truthMasterPos(w, pausesWall);
      const c = truthCameraPos(w, parts);
      if (m === null || c === null) continue;
      const seg = list.find((s) => m >= s.master_start_ms && m < s.master_end_ms);
      assert.ok(seg, name + ' master ' + m + ' ms lies in a segment');
      assert.ok(Math.abs(c - (m + seg.offset_s * 1000)) <= 5, name + ' at master ' + m + ': camera ' + c + ' vs predicted ' + (m + seg.offset_s * 1000));
      checked += 1;
    }
    assert.ok(checked > 200, name + ' checked ' + checked);
    // The legacy first offset is wrong after the first pause (what the old block implied).
    const late = list[list.length - 1];
    assert.notEqual(late.offset_s, list[0].offset_s);
    assert.ok(list.slice(0, -1).some((s) => Number.isFinite(s.tail_after_pause_ms) && s.tail_after_pause_ms > 0), name + ' a tail past the pause is clamped');
  }
  assert.equal(out.cameras.cam2.segment_list.filter((s) => s.cause === 'reconnect').length, 1);
  assert.deepEqual(out.occupancy.pauses.map((p) => p.closed_by), ['resume', 'resume', 'resume']);
  assert.equal(out.occupancy.paused_ms, 26000);
  assert.equal(out.occupancy.active_ms, out.occupancy.elapsed_ms - 26000);
});

test('S08 resume order: a camera back BEFORE the master resumes is placed from the resume moment; its head has no master range', () => {
  const now = clock(T0);
  // master paused 10-20 s wall; the camera's next part starts 0.7 s before the master resumes (it waited for video).
  const tt = drive(now, [{ op: 'pause', at: T0 + 10000 }, { op: 'resume', at: T0 + 20000 }, { op: 'stop', at: T0 + 30000 }], 0);
  const parts = [{ anchor: T0 - 1000, dur: 11300 }, { anchor: T0 + 19300, dur: 10720 }];
  const out = block(tt, { cam1: { basis: 'rtsp_first_video', started_ms: T0 - 1000 } }, new Map([['cam1', rtspSummary(parts)]]));
  const [s1, s2] = out.cameras.cam1.segment_list;
  assert.equal(s1.offset_s, 1);
  assert.equal(s1.master_end_ms, 10000, 'part 1 clamped at the pause');
  // master 10 000 ms (resume) = camera 11 300 (part 2 start) + 700 ms of head
  assert.equal(s2.master_start_ms, 10000);
  assert.equal(s2.offset_s, 2.0);
  assert.equal(s2.master_end_ms, 20020, 'part 2 footage minus its 700 ms head');
  assert.ok(s2.master_start_ms >= s1.master_end_ms, 'no overlap, no gap: picture continues across the resume');
  for (const w of [T0 + 21000, T0 + 25000]) {
    const m = truthMasterPos(w, [[T0 + 10000, T0 + 20000]]);
    const c = truthCameraPos(w, parts);
    assert.ok(Math.abs(c - (m + s2.offset_s * 1000)) <= 1, 'camera ' + c + ' vs ' + (m + s2.offset_s * 1000));
  }
});

test('rapid duplicate pause/resume and retries never add an interval; they are listed as ignored', () => {
  const now = clock(T0);
  const tt = drive(now, [
    { op: 'pause', at: T0 + 1000, id: 'p1' }, { op: 'pause', at: T0 + 1100, id: 'p1-retry' },
    { op: 'resume', at: T0 + 3000, id: 'r1' }, { op: 'resume', at: T0 + 3050, id: 'r1-dup' },
    { op: 'pause', at: T0 + 5000, id: 'p2' }, { op: 'resume', at: T0 + 6000, id: 'r2' },
    { op: 'stop', at: T0 + 8000, id: 's' },
  ], 0);
  const out = block(tt, {}, new Map());
  assert.equal(out.occupancy.pauses.length, 2);
  assert.deepEqual(out.occupancy.ignored_commands.map((c) => [c.op, c.command_id, c.outcome]), [['pause', 'p1-retry', 'already_paused'], ['resume', 'r1-dup', 'not_paused']]);
  assert.equal(out.occupancy.paused_ms, 3000);
  assert.equal(out.occupancy.pauses[0].pause_command_id, 'p1');
  assert.equal(out.occupancy.pauses[0].resume_command_id, 'r1');
});

test('stop while paused: the last pause is closed by the stop and runs to end_ms', () => {
  const now = clock(T0);
  const tt = drive(now, [{ op: 'pause', at: T0 + 20000, id: 'p' }, { op: 'stop', at: T0 + 50000, id: 's' }], 0);
  const out = block(tt, {}, new Map());
  const p = out.occupancy.pauses[0];
  assert.equal(p.closed_by, 'stop');
  assert.equal(p.resume_applied_ms, null);
  assert.equal(out.occupancy.stopped_while_paused, true);
  assert.equal(out.occupancy.end_ms, T0 + 50020);
  assert.equal(out.occupancy.paused_ms, 30020);
  assert.equal(out.occupancy.pauses_complete, true);
});

test('a failed OBS pause makes pauses_complete false and leaves later camera segments unknown, never guessed', () => {
  const now = clock(T0);
  const tt = drive(now, [{ op: 'pause', at: T0 + 10000, id: 'p', ok: false }, { op: 'resume', at: T0 + 12000, id: 'r' }, { op: 'stop', at: T0 + 20000 }], 0);
  const parts = [{ anchor: T0 - 500, dur: 10500 }, { anchor: T0 + 13000, dur: 7000 }];
  const out = block(tt, { cam1: { basis: 'rtsp_first_video', started_ms: T0 - 500 } }, new Map([['cam1', rtspSummary(parts)]]));
  assert.equal(out.occupancy.pauses_complete, false);
  assert.equal(out.occupancy.pauses[0].applied_ok, false);
  const list = out.cameras.cam1.segment_list;
  assert.equal(list[0].status, 'ok');
  assert.equal(list[1].status, 'unknown');
  assert.equal(list[1].offset_s, null);
  assert.equal(out.cameras.cam1.timing_status, 'incomplete');
});

test('a part with no video (header only) is no_footage and does not shift the later parts', () => {
  const now = clock(T0);
  const tt = drive(now, [{ op: 'stop', at: T0 + 20000 }], 0);
  const parts = [{ anchor: T0 - 500, dur: 8000 }, { anchor: T0 + 8000, dur: 0, kept: false, cause: 'reconnect' }, { anchor: T0 + 10000, dur: 10020, cause: 'reconnect' }];
  const out = block(tt, { cam1: { basis: 'rtsp_first_video', started_ms: T0 - 500 } }, new Map([['cam1', rtspSummary(parts)]]));
  const list = out.cameras.cam1.segment_list;
  assert.equal(list[1].status, 'no_footage');
  assert.equal(list[2].camera_start_ms, 8000);
  // camera 8000 ms = wall T0+10000 = master 10000 ms
  assert.equal(list[2].offset_s, -2);
});

test('Source Record camera: the offset after a pause moves by (master gap - camera gap)', () => {
  const now = clock(T0);
  const tt = drive(now, [
    { op: 'pause', at: T0 + 10000, vendor: { cam2: { requestedMs: T0 + 9950, ackedMs: T0 + 9960, ok: true } } },
    { op: 'resume', at: T0 + 20000, vendor: { cam2: { requestedMs: T0 + 20100, ackedMs: T0 + 20110, ok: true } } },
    { op: 'stop', at: T0 + 30000 },
  ], 0);
  const out = block(tt, { cam2: { basis: 'record_start', started_ms: T0 - 200 } }, new Map());
  const list = out.cameras.cam2.segment_list;
  assert.equal(out.cameras.cam2.capture, 'source_record');
  assert.equal(list[0].offset_s, 0.2);
  // master gap 10000, camera gap 20105 - 9955 = 10150 -> offset 0.2 - 0.15
  assert.equal(list[1].offset_s, 0.05);
  assert.equal(list[1].master_start_ms, 10000);
});

test('masterPosAt and unionMs: positions skip confirmed pauses; overlapping intervals count once', () => {
  const pauses = [{ from_ms: 100, to_ms: 200, confirmed: true }, { from_ms: 300, to_ms: 400, confirmed: false }];
  assert.deepEqual(masterPosAt(250, 0, pauses), { pos_ms: 150, in_pause: false, unknown: false });
  assert.equal(masterPosAt(150, 0, pauses).in_pause, true);
  assert.equal(masterPosAt(450, 0, pauses).unknown, true);
  assert.equal(unionMs([[0, 10], [5, 20], [30, 40]], 0, 35), 25);
});

test('the real capture module reports every part: frames, progress_end, anchors and the joined positions', { timeout: 30000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-mini-ct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prev = process.env.FAKE_RTSP_FRAMES;
  process.env.FAKE_RTSP_FRAMES = '1';
  t.after(() => { if (prev === undefined) delete process.env.FAKE_RTSP_FRAMES; else process.env.FAKE_RTSP_FRAMES = prev; });
  const cap = createRtspCapture({ ffmpegBin: FAKE, restartDelayMs: 50, stopQuitMs: 2000 });
  const now = clock(Date.now());
  const tt = createTakeTiming({ sessionRef: 's', masterActive: true });
  const started = Date.now();
  assert.equal((await cap.start({ source: 'cam1', url: 'rtsp://10.0.0.5:554/1', dir })).ok, true);
  tt.masterStartRequested(Date.now()); tt.masterStartResponded(Date.now(), true);
  const masterStart = Date.now();
  for (let i = 0; i < 3; i += 1) {
    await sleep(900);
    const p = tt.pauseBegin('p' + i); const pr = Date.now(); tt.pauseApplied(p, { masterRequestedMs: pr, masterAckedMs: Date.now(), ok: true });
    await cap.pause('cam1');
    await sleep(300);
    const r = tt.resumeBegin('r' + i); const rr = Date.now(); tt.resumeApplied(r, { masterRequestedMs: rr, masterAckedMs: Date.now(), ok: true });
    await cap.resume('cam1');
  }
  await sleep(900);
  tt.stopBegin('s');
  const res = await cap.stop('cam1', { finalBase: 'take' });
  tt.stopApplied({ ackedMs: Date.now(), ok: true });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.segment_list.length, 4);
  // Under heavy load a short resume part can end before its first video: then it must be
  // reported as having no footage, never positioned. Every part with video is fully timed.
  const keptParts = res.segment_list.filter((s) => s.kept);
  assert.ok(keptParts.length >= 2, 'at least two parts with video: ' + JSON.stringify(res.segment_list));
  for (const s of res.segment_list) {
    if (!s.kept) { assert.equal(s.anchor_ms === null || s.bytes < 16 * 1024, true, JSON.stringify(s)); continue; }
    assert.equal(s.duration_basis, 'progress_end', 'final frame count from progress=end');
    assert.ok(s.frames > 0 && Math.abs(s.frames - s.out_time_ms * 30 / 1000) <= 1, 'frames ' + s.frames + ' vs out_time ' + s.out_time_ms);
    assert.ok(Number.isFinite(s.anchor_ms));
  }
  assert.deepEqual(res.segment_list.map((s) => s.cause), ['start', 'resume', 'resume', 'resume']);
  assert.equal(res.join.method, 'concat');
  assert.equal(res.join.parts, keptParts.length);
  const out = buildCaptureTiming({ timing: { obs_start_responded_ms: masterStart, cameras: { cam1: { basis: 'rtsp_first_video', started_ms: started } } }, takeTiming: tt, rtspBySource: new Map([['cam1', res]]), recordStarted: null, offsetFromTiming });
  const list = out.cameras.cam1.segment_list;
  assert.equal(list.length, 4);
  let pos = 0;
  for (let k = 0; k < list.length; k += 1) {
    if (!res.segment_list[k].kept) { assert.equal(list[k].status, 'no_footage'); continue; }
    assert.equal(list[k].status, 'ok', JSON.stringify(list[k]));
    assert.equal(list[k].camera_start_ms, pos, 'part ' + (k + 1) + ' starts where the kept parts before it end');
    pos += res.segment_list[k].out_time_ms;
  }
  assert.equal(out.occupancy.pauses.length, 3);
  void now;
});

test('watch copy: a multi-segment take places the mix per segment; one segment keeps the exact old filter', () => {
  const segs = [
    { status: 'ok', offset_s: 1.0, master_start_ms: 0, master_end_ms: 10000 },
    { status: 'ok', offset_s: -0.5, master_start_ms: 10000, master_end_ms: 20000 },
    { status: 'unknown', offset_s: null, master_start_ms: null, master_end_ms: null },
  ];
  const plan = segmentPlan(segs, 0, 0);
  assert.deepEqual(plan, [{ cameraStartS: 1, cameraEndS: 9.5, delayS: 1 }, { cameraStartS: 9.5, cameraEndS: 19.5, delayS: -0.5 }]);
  const args = watchArgs({ cameraPath: 'c.mp4', masterPath: 'm.mp4', masterTracks: 2, delayS: 1, segments: plan, outPath: 'o.mp4' });
  const graph = args[args.indexOf('-filter_complex') + 1];
  assert.match(graph, /asplit=2\[sp0\]\[sp1\]/);
  assert.match(graph, /\[sp0\]atrim=start_sample=0:end_sample=408000,asetpts=PTS-STARTPTS,adelay=delays=48000S:all=1\[sg0\]/);
  assert.match(graph, /\[sp1\]atrim=start_sample=480000:end_sample=960000,asetpts=PTS-STARTPTS,adelay=delays=456000S:all=1\[sg1\]/);
  const single = watchArgs({ cameraPath: 'c.mp4', masterPath: 'm.mp4', masterTracks: 2, delayS: 1, outPath: 'o.mp4' });
  assert.match(single[single.indexOf('-filter_complex') + 1], /adelay=delays=48000S:all=1,apad\[aout\]$/);
  assert.equal(segmentPlan([segs[0]], 0, 0), null);
});

function haveFfmpeg() {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch (_) { return false; }
}

test('watch copy with real ffmpeg: a beep after a pause lands at its camera time (not drifted by the resume wait)', { timeout: 60000, skip: !haveFfmpeg() && 'ffmpeg not installed' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-mini-wr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cam = path.join(dir, 'cam.mp4');
  const master = path.join(dir, 'master.mp4');
  const out = path.join(dir, 'watch.mp4');
  // Camera: 12 s of video. Master: 11 s, two mic tracks, beeps at master 2.0 s and 7.0 s.
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=12', '-c:v', 'libx264', '-preset', 'ultrafast', cam]);
  const beep = "aevalsrc='if(between(t,2,2.05)+between(t,7,7.05),sin(2*PI*1000*t),0)':s=48000:d=11";
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:size=320x180:rate=30:duration=11', '-f', 'lavfi', '-i', beep, '-f', 'lavfi', '-i', beep,
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', master]);
  // Segment 1: offset 1.0 over master 0-5 s; segment 2 (after the pause, camera back late): offset 0.5 over master 5-11 s.
  const plan = segmentPlan([
    { status: 'ok', offset_s: 1.0, master_start_ms: 0, master_end_ms: 5000 },
    { status: 'ok', offset_s: 0.5, master_start_ms: 5000, master_end_ms: 11000 },
  ], 0, 0);
  execFileSync('ffmpeg', watchArgs({ cameraPath: cam, masterPath: master, masterTracks: 2, delayS: 1.0, segments: plan, outPath: out, gate: false }));
  // Find beep onsets in the watch copy's audio (10 ms windows).
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-map', '0:a', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { maxBuffer: 64 * 1024 * 1024 });
  const onsets = [];
  let inBeep = false;
  for (let i = 0; i + 80 <= raw.length / 2; i += 80) {
    let peak = 0;
    for (let j = i; j < i + 80; j += 1) peak = Math.max(peak, Math.abs(raw.readInt16LE(j * 2)));
    if (peak > 3000 && !inBeep) { onsets.push(i / 8000); inBeep = true; } else if (peak < 1000) inBeep = false;
  }
  // Master 2.0 -> camera 3.0 (offset 1.0); master 7.0 -> camera 7.5 (offset 0.5). The old single delay put it at 8.0.
  assert.equal(onsets.length, 2, 'onsets ' + onsets);
  assert.ok(Math.abs(onsets[0] - 3.0) <= 0.03, 'first beep at ' + onsets[0]);
  assert.ok(Math.abs(onsets[1] - 7.5) <= 0.03, 'second beep at ' + onsets[1] + ' (old single delay: 8.0)');
});
