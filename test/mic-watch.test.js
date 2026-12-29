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

test('live: a whole take at the volume-zero floor is bad; one empty chair at that floor is a warning', () => {
  const all = finishAudioHealth(null, watched([[0, 30, { all: -88 }]], 30), MICS);
  assert.equal(all.level, 'fail');
  const one = finishAudioHealth(null, watched([[0, 30, { 'Mic 4': -88 }]], 30), MICS);
  assert.equal(one.level, 'warn');
  assert.deepEqual(one.tracks.map((t) => t.index), [3]);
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
