'use strict';

// What OBS's live meters showed during a take, and what that says about the finished
// file. Bench-1, 29 Dec 2026: all four mics died together 20 s into a take, the file
// held a steady -69 dB floor, and the take was marked ok.
//
// The meters are read before the file is encoded, so they tell the two apart where the
// file cannot: a dead path reads exactly zero (or never changes), while a mic in a quiet
// room still moves. A mic with its volume at zero reads about -88 dB.

const { FAIL_FRACTION, levelOf } = require('./audio-health');

// Under this a meter reads nothing at all (digital zero is -Infinity).
const DEAD_DB = -100;
const DEAD_MS = 5000;
// A whole take under this is the volume-zero floor (about -88), not a quiet room.
const VERY_QUIET_DB = -82;
const QUIET_MIN_MS = 10000;
// Meter events come about 20 a second. A longer gap says nothing either way.
const GAP_MS = 2000;
const COVERED_FRACTION = 0.9;
// The one line between "warn" and "fail" for a mic that stopped and came back: the share
// of the take audio-health.js already fails a silent span at (a quarter). A mute button or
// a bumped cable is well under it; a mic gone for a quarter of the take spoiled the take.
// A mic still dead when the take ends fails whatever its share.
const FAIL_SHARE = FAIL_FRACTION;
// One byte per recorded second and mic (0 no meter, 1 heard nothing, 2 above the
// volume-zero floor): 6 hours is 21 KB a mic. Past it a second counts as not watched.
const MAX_SECONDS = 6 * 3600;
// The meters' clock and the file's differ by the delay of OBS's start, pause and resume
// events: this many seconds at each edge of a stretch are not asked about.
const EDGE_S = 1;
// A file stretch ending this close to the end of the take ran to the end.
const END_SLACK_S = 2;
const LEVEL_RANK = { ok: 0, unknown: 0, warn: 1, fail: 2 };
// What a gate that closes does to a file.
const GATE_CODES = ['mic_silent_head', 'mic_silent_span', 'mic_zero_run'];

const dbToMul = (db) => Math.pow(10, db / 20);
const mulToDb = (mul) => (mul > 0 ? Math.round(20 * Math.log10(mul) * 10) / 10 : null);
const tenth = (ms) => Math.round(ms / 100) / 10;
const worse = (a, b) => (LEVEL_RANK[b] > LEVEL_RANK[a] ? b : a);

const freshMic = () => ({ seen: false, heard: false, max: 0, last: null, run: null, runs: [], seconds: new Uint8Array(MAX_SECONDS) });

/** frame(): { at, levels: { name: [[magnitude, peak, inputPeak], ...] } } (audio-check.js). */
function createMicWatch(micNames) {
  const mics = new Map(micNames.map((name) => [name, freshMic()]));
  let startedAt = null;
  let stoppedAt = null;
  let pausedAt = null;
  let pausedMs = 0;
  // Times below are recorded time (the file's clock): ms since the start, pauses left out.
  let lastT = null;
  let watchedMs = 0;

  const endRun = (m) => {
    if (m.run && m.run.to - m.run.from >= DEAD_MS) m.runs.push(m.run);
    m.run = null;
  };

  function frame(f) {
    if (startedAt === null || stoppedAt !== null || pausedAt !== null) return;
    const t = f.at - startedAt - pausedMs;
    const gap = lastT === null ? 0 : t - lastT;
    if (gap > GAP_MS) for (const m of mics.values()) { endRun(m); m.last = null; }
    else watchedMs += gap;
    const previousT = lastT === null || gap > GAP_MS ? t : lastT;
    lastT = t;
    const second = Math.floor(t / 1000);
    for (const [name, m] of mics) {
      const channels = f.levels[name];
      // Never listed at all is a different problem (the mic check names it).
      if (!channels && !m.seen) continue;
      m.seen = true;
      let value = 0;
      for (const ch of channels || []) value = Math.max(value, Number(ch[0]) || 0, Number(ch[1]) || 0);
      const key = channels ? JSON.stringify(channels) : null;
      const dead = value < dbToMul(DEAD_DB) || key === m.last;
      m.last = key;
      m.max = Math.max(m.max, value);
      const alive = !dead && value >= dbToMul(VERY_QUIET_DB);
      if (second >= 0 && second < MAX_SECONDS) m.seconds[second] = Math.max(m.seconds[second], alive ? 2 : 1);
      if (!dead) {
        endRun(m);
        m.heard = m.heard || alive;
      } else if (m.run) m.run.to = t;
      else m.run = { from: previousT, to: t, heard: m.heard };
    }
  }

  return {
    frame,
    started(at) {
      startedAt = at;
      lastT = null;
      watchedMs = 0;
      pausedMs = 0;
      for (const m of mics.values()) Object.assign(m, freshMic());
    },
    paused(at) { if (pausedAt === null) pausedAt = at; },
    resumed(at) {
      if (pausedAt === null) return;
      pausedMs += at - pausedAt;
      pausedAt = null;
    },
    stopped(at) { if (stoppedAt === null) stoppedAt = at; },
    /**
     * -> { watched_s, recorded_s, covered, mics: { name: { seen, heard, peak_db, dead_s (all
     * dead runs), dead_from_s, dead_to_end, dead_spans, heard_before, seconds } } }.
     */
    result(at) {
      const end = stoppedAt !== null ? stoppedAt : at;
      const recordedMs = startedAt === null ? 0 : Math.max(0, end - startedAt - pausedMs - (pausedAt !== null ? end - pausedAt : 0));
      const out = {};
      for (const [name, m] of mics) {
        // Still dead when the meters last spoke.
        const open = m.run && m.run.to - m.run.from >= DEAD_MS ? m.run : null;
        const runs = open ? [...m.runs, open] : m.runs;
        out[name] = {
          seen: m.seen,
          heard: m.heard,
          peak_db: mulToDb(m.max),
          dead_s: tenth(runs.reduce((sum, r) => sum + r.to - r.from, 0)),
          dead_from_s: runs.length ? tenth(runs[0].from) : null,
          dead_to_end: !!open,
          dead_spans: runs.map((r) => [tenth(r.from), tenth(r.to - r.from)]),
          heard_before: runs.length ? runs[0].heard : false,
          seconds: m.seconds,
        };
      }
      return { watched_s: tenth(watchedMs), recorded_s: tenth(recordedMs), covered: recordedMs > 0 && watchedMs >= COVERED_FRACTION * recordedMs, mics: out };
    },
  };
}

