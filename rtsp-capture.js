'use strict';

// RTSP stream-copy camera capture (Robbie's Sep 24 test, go-ahead Sep 29).
//
// OBS Source Record intermittently writes a 1,737-byte, zero-stream file for
// cam1 (es-mini-agent #10: 3 of 7 takes on Sep 29, silent in the OBS log). For a
// camera whose relay config says `"capture": "rtsp"`, the agent records the
// camera's own H.264 RTSP stream with ffmpeg instead, so the failing recorder
// is not in the path. The video is copied bit-for-bit (no encode, ~13% CPU for
// three 4K cameras in the Sep 24 test). Camera audio is left out by default:
// the bench-1 cameras send an empty AAC track, and an audio stream with no
// packets makes ffmpeg hold every video packet in memory until stop (tested
// with ffmpeg 8.1, 2026-09-29). `"rtsp_audio": true` on a camera copies its
// audio once it carries sound. OBS keeps the master mix, the preview and the mics.
//
// One take = one or more segments: a pause ends the current segment and resume
// starts the next; a dropped camera connection is retried as a new segment.
// Segments are fragmented MP4 (playable even if ffmpeg is killed) written next to
// the final file, and stop() joins them into `<finalBase>.mp4` in the camera's
// folder: a single segment is renamed, several are concatenated (stream copy).

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const DEFAULT_RTSP_PORT = 554;
const DEFAULT_RTSP_PATH = '/1';
// Start is up once ffmpeg reports video packets reaching the muxer (-progress
// out_time). File size alone is not a start signal: a fragmented MP4 is only
// flushed at the *next* keyframe, so bytes land connect + first keyframe + one
// whole GOP after spawn. Against a real RTSP server with a 3 s GOP that failed a
// 4 s gate on 5 of 8 healthy starts (2026-09-30), which is the silent Source
// Record fallback of the Sep 29 evening takes 3-6. With the out_time signal the
// same stream came up in 2.3-4.1 s; the window is only used up by a dead camera.
const START_PROBE_MS = 8000;
const STOP_QUIT_MS = 6000;
const STOP_TERM_MS = 3000;
// Every millisecond between a drop and the reconnect is footage lost, so retry
// at once and only back off if the camera keeps refusing.
const RESTART_DELAYS_MS = [250, 1000, 2000];
// A resume reconnects to the camera like a start, while the OBS master resumes at
// once: video is back after the connect and the first keyframe (~1.1 s on bench-1,
// up to 4.1 s against a 3 s GOP on 2026-09-30). That wait follows every pause, so
// it is reported as resume_wait, not as lost footage. A slower resume is an outage.
const RESUME_GRACE_MS = 5000;
const MAX_RESTARTS = 20;
const STDERR_TAIL_LINES = 12;
// A part with only the MP4 header (~1 KB, camera never sent a frame) is not footage.
const MIN_PART_BYTES = 16 * 1024;
// Video on disk also counts as up (and is the only signal if -progress is silent).
const START_MIN_BYTES = 4 * 1024;
// The part file grows once per GOP (one fragment per keyframe), so "writing"
// allows several seconds between growths.
const WRITING_WINDOW_MS = 8000;
// No growth for this long while ffmpeg runs is a stall (e.g. a silent audio
// track makes the muxer buffer all video in memory), logged and reported.
const STALL_WARN_MS = 12000;
const WATCH_INTERVAL_MS = 1000;
// Capture timing for the watch copy's audio sync (Build 42). Each -progress line
// says how much video has been muxed (out_time); "now - out_time" is when the
// file's t=0 arrived here, plus however late that line was read. The smallest of
// the first ANCHOR_SAMPLES (~10 s at 0.5 s) is the estimate: a late line only
// adds, and later samples would add the camera-vs-Mini clock drift.
const ANCHOR_SAMPLES = 20;
const SAFE_HOST_RE = /^[A-Za-z0-9.-]+$/;

function isRtspCamera(camera) {
  return !!camera && typeof camera === 'object' && String(camera.capture || '').toLowerCase() === 'rtsp';
}

