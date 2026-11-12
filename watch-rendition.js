'use strict';

// Watch rendition (Build 42, B1/B3). For each camera angle the Mini makes a
// quick-start 1080p copy with the four mic tracks mixed in, aligned by the take's
// logged capture timing; the 4K original is only read, never rewritten.
//
// THE SIGN (read this before touching any offset):
//   offset_s = seconds to DELAY the master's audio so it lines up with that
//   camera's file. offset_s = (wall-clock of master t=0) - (wall-clock of the
//   camera file's t=0). Positive = the camera file started first, so an event
//   happens LATER in the camera file than in the master: camera_t = master_t +
//   offset_s. Take 1 (2026-10-19 15-30-22): cameras = master audio + 1.08 s, so
//   offset_s = +1.08 and its claps at master 3.604 s / 29.464 s are at camera
//   4.684 s / 30.544 s. Negative = the camera started after the master; the
//   first -offset_s seconds of the mix are dropped.
//
// ffmpeg (without -copyts) starts each input at its own first timestamp, so a
// camera file whose first frame is not at pts 0 (start_time s0) shifts by that:
//   delay = offset_s + master_start_s - camera_start_s.
// Delay is applied in whole samples (adelay ...S, or atrim start_sample), so the
// only rounding is 1/48000 s; the encode adds none (the AAC priming is in the
// MP4 edit list, which every decoder honours).

const fs = require('fs');
const { spawn } = require('child_process');

const SAMPLE_RATE = 48000;
const WATCH_HEIGHT = 1080;
const WATCH_VIDEO_KBPS = 4000;
const WATCH_MAXRATE_KBPS = 4500;
const WATCH_BUFSIZE_KBPS = 8000;
const WATCH_GOP_S = 2;
const WATCH_AUDIO_KBPS = 160;
const MIX_AUDIO_KBPS = 192;
const MAX_MIX_TRACKS = 4;
// Hardware path (Build 45): VideoToolbox decode, scale and encode keep the 4K
// read off the CPU. Only for an unrotated H.264/HEVC camera file, since scale_vt
// would drop a rotation the software path applies; -g is long so the forced 2 s
// keyframes are the only ones (VideoToolbox otherwise adds its own).
const HW_CODECS = ['h264', 'hevc'];
const HW_GOP_FRAMES = 600;
// Watch-copy mic gate (post-TF48, slice 2). The four open SM7Bs each carry their own
// preamp noise floor (bench-1: -75...-84 dBFS per mic, audio-health.js). The mix sums
// all four at unity (normalize=0), so the room-tone hiss is four uncorrelated floors,
// about +6 dB over any one mic, and it never goes away because every mic stays open
// even while only one person talks. A gentle downward gate on each mic BEFORE the sum
// closes the idle mics: room tone falls to the gate's range floor, the talking mic is
// untouched, and the isolated per-mic files and the master are not rewritten.
// -50 dBFS sits ~15 dB above the noisiest healthy floor and ~25 dB under speech
// (-35...-20 dBFS RMS); range 0.06 = at most 24 dB of reduction, so a mic quieter than
// the threshold is attenuated, never muted. WATCH_AUDIO_GATE=0 restores the plain sum;
// WATCH_GATE_DB overrides the threshold (dBFS, -70...-30).
const GATE_DEFAULT_DB = -50;
const GATE_RANGE = 0.06;
const GATE_RATIO = 2;
const GATE_ATTACK_MS = 5;
const GATE_RELEASE_MS = 300;
const GATE_KNEE = 2.8;

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

/** Seconds of delay for the master audio in this camera's rendition (see the sign note above). */
function computeDelayS(input) {
  const offset = Number(input && input.offsetS) || 0;
  const masterStart = Number(input && input.masterStartS) || 0;
  const cameraStart = Number(input && input.cameraStartS) || 0;
  return Math.round((offset + masterStart - cameraStart) * 1e6) / 1e6;
}

/** offset_s from wall-clock anchors (ms): positive = camera first. adjustMs corrects a measured constant bias. */
function offsetFromTiming(input) {
  const raw = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));
  const master = raw(input && input.masterStartMs);
  const camera = raw(input && input.cameraStartMs);
  if (!Number.isFinite(master) || !Number.isFinite(camera)) return null;
  const adjust = Number(input && input.adjustMs) || 0;
  return round3((master - camera + adjust) / 1000);
}

/** The audio-shift filter for a delay in seconds: pad (positive) or trim (negative), in whole samples. */
function audioShiftFilter(delayS, sampleRate) {
  const rate = sampleRate || SAMPLE_RATE;
  const samples = Math.round((Number(delayS) || 0) * rate);
  if (samples > 0) return 'adelay=delays=' + samples + 'S:all=1';
  if (samples < 0) return 'atrim=start_sample=' + (-samples) + ',asetpts=PTS-STARTPTS';
  return 'anull';
}

