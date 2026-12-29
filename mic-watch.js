'use strict';

// What OBS's live meters showed during a take, and what that says about the finished
// file. Bench-1, 29 Dec 2026: all four mics died together 20 s into a take, the file
// held a steady -69 dB floor, and the take was marked ok.
//
// The meters are read before the file is encoded, so they tell the two apart where the
// file cannot: a dead path reads exactly zero (or never changes), while a mic in a quiet
// room still moves. A mic with its volume at zero reads about -88 dB.

// Under this a meter reads nothing at all (digital zero is -Infinity).
const DEAD_DB = -100;
const DEAD_MS = 5000;
// A whole take under this is the volume-zero floor (about -88), not a quiet room.
const VERY_QUIET_DB = -82;
const QUIET_MIN_MS = 10000;
// Meter events come about 20 a second. A longer gap says nothing either way.
const GAP_MS = 2000;
const COVERED_FRACTION = 0.9;
const LEVEL_RANK = { ok: 0, unknown: 0, warn: 1, fail: 2 };

const dbToMul = (db) => Math.pow(10, db / 20);
const mulToDb = (mul) => (mul > 0 ? Math.round(20 * Math.log10(mul) * 10) / 10 : null);

/** frame(): { at, levels: { name: [[magnitude, peak, inputPeak], ...] } } (audio-check.js). */
function createMicWatch(micNames) {
  const mics = new Map(micNames.map((name) => [name, { seen: false, heard: false, max: 0, last: null, deadFrom: null, deadMs: 0, deadAt: null, heardBefore: false }]));
  let startedAt = null;
  let stoppedAt = null;
  let pausedAt = null;
  let pausedMs = 0;
  let lastAt = null;
  let watchedMs = 0;

  const endRuns = () => { for (const m of mics.values()) { m.deadFrom = null; m.last = null; } };

  function frame(f) {
    if (startedAt === null || stoppedAt !== null || pausedAt !== null) return;
    const gap = lastAt === null ? 0 : f.at - lastAt;
    if (gap > GAP_MS) endRuns();
    else watchedMs += gap;
    const previousAt = lastAt === null || gap > GAP_MS ? f.at : lastAt;
    lastAt = f.at;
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
      if (!dead) {
        m.deadFrom = null;
        m.heard = m.heard || value >= dbToMul(VERY_QUIET_DB);
        continue;
      }
      if (m.deadFrom === null) m.deadFrom = previousAt;
      const ms = f.at - m.deadFrom;
      if (ms > m.deadMs) {
        m.deadMs = ms;
        m.deadAt = m.deadFrom;
        m.heardBefore = m.heard;
      }
    }
  }

  return {
    frame,
    started(at) { startedAt = at; lastAt = null; watchedMs = 0; pausedMs = 0; endRuns(); for (const m of mics.values()) Object.assign(m, { seen: false, heard: false, max: 0, deadMs: 0, deadAt: null, heardBefore: false }); },
    paused(at) { if (pausedAt === null) pausedAt = at; },
    resumed(at) {
      if (pausedAt === null) return;
      pausedMs += at - pausedAt;
      pausedAt = null;
      lastAt = null;
      endRuns();
    },
    stopped(at) { if (stoppedAt === null) stoppedAt = at; },
    /** -> { watched_s, covered, mics: { name: { dead_s, dead_from_s, heard_before, peak_db, seen } } }. */
    result(at) {
      const end = stoppedAt !== null ? stoppedAt : at;
      const recordedMs = startedAt === null ? 0 : Math.max(0, end - startedAt - pausedMs - (pausedAt !== null ? end - pausedAt : 0));
      const out = {};
      for (const [name, m] of mics) {
        out[name] = { seen: m.seen, dead_s: Math.round(m.deadMs / 100) / 10, dead_from_s: m.deadAt === null ? null : Math.round((m.deadAt - startedAt) / 100) / 10, heard_before: m.heardBefore, peak_db: mulToDb(m.max) };
      }
      return { watched_s: Math.round(watchedMs / 100) / 10, covered: recordedMs > 0 && watchedMs >= COVERED_FRACTION * recordedMs, mics: out };
    },
  };
}

