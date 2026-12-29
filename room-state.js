'use strict';

// Heartbeat blocks `obs` (what the launcher last saw, plus OBS itself now) and
// `iface` (audio interface and Loopback sample rates). Sampled on timers and read
// from memory: the command poll never does I/O for them. Anything not known yet
// is left out.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const RESULTS = ['started', 'already_ready', 'recovered', 'force_quit_recovered', 'stuck_dialog', 'safe_mode', 'not_found'];
const AUDIO = ['ok', 'waited', 'missing'];
const FIRST_SAMPLE_MS = 15000;
const OBS_EVERY_MS = 60000;
const IFACE_EVERY_MS = 5 * 60000;

const defaultStatePath = () => path.join(os.homedir(), 'Library', 'Application Support', 'es-mini-agent', 'obs-launcher-state.json');

/** The launcher's state file, or nulls when it is missing or garbled. `at` is its last start check. */
function readLauncherState(file) {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* none yet */ }
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    st: RESULTS.includes(r.result) ? r.result : null,
    at: typeof r.at === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(r.at) ? r.at : null,
    aud: AUDIO.includes(r.aud) ? r.aud : null,
  };
}

/** `system_profiler SPAudioDataType` text -> { ok, r, l }. */
function parseAudioDevices(text) {
  const devices = [];
  for (const line of String(text).split('\n')) {
    const name = line.match(/^ {8}(\S.*):$/);
    if (name) { devices.push({ name: name[1], maker: '', rate: null }); continue; }
    const d = devices[devices.length - 1];
    if (!d) continue;
    const maker = line.match(/^\s+Manufacturer: (.*)$/);
    if (maker) d.maker = maker[1];
    const rate = line.match(/^\s+Current SampleRate: (\d+)/);
    if (rate) d.rate = Number(rate[1]);
  }
  const find = (re) => devices.find((d) => re.test(d.name) || re.test(d.maker));
  const evo = find(/audient|\bEVO/i);
  const loopback = find(/rogue amoeba|loopback/i);
  return { ok: evo ? 1 : 0, r: (evo && evo.rate) || null, l: (loopback && loopback.rate) || null };
}

const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 20000, maxBuffer: 1 << 20 }, (err, stdout) => resolve(err ? null : String(stdout)));
});

/** Whether anything by this exact name is running: pgrep prints process ids only. */
const running = (name) => new Promise((resolve) => {
  execFile('/usr/bin/pgrep', ['-x', name], { timeout: 5000 }, (err) => resolve(!err ? true : (err.code === 1 ? false : null)));
});

/**
 * What a visit would check by eye, for `diag`: who logs in by itself, start after a
 * power cut, Loopback running, and OBS in Login Items as the last install line saw it
 * (the agent cannot ask macOS for that without a permission window). null = not known.
 */
async function readMacFacts({ exec = run, alive = running, loginItemsPath = path.join(path.dirname(defaultStatePath()), 'login-items.json'), user = os.userInfo().username } = {}) {
  const [who, power, loopback, loopbackd] = await Promise.all([
    exec('defaults', ['read', '/Library/Preferences/com.apple.loginwindow', 'autoLoginUser']),
    exec('pmset', ['-g']),
    alive('Loopback'),
    alive('loopbackd'),
  ]);
  const auto = power ? (power.match(/^\s*autorestart\s+(\d)\s*$/m) || [])[1] : undefined;
  let items = null;
  try { items = JSON.parse(fs.readFileSync(loginItemsPath, 'utf8')); } catch (_) { /* no install line has written it */ }
  return {
    // `defaults` fails both when nobody is set and when it cannot be read: not told apart.
    auto_login: who === null ? null : who.trim() === user,
    auto_restart: auto === undefined ? null : auto === '1',
    loopback_running: loopback === true || loopbackd === true ? true : (loopback === false && loopbackd === false ? false : null),
    obs_in_login_items: items && typeof items.obs === 'boolean' ? items.obs : null,
    login_items_checked_at: items && typeof items.at === 'string' ? items.at : null,
  };
}

function createRoomState({ obsVersion, soundCheck, macFacts = readMacFacts, statePath = defaultStatePath(), exec = run, log = console.warn }) {
  let obs = null;
  let iface = null;
  let mac = null;
  let version = null;
  let warned = false;

  async function sampleObs() {
    if (!obsVersion) return;
    if (!mac) mac = (((await exec('sw_vers', ['-productVersion'])) || '').trim() || null);
    let ws = 0;
    try {
      const v = await obsVersion();
      ws = 1;
      if (v) version = String(v);
    } catch (_) { /* websocket down */ }
    const last = readLauncherState(statePath);
    obs = { ws, st: last.st, aud: last.aud };
    if (last.at) obs.at = last.at;
    if (version) obs.v = version;
    if (mac) obs.mac = mac;
  }

  const mismatch = () => !!(iface && iface.r && iface.l && iface.r !== iface.l);

  async function sampleIface() {
    const text = await exec('system_profiler', ['SPAudioDataType']);
    if (!text) return;
    iface = parseAudioDevices(text);
    if (mismatch() && !warned) log(`[es-mini-agent] audio: sample rates differ (interface ${iface.r} Hz, Loopback ${iface.l} Hz)`);
    warned = mismatch();
  }

  function start() {
    const safe = (fn) => () => { fn().catch((e) => log(`[es-mini-agent] room state: ${e && e.message}`)); };
    const samplers = [[sampleObs, OBS_EVERY_MS], [sampleIface, IFACE_EVERY_MS]];
    // The sound speed guard runs on the same timers (audio-rate.js).
    if (soundCheck) samplers.push([async () => { await soundCheck(); }, OBS_EVERY_MS]);
    for (const [fn, every] of samplers) {
      // Not at once: at boot OBS is still starting, and the first poll stays as it was.
      setTimeout(safe(fn), FIRST_SAMPLE_MS).unref();
      setInterval(safe(fn), every).unref();
    }
  }

  return {
    start,
    sampleObs,
    sampleIface,
    obs: () => obs,
    iface: () => iface,
    macFacts: () => macFacts().catch(() => null),
    diag: () => ({ obs, iface: iface && { ...iface, rate_mismatch: mismatch() } }),
  };
}

module.exports = { createRoomState, parseAudioDevices, readLauncherState, readMacFacts };