/** A mic that was heard, stopped and came back, for less than FAIL_SHARE of the take. */
function cameBack(watch, m) {
  return m.heard && m.dead_s * 1000 >= DEAD_MS && !m.dead_to_end && m.dead_s < FAIL_SHARE * watch.recorded_s;
}

/**
 * -> what the live watch says about each mic that is not plainly fine:
 * { index, code, level, spans } for one that is not ok, { index, notInUse: true } for a
 * quiet input in a room whose other mics are heard. A gated mic is not judged.
 */
function findings(watch, micNames) {
  const out = [];
  const listed = micNames.map((name, index) => ({ index, m: watch && watch.mics[name] })).filter(({ m }) => m && m.seen);
  const judged = listed.filter(({ m }) => !m.gated);
  const quiet = [];
  for (const { index, m } of judged) {
    if (m.dead_s * 1000 >= DEAD_MS) {
      const level = cameBack(watch, m) ? 'warn' : 'fail';
      // The app reads these as "silent", "silent at the start" and "dropped out".
      const head = level === 'warn' && m.dead_spans.length === 1 && m.dead_from_s < 1;
      out.push({ index, code: !m.heard ? 'mic_silent' : head ? 'mic_silent_head' : 'mic_dropout', level, spans: m.dead_spans });
    } else if (watch.watched_s * 1000 >= QUIET_MIN_MS && (m.peak_db === null || m.peak_db < VERY_QUIET_DB)) quiet.push(index);
  }
  for (const index of quiet) {
    // One empty chair or unplugged input beside live mics is not a fault of the take.
    if (listed.some((other) => other.index !== index && other.m.heard)) out.push({ index, notInUse: true });
    else out.push({ index, code: 'mic_silent', level: quiet.length === judged.length ? 'fail' : 'warn' });
  }
  return out.sort((a, b) => a.index - b.index);
}

/**
 * Was this mic alive during [from, from + s) of the file, a stretch the file holds flat?
 * 'alive', 'dead' (the file's verdict stands) or 'unsure' (a warning).
 */
function duringStretch(watch, m, from, s, length) {
  if (!m || !m.seen) return 'dead';
  const toEnd = from + s >= length - END_SLACK_S;
  if (m.gated) {
    // A gate reads zero when nobody talks, so being heard at all is the only proof of life.
    // Still shut when the take ends, the mic may as well have died.
    if (!m.heard) return 'dead';
    if (s < FAIL_SHARE * length) return toEnd ? 'unsure' : 'alive';
    return toEnd ? 'dead' : 'unsure';
  }
  const dead = (second) => m.dead_spans.some(([at, len]) => second >= at - 2 && second <= at + len + 2);
  let explained = false;
  for (let second = from + EDGE_S; second < from + s - EDGE_S; second += 1) {
    if (m.seconds[second] === 2) continue;
    // A short dropout the meters saw end again: not a quiet room, not a lost take.
    if (!(watch.covered && cameBack(watch, m) && dead(second))) return 'dead';
    explained = true;
  }
  return explained ? 'unsure' : 'alive';
}