/** rtsp://<host>:554/1 unless the camera config gives rtsp_url, rtsp_port or rtsp_path. */
function rtspUrlForCamera(camera) {
  if (!camera || typeof camera !== 'object') return null;
  if (typeof camera.rtsp_url === 'string' && /^rtsps?:\/\//i.test(camera.rtsp_url.trim())) return camera.rtsp_url.trim();
  const host = typeof camera.host === 'string' ? camera.host.trim().replace(/:\d+$/, '') : '';
  if (!host || !SAFE_HOST_RE.test(host)) return null;
  const port = Number.isInteger(camera.rtsp_port) && camera.rtsp_port > 0 && camera.rtsp_port < 65536 ? camera.rtsp_port : DEFAULT_RTSP_PORT;
  let rtspPath = typeof camera.rtsp_path === 'string' && camera.rtsp_path.trim() ? camera.rtsp_path.trim() : DEFAULT_RTSP_PATH;
  if (!rtspPath.startsWith('/')) rtspPath = '/' + rtspPath;
  return 'rtsp://' + host + ':' + port + rtspPath;
}

/** Never log a password embedded in an rtsp_url (every occurrence, e.g. in an ffmpeg stderr tail). */
function redactUrl(url) {
  return String(url || '').replace(/(rtsps?:\/\/)[^@/\s]*@/gi, '$1***@');
}

/** Same shape as OBS's default file name: "2026-09-29 08-13-05". */
function takeStamp(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + '-' + p(d.getMinutes()) + '-' + p(d.getSeconds());
}

function recordArgs(url, outPath, options) {
  const audio = !!(options && options.audio);
  const input = /^rtsps?:\/\//i.test(url)
    // TCP: no UDP packet loss on a busy LAN. -timeout (µs) makes a dead camera
    // end the process instead of hanging it, which triggers a new segment.
    ? ['-rtsp_transport', 'tcp', '-timeout', '5000000', '-i', url]
    : ['-re', '-i', url]; // local file input: tests and bench checks only
  return [
    '-hide_banner', '-loglevel', 'warning', '-y',
    // Machine-readable progress on stdout: out_time advances as video packets are muxed.
    '-progress', 'pipe:1', '-stats_period', '0.5',
    ...input,
    '-map', '0:v:0',
    ...(audio ? ['-map', '0:a:0?', '-c:a', 'copy'] : ['-an']),
    '-c:v', 'copy',
    // Fragments also every 0.5 s, not only at keyframes: video is on disk ~0.2 s after
    // the first keyframe instead of at the second (2-5 s), `writing` tracks growth
    // smoothly, and a killed ffmpeg loses at most ~0.5 s instead of a whole GOP.
    '-f', 'mp4', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '500000',
    outPath,
  ];
}

function concatArgs(listPath, outPath) {
  return ['-hide_banner', '-loglevel', 'warning', '-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-map', '0', '-c', 'copy', '-movflags', '+faststart', outPath];
}

function fileSize(filePath) {
  try { return fs.statSync(filePath).size; } catch (_) { return 0; }
}

function createRtspCapture(options) {
  const opts = options || {};
  const ffmpegBin = () => (typeof opts.ffmpegBin === 'function' ? opts.ffmpegBin() : opts.ffmpegBin) || 'ffmpeg';
  const spawnImpl = opts.spawnImpl || spawn;
  const logPrefix = '[es-mini-agent] [rtsp] ';
  const log = (msg) => console.log(logPrefix + msg);
  const warn = (msg) => console.warn(logPrefix + 'WARN ' + msg);
  const startProbeMs = Number.isFinite(opts.startProbeMs) ? opts.startProbeMs : START_PROBE_MS;
  const restartDelay = (attempt) => (Number.isFinite(opts.restartDelayMs)
    ? opts.restartDelayMs
    : RESTART_DELAYS_MS[Math.min(attempt, RESTART_DELAYS_MS.length - 1)]);
  const stopQuitMs = Number.isFinite(opts.stopQuitMs) ? opts.stopQuitMs : STOP_QUIT_MS;
  const stallWarnMs = Number.isFinite(opts.stallWarnMs) ? opts.stallWarnMs : STALL_WARN_MS;
  const resumeGraceMs = Number.isFinite(opts.resumeGraceMs) ? opts.resumeGraceMs : RESUME_GRACE_MS;
  const secs = (ms) => (ms / 1000).toFixed(1) + ' s';

  const takes = new Map(); // source -> take

  function isResumeWait(seg, gap) {
    const dropped = seg.exited && !seg.quitRequested;
    return seg.cause === 'resume' && !dropped && gap <= resumeGraceMs;
  }

  function onVideo(take, seg, now) {
    if (seg.firstVideoAt === null) {
      seg.firstVideoAt = now;
      if (seg.gapFrom !== null) {
        const gap = Math.max(0, now - seg.gapFrom);
        seg.gapFrom = null;
        const line = take.source + ' video back after ' + secs(gap) + ' (segment ' + seg.index + ', ' + seg.cause + ')';
        if (isResumeWait(seg, gap)) {
          take.resumeWaitMs += gap;
          seg.resumeWaitMs += gap;
          log(line);
        } else {
          take.gapMs += gap;
          seg.gapMs += gap;
          warn(line + (seg.cause === 'resume' ? '; a resume is expected within ' + secs(resumeGraceMs) + ', counted as lost' : ''));
        }
      }
    }
    seg.lastVideoAt = now;
  }

  function onProgressLine(take, seg, line) {
    const eq = line.indexOf('=');
    if (eq < 0) return;
    const key = line.slice(0, eq).trim();
    // capture-timing/1: ffmpeg's last block ends "progress=end" (a clean exit): its frame count is final.
    if (key === 'progress') { if (line.slice(eq + 1).trim() === 'end') seg.progressEnd = true; return; }
    const value = Number(line.slice(eq + 1).trim());
    if (!Number.isFinite(value)) return; // "N/A" until the first packet is muxed
    if (key === 'out_time_us' || key === 'frame') {
      const prev = seg.progress[key];
      seg.progress[key] = value;
      const now = Date.now();
      if (value > 0 && (prev === undefined || value > prev)) onVideo(take, seg, now);
      if (key === 'out_time_us' && value > 0) {
        const anchor = now - value / 1000;
        if (seg.anchorSamples < ANCHOR_SAMPLES) {
          seg.anchorSamples += 1;
          if (seg.anchorMs === null || anchor < seg.anchorMs) seg.anchorMs = anchor;
        }
        // The same estimate over the segment's LAST samples: end minus start = how far the
        // camera's clock ran from the Mini's over the segment (capture-timing/1 clock_drift_ms).
        seg.tailAnchors.push(anchor);
        if (seg.tailAnchors.length > ANCHOR_SAMPLES) seg.tailAnchors.shift();
      }
    }
  }

  function spawnSegment(take, cause) {
    take.segmentIndex += 1;
    const partPath = path.join(take.dir, take.stamp + ' rtsp-part' + take.segmentIndex + '.mp4');
    const args = recordArgs(take.url, partPath, { audio: take.audio });
    let child;
    try {
      child = spawnImpl(ffmpegBin(), args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return { ok: false, error: e && (e.message || String(e)) };
    }
    const now = Date.now();
    const prev = take.segments[take.segments.length - 1];
    const seg = {
      index: take.segmentIndex, cause: cause || 'start', child, partPath,
      exited: false, code: null, signal: null, stderr: [], startedAt: now, exitedAt: null,
      firstVideoAt: null, lastVideoAt: null, progress: {}, anchorMs: null, anchorSamples: 0,
      tailAnchors: [], progressEnd: false, gapMs: 0, resumeWaitMs: 0,
      lastSize: 0, lastGrowthAt: now, stalled: false,
      // Lost time is measured from the last video the previous segment muxed
      // (a reconnect) or from the resume itself (a pause is intentional). A
      // previous segment that dropped before any video hands on its own start.
      gapFrom: cause === 'reconnect'
        ? (prev ? (prev.firstVideoAt === null && prev.gapFrom !== null ? prev.gapFrom : (prev.lastVideoAt || prev.exitedAt || now)) : now)
        : (cause === 'resume' ? now : null),
    };
    seg.done = new Promise((resolve) => {
      child.on('error', (e) => {
        seg.stderr.push(String(e && (e.message || e)));
        if (!seg.exited) { seg.exited = true; seg.code = -1; seg.exitedAt = Date.now(); resolve(); }
      });
      child.on('exit', (code, signal) => {
        seg.exited = true; seg.code = code; seg.signal = signal; seg.exitedAt = Date.now();
        resolve();
      });
    });
    if (child.stdout) {
      let pending = '';
      child.stdout.on('data', (chunk) => {
        pending += chunk.toString('utf8');
        const lines = pending.split(/\r?\n/);
        pending = lines.pop();
        for (const line of lines) onProgressLine(take, seg, line);
      });
    }
    if (child.stderr) {
      let pending = '';
      child.stderr.on('data', (chunk) => {
        pending += chunk.toString('utf8');
        const lines = pending.split(/\r?\n/);
        pending = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          seg.stderr.push(line);
          if (seg.stderr.length > STDERR_TAIL_LINES) seg.stderr.shift();
        }
      });
    }
    if (child.stdin) child.stdin.on('error', () => {});
    take.segments.push(seg);
    seg.done.then(() => onSegmentExit(take, seg));
    return { ok: true, seg };
  }

  /** File-side view of the live segment: growth on disk, stall detection. */
  function sampleSegment(take, seg, now) {
    const size = fileSize(seg.partPath);
    if (size > seg.lastSize) {
      if (size >= START_MIN_BYTES) onVideo(take, seg, now);
      if (seg.stalled) {
        log(take.source + ' writing again after ' + secs(now - seg.lastGrowthAt) + ' without new video on disk');
        seg.stalled = false;
      }
      seg.lastSize = size;
      seg.lastGrowthAt = now;
    } else if (!seg.stalled && !seg.exited && seg.firstVideoAt !== null && now - seg.lastGrowthAt >= stallWarnMs) {
      seg.stalled = true;
      take.stalls += 1;
      warn(take.source + ' STALLED: no new video on disk for ' + secs(now - seg.lastGrowthAt) + ' while ffmpeg is still running (segment ' + seg.index + ', bytes=' + size + ')');
    }
    return size;
  }

  function isWriting(take, seg, now) {
    if (!seg || seg.exited || take.paused) return false;
    if (now - seg.lastGrowthAt <= WRITING_WINDOW_MS && seg.lastSize > 0) return true;
    // Until the first fragment is flushed (up to a GOP), muxed video is the only evidence.
    return seg.lastSize < START_MIN_BYTES && seg.firstVideoAt !== null && now - seg.startedAt <= WRITING_WINDOW_MS;
  }

  function watch(take) {
    take.watchTimer = setInterval(() => {
      const seg = take.segments[take.segments.length - 1];
      if (seg && !seg.exited && !take.paused && !take.stopping) sampleSegment(take, seg, Date.now());
    }, WATCH_INTERVAL_MS);
    if (take.watchTimer.unref) take.watchTimer.unref();
  }

  function onSegmentExit(take, seg) {
    if (take.starting || take.stopping || take.paused || seg.quitRequested || take.segments[take.segments.length - 1] !== seg) return;
    // The camera dropped mid-take (network, reboot, AutoPing power cycle).
    const tail = redactUrl(seg.stderr.slice(-3).join(' | '));
    warn(take.source + ' ffmpeg exited mid-take code=' + seg.code + (seg.signal ? ' signal=' + seg.signal : '') + ' bytes=' + fileSize(seg.partPath) + (tail ? ' stderr=' + tail : '') + '; footage is lost until it reconnects');
    if (take.restarts >= MAX_RESTARTS) {
      warn(take.source + ' giving up after ' + take.restarts + ' reconnects this take; no more video from this camera until stop');
      return;
    }
    const delay = restartDelay(take.restarts);
    take.restarts += 1;
    take.restartTimer = setTimeout(() => {
      take.restartTimer = null;
      if (take.stopping || take.paused) return;
      const out = spawnSegment(take, 'reconnect');
      if (out.ok) warn(take.source + ' reconnect #' + take.restarts + ' -> segment ' + take.segmentIndex);
      else warn(take.source + ' reconnect failed: ' + out.error);
    }, delay);
    if (take.restartTimer.unref) take.restartTimer.unref();
  }

  async function probeStart(take, seg) {
    const deadline = seg.startedAt + startProbeMs;
    while (Date.now() < deadline) {
      if (seg.exited) return false;
      sampleSegment(take, seg, Date.now());
      if (seg.firstVideoAt !== null) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // Alive but silent (a camera that accepts the connection and sends nothing)
    // counts as a failed start, so the caller falls back to Source Record.
    sampleSegment(take, seg, Date.now());
    return !seg.exited && seg.firstVideoAt !== null;
  }

  function startFailureDetail(seg) {
    const tail = redactUrl(seg.stderr.slice(-3).join(' | '));
    if (seg.exited && seg.signal !== 'SIGKILL') return 'ffmpeg exited code=' + seg.code + (tail ? ': ' + tail : '');
    const window = (startProbeMs / 1000) + ' s';
    const connected = fileSize(seg.partPath) > 0;
    return (connected
      ? 'connected (stream header written) but no video packets within ' + window
      : 'no video from the camera within ' + window + ' (no stream header: never connected or no stream parameters)')
      + (tail ? '; stderr=' + tail : '');
  }

  /**
   * capture-timing/1 record of one segment (one ffmpeg part). Positions in the
   * joined file come from `frames` (final when progress_end) at the file's real
   * frame rate, which only the agent's probe knows; out_time_ms is ffmpeg's own
   * muxed duration as a cross-check. kept = the part is in the joined file (a part
   * under MIN_PART_BYTES is dropped by the join and has no footage).
   */
  function segmentRecord(take, seg) {
    const round = (v) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v));
    const anchor = seg.anchorMs !== null ? seg.anchorMs : seg.firstVideoAt;
    const tail = seg.tailAnchors.length ? Math.min(...seg.tailAnchors) : null;
    const bytes = fileSize(seg.partPath);
    const frames = Number.isFinite(seg.progress.frame) ? seg.progress.frame : null;
    const outTimeUs = Number.isFinite(seg.progress.out_time_us) ? seg.progress.out_time_us : null;
    return {
      index: seg.index,
      id: take.source + '-s' + seg.index,
      cause: seg.cause,
      spawned_ms: round(seg.startedAt),
      anchor_ms: round(anchor),
      anchor_basis: seg.anchorMs !== null ? 'progress' : (seg.firstVideoAt !== null ? 'first_video' : null),
      end_anchor_ms: round(tail),
      clock_drift_ms: anchor !== null && tail !== null && seg.anchorMs !== null && seg.tailAnchors.length >= ANCHOR_SAMPLES && seg.anchorSamples >= ANCHOR_SAMPLES ? round(tail - seg.anchorMs) : null,
      first_video_ms: round(seg.firstVideoAt),
      last_video_ms: round(seg.lastVideoAt),
      exited_ms: round(seg.exitedAt),
      frames,
      out_time_ms: outTimeUs !== null ? Math.round(outTimeUs / 1000) : null,
      duration_basis: frames === null ? null : (seg.progressEnd ? 'progress_end' : 'progress_last'),
      bytes,
      kept: bytes >= MIN_PART_BYTES,
      ended: seg.quitRequested ? 'quit' : (seg.exited ? 'dropped' : 'running'),
      exit_code: seg.code === undefined ? null : seg.code,
      gap_before_ms: round(seg.gapMs),
      resume_wait_ms: round(seg.resumeWaitMs),
    };
  }

  async function quitSegment(seg, force) {
    if (!seg || seg.exited) return;
    seg.quitRequested = true;
    if (force) {
      // Nothing worth finalizing, and 'q' is ignored while ffmpeg is still connecting.
      try { seg.child.kill('SIGKILL'); } catch (_) {}
      await seg.done;
      return;
    }
    try { seg.child.stdin.write('q'); seg.child.stdin.end(); } catch (_) {}
    const waitFor = (ms) => Promise.race([seg.done, new Promise((resolve) => { const t = setTimeout(resolve, ms); if (t.unref) t.unref(); })]);
    await waitFor(stopQuitMs);
    if (seg.exited) return;
    try { seg.child.kill('SIGTERM'); } catch (_) {}
    await waitFor(STOP_TERM_MS);
    if (seg.exited) return;
    try { seg.child.kill('SIGKILL'); } catch (_) {}
    await seg.done;
  }

  /**
   * Starts recording one camera. Resolves { ok:true, video_after_ms } once video
   * is flowing, or { ok:false, reason, detail } if not (the caller then falls
   * back to Source Record for that camera, so the take still gets a file).
   */
  async function start(input) {
    const source = String(input && input.source || '');
    const url = input && input.url;
    const dir = input && input.dir;
    if (!source || !url || !dir) return { ok: false, reason: 'rtsp_misconfigured' };
    if (takes.has(source)) return { ok: false, reason: 'rtsp_already_recording' };
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    const take = {
      source, url, dir, audio: !!(input && input.audio),
      stamp: takeStamp(input.startedAt || Date.now()),
      segments: [], segmentIndex: 0, restarts: 0, gapMs: 0, resumeWaitMs: 0, stalls: 0,
      paused: false, stopping: false, starting: true, restartTimer: null, watchTimer: null,
    };
    takes.set(source, take);
    const out = spawnSegment(take, 'start');
    if (!out.ok) {
      takes.delete(source);
      return { ok: false, reason: 'rtsp_spawn_failed', detail: out.error };
    }
    const alive = await probeStart(take, out.seg);
    take.starting = false;
    if (!alive || out.seg.exited) {
      take.stopping = true;
      takes.delete(source);
      await quitSegment(out.seg, true);
      const detail = startFailureDetail(out.seg);
      await fsp.rm(out.seg.partPath, { force: true }).catch(() => {});
      warn(source + ' could not start ' + redactUrl(url) + ': ' + detail);
      return { ok: false, reason: 'rtsp_start_failed', detail };
    }
    watch(take);
    const videoAfterMs = out.seg.firstVideoAt - out.seg.startedAt;
    log(source + ' recording ' + redactUrl(url) + ' -> ' + path.basename(out.seg.partPath) + ' (video after ' + videoAfterMs + ' ms)');
    return { ok: true, video_after_ms: videoAfterMs, first_video_at: new Date(out.seg.firstVideoAt).toISOString() };
  }

  async function pause(source) {
    const take = takes.get(source);
    if (!take || take.paused) return { ok: !!take };
    take.paused = true;
    if (take.restartTimer) { clearTimeout(take.restartTimer); take.restartTimer = null; }
    await quitSegment(take.segments[take.segments.length - 1]);
    return { ok: true };
  }

  async function resume(source) {
    const take = takes.get(source);
    if (!take) return { ok: false, reason: 'rtsp_not_recording' };
    if (!take.paused) return { ok: true };
    take.paused = false;
    const out = spawnSegment(take, 'resume');
    if (!out.ok) {
      warn(source + ' resume failed: ' + out.error);
      return { ok: false, reason: 'rtsp_spawn_failed', detail: out.error };
    }
    return { ok: true };
  }

  async function joinSegments(take, finalPath) {
    const parts = take.segments.map((s) => s.partPath).filter((p) => fileSize(p) >= MIN_PART_BYTES);
    if (parts.length === 0) return { ok: false, reason: 'rtsp_no_data' };
    if (parts.length === 1) {
      await fsp.rename(parts[0], finalPath);
      for (const s of take.segments) if (s.partPath !== parts[0]) await fsp.rm(s.partPath, { force: true }).catch(() => {});
      return { ok: true };
    }
    const listPath = path.join(take.dir, take.stamp + ' rtsp-parts.txt');
    const quote = (p) => "'" + p.replace(/'/g, "'\\''") + "'";
    await fsp.writeFile(listPath, parts.map((p) => 'file ' + quote(p)).join('\n') + '\n');
    const result = await new Promise((resolve) => {
      let child;
      try {
        child = spawnImpl(ffmpegBin(), concatArgs(listPath, finalPath), { stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (e) {
        resolve({ code: -1, stderr: e && (e.message || String(e)) });
        return;
      }
      let stderr = '';
      if (child.stderr) child.stderr.on('data', (c) => { stderr = (stderr + c.toString('utf8')).slice(-2000); });
      child.on('error', (e) => resolve({ code: -1, stderr: String(e && (e.message || e)) }));
      child.on('exit', (code) => resolve({ code, stderr }));
    });
    // ffmpeg's concat stops at a part whose last fragment was cut off (a SIGKILLed
    // ffmpeg) and still exits 0, dropping every later part: 5 s + 4.5 s parts
    // joined to 4.9 s (ffmpeg 8.1, 2026-09-30). Clean q/SIGTERM parts join fine.
    // A join well short of its parts is a failed join.
    const partBytes = parts.reduce((sum, p) => sum + fileSize(p), 0);
    const short = fileSize(finalPath) < partBytes * 0.95;
    if (result.code !== 0 || fileSize(finalPath) === 0 || short) {
      if (short && result.code === 0) result.stderr = 'joined ' + fileSize(finalPath) + ' of ' + partBytes + ' bytes';
      // Keep the parts: they are the footage. The caller uploads every one.
      warn(take.source + ' concat failed code=' + result.code + ' ' + String(result.stderr || '').trim().slice(-300) + '; keeping ' + parts.length + ' parts');
      await fsp.rm(finalPath, { force: true }).catch(() => {});
      return { ok: false, reason: 'rtsp_concat_failed', keptParts: parts };
    }
    await fsp.rm(listPath, { force: true }).catch(() => {});
    for (const s of take.segments) await fsp.rm(s.partPath, { force: true }).catch(() => {});
    return { ok: true };
  }

  /**
   * Stops a camera and joins its segments into <dir>/<finalBase>.mp4.
   * Resolves { ok, filePath, sizeBytes, segments, restarts, gap_ms, resume_wait_ms, stalls, reason? }.
   * gap_ms is footage this agent measured as missing inside the take: reconnect
   * outages and any resume slower than RESUME_GRACE_MS. resume_wait_ms is the
   * expected wait for video after each resume, not counted in gap_ms.
   */
  async function stop(source, stopOpts) {
    const take = takes.get(source);
    if (!take) return { ok: false, reason: 'rtsp_not_recording' };
    take.stopping = true;
    if (take.restartTimer) { clearTimeout(take.restartTimer); take.restartTimer = null; }
    if (take.watchTimer) { clearInterval(take.watchTimer); take.watchTimer = null; }
    const stoppedAt = Date.now();
    const last = take.segments[take.segments.length - 1];
    if (last && last.gapFrom !== null && !take.paused) {
      // Never got video back before stop: the rest of the take is missing.
      const gap = Math.max(0, stoppedAt - last.gapFrom);
      if (isResumeWait(last, gap)) { take.resumeWaitMs += gap; last.resumeWaitMs += gap; } else { take.gapMs += gap; last.gapMs += gap; }
      last.gapFrom = null;
    } else if (!take.paused && last && last.exited && !last.quitRequested) {
      // Dropped and not back yet (reconnect pending, or given up).
      const lost = Math.max(0, stoppedAt - (last.lastVideoAt || last.exitedAt || stoppedAt));
      take.gapMs += lost;
      take.tailLostMs = lost;
    }
    await Promise.all(take.segments.map((seg) => quitSegment(seg)));
    // capture-timing/1: every segment as it was recorded, before the join renames or deletes its part.
    const segmentList = take.segments.map((seg) => segmentRecord(take, seg));
    takes.delete(source);
    const base = String((stopOpts && stopOpts.finalBase) || take.stamp).replace(/[\/\\]/g, '_');
    let finalPath = path.join(take.dir, base + '.mp4');
    if (fs.existsSync(finalPath)) finalPath = path.join(take.dir, base + ' rtsp.mp4');
    let joined;
    try {
      joined = await joinSegments(take, finalPath);
    } catch (e) {
      joined = { ok: false, reason: 'rtsp_join_failed', detail: e && (e.message || String(e)) };
    }
    const summary = { segments: take.segments.length, restarts: take.restarts, gap_ms: Math.round(take.gapMs), resume_wait_ms: Math.round(take.resumeWaitMs), stalls: take.stalls };
    summary.segment_list = segmentList;
    summary.join = { method: joined.ok ? (segmentList.filter((s) => s.kept).length === 1 ? 'rename' : 'concat') : 'kept_parts', ok: !!joined.ok, parts: segmentList.filter((s) => s.kept).length };
    if (take.tailLostMs) summary.tail_lost_ms = Math.round(take.tailLostMs);
    // When the file's t=0 reached the Mini (see ANCHOR_SAMPLES); falls back to
    // when video was first seen (coarser: progress lines come every 0.5 s).
    const first = take.segments[0];
    if (first) {
      const anchor = first.anchorMs !== null ? first.anchorMs : first.firstVideoAt;
      if (anchor !== null) {
        summary.first_packet_ms = Math.round(anchor);
        summary.first_packet_at = new Date(Math.round(anchor)).toISOString();
        summary.first_packet_basis = first.anchorMs !== null ? 'progress' : 'first_video';
      }
    }
    if (!joined.ok) {
      const kept = joined.keptParts && joined.keptParts[0];
      warn(source + ' stop: ' + joined.reason + (joined.detail ? ' ' + joined.detail : ''));
      return Object.assign({ ok: false, reason: joined.reason, filePath: kept || null, keptParts: joined.keptParts || [], sizeBytes: (joined.keptParts || []).reduce((sum, p) => sum + fileSize(p), 0) }, summary);
    }
    const sizeBytes = fileSize(finalPath);
    const line = source + ' saved ' + path.basename(finalPath) + ' bytes=' + sizeBytes + ' segments=' + summary.segments
      + ' reconnects=' + summary.restarts + ' lost=' + secs(summary.gap_ms) + ' resume_wait=' + secs(summary.resume_wait_ms) + ' stalls=' + summary.stalls;
    if (summary.restarts > 0 || summary.stalls > 0 || summary.gap_ms >= 1000) warn(line); else log(line);
    return Object.assign({ ok: true, filePath: finalPath, sizeBytes }, summary);
  }

  function active(source) {
    return takes.has(source);
  }

  /** S08: resolves true once the camera's current segment has video, false at timeoutMs or if it ends. */
  async function waitForVideo(source, timeoutMs) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    for (;;) {
      const take = takes.get(source);
      const seg = take && take.segments[take.segments.length - 1];
      if (!seg || take.paused || take.stopping) return false;
      if (seg.firstVideoAt !== null) return true;
      if (seg.exited || Date.now() >= deadline) return false;
      sampleSegment(take, seg, Date.now());
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  function describe() {
    const out = {};
    const now = Date.now();
    for (const [source, take] of takes) {
      const seg = take.segments[take.segments.length - 1];
      const bytes = seg && !seg.exited && !take.paused ? sampleSegment(take, seg, now) : (seg ? fileSize(seg.partPath) : 0);
      const pending = seg && seg.gapFrom !== null && !take.paused ? now - seg.gapFrom : 0;
      out[source] = {
        paused: take.paused, segments: take.segments.length, restarts: take.restarts,
        writing: isWriting(take, seg, now), stalled: !!(seg && seg.stalled), bytes,
        gap_ms: Math.round(take.gapMs + (pending && !isResumeWait(seg, pending) ? pending : 0)),
      };
    }
    return out;
  }

  /** Sync, for process 'exit': ffmpeg ignores stdin EOF and would record on as an orphan. */
  function killAll() {
    for (const take of takes.values()) {
      take.stopping = true;
      if (take.restartTimer) clearTimeout(take.restartTimer);
      if (take.watchTimer) clearInterval(take.watchTimer);
      for (const seg of take.segments) {
        if (!seg.exited) { try { seg.child.kill('SIGTERM'); } catch (_) {} }
      }
    }
  }

  return { start, pause, resume, stop, active, describe, killAll, waitForVideo };
}

/**
 * At boot: ends ffmpeg captures left running by a previous agent process that died
 * without its exit hook (crash, SIGKILL). Matches only commands writing an RTSP part
 * under this Mini's record dir. Returns true if any were found.
 */
function killOrphanedCaptures(recordDir, execImpl) {
  if (!recordDir) return false;
  const escaped = path.resolve(recordDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    (execImpl || execFileSync)('pkill', ['-f', escaped + '/.* rtsp-part[0-9]+\\.mp4$'], { stdio: 'ignore' });
    return true;
  } catch (_) {
    return false; // pkill exits 1 when nothing matched
  }
}

// ---------------------------------------------------------------------------
// capture-timing/1 (ES unified next build, lane S08, 2026-11-12).
// Kept in this module (already in modules.txt) so the install/self-update lists
// need no new file.
//
// One take's timing, recorded as the take runs and built into the stop result's
// `timing` block. The contract is PACK/contracts/capture-timing-v1.md in ab-wiki.
//
// Two clocks are kept apart on purpose:
//   - OCCUPANCY (billing): when the room's master recording started and stopped
//     and when it was paused, on the Mini's wall clock. S03's usage ledger reads
//     `timing.occupancy`. Camera reconnects never appear there.
//   - MEDIA (sync): where each camera segment sits on the master's timeline.
//     OBS removes a paused interval from the master file (the file has no gap),
//     and each RTSP pause/resume or reconnect is a new ffmpeg part joined without
//     its gap, so ONE offset cannot hold after the first pause or drop. Every
//     segment gets its own master position and offset here.
//
// THE SIGN is watch-rendition.js's: offset_s = camera_t - master_t for the same
// moment (camera_t = master_t + offset_s). For segment 1 this is the old
// "master t=0 minus camera t=0" value, unchanged.
//
// Nothing here talks to OBS, ffmpeg or the network: server.js reports what it
// did and when, so every rule is testable with plain numbers.

const SCHEMA = 'capture-timing/1';
// A part ended by a pause's ffmpeg quit whose estimated end is at most this short of the pause is snapped to it.
const PAUSE_SNAP_MS = 200;

function int(ms) {
  return Number.isFinite(ms) ? Math.round(ms) : null;
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** The moment an OBS request took effect: between request and answer, so the midpoint, ± half the round trip. */
function effective(requestedMs, ackedMs) {
  if (Number.isFinite(requestedMs) && Number.isFinite(ackedMs)) return { ms: (requestedMs + ackedMs) / 2, uncertainty_ms: Math.max(0, ackedMs - requestedMs) / 2 };
  if (Number.isFinite(ackedMs)) return { ms: ackedMs, uncertainty_ms: null };
  if (Number.isFinite(requestedMs)) return { ms: requestedMs, uncertainty_ms: null };
  return { ms: null, uncertainty_ms: null };
}

/**
 * The take's event recorder. server.js calls it at start, on every pause,
 * resume and stop. Duplicate commands are recorded and never open or close an
 * interval. `now` is injectable for tests.
 */
function createTakeTiming(options) {
  const opts = options || {};
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const t = {
    sessionRef: opts.sessionRef === undefined ? null : opts.sessionRef,
    sourceVersion: opts.sourceVersion || null,
    master: { active: opts.masterActive !== false, requested_ms: null, responded_ms: null, ok: null },
    stop: { requested_ms: null, acked_ms: null, ok: null, command_id: null },
    pauses: [],
    commands: [],
    paused: false,
    stopped: false,
    seq: 0,
  };

  function log(op, commandId, outcome) {
    t.seq += 1;
    const entry = { seq: t.seq, op, command_id: commandId === undefined ? null : commandId, received_ms: int(now()), outcome };
    t.commands.push(entry);
    return entry;
  }

  return {
    get paused() { return t.paused; },
    get stopped() { return t.stopped; },
    raw: () => t,
    masterStartRequested(ms) { t.master.requested_ms = int(Number.isFinite(ms) ? ms : now()); },
    masterStartResponded(ms, ok) { t.master.responded_ms = int(Number.isFinite(ms) ? ms : now()); t.master.ok = ok !== false; },
    start(commandId) { log('start', commandId, 'applied'); },

    /** A pause. Returns the interval to finish with pauseApplied, or null if it changes nothing. */
    pauseBegin(commandId) {
      if (t.stopped) { log('pause', commandId, 'no_take'); return null; }
      if (t.paused) { log('pause', commandId, 'already_paused'); return null; }
      const cmd = log('pause', commandId, 'applied');
      t.paused = true;
      const p = {
        index: t.pauses.length + 1, pause_command_id: cmd.command_id, pause_requested_ms: cmd.received_ms,
        pause_master_requested_ms: null, pause_applied_ms: null, pause_ok: null, pause_error: null,
        resume_command_id: null, resume_requested_ms: null, resume_master_requested_ms: null, resume_applied_ms: null, resume_ok: null, resume_error: null,
        closed_by: null, vendor: {},
      };
      t.pauses.push(p);
      return p;
    },
    /** The master PauseRecord answer (ok false = it failed or OBS was unreachable) and each Source Record camera's. */
    pauseApplied(p, info) {
      if (!p) return;
      const i = info || {};
      p.pause_master_requested_ms = int(i.masterRequestedMs);
      p.pause_applied_ms = int(Number.isFinite(i.masterAckedMs) ? i.masterAckedMs : now());
      p.pause_ok = i.ok !== false;
      p.pause_error = i.error || null;
      for (const [source, v] of Object.entries(i.vendor || {})) {
        p.vendor[source] = Object.assign(p.vendor[source] || {}, { pause_requested_ms: int(v.requestedMs), pause_acked_ms: int(v.ackedMs), pause_ok: v.ok !== false });
      }
    },
    resumeBegin(commandId) {
      if (t.stopped) { log('resume', commandId, 'no_take'); return null; }
      if (!t.paused) { log('resume', commandId, 'not_paused'); return null; }
      const cmd = log('resume', commandId, 'applied');
      t.paused = false;
      const p = t.pauses[t.pauses.length - 1];
      p.resume_command_id = cmd.command_id;
      p.resume_requested_ms = cmd.received_ms;
      p.closed_by = 'resume';
      return p;
    },
    resumeApplied(p, info) {
      if (!p) return;
      const i = info || {};
      p.resume_master_requested_ms = int(i.masterRequestedMs);
      p.resume_applied_ms = int(Number.isFinite(i.masterAckedMs) ? i.masterAckedMs : now());
      p.resume_ok = i.ok !== false;
      p.resume_error = i.error || null;
      for (const [source, v] of Object.entries(i.vendor || {})) {
        p.vendor[source] = Object.assign(p.vendor[source] || {}, { resume_requested_ms: int(v.requestedMs), resume_acked_ms: int(v.ackedMs), resume_ok: v.ok !== false });
      }
    },
    stopBegin(commandId) {
      log('stop', commandId, t.stopped ? 'no_take' : 'applied');
      t.stop.requested_ms = int(now());
      t.stop.command_id = commandId === undefined ? null : commandId;
    },
    stopApplied(info) {
      const i = info || {};
      t.stop.acked_ms = int(Number.isFinite(i.ackedMs) ? i.ackedMs : now());
      t.stop.ok = i.ok !== false;
      const open = t.pauses[t.pauses.length - 1];
      if (t.paused && open && !open.closed_by) open.closed_by = 'stop';
      t.stopped = true;
    },
  };
}

/** Union length of [a, b] intervals clamped to [lo, hi]. */
function unionMs(intervals, lo, hi) {
  const xs = intervals
    .map(([a, b]) => [Math.max(lo, a), Math.min(hi, b)])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let cur = null;
  for (const [a, b] of xs) {
    if (!cur || a > cur[1]) { if (cur) total += cur[1] - cur[0]; cur = [a, b]; } else cur[1] = Math.max(cur[1], b);
  }
  if (cur) total += cur[1] - cur[0];
  return total;
}

/**
 * timing.occupancy for S03 (terms-usage/1): room truth for billing. Only pauses
 * that changed state are listed; a failed OBS pause is listed with applied_ok
 * false and makes pauses_complete false (pause-excluded billing then reconciles).
 */
function buildOccupancy(raw, startMs, startBasis) {
  const t = raw;
  const endMs = Number.isFinite(t.stop.acked_ms) && t.stop.ok !== false ? t.stop.acked_ms : null;
  const endBasis = endMs !== null ? 'stop_record_response' : (Number.isFinite(t.stop.requested_ms) ? 'stop_requested' : null);
  let complete = t.master.active && Number.isFinite(startMs) && endMs !== null;
  const pauses = t.pauses.map((p) => {
    if (p.pause_ok !== true) complete = false;
    if (p.closed_by === 'resume' && p.resume_ok !== true) complete = false;
    if (!p.closed_by) complete = false;
    return {
      index: p.index,
      pause_command_id: p.pause_command_id,
      pause_requested_ms: int(p.pause_requested_ms),
      pause_applied_ms: int(p.pause_applied_ms),
      applied_ok: p.pause_ok === true && (p.closed_by !== 'resume' || p.resume_ok === true),
      resume_command_id: p.closed_by === 'resume' ? p.resume_command_id : null,
      resume_requested_ms: p.closed_by === 'resume' ? int(p.resume_requested_ms) : null,
      resume_applied_ms: p.closed_by === 'resume' ? int(p.resume_applied_ms) : null,
      closed_by: p.closed_by || null,
    };
  });
  const lastPause = t.pauses[t.pauses.length - 1];
  const known = Number.isFinite(startMs) && endMs !== null;
  const paused = known
    ? unionMs(pauses.map((p) => [p.pause_applied_ms, p.closed_by === 'resume' ? p.resume_applied_ms : endMs]), startMs, endMs)
    : null;
  return {
    session_ref: t.sessionRef === undefined ? null : t.sessionRef,
    clock: 'mini_wall_ms',
    start_ms: int(startMs),
    start_basis: Number.isFinite(startMs) ? startBasis : null,
    end_ms: endMs,
    end_basis: endBasis,
    pauses,
    paused_ms: paused === null ? null : int(paused),
    elapsed_ms: known ? int(endMs - startMs) : null,
    active_ms: known ? int(endMs - startMs - paused) : null,
    stopped_while_paused: !!(lastPause && lastPause.closed_by === 'stop'),
    pauses_complete: !!complete,
    ignored_commands: t.commands.filter((c) => c.outcome !== 'applied').map((c) => ({ op: c.op, command_id: c.command_id, received_ms: c.received_ms, outcome: c.outcome })),
  };
}

/**
 * The master's MEDIA pauses: when each pause and resume took effect in OBS, so
 * the gap OBS removed from the master file. Only pauses OBS confirmed count; a
 * failed one is reported and marks the media clock unknown after it.
 */
function mediaPauses(raw) {
  return raw.pauses.map((p) => {
    const pe = effective(p.pause_master_requested_ms, p.pause_applied_ms);
    const re = p.closed_by === 'resume' ? effective(p.resume_master_requested_ms, p.resume_applied_ms) : { ms: null, uncertainty_ms: null };
    return {
      index: p.index,
      from_ms: pe.ms,
      to_ms: re.ms,
      confirmed: p.pause_ok === true && (p.closed_by !== 'resume' || p.resume_ok === true),
      uncertainty_ms: Number.isFinite(pe.uncertainty_ms) && Number.isFinite(re.uncertainty_ms) ? pe.uncertainty_ms + re.uncertainty_ms : null,
      closed_by: p.closed_by || null,
    };
  });
}

/**
 * Master media position (ms into the master file) of a wall-clock moment.
 * Returns { pos_ms, in_pause, unknown } — unknown when an unconfirmed pause lies
 * before the moment (the gap OBS removed is not known).
 */
function masterPosAt(wallMs, masterStartMs, pauses) {
  if (!Number.isFinite(wallMs) || !Number.isFinite(masterStartMs)) return { pos_ms: null, in_pause: false, unknown: true };
  let removed = 0;
  for (const p of pauses) {
    if (!Number.isFinite(p.from_ms) || p.from_ms > wallMs) break;
    if (!p.confirmed) return { pos_ms: null, in_pause: false, unknown: true };
    if (!Number.isFinite(p.to_ms) || p.to_ms > wallMs) {
      // The moment is inside this pause (or after a stop while paused): the master is frozen at the pause.
      return { pos_ms: p.from_ms - masterStartMs - removed, in_pause: true, unknown: false };
    }
    removed += p.to_ms - p.from_ms;
  }
  return { pos_ms: wallMs - masterStartMs - removed, in_pause: false, unknown: false };
}

/** RTSP camera: one entry per ffmpeg part, positioned on the joined file and on the master. */
function rtspSegments(source, rtsp, masterStartMs, pauses, adjustMs) {
  const list = Array.isArray(rtsp.segment_list) ? rtsp.segment_list : [];
  let cameraPos = 0;
  let cameraPosKnown = true;
  return list.map((s) => {
    const seg = {
      index: s.index, id: s.id || (source + '-s' + s.index), cause: s.cause,
      kept: !!s.kept, anchor_ms: int(s.anchor_ms), anchor_basis: s.anchor_basis || null,
      first_video_ms: int(s.first_video_ms), last_video_ms: int(s.last_video_ms),
      frames: Number.isFinite(s.frames) ? s.frames : null, out_time_ms: int(s.out_time_ms),
      duration_basis: s.duration_basis || null, bytes: Number.isFinite(s.bytes) ? s.bytes : null,
      ended: s.ended || null, gap_before_ms: int(s.gap_before_ms), resume_wait_ms: int(s.resume_wait_ms),
      clock_drift_ms: int(s.clock_drift_ms),
      camera_start_ms: null, master_start_ms: null, master_end_ms: null, offset_s: null, status: 'unknown', reason: null,
    };
    if (!seg.kept) {
      seg.status = 'no_footage';
      seg.reason = 'part has no video (dropped by the join)';
      return seg;
    }
    seg.camera_start_ms = cameraPosKnown ? int(cameraPos) : null;
    if (Number.isFinite(seg.out_time_ms) && cameraPosKnown) cameraPos += seg.out_time_ms;
    else cameraPosKnown = false;
    if (seg.camera_start_ms === null) { seg.reason = 'an earlier part has no known duration'; return seg; }
    if (!Number.isFinite(seg.anchor_ms)) { seg.reason = 'no first-packet time for this part'; return seg; }
    // Reference moment: the part's t=0, or the master's resume if the camera came back first.
    const resumeAfter = pauses.find((p) => Number.isFinite(p.from_ms) && p.from_ms <= seg.anchor_ms && (!Number.isFinite(p.to_ms) || p.to_ms > seg.anchor_ms));
    const refMs = resumeAfter && Number.isFinite(resumeAfter.to_ms) ? resumeAfter.to_ms : seg.anchor_ms;
    const pos = masterPosAt(refMs, masterStartMs, pauses);
    if (pos.unknown) { seg.reason = 'an earlier master pause was not confirmed by OBS'; return seg; }
    if (pos.in_pause) { seg.reason = 'part started while the master was paused and never resumed'; return seg; }
    const camAtRef = seg.camera_start_ms + (refMs - seg.anchor_ms);
    // Footage from before the master resumed has no master counterpart: the segment's
    // master range starts at the reference moment, never overlapping the previous part.
    seg.master_start_ms = int(pos.pos_ms);
    // The part's footage ends here on the master timeline; master time after it (the next
    // resume wait or reconnect outage) has NO footage from this camera.
    seg.master_end_ms = Number.isFinite(seg.out_time_ms) ? int(pos.pos_ms + seg.out_time_ms - (refMs - seg.anchor_ms)) : null;
    // A part that ran on past the master's next pause (ffmpeg quits after PauseRecord): the
    // tail has no master counterpart, so the range ends at the pause.
    const nextPause = pauses.find((p) => Number.isFinite(p.from_ms) && p.from_ms > refMs);
    if (nextPause && seg.master_end_ms !== null) {
      const cap = masterPosAt(nextPause.from_ms, masterStartMs, pauses);
      if (!cap.unknown && Number.isFinite(cap.pos_ms) && cap.pos_ms < seg.master_end_ms) { seg.master_end_ms = int(cap.pos_ms); seg.tail_after_pause_ms = int(pos.pos_ms + seg.out_time_ms - (refMs - seg.anchor_ms) - cap.pos_ms); }
      // server.js pauses OBS BEFORE it quits ffmpeg, so a part ended by that quit really reaches the pause;
      // an estimate a little short of it is progress-line granularity (out_time steps), not lost footage.
      else if (!cap.unknown && Number.isFinite(cap.pos_ms) && s.ended === 'quit' && cap.pos_ms - seg.master_end_ms <= PAUSE_SNAP_MS) { seg.end_snapped_ms = int(cap.pos_ms - seg.master_end_ms); seg.master_end_ms = int(cap.pos_ms); }
    }
    seg.offset_s = Math.round((camAtRef - pos.pos_ms + (adjustMs || 0))) / 1000;
    seg.status = 'ok';
    return seg;
  });
}

/**
 * Source Record camera: one continuous file that OBS pauses with the master.
 * Its offset changes at each pause by (master gap - camera gap), from the
 * vendor and master pause/resume times. Basis is coarse (record_start).
 */
function sourceRecordSegments(source, cam, raw, masterStartMs, pauses, adjustMs) {
  const out = [];
  const startMs = cam.started_ms;
  let base = Number.isFinite(masterStartMs) && Number.isFinite(startMs) ? (masterStartMs - startMs) : null;
  let known = base !== null;
  let reason = known ? null : 'no camera start time';
  out.push({ index: 1, id: source + '-s1', cause: 'start', master_start_ms: 0, offset_s: known ? Math.round(base + (adjustMs || 0)) / 1000 : null, status: known ? 'ok' : 'unknown', reason });
  raw.pauses.forEach((p, i) => {
    if (p.closed_by !== 'resume') return;
    const v = p.vendor[source] || {};
    const mp = pauses[i];
    const vp = effective(v.pause_requested_ms, v.pause_acked_ms);
    const vr = effective(v.resume_requested_ms, v.resume_acked_ms);
    if (!(mp && mp.confirmed && v.pause_ok === true && v.resume_ok === true && Number.isFinite(vp.ms) && Number.isFinite(vr.ms))) {
      known = false;
      reason = 'pause ' + p.index + ': the camera or master pause/resume was not confirmed';
    } else if (known) {
      base += (mp.to_ms - mp.from_ms) - (vr.ms - vp.ms);
    }
    const pos = masterPosAt(mp && mp.to_ms, masterStartMs, pauses);
    out.push({ index: out.length + 1, id: source + '-s' + (out.length + 1), cause: 'resume', master_start_ms: pos.unknown ? null : int(pos.pos_ms), offset_s: known ? Math.round(base + (adjustMs || 0)) / 1000 : null, status: known ? 'ok' : 'unknown', reason: known ? null : reason });
  });
  return out;
}

/**
 * The take's `timing` block. Keeps every field the old block had (obs_start_*,
 * adjust_ms, cameras.<src>.first_packet_at/basis/offset_s/segments/sync) so older
 * readers keep working; adds schema, occupancy, master media pauses and
 * cameras.<src>.segment_list.
 */
function buildCaptureTiming(input) {
  const i = input || {};
  const timing = i.timing;
  if (!timing) return null;
  const raw = i.takeTiming ? i.takeTiming.raw() : null;
  const rtspBySource = i.rtspBySource || new Map();
  const recordStarted = i.recordStarted;
  const adjustMs = Number(i.adjustMs) || 0;
  const offsetFromTiming = i.offsetFromTiming;
  const eventMs = recordStarted && Number.isFinite(recordStarted.recordStartedAtMs) ? recordStarted.recordStartedAtMs : null;
  const masterMs = eventMs !== null ? eventMs : timing.obs_start_responded_ms;
  const startBasis = eventMs !== null ? 'record_started_event' : (Number.isFinite(timing.obs_start_responded_ms) ? 'start_record_response' : null);
  const out = {
    obs_start_at: iso(masterMs),
    obs_start_basis: startBasis,
    obs_start_requested_at: iso(timing.obs_start_requested_ms),
    obs_start_responded_at: iso(timing.obs_start_responded_ms),
    cameras: {},
  };
  if (adjustMs) out.adjust_ms = adjustMs;
  const pauses = raw ? mediaPauses(raw) : [];
  if (raw) {
    out.schema = SCHEMA;
    out.source_version = raw.sourceVersion;
    out.clock = 'mini_wall_ms';
    out.occupancy = buildOccupancy(raw, masterMs, startBasis);
    out.master = {
      start_ms: int(masterMs),
      media_clock: 'obs_pause_removes_gap',
      pauses: pauses.map((p) => ({ index: p.index, from_ms: int(p.from_ms), to_ms: int(p.to_ms), confirmed: p.confirmed, uncertainty_ms: p.uncertainty_ms === null ? null : Math.round(p.uncertainty_ms), closed_by: p.closed_by })),
    };
    out.commands = raw.commands.slice();
  }
  for (const [source, cam] of Object.entries(timing.cameras || {})) {
    const rtsp = rtspBySource.get(source);
    let firstMs = cam.started_ms;
    let basis = cam.basis;
    if (rtsp && Number.isFinite(rtsp.first_packet_ms)) {
      firstMs = rtsp.first_packet_ms;
      basis = rtsp.first_packet_basis === 'progress' ? 'rtsp_progress' : 'rtsp_first_video';
    }
    const entry = {
      first_packet_at: iso(firstMs), basis: basis || null,
      offset_s: Number.isFinite(masterMs) && typeof offsetFromTiming === 'function' ? offsetFromTiming({ masterStartMs: masterMs, cameraStartMs: firstMs, adjustMs }) : null,
    };
    if (rtsp && Number.isFinite(rtsp.segments) && rtsp.segments > 1) {
      // Legacy readers: the top-level offset_s holds for the first segment only.
      entry.segments = rtsp.segments;
      entry.sync = 'first_segment';
    }
    if (raw) {
      if (rtsp) {
        entry.capture = 'rtsp';
        entry.segment_list = rtspSegments(source, rtsp, masterMs, pauses, adjustMs);
        entry.join = rtsp.join || null;
        if (Number.isFinite(rtsp.tail_lost_ms)) entry.tail_lost_ms = rtsp.tail_lost_ms;
      } else {
        entry.capture = 'source_record';
        entry.segment_list = sourceRecordSegments(source, cam, raw, masterMs, pauses, adjustMs);
      }
      entry.timing_status = entry.segment_list.length && entry.segment_list.every((s) => s.status === 'ok' || s.status === 'no_footage') ? 'per_segment' : 'incomplete';
      // `sync` stays 'first_segment' for legacy readers of offset_s; segment_list is the per-segment truth.
    }
    out.cameras[source] = entry;
  }
  return out;
}

module.exports = {
  createRtspCapture, killOrphanedCaptures, isRtspCamera, rtspUrlForCamera, redactUrl, takeStamp, recordArgs, concatArgs,
  // capture-timing/1
  CAPTURE_TIMING_SCHEMA: SCHEMA, createTakeTiming, buildCaptureTiming, buildOccupancy, masterPosAt, mediaPauses, unionMs, effective,
};