/**
 * capture-timing/1 (S08): the mix placed segment by segment. After a pause or a
 * camera reconnect the camera file is several parts joined without their gaps, so
 * one delay holds for the first part only and every later part drifts by the
 * resume wait or outage (~1-4 s per pause on bench-1). Each entry is a range of
 * the CAMERA file [cameraStartS, cameraEndS) and the delay for it (offset_s +
 * master start - camera start); the matching master range is cut out and set at
 * its camera position. Camera time no segment covers (a part with unknown timing)
 * stays silent rather than guessed. Returns null for zero or one usable segment,
 * so a take without pauses keeps the exact single-delay filter.
 */
function segmentPlan(segments, masterStartS, cameraStartS) {
  if (!Array.isArray(segments) || segments.length < 2) return null;
  const out = [];
  for (const seg of segments) {
    if (!seg || seg.status !== 'ok') continue;
    const offset = Number(seg.offset_s);
    const m0 = Number(seg.master_start_ms) / 1000;
    const m1 = Number(seg.master_end_ms) / 1000;
    if (![offset, m0, m1].every(Number.isFinite) || m1 <= m0) continue;
    const delayS = computeDelayS({ offsetS: offset, masterStartS, cameraStartS });
    // Camera range of this segment's footage that has master audio.
    let c0 = m0 + delayS;
    const c1 = m1 + delayS;
    if (c0 < 0) c0 = 0;
    if (c1 <= c0) continue;
    out.push({ cameraStartS: round6(c0), cameraEndS: round6(c1), delayS: round6(delayS) });
  }
  out.sort((a, b) => a.cameraStartS - b.cameraStartS);
  // Never overlap two placements: a later part starts where it starts.
  for (let i = 1; i < out.length; i += 1) if (out[i].cameraStartS < out[i - 1].cameraEndS) out[i - 1].cameraEndS = out[i].cameraStartS;
  const usable = out.filter((x) => x.cameraEndS > x.cameraStartS);
  return usable.length ? usable : null;
}

function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

/** Filter graph tail: the mixed stream [label] split and placed per segment (segmentPlan), summed, to [aout]. */
function segmentedShift(label, plan, sampleRate) {
  const rate = sampleRate || SAMPLE_RATE;
  const n = plan.length;
  const parts = [label + 'asplit=' + n + plan.map((_, i) => '[sp' + i + ']').join('')];
  plan.forEach((p, i) => {
    const from = Math.max(0, Math.round((p.cameraStartS - p.delayS) * rate));
    const to = Math.max(from, Math.round((p.cameraEndS - p.delayS) * rate));
    const at = Math.max(0, Math.round(p.cameraStartS * rate));
    parts.push('[sp' + i + ']atrim=start_sample=' + from + ':end_sample=' + to + ',asetpts=PTS-STARTPTS'
      + (at > 0 ? ',adelay=delays=' + at + 'S:all=1' : '') + '[sg' + i + ']');
  });
  parts.push(plan.map((_, i) => '[sg' + i + ']').join('') + (n === 1 ? 'anull' : 'amix=inputs=' + n + ':duration=longest:normalize=0') + ',apad[aout]');
  return parts.join(';');
}

/**
 * The per-mic gate filter, or null when off. options.gate: true = on at the default
 * threshold (WATCH_GATE_DB overrides it), a number = on at that dBFS, false/undefined =
 * off. WATCH_AUDIO_GATE=0 in the environment turns it off whatever the caller asks.
 */
function micGateFilter(options) {
  const gate = options && options.gate;
  if (gate === undefined || gate === false || process.env.WATCH_AUDIO_GATE === '0') return null;
  const envDb = process.env.WATCH_GATE_DB !== undefined && process.env.WATCH_GATE_DB !== '' ? Number(process.env.WATCH_GATE_DB) : NaN;
  const raw = typeof gate === 'number' ? gate : (Number.isFinite(envDb) ? envDb : GATE_DEFAULT_DB);
  const db = Math.max(-70, Math.min(-30, raw));
  const threshold = Math.pow(10, db / 20).toFixed(5);
  return 'agate=threshold=' + threshold + ':range=' + GATE_RANGE + ':ratio=' + GATE_RATIO + ':attack=' + GATE_ATTACK_MS
    + ':release=' + GATE_RELEASE_MS + ':knee=' + GATE_KNEE + ':detection=rms:link=average';
}

/**
 * Filter chain mixing the master's first N audio tracks (input index `input`) into one
 * stereo stream. options.gate (see micGateFilter) gates each mic before the sum; the
 * take's own mix file passes none, so it stays the plain sum.
 */
