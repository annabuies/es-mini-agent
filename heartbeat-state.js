'use strict';

// The heartbeat's `last_state` (Build 45). The agent sends it base64url in the
// command poll's query string (&state=...), and the Worker (es-os-app
// api/record.js) DROPS it when its JSON is over 2048 bytes. Everything here is
// pure: the poll path must never do I/O to build it.

const HEARTBEAT_STATE_MAX_BYTES = 2048;

function sortedTrackList(value) {
  if (!Array.isArray(value)) return null;
  return value.filter((t) => Number.isInteger(t) && t >= 1 && t <= 6).sort((a, b) => a - b);
}

const num = (v) => (Number.isFinite(v) ? v : null);

/**
 * Contract C2 `signal` block, compact. Levels are what the Worker/app show; floor_dbfs stays on
 * the Mini (diag). The heartbeat passes { signal: 'min' } (ch, peak_dbfs, active per channel, no
 * window or labels) to stay under the Worker's 2048-byte cap; { channels: false } keeps only counts.
 */
function compactSignal(signal, options) {
  if (!signal || typeof signal !== 'object') return null;
  const min = !!(options && options.signal === 'min');
  const out = {
    checked_at: typeof signal.checked_at === 'string' ? signal.checked_at : null,
    expected_count: num(signal.expected_count),
    active_count: num(signal.active_count),
    source: typeof signal.source === 'string' ? signal.source.slice(0, 16) : null,
  };
  if (!min) out.window_ms = num(signal.window_ms);
  if (!(options && options.channels === false)) {
    out.channels = (Array.isArray(signal.channels) ? signal.channels : []).slice(0, 8).map((c) => {
      const ch = { ch: num(c && c.ch) };
      if (!min) ch.label = typeof (c && c.label) === 'string' ? c.label.slice(0, 12) : null;
      ch.peak_dbfs = num(c && c.peak_dbfs);
      if (!min) ch.rms_dbfs = num(c && c.rms_dbfs);
      ch.active = !!(c && c.active);
      return ch;
    });
  }
  return out;
}

/**
 * The contract `audio` block, compact (status, start, audio_check, heartbeat):
 * no extra fields beyond the contract's. `route` (A6) is each mic's enabled OBS
 * tracks and the recording's RecTracks, kept unless options.route === false.
 */
function compactAudio(block, options) {
  if (!block) return null;
  const withRoute = !(options && options.route === false);
  const mics = {};
  for (const [name, m] of Object.entries(block.mics || {})) {
    mics[name] = { muted: !!m.muted, peak_db: Number.isFinite(m.peak_db) ? m.peak_db : null, frozen: typeof m.frozen === 'boolean' ? m.frozen : null, recorded: typeof m.recorded === 'boolean' ? m.recorded : null, codes: Array.isArray(m.codes) ? m.codes : [] };
    if (withRoute && m.route && typeof m.route === 'object') {
      mics[name].route = { tracks: sortedTrackList(m.route.tracks), rec_tracks: sortedTrackList(m.route.rec_tracks) };
    }
  }
  const out = { level: block.level, checked_at: block.checked_at || null, evo_present: typeof block.evo_present === 'boolean' ? block.evo_present : null, interface_present: typeof block.interface_present === 'boolean' ? block.interface_present : null, codes: Array.isArray(block.codes) ? block.codes : [], mics };
  const signal = compactSignal(block.signal, options);
  if (signal) out.signal = signal;
  if (block.error) out.error = String(block.error).slice(0, 80);
  return out;
}

/**
 * The heartbeat state object from the agent's cached samples (never I/O).
 * inputs: { recording, paused, uploadsQueued, masterActive, cameraReachability,
 *           diskUsage, powerHealth, audio (full or compact block), webhookPending,
 *           previewCamera, remoteAccess, obs, iface, soundFix, lookSkipped }
 * webhook_pending (A8) is omitted when nothing is pending (the cloud alerts on
 * count > 0 only); else { count, oldest_age_s } plus gave_up when any gave up.
 */