/** The file's verdict, with what the live meters saw of each flat or zero stretch. */
function reviewFile(block, watch, micNames) {
  if (!block.tracks || !block.tracks.length) return block;
  const length = Math.max(...block.tracks.map((t) => t.duration_s || 0));
  const flat = block.flat_together;
  let together = null;
  if (flat) {
    const verdicts = [];
    for (const [from, s] of [[flat.from_s, flat.s], ...(flat.others || [])]) {
      for (const name of micNames) verdicts.push(duringStretch(watch, watch.mics[name], from, s, length));
    }
    together = verdicts.includes('dead') ? 'fail' : verdicts.includes('unsure') ? 'warn' : null;
  }
  // One gated mic flat to the end while others carried on is most likely someone who stopped
  // talking. A room that went flat together is the `together` verdict above.
  const aliveInTail = (m, tail) => (m && m.seen && m.gated
    ? m.heard && tail.s < FAIL_SHARE * length && block.tracks.length > 1
    : duringStretch(watch, m, tail.from_s, tail.s, length) === 'alive');
  let changed = false;
  const tracks = block.tracks.map((track) => {
    const t = Object.assign({}, track, { codes: track.codes.slice() });
    const m = watch.mics[micNames[t.index]];
    const soft = {};
    let touched = false;
    if (t.floor_from) {
      let floor = together;
      if (t.flat_tail && !aliveInTail(m, t.flat_tail)) floor = floor || 'warn';
      if (floor) soft.floor = floor;
      else {
        t.codes = t.codes.filter((c) => c !== 'mic_dropout');
        delete t.floor_from;
        delete t.flat_tail;
      }
      touched = true;
    }
    if (m && m.seen && m.gated && m.heard && !t.codes.includes('mic_silent') && t.codes.some((c) => GATE_CODES.includes(c))) {
      // Zero and silent spans are the gate working, unless the track never came back and
      // that was a large share of the take, or there is no other mic to compare with.
      const tail = t.quiet_tail_s || 0;
      if (!tail || (tail < FAIL_SHARE * t.duration_s && block.tracks.length > 1)) t.codes = t.codes.filter((c) => !GATE_CODES.includes(c));
      else soft.gap = true;
      touched = true;
    } else if (m && m.seen && !m.gated && watch.covered && cameBack(watch, m) && t.codes.includes('mic_zero_run')
      && t.longest_zero_ms <= Math.max(...m.dead_spans.map(([, s]) => s)) * 1000 + 2000) {
      // The file's zero run is the dropout the meters saw end again.
      soft.zero = true;
      touched = true;
    }
    if (!touched) return track;
    changed = true;
    // A floor verdict never lowers what the track's other codes already say.
    t.level = t.codes.length ? levelOf(t, soft) : 'ok';
    return t;
  });
  if (!changed) return block;
  const out = Object.assign({}, block, {
    tracks,
    codes: [...new Set([...block.codes, ...tracks.flatMap((t) => t.codes)])].filter((c) => tracks.some((t) => t.codes.includes(c))),
    level: tracks.reduce((level, t) => worse(level, t.level), 'ok'),
  });
  if (flat && together !== 'fail') out.flat_together = Object.assign({ quiet_room: together === null }, flat);
  return out;
}

function emptyTrack(index, name) {
  return { index, label: name, duration_s: null, mean_db: null, max_db: null, longest_zero_ms: 0, silent_ms: 0, silent: false, clipped_samples: 0, silent_spans: [], codes: [], level: 'ok' };
}

/**
 * The take's audio_health with what the meters saw. `health` is audio-health.js's block,
 * a pending or unknown one, or null (no master file check). A bad verdict only gets better
 * where the meters saw why: a quiet room, a gate, a short dropout that ended. `live_watch`
 * is set when the meters did not see the take (false) or only part of it ('partial').
 */
function finishAudioHealth(health, watch, micNames) {
  const seen = !!watch && Object.values(watch.mics).some((m) => m.seen);
  const liveWatch = !seen ? false : watch.covered ? true : 'partial';
  const stamp = (block) => (block && liveWatch !== true ? Object.assign({}, block, { live_watch: liveWatch }) : block);
  if (!seen) return stamp(health);
  const block = health && reviewFile(health, watch, micNames);
  const found = findings(watch, micNames);
  // A note on its own says nothing about a take whose file nobody checked.
  if (!found.length || (!block && found.every((f) => f.notInUse))) return stamp(block);
  const tracks = block && block.tracks ? block.tracks.map((t) => Object.assign({}, t, { codes: t.codes.slice() })) : [];
  let level = block ? block.level : 'ok';
  const codes = new Set(block ? block.codes : []);
  for (const f of found) {
    let track = tracks.find((t) => t.index === f.index);
    if (!track) {
      track = emptyTrack(f.index, micNames[f.index]);
      tracks.push(track);
    }
    if (f.notInUse) {
      track.not_in_use = true;
      continue;
    }
    if (!track.codes.includes(f.code)) track.codes.push(f.code);
    if (f.spans) track.live_dead_spans = f.spans.slice(0, 5);
    // The app reads `silent` first: a mic that dropped out after being heard is not that.
    if (f.code === 'mic_silent') track.silent = true;
    track.level = worse(track.level, f.level);
    level = worse(level, f.level);
    codes.add(f.code);
  }
  tracks.sort((a, b) => a.index - b.index);
  return stamp(Object.assign({ identical_pairs: [] }, block, { level, codes: [...codes], tracks }));
}

module.exports = { createMicWatch, finishAudioHealth, findings, DEAD_MS, FAIL_SHARE, VERY_QUIET_DB };