function mixChain(input, tracks, options) {
  const n = Math.max(0, Math.min(MAX_MIX_TRACKS, Number(tracks) || 0));
  if (n === 0) return null;
  const gateFilter = micGateFilter(options);
  let prefix = '';
  let labels;
  if (gateFilter) {
    prefix = Array.from({ length: n }, (_, i) => '[' + input + ':a:' + i + ']' + gateFilter + '[g' + i + ']').join(';') + ';';
    labels = Array.from({ length: n }, (_, i) => '[g' + i + ']').join('');
  } else {
    labels = Array.from({ length: n }, (_, i) => '[' + input + ':a:' + i + ']').join('');
  }
  // Resample first so every input is 48 kHz stereo; normalize=0 keeps each mic at
  // its own level (amix would otherwise divide by 4, -12 dB); the limiter only
  // catches a sum over full scale, with its lookahead compensated (latency=1).
  const head = n === 1
    ? labels + 'aresample=' + SAMPLE_RATE + ',aformat=channel_layouts=stereo'
    : labels + 'amix=inputs=' + n + ':duration=longest:normalize=0,aresample=' + SAMPLE_RATE + ',aformat=channel_layouts=stereo';
  return prefix + head + ',alimiter=limit=0.95:level=0:latency=1';
}

/**
 * ffmpeg args for one camera's watch copy: 1080p H.264 ~4 Mbps, a keyframe every
 * 2 s, faststart; AAC stereo = the mic mix delayed by delayS, each mic gated before the
 * sum (opts.gate false = plain sum; see GATE_DEFAULT_DB). masterTracks 0 (no master on
 * disk) makes a video-only copy.
 */