function buildHeartbeatState(inputs, options) {
  const i = inputs || {};
  const cameraReachability = i.cameraReachability;
  const diskUsage = i.diskUsage;
  const powerHealth = i.powerHealth;
  const out = {
    recording: !!i.recording,
    paused: !!i.paused,
    // A poll must never do I/O to sample file growth. The next status/diag
    // remains the authoritative detailed value while this bounded signal
    // conveys whether a recording is in progress.
    feeds_writing: i.recording ? null : 0,
    uploads: Number.isFinite(i.uploadsQueued) ? i.uploadsQueued : 0,
    master_active: !!i.masterActive,
    // Camera reachability is sampled on its own timer: never add I/O here.
    cameras_down: Array.isArray(cameraReachability && cameraReachability.down)
      ? cameraReachability.down : [],
    cameras_checked_at: typeof (cameraReachability && cameraReachability.checked_at) === 'string'
      ? cameraReachability.checked_at : null,
    // Disk usage is sampled on its own timer: never add I/O here.
    disk_free_bytes: Number.isFinite(diskUsage && diskUsage.free_bytes)
      ? diskUsage.free_bytes : null,
    disk_total_bytes: Number.isFinite(diskUsage && diskUsage.total_bytes)
      ? diskUsage.total_bytes : null,
    disk_checked_at: typeof (diskUsage && diskUsage.checked_at) === 'string'
      ? diskUsage.checked_at : null,
    // Power strip health is sampled on its own timer: never add I/O here. Null when unconfigured.
    power: powerHealth ? { ...powerHealth } : null,
    // Mic check (cached; idle checks and the take's own watch fill it): never add I/O here.
    audio: compactAudio(i.audio, Object.assign({ signal: 'min' }, options)),
    // The angle in the room's one shared preview stream (contract C1): 1-3, or null
    // when no preview overlay is active. Pure: the agent hands in its cached value.
    preview_camera: Number.isInteger(i.previewCamera) && i.previewCamera >= 1 && i.previewCamera <= 3 ? i.previewCamera : null,
  };
  // Remote access state from the watcher's cache; absent on a Mini never set up.
  if (typeof i.remoteAccess === 'string' && i.remoteAccess) out.remote_access = i.remoteAccess.slice(0, 16);
  // Room state, sampled on timers (room-state.js). Never trimmed for size.
  if (i.obs && typeof i.obs === 'object') {
    const o = i.obs;
    const short = (v, n) => (typeof v === 'string' && v ? v.slice(0, n) : null);
    out.obs = { ws: o.ws ? 1 : 0, st: short(o.st, 20), aud: short(o.aud, 7) };
    for (const [key, max] of [['at', 24], ['v', 12], ['mac', 10]]) if (short(o[key], max)) out.obs[key] = short(o[key], max);
  }
  if (i.iface && typeof i.iface === 'object') out.iface = { ok: i.iface.ok ? 1 : 0, r: num(i.iface.r), l: num(i.iface.l) };
  // The sound speed guard: when it last set 48000, and `fix` while it could not.
  if (out.iface && i.soundFix) {
    if (typeof i.soundFix.fix === 'string') out.iface.fix = i.soundFix.fix.slice(0, 11);
    if (typeof i.soundFix.set_at === 'string') out.iface.set_at = i.soundFix.set_at.slice(0, 24);
  }
  // Why preset 1 was not recalled for a camera that came back (camera-comeback.js).
  if (typeof i.lookSkipped === 'string' && i.lookSkipped) out.look_skipped = i.lookSkipped.slice(0, 16);
  const wp = i.webhookPending;
  if (wp && Number.isFinite(wp.count) && wp.count > 0) {
    out.webhook_pending = { count: wp.count, oldest_age_s: Number.isFinite(wp.oldest_age_s) ? wp.oldest_age_s : null };
    if (Number.isFinite(wp.gave_up) && wp.gave_up > 0) out.webhook_pending.gave_up = wp.gave_up;
  }
  return out;
}

/**
 * The JSON the Worker will see, kept under its 2048-byte cap: if a state ever
 * outgrows it, remote_access goes, then look_skipped, then the mic routes (status keeps them), then the per-mic
 * detail (the audio level and codes stay).
 */
function heartbeatStateJson(inputs, maxBytes) {
  const cap = Number.isFinite(maxBytes) ? maxBytes : HEARTBEAT_STATE_MAX_BYTES;
  let json = JSON.stringify(buildHeartbeatState(inputs));
  if (Buffer.byteLength(json) <= cap) return json;
  // remote_access goes first: it must never push out what the heartbeat already carried.
  if (inputs && inputs.remoteAccess) return heartbeatStateJson({ ...inputs, remoteAccess: null }, cap);
  if (inputs && inputs.soundFix) return heartbeatStateJson({ ...inputs, soundFix: null }, cap);
  if (inputs && inputs.lookSkipped) return heartbeatStateJson({ ...inputs, lookSkipped: null }, cap);
  const noRoute = buildHeartbeatState(inputs, { route: false });
  json = JSON.stringify(noRoute);
  if (Buffer.byteLength(json) <= cap) return json;
  const noChannels = buildHeartbeatState(inputs, { route: false, channels: false });
  json = JSON.stringify(noChannels);
  if (Buffer.byteLength(json) <= cap) return json;
  if (noChannels.audio) noChannels.audio.mics = {};
  return JSON.stringify(noChannels);
}

const HEARTBEAT_EVERY_MS = 60000;

/**
 * When the poll carries a heartbeat. due(now) hands out a slot at most every everyMs; the slot is
 * only spent once the relay answered that poll (delivered()). A poll that failed or hung leaves
 * it open, so the next poll (1-2 s later) carries the heartbeat again: before, one failed poll
 * burned the 60 s slot and two bad polls in a row left the Worker without a heartbeat for 3 min,
 * past its 150 s "Mini offline" limit (es-os-app api/membership.js MINI_HEARTBEAT_STALE_MS).
 */
function createHeartbeatSlot(everyMs) {
  const every = Number.isFinite(everyMs) ? everyMs : HEARTBEAT_EVERY_MS;
  let sentAt = 0;
  let pendingAt = null;
  return {
    due(now) {
      if (now - sentAt < every) return false;
      pendingAt = now;
      return true;
    },
    delivered() {
      if (pendingAt !== null) { sentAt = pendingAt; pendingAt = null; }
    },
    abandoned() { pendingAt = null; },
    lastSentAt: () => sentAt,
  };
}

module.exports = {
  HEARTBEAT_EVERY_MS,
  HEARTBEAT_STATE_MAX_BYTES,
  createHeartbeatSlot,
  buildHeartbeatState,
  compactAudio,
  compactSignal,
  heartbeatStateJson,
};
