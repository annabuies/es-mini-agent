'use strict';

// Dead or dying mics are never "ok" (bench-1, 29 Dec 2026). The fixtures are the two
// takes of that night as numbers only: each mic's loudest level per 5 seconds, in dB.
// No audio is stored; the sound is rebuilt as noise at those levels.

const assert = require('node:assert/strict');
const test = require('node:test');
const { analyzeMeters, createAudioMonitor, evaluateAudio, meterFrame } = require('../audio-check');
const { createTrackAnalyzer, summarizeTake, summarizeTrack } = require('../audio-health');
const { createMicWatch, finishAudioHealth, findings } = require('../mic-watch');

const MICS = ['Mic 1', 'Mic 2', 'Mic 3', 'Mic 4'];
const list = (s) => s.split(' ').map(Number);
const amp = (db) => Math.pow(10, db / 20);
const DEAD_RMS = -79.6; // what four dead mics encoded to, identical on every track

// Take 2: all four died together 20 s in, and the file was marked ok.
const TAKE2 = [
  `-21 -17 -4 -16 ${'-69 '.repeat(12).trim()}`,
  `-63 -42 -7 -37 ${'-69 '.repeat(12).trim()}`,
  `-21 -17 -4 -16 ${'-69 '.repeat(12).trim()}`,
  `-63 -42 -7 -37 ${'-69 '.repeat(12).trim()}`,
].map(list);
// Take 3: a good take.
const TAKE3 = [
  '-18 -26 -27 -15 -6 -14 -42 -14 -36 -17 -17 -49 -21 -24 -16 -5 -10 -14 -12 -43 -12 -20 -5 -19',
  '-38 -46 -59 -44 -15 -23 -22 -9 -19 -23 -21 -47 -17 -23 -42 -8 -6 -4 -14 -37 -10 -42 -12 -43',
  '-37 -43 -50 -42 -10 -37 -44 -19 -35 -6 -9 -50 -22 -27 -34 -9 -15 -15 -6 -44 -14 -40 -12 -39',
  '-40 -50 -59 -48 -19 -36 -37 -17 -39 -22 -22 -22 -5 -10 -25 -12 -6 -7 -14 -15 -6 -44 -17 -46',
].map(list);

/** Stereo float PCM from one { rms, peak } (dB) per second. */
function pcm(seconds, seed) {
  let x = seed * 2654435761 >>> 0;
  const out = new Float32Array(seconds.length * 96000);
  seconds.forEach((s, n) => {
    const a = amp(s.rms) * Math.sqrt(3); // uniform noise of this RMS
    for (let i = n * 96000; i < (n + 1) * 96000; i += 1) {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      out[i] = (x / 0xffffffff * 2 - 1) * a;
    }
    if (s.peak !== undefined) out[n * 96000] = amp(s.peak);
  });
  return Buffer.from(out.buffer);
}

/** 5-second peaks -> seconds. A live second moves; a floor second is exactly the floor. */
function fromPeaks(peaks, mic) {
  return peaks.flatMap((peak, i) => Array.from({ length: 5 }, (_, s) => (peak <= -69
    ? { rms: DEAD_RMS, peak: s ? undefined : peak }
    : { rms: peak - 12 - ((i * 5 + s) * (3 + mic) % 7), peak: s ? undefined : peak })));
}

function analyse(perTrack) {
  return summarizeTake(perTrack.map((seconds, i) => {
    const a = createTrackAnalyzer();
    a.push(pcm(seconds, i + 1));
    return summarizeTrack(i, a.finish());
  }));
}

const steady = (rms, n) => Array.from({ length: n }, () => ({ rms }));
const talking = (n, mic) => Array.from({ length: n }, (_, s) => ({ rms: -30 - ((s * (3 + mic)) % 11) }));

test('file: take 2, four mics on one flat floor at -69 dB peak, is bad', () => {
  const h = analyse(TAKE2.map(fromPeaks));
  assert.equal(h.level, 'fail');
  assert.ok(h.codes.includes('mic_dropout'), h.codes.join());
  assert.deepEqual(h.flat_together, { from_s: 20, s: 60 });
  for (const t of h.tracks) {
    assert.equal(t.level, 'fail', t.label);
    assert.equal(t.silent, false, 'the old silent line (-90) never saw it');
    assert.equal(t._seconds, undefined);
  }
});