function watchArgs(input) {
  const opts = input || {};
  const tracks = opts.masterPath ? Math.min(MAX_MIX_TRACKS, Number(opts.masterTracks) || 0) : 0;
  const filters = ['[0:v:0]scale=-2:' + WATCH_HEIGHT + ':flags=bicubic,format=yuv420p[vout]'];
  const maps = ['-map', '[vout]'];
  const hw = opts.hardware === true;
  if (hw) filters[0] = '[0:v:0]scale_vt=w=-2:h=' + WATCH_HEIGHT + '[vout]';
  const args = ['-y', '-hide_banner', '-loglevel', 'warning', '-nostdin'];
  if (hw) args.push('-hwaccel', 'videotoolbox', '-hwaccel_output_format', 'videotoolbox_vld');
  args.push('-i', opts.cameraPath);
  if (tracks > 0) {
    args.push('-i', opts.masterPath);
    const mix = mixChain(1, tracks, { gate: opts.gate === undefined ? true : opts.gate });
    if (Array.isArray(opts.segments) && opts.segments.length) filters.push(mix + '[wmix];' + segmentedShift('[wmix]', opts.segments));
    else filters.push(mix + ',' + audioShiftFilter(opts.delayS) + ',apad[aout]');
    maps.push('-map', '[aout]');
  }
  args.push('-filter_complex', filters.join(';'), ...maps,
    ...(hw ? ['-c:v', 'h264_videotoolbox', '-profile:v', 'high', '-g', String(HW_GOP_FRAMES)]
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high']),
    '-b:v', WATCH_VIDEO_KBPS + 'k', '-maxrate', WATCH_MAXRATE_KBPS + 'k', '-bufsize', WATCH_BUFSIZE_KBPS + 'k',
    // A keyframe every 2 s whatever the camera's frame rate, none extra at scene cuts.
    '-force_key_frames', 'expr:gte(t,n_forced*' + WATCH_GOP_S + ')', ...(hw ? [] : ['-sc_threshold', '0']));
  if (tracks > 0) {
    // apad + -shortest: the copy is exactly as long as the camera's video.
    args.push('-c:a', 'aac', '-b:a', WATCH_AUDIO_KBPS + 'k', '-ar', String(SAMPLE_RATE), '-ac', '2', '-shortest');
  }
  args.push('-movflags', '+faststart', '-f', 'mp4', opts.outPath);
  return args;
}

/** ffmpeg args for the take's mix (master timeline, no offset): AAC stereo .m4a. */
function mixArgs(input) {
  const opts = input || {};
  return ['-y', '-hide_banner', '-loglevel', 'warning', '-nostdin', '-i', opts.masterPath,
    '-filter_complex', mixChain(0, opts.masterTracks) + '[aout]', '-map', '[aout]',
    '-c:a', 'aac', '-b:a', MIX_AUDIO_KBPS + 'k', '-ar', String(SAMPLE_RATE), '-ac', '2',
    '-movflags', '+faststart', '-f', 'mp4', opts.outPath];
}

function runTool(bin, args, options) {
  const opts = options || {};
  return new Promise((resolve) => {
    let child;
    try {
      child = (opts.spawnImpl || spawn)(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: e && (e.message || String(e)) });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr = (stderr + c.toString('utf8')).slice(-2000); });
    child.on('error', (e) => resolve({ code: -1, stdout, stderr: String(e && (e.message || e)) }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * ffprobe a file: { ok, audioTracks, startS, videoStartS, durationS }. startS is the
 * input's first timestamp (what ffmpeg subtracts), durationS the format duration.
 */
async function probeMedia(filePath, options) {
  const opts = options || {};
  const bin = (typeof opts.ffprobeBin === 'function' ? opts.ffprobeBin() : opts.ffprobeBin) || 'ffprobe';
  const res = await runTool(bin, ['-v', 'error', '-show_entries', 'stream=codec_type,start_time,duration:format=start_time,duration', '-of', 'json', filePath], opts);
  if (res.code !== 0) return { ok: false, error: (res.stderr || '').trim().slice(-300) || 'ffprobe_failed' };
  try {
    const parsed = JSON.parse(res.stdout || '{}');
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    const video = streams.find((s) => s && s.codec_type === 'video');
    const starts = streams.map((s) => num(s && s.start_time)).filter((v) => v !== null);
    return {
      ok: true,
      audioTracks: streams.filter((s) => s && s.codec_type === 'audio').length,
      videoStreams: streams.filter((s) => s && s.codec_type === 'video').length,
      startS: num(parsed.format && parsed.format.start_time) ?? (starts.length ? Math.min(...starts) : 0),
      videoStartS: video ? num(video.start_time) : null,
      durationS: num(parsed.format && parsed.format.duration) ?? (video ? num(video.duration) : null),
    };
  } catch (_) {
    return { ok: false, error: 'ffprobe_bad_output' };
  }
}

/**
 * Whether the camera file can take the hardware path: one H.264/HEVC video stream
 * with no rotation. A separate probe, so an ffprobe that cannot answer it only
 * means "use the software path" and never touches the timing probe.
 */
async function hardwareFit(filePath, options) {
  const opts = options || {};
  const bin = (typeof opts.ffprobeBin === 'function' ? opts.ffprobeBin() : opts.ffprobeBin) || 'ffprobe';
  try {
    const res = await runTool(bin, ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=codec_name:stream_tags=rotate:stream_side_data=rotation', '-of', 'json', filePath], opts);
    if (res.code !== 0) return false;
    const streams = (JSON.parse(res.stdout || '{}').streams) || [];
    if (streams.length !== 1 || !HW_CODECS.includes(streams[0].codec_name)) return false;
    const s = streams[0];
    const rotations = [Number((s.tags && s.tags.rotate) || 0)].concat((s.side_data_list || []).map((d) => Number(d && d.rotation) || 0));
    return rotations.every((r) => r === 0);
  } catch (_) {
    return false;
  }
}

/** Everything a rendition needs from the two files, plus the resolved delay. */
async function planWatch(input, options) {
  const opts = input || {};
  const camera = await probeMedia(opts.cameraPath, options);
  const hardware = opts.allowHardware === true && camera.ok ? await hardwareFit(opts.cameraPath, options) : false;
  const master = opts.masterPath && fs.existsSync(opts.masterPath) ? await probeMedia(opts.masterPath, options) : null;
  const masterTracks = master && master.ok ? Math.min(MAX_MIX_TRACKS, master.audioTracks) : 0;
  const offsetS = Number.isFinite(Number(opts.offsetS)) && opts.offsetS !== null ? Number(opts.offsetS) : null;
  const delayS = offsetS === null ? null : computeDelayS({
    offsetS,
    masterStartS: master && master.ok ? master.startS || 0 : 0,
    cameraStartS: camera.ok ? camera.startS || 0 : 0,
  });
  const segments = delayS === null ? null : segmentPlan(opts.segments, master && master.ok ? master.startS || 0 : 0, camera.ok ? camera.startS || 0 : 0);
  return {
    camera,
    master,
    // Several segments (a pause or reconnect in the take): the mix is placed per segment.
    segments,
    sync: segments ? 'per_segment' : (Array.isArray(opts.segments) && opts.segments.length > 1 ? 'first_segment_only' : 'single'),
    masterTracks: delayS === null ? 0 : masterTracks,
    offsetS,
    delayS: delayS === null ? null : Math.round(delayS * SAMPLE_RATE) / SAMPLE_RATE,
    // No timing means no honest alignment: the copy is made without the mix.
    audio: delayS !== null && masterTracks > 0 ? 'mix' : 'none',
    hardware,
  };
}

module.exports = {
  MAX_MIX_TRACKS,
  SAMPLE_RATE,
  WATCH_GOP_S,
  WATCH_VIDEO_KBPS,
  audioShiftFilter,
  computeDelayS,
  hardwareFit,
  mixArgs,
  micGateFilter,
  mixChain,
  offsetFromTiming,
  planWatch,
  probeMedia,
  runTool,
  segmentPlan,
  segmentedShift,
  watchArgs,
};