/** -> [{ index, code, quiet }] for the mics the live watch says are not ok. A gated mic is not judged. */
function findings(watch, micNames) {
  const out = [];
  micNames.forEach((name, index) => {
    const m = watch && watch.mics[name];
    if (!m || !m.seen || m.gated) return;
    if (m.dead_s * 1000 >= DEAD_MS) out.push({ index, code: m.heard_before ? 'mic_dropout' : 'mic_silent', quiet: false });
    else if (watch.watched_s * 1000 >= QUIET_MIN_MS && (m.peak_db === null || m.peak_db < VERY_QUIET_DB)) out.push({ index, code: 'mic_silent', quiet: true });
  });
  return out;
}

const worse = (a, b) => (LEVEL_RANK[b] > LEVEL_RANK[a] ? b : a);

/** The meters saw every mic alive for the whole take: a flat file floor was a quiet room. */
function sawAllAlive(watch, micNames, found) {
  return !!watch && watch.covered && !found.length && micNames.every((name) => {
    const m = watch.mics[name];
    return m && m.seen && !m.gated && m.peak_db !== null && m.peak_db >= VERY_QUIET_DB;
  });
}

function emptyTrack(index, name) {
  return { index, label: name, duration_s: null, mean_db: null, max_db: null, longest_zero_ms: 0, silent_ms: 0, silent: false, clipped_samples: 0, silent_spans: [], codes: [], level: 'ok' };
}

/**
 * The take's audio_health with what the meters saw. `health` is audio-health.js's block,
 * a pending or unknown one, or null (no master file check). Returns it unchanged when the
 * watch adds nothing; never turns a bad verdict into a better one, except for a flat
 * floor that the meters saw to be a quiet room.
 */
function finishAudioHealth(health, watch, micNames) {
  if (!watch) return health;
  const found = findings(watch, micNames);
  let block = health;
  if (block && block.flat_together && sawAllAlive(watch, micNames, found)) {
    const tracks = block.tracks.map((t) => {
      if (!t.floor_from) return t;
      const out = Object.assign({}, t, { level: t.floor_from, codes: t.codes.filter((c) => c !== 'mic_dropout') });
      delete out.floor_from;
      return out;
    });
    block = Object.assign({}, block, { tracks, codes: [...new Set(tracks.flatMap((t) => t.codes))], level: tracks.reduce((level, t) => worse(level, t.level), 'ok'), flat_together: Object.assign({ quiet_room: true }, block.flat_together) });
  }
  if (!found.length) return block;
  const judged = micNames.filter((name) => watch.mics[name] && watch.mics[name].seen && !watch.mics[name].gated).length;
  const allQuiet = found.filter((f) => f.quiet).length === judged;
  const tracks = block && block.tracks ? block.tracks.map((t) => Object.assign({}, t, { codes: t.codes.slice() })) : [];
  let level = block ? block.level : 'ok';
  const codes = new Set(block ? block.codes : []);
  for (const f of found) {
    let track = tracks.find((t) => t.index === f.index);
    if (!track) {
      track = emptyTrack(f.index, micNames[f.index]);
      tracks.push(track);
    }
    const trackLevel = f.quiet && !allQuiet ? 'warn' : 'fail';
    if (!track.codes.includes(f.code)) track.codes.push(f.code);
    // The app reads `silent` first: a mic that dropped out after being heard is not that.
    if (f.code === 'mic_silent') track.silent = true;
    track.level = worse(track.level, trackLevel);
    level = worse(level, trackLevel);
    codes.add(f.code);
  }
  tracks.sort((a, b) => a.index - b.index);
  return Object.assign({ identical_pairs: [] }, block, { level, codes: [...codes], tracks });
}

module.exports = { createMicWatch, finishAudioHealth, findings, DEAD_MS, VERY_QUIET_DB };