test('file: take 3, a good take with its quiet moments, is not flagged', () => {
  const perTrack = TAKE3.map(fromPeaks);
  for (const seconds of perTrack) seconds[47] = { rms: DEAD_RMS }; // every track at the floor for 1 s, as measured
  const h = analyse(perTrack);
  assert.equal(h.flat_together, undefined);
  assert.ok(!h.codes.includes('mic_dropout') && !h.codes.includes('mic_silent'), h.codes.join());
  assert.equal(h.level, 'ok', h.codes.join());
});

test('file: two people and one never talks is not a dropout, nor is a quiet room that moves', () => {
  const one = analyse([talking(60, 0), steady(DEAD_RMS, 60)]);
  assert.equal(one.flat_together, undefined);
  assert.ok(!one.codes.includes('mic_dropout'));
  const room = analyse([0, 1].map((m) => Array.from({ length: 60 }, (_, s) => ({ rms: -74 - ((s * (3 + m)) % 5) }))));
  assert.equal(room.flat_together, undefined);
  assert.equal(analyse([steady(DEAD_RMS, 60)]).flat_together, undefined, 'one track says nothing');
  assert.equal(analyse([steady(DEAD_RMS, 19), steady(DEAD_RMS, 19)]).flat_together, undefined, 'under 20 s');
});

// ---------- the live meters ----------

const T0 = 1000000;

/** 20 frames a second from `from` to `to` seconds. mode per mic: live | zero | stuck | <dB>. */
function feed(watch, from, to, modes = {}) {
  for (let k = from * 20; k < to * 20; k += 1) {
    const levels = {};
    MICS.forEach((name, i) => {
      const mode = modes[name] === undefined ? modes.all === undefined ? 'live' : modes.all : modes[name];
      const wobble = 3 * Math.sin(k * (0.7 + i * 0.37) + i);
      const v = mode === 'zero' ? 0 : mode === 'stuck' ? amp(-69) : amp((mode === 'live' ? -40 : mode) + wobble);
      levels[name] = [[v, v, v], [v, v, v]];
    });
    watch.frame({ at: T0 + k * 50, levels });
  }
}

function watched(parts, stopAt) {
  const w = createMicWatch(MICS);
  w.started(T0);
  for (const [from, to, modes] of parts) feed(w, from, to, modes);
  return w.result(T0 + stopAt * 1000);
}

const PENDING = { level: 'unknown', codes: [], tracks: [], identical_pairs: [], pending: true };

test('live: all four dying 20 s in makes the take bad, whatever the file says', () => {
  for (const dead of ['zero', 'stuck']) {
    const w = watched([[0, 20], [20, 60, { all: dead }]], 60);
    assert.equal(w.covered, true);
    assert.equal(w.mics['Mic 1'].dead_from_s, 20);
    const h = finishAudioHealth({ level: 'ok', codes: [], tracks: [], identical_pairs: [] }, w, MICS);
    assert.equal(h.level, 'fail');
    assert.deepEqual(h.codes, ['mic_dropout']);
    assert.deepEqual(h.tracks.map((t) => [t.index, t.level, t.silent]), [[0, 'fail', false], [1, 'fail', false], [2, 'fail', false], [3, 'fail', false]]);
  }
  assert.equal(finishAudioHealth(PENDING, watched([[0, 30, { all: 'zero' }]], 30), MICS).level, 'fail');
  assert.equal(finishAudioHealth(null, watched([[0, 30, { all: 'zero' }]], 30), MICS).codes[0], 'mic_silent');
});

test('live: a quiet room, one person who never talks, a short gap and a pause are not faults', () => {
  assert.deepEqual(findings(watched([[0, 60, { all: -75 }]], 60), MICS), []);
  assert.deepEqual(findings(watched([[0, 60, { 'Mic 2': -76 }]], 60), MICS), []);
  assert.deepEqual(findings(watched([[0, 20], [20, 24, { all: 'zero' }], [24, 40]], 40), MICS), []);
  const w = createMicWatch(MICS);
  w.started(T0);
  feed(w, 0, 20);
  w.paused(T0 + 20000);
  feed(w, 20, 50, { all: 'zero' });
  w.resumed(T0 + 50000);
  feed(w, 50, 70);
  w.stopped(T0 + 70000);
  feed(w, 70, 90, { all: 'zero' });
  const r = w.result(T0 + 90000);
  assert.deepEqual(findings(r, MICS), []);
  assert.equal(r.covered, true);
});

// H10: an input nobody uses must not make every take a warning.
test('live: a whole take at the volume-zero floor is bad; one unused input beside live mics is only noted', () => {
  const all = finishAudioHealth(null, watched([[0, 30, { all: -88 }]], 30), MICS);
  assert.equal(all.level, 'fail');
  const fine = () => analyse(MICS.map(() => talking(30, 1)));
  const one = finishAudioHealth(fine(), watched([[0, 30, { 'Mic 4': -88 }]], 30), MICS);
  assert.equal(one.level, 'ok');
  assert.deepEqual(one.codes, []);
  assert.deepEqual([one.tracks[3].not_in_use, one.tracks[3].silent, one.tracks[3].level, one.tracks[3].codes], [true, false, 'ok', []]);
  assert.equal(finishAudioHealth(null, watched([[0, 30, { 'Mic 4': -88 }]], 30), MICS), null, 'a note alone claims nothing about the file');
  const two = finishAudioHealth(null, watched([[0, 30, { 'Mic 1': -88, 'Mic 2': -88, 'Mic 3': -88, 'Mic 4': 'zero' }]], 30), MICS);
  assert.equal(two.level, 'fail');
  assert.deepEqual(two.tracks.map((t) => t.codes), [['mic_silent'], ['mic_silent'], ['mic_silent'], ['mic_silent']], 'no live mic left: the quiet ones still warn');
});

test('live: a mic behind a noise gate is left to the file check', () => {
  const w = watched([[0, 30, { 'Mic 1': 'zero' }]], 30);
  w.mics['Mic 1'].gated = true;
  assert.deepEqual(findings(w, MICS), []);
});

test('a real long silence is taken back only when the meters saw every mic alive throughout', () => {
  const flat = () => analyse(MICS.map(() => [...talking(10, 1), ...steady(DEAD_RMS, 30)]));
  assert.equal(flat().level, 'fail', 'with no live watch the file verdict stands');
  const alive = finishAudioHealth(flat(), watched([[0, 10], [10, 40, { all: -76 }]], 40), MICS);
  assert.equal(alive.level, 'ok');
  assert.equal(alive.flat_together.quiet_room, true);
  assert.deepEqual(alive.codes, []);
  const blind = watched([[0, 10]], 40); // meters stopped: not covered
  assert.equal(finishAudioHealth(flat(), blind, MICS).level, 'fail');
});

test('before a take, every mic at the volume-zero floor is said; one quiet mic is not', () => {
  const at = (db) => (name) => [[amp(db(name)), amp(db(name)), amp(db(name))]];
  const frames = (db) => Array.from({ length: 30 }, (_, k) => ({ at: k * 50, levels: Object.fromEntries(MICS.map((n, i) => [n, at(db)(n).map((ch) => ch.map((v) => v * (1 + 0.01 * ((k + i) % 3))))])) }));
  const info = { mics: {}, recTracks: 15, evoPresent: true };
  MICS.forEach((m, i) => { info.mics[m] = { exists: true, muted: false, volume_mul: 1, volume_db: 0, tracks: { [String(i + 1)]: true } }; });
  const check = (db, options) => evaluateAudio(analyzeMeters(frames(db), MICS), info, '2026-12-29T22:00:00Z', MICS, options);
  const quiet = check(() => -88, { beforeTake: true });
  assert.deepEqual([quiet.level, quiet.codes], ['warn', ['mics_very_quiet']]);
  assert.deepEqual(check(() => -88).codes, [], 'not during a take');
  assert.deepEqual(check((n) => (n === 'Mic 2' ? -88 : -50), { beforeTake: true }).codes, []);
});

test('the take watch: fed by OBS, gated mics marked, handed to the stop', async (t) => {
  // Node 22 ends a test whose only pending timer is unref'd (the monitor's sleep).
  const hold = setInterval(() => {}, 1000);
  t.after(() => clearInterval(hold));
  let now = T0;
  t.mock.method(Date, 'now', () => now);
  let emit;
  const createClient = (onEvent) => {
    emit = onEvent;
    return {
      ensureConnected: async () => {},
      close() {},
      request: async (type, data) => ({
        requestStatus: { result: true },
        responseData: type === 'GetSourceFilterList' && data.sourceName === 'Mic 3' ? { filters: [{ filterKind: 'noise_gate_filter', filterEnabled: true }] } : {},
      }),
    };
  };
  const mon = createAudioMonitor({ createClient, windowMs: 5, takeEvalMs: 3600000, log: () => {}, warn: () => {} });
  const take = mon.beginTake();
  await take.preStart;
  emit('RecordStateChanged', { outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' });
  for (let k = 0; k < 800; k += 1) {
    now = T0 + k * 50;
    emit('InputVolumeMeters', { inputs: MICS.map((inputName, i) => { const v = k < 400 ? amp(-40 + Math.sin(k + i)) : 0; return { inputName, inputLevelsMul: [[v, v, v]] }; }) });
  }
  emit('RecordStateChanged', { outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPING' });
  const end = await mon.endTake();
  assert.equal(end.watch.mics['Mic 1'].heard_before, true);
  assert.equal(end.watch.mics['Mic 3'].gated, true);
  const h = finishAudioHealth(null, end.watch, MICS);
  assert.deepEqual(h.tracks.map((tr) => tr.index), [0, 1, 3]);
  assert.equal(h.level, 'fail');
  assert.ok(meterFrame({ inputs: [] }, 1));
});

// ---------- round 2 ----------

const ZERO = -Infinity;
const room = (n, parts) => Array.from({ length: n }, (_, i) => parts(i));
/** Every mic: the same seconds; a number is a flat level in dB, null is talk. */
const takes = (seconds, mics = 4) => analyse(Array.from({ length: mics }, (_, m) => seconds.map((rms, s) => ({ rms: rms === null ? -30 - ((s * (3 + m)) % 11) : rms }))));
const span = (...parts) => parts.flatMap(([n, rms]) => Array.from({ length: n }, () => rms));
const gatedWatch = (parts, stopAt, names = MICS) => {
  const w = watched(parts, stopAt);
  for (const name of names) w.mics[name].gated = true;
  return w;
};

test('H1: a gated room is not failed for a shared digital-zero pause', () => {
  const file = takes(span([50, null], [20, ZERO], [50, null]));
  assert.equal(file.level, 'fail', 'the file alone');
  const h = finishAudioHealth(file, gatedWatch([[0, 50], [50, 70, { all: 'zero' }], [70, 120]], 120), MICS);
  assert.deepEqual([h.level, h.codes], ['ok', []]);
});

test('H1: a gated room whose mics stay dead to the end is still caught', () => {
  const dead = (alive, gone) => finishAudioHealth(takes(span([alive, null], [gone, ZERO])), gatedWatch([[0, alive], [alive, alive + gone, { all: 'zero' }]], alive + gone), MICS);
  const long = dead(20, 60);
  assert.equal(long.level, 'fail');
  assert.ok(long.codes.includes('mic_dropout'));
  const short = dead(100, 25); // the last fifth: a dead room or a silent ending
  assert.equal(short.level, 'warn');
  assert.ok(short.codes.includes('mic_dropout'));
  const never = finishAudioHealth(takes(span([60, ZERO])), gatedWatch([[0, 60, { all: 'zero' }]], 60), MICS);
  assert.equal(never.level, 'fail');
});

test('H1: one gated mic whose person stops talking early is not failed', () => {
  const file = analyse([0, 1].map((m) => span([100, null], [25, m ? ZERO : null]).map((rms, s) => ({ rms: rms === null ? -30 - ((s * (3 + m)) % 11) : rms }))));
  const two = MICS.slice(0, 2);
  const w = createMicWatch(two);
  w.started(T0);
  feed(w, 0, 100);
  feed(w, 100, 125, { 'Mic 2': 'zero' });
  const r = w.result(T0 + 125000);
  r.mics['Mic 1'].gated = true;
  r.mics['Mic 2'].gated = true;
  assert.equal(finishAudioHealth(file, r, two).level, 'ok');
});

const quietFile = () => takes(span([20, null], [60, DEAD_RMS]));

test('P2-2/H4: a good start cannot take back a floor the meters saw die', () => {
  const h = finishAudioHealth(quietFile(), watched([[0, 20], [20, 80, { all: -95 }]], 80), MICS);
  assert.equal(h.level, 'fail');
  assert.ok(h.codes.includes('mic_dropout'));
  assert.equal(h.flat_together.quiet_room, undefined);
  const alive = finishAudioHealth(quietFile(), watched([[0, 20], [20, 80, { all: -76 }]], 80), MICS);
  assert.equal(alive.level, 'ok');
  assert.equal(alive.flat_together.quiet_room, true);
});

test('P2-2: the meters are read on the file clock, across a pause', () => {
  const after = (level) => {
    const w = createMicWatch(MICS);
    w.started(T0);
    feed(w, 0, 20);
    w.paused(T0 + 20000);
    feed(w, 20, 80, { all: 'zero' });
    w.resumed(T0 + 80000);
    feed(w, 80, 140, { all: level }); // the file's seconds 20 to 80
    w.stopped(T0 + 140000);
    return finishAudioHealth(quietFile(), w.result(T0 + 140000), MICS);
  };
  assert.equal(after(-76).level, 'ok');
  assert.equal(after(-95).level, 'fail');
});

test('P2-2: a stretch with seconds the meters missed keeps the file verdict', () => {
  const h = finishAudioHealth(quietFile(), watched([[0, 20], [20, 40, { all: -76 }], [44, 80, { all: -76 }]], 80), MICS);
  assert.equal(h.level, 'fail');
});

test('P2-2: every flat stretch is asked about, not only the longest', () => {
  const file = takes(span([20, null], [40, DEAD_RMS], [10, null], [25, -71]));
  assert.equal(file.flat_together.s, 40);
  const h = finishAudioHealth(file, watched([[0, 20], [20, 60, { all: -76 }], [60, 70], [70, 95, { all: -95 }]], 95), MICS);
  assert.equal(h.level, 'fail');
});

test('H2/P3-2: three hours of four flat tracks take well under 200 ms', () => {
  const stats = { frames: 1, durationS: 10800, rms: 1e-4, maxAbs: 3e-4, clipped: 0, longestZeroFrames: 0, spans: [], fingerprint: 'a' };
  const tracks = [0, 1, 2, 3].map((i) => summarizeTrack(i, Object.assign({}, stats, { fingerprint: 'f' + i, seconds: Array(10800).fill(DEAD_RMS) })));
  const from = process.hrtime.bigint();
  const block = summarizeTake(tracks);
  const ms = Number(process.hrtime.bigint() - from) / 1e6;
  assert.deepEqual(block.flat_together, { from_s: 0, s: 10800 });
  assert.ok(ms < 200, `${ms.toFixed(0)} ms`);
});

test('H3: a mic that goes dead for a moment and comes back is a warning with its time span', () => {
  const muted = () => watched([[0, 30], [30, 36, { 'Mic 2': 'zero' }], [36, 60]], 60);
  const live = finishAudioHealth(null, muted(), MICS);
  assert.deepEqual([live.level, live.codes, live.tracks[0].silent], ['warn', ['mic_dropout'], false]);
  assert.deepEqual(live.tracks[0].live_dead_spans.map(([from, s]) => [Math.round(from), Math.round(s)]), [[30, 6]]);
  // The file holds the same six seconds of exact zero, which alone would fail it.
  const file = analyse([0, 1, 2, 3].map((m) => talking(60, m).map((x, s) => (m === 1 && s >= 30 && s < 36 ? { rms: ZERO } : x))));
  assert.equal(file.level, 'fail');
  const h = finishAudioHealth(file, muted(), MICS);
  assert.equal(h.level, 'warn');
  assert.equal(h.tracks[1].level, 'warn');
});

test('H3: all four muted for a while and back is a warning, not a lost take', () => {
  const file = takes(span([60, null], [25, ZERO], [95, null]));
  const h = finishAudioHealth(file, watched([[0, 60], [60, 85, { all: 'zero' }], [85, 180]], 180), MICS);
  assert.equal(h.level, 'warn');
  assert.ok(h.codes.includes('mic_dropout'));
});

test('H3: gone for a quarter of the take or still dead at the end fails', () => {
  const level = (parts, stop) => finishAudioHealth(null, watched(parts, stop), MICS).level;
  assert.equal(level([[0, 30], [30, 50, { 'Mic 2': 'zero' }], [50, 60]], 60), 'fail', 'a third of the take');
  assert.equal(level([[0, 54], [54, 60, { 'Mic 2': 'zero' }]], 60), 'fail', 'dead at the end');
  assert.equal(level([[0, 20], [20, 79, { all: 'zero' }]], 79), 'fail', 'bench-1');
  const head = finishAudioHealth(null, watched([[0, 8, { 'Mic 2': 'zero' }], [8, 60]], 60), MICS);
  assert.deepEqual([head.level, head.codes], ['warn', ['mic_silent_head']]);
});

test('H11: without the live watch, a mic that was loud and then flat to the end is said', () => {
  const dies = () => Array.from({ length: 80 }, (_, s) => ({ rms: s < 20 ? -30 - (s % 11) : DEAD_RMS }));
  const one = finishAudioHealth(analyse([dies()]), null, MICS);
  assert.deepEqual([one.level, one.codes, one.live_watch], ['warn', ['mic_dropout'], false]);
  const some = finishAudioHealth(analyse([talking(80, 0), dies(), talking(80, 2), dies()]), null, MICS);
  assert.equal(some.level, 'warn');
  assert.deepEqual(some.tracks.filter((t) => t.codes.includes('mic_dropout')).map((t) => t.index), [1, 3]);
  const never = finishAudioHealth(analyse([talking(80, 0), steady(DEAD_RMS, 80)]), null, MICS);
  assert.ok(!never.codes.includes('mic_dropout'), 'a mic that was never loud is not one that died');
});

test('H11: the meters take a flat tail back, and the take says when they did not run', () => {
  const file = () => analyse([talking(80, 0), Array.from({ length: 80 }, (_, s) => ({ rms: s < 20 ? -30 - (s % 11) : DEAD_RMS }))]);
  const h = finishAudioHealth(file(), watched([[0, 20], [20, 80, { 'Mic 2': -76 }]], 80), MICS);
  assert.deepEqual([h.level, h.codes, h.live_watch], ['ok', [], undefined]);
  assert.equal(finishAudioHealth(file(), watched([], 80), MICS).live_watch, false);
  assert.equal(finishAudioHealth(file(), watched([[0, 30]], 80), MICS).live_watch, 'partial');
  assert.equal(finishAudioHealth(null, null, MICS), null);
});

test('H8: the pre-take check does not call gated or suppressed mics very quiet', async () => {
  const quiet = async (filtered) => {
    const createClient = (onEvent) => ({
      ensureConnected: async () => {
        for (let k = 0; k < 30; k += 1) onEvent('InputVolumeMeters', { inputs: MICS.map((inputName, i) => { const v = amp(-86) * (1 + 0.01 * ((k + i) % 3)); return { inputName, inputLevelsMul: [[v, v, v]] }; }) });
      },
      close() {},
      request: async (type, data) => ({
        requestStatus: { result: true },
        responseData: type === 'GetSourceFilterList' && filtered.includes(data.sourceName) ? { filters: [{ filterKind: 'noise_suppress_filter_v2', filterEnabled: true }] } : {},
      }),
    });
    const hold = setInterval(() => {}, 1000);
    const block = await createAudioMonitor({ createClient, windowMs: 5, evo: false, log: () => {}, warn: () => {} }).check('idle');
    clearInterval(hold);
    return block.codes;
  };
  assert.ok((await quiet([])).includes('mics_very_quiet'));
  assert.ok(!(await quiet(MICS)).includes('mics_very_quiet'));
  assert.ok((await quiet(['Mic 1'])).includes('mics_very_quiet'), 'the mics without a filter are all very quiet');
});
