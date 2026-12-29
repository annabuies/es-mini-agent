'use strict';

// The audio interface's sound speed (nominal sample rate). Bench-1, 29 Dec 2026: the
// EVO ran at 96000 Hz while Loopback ran at 48000, all four mics died together during a
// take, and a value set by hand came back as 96000 after a power cut. So it is set to
// 48000 again after every boot, every time the interface comes back and whenever it
// changes, but never while a take is starting, recording, paused or stopping.
//
// CoreAudio is reached with /usr/bin/osascript (JavaScript for Automation): part of
// macOS, no root, nothing to install, no permission window. Only the Audient interface
// is ever written; Loopback and every other device are read.

const { execFile } = require('child_process');
const http = require('http');

const TARGET_HZ = 48000;
// The speeds tried, in this order, to make the USB stream start again (restart()).
const AWAY_HZ = [44100, 96000, 88200];
const EXEC_TIMEOUT_MS = 15000;
const SETTLE_MS = 3000;
const AWAY_HOLD_MS = 2000;
const TRIES_PER_CHECK = 3;
// Something on the Mini can put the old speed back. After this many writes in an hour
// it is left alone and reported; an hour later, or when the interface comes back, again.
const WRITES_PER_HOUR = 6;
const HOUR_MS = 60 * 60 * 1000;
const BOOT_EVERY_MS = 10000;
const BOOT_FOR_MS = 3 * 60 * 1000;
// The install line, with the agent running: how long it waits for the agent to set the speed.
const AGENT_WAIT_MS = 65000;
const AGENT_ASK_MS = 3000;

// argv: read | set <uid> <hz>. Prints JSON. `read` changes nothing.
const SCRIPT = `
ObjC.import('CoreAudio'); ObjC.import('Foundation'); ObjC.import('CoreFoundation');
ObjC.bindFunction('AudioObjectGetPropertyDataSize', ['int', ['unsigned int','void *','unsigned int','void *','void *']]);
ObjC.bindFunction('AudioObjectGetPropertyData', ['int', ['unsigned int','void *','unsigned int','void *','void *','void *']]);
ObjC.bindFunction('AudioObjectSetPropertyData', ['int', ['unsigned int','void *','unsigned int','void *','unsigned int','void *']]);
ObjC.bindFunction('CFArrayCreate', ['id', ['void *','void *','long','void *']]);
var B = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function enc(b) { var s = ''; for (var i = 0; i < b.length; i += 3) { var n = (b[i] << 16) | ((b[i + 1] || 0) << 8) | (b[i + 2] || 0); s += B[(n >> 18) & 63] + B[(n >> 12) & 63] + (i + 1 < b.length ? B[(n >> 6) & 63] : '=') + (i + 2 < b.length ? B[n & 63] : '='); } return s; }
function dec(s) { var o = [], n = 0, k = 0; for (var i = 0; i < s.length; i++) { if (s[i] === '=') break; n = ((n << 6) | B.indexOf(s[i])) & 0xffffff; k += 6; if (k >= 8) { k -= 8; o.push((n >> k) & 255); } } return o; }
function data(b) { return $.NSMutableData.alloc.initWithBase64EncodedStringOptions($(enc(b)), 0); }
function zeros(n) { return $.NSMutableData.dataWithLength(n); }
function bytes(d) { return dec(d.base64EncodedStringWithOptions(0).js); }
function u32(v) { return [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]; }
function cc(s) { return ((s.charCodeAt(0) << 24) | (s.charCodeAt(1) << 16) | (s.charCodeAt(2) << 8) | s.charCodeAt(3)) >>> 0; }
function addr(sel) { return data([].concat(u32(cc(sel)), u32(cc('glob')), u32(0))); }
function le32(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; }
function f64(b, i) { return new Float64Array(new Uint8Array(b.slice(i, i + 8)).buffer)[0]; }
function get(id, sel) {
  var size = zeros(4);
  if ($.AudioObjectGetPropertyDataSize(id, addr(sel).mutableBytes, 0, null, size.mutableBytes)) return null;
  var n = le32(bytes(size), 0), out = zeros(n || 1);
  if ($.AudioObjectGetPropertyData(id, addr(sel).mutableBytes, 0, null, size.mutableBytes, out.mutableBytes)) return null;
  return bytes(out).slice(0, n);
}
function text(id, sel) {
  var size = data(u32(8)), ref = zeros(8);
  if ($.AudioObjectGetPropertyData(id, addr(sel).mutableBytes, 0, null, size.mutableBytes, ref.mutableBytes)) return '';
  try { return $.CFArrayCreate(null, ref.mutableBytes, 1, null).objectAtIndex(0).js || ''; } catch (e) { return ''; }
}
function devices() {
  var ids = get(1, 'dev#'), out = [];
  if (!ids) return null;
  for (var i = 0; i + 4 <= ids.length; i += 4) {
    var id = le32(ids, i), rate = get(id, 'nsrt'), av = get(id, 'nsr#') || [], tran = get(id, 'tran'), rates = [];
    for (var j = 0; j + 16 <= av.length; j += 16) rates.push([f64(av, j), f64(av, j + 8)]);
    out.push({ id: id, uid: text(id, 'uid '), name: text(id, 'lnam'), maker: text(id, 'lmak'),
      transport: tran ? String.fromCharCode.apply(null, u32(le32(tran, 0)).reverse()) : '',
      rate: rate ? Math.round(f64(rate, 0)) : null, rates: rates });
  }
  return out;
}
function run(argv) {
  var list = devices();
  if (argv[0] === 'read') return JSON.stringify({ devices: list });
  if (argv[0] === 'set') {
    var hit = (list || []).filter(function (d) { return d.uid === argv[1]; })[0];
    if (!hit) return JSON.stringify({ rc: 'no_device' });
    var v = data(Array.prototype.slice.call(new Uint8Array(new Float64Array([Number(argv[2])]).buffer)));
    return JSON.stringify({ rc: $.AudioObjectSetPropertyData(hit.id, addr('nsrt').mutableBytes, 0, null, 8, v.mutableBytes) });
  }
  return JSON.stringify({ error: 'usage' });
}
`;

/** Runs SCRIPT. -> { promise: stdout or null, kill }. */
function osascript(args) {
  // Under `node --test` (NODE_TEST_CONTEXT, inherited by a spawned agent) nothing runs unless
  // the test names a stand-in: a test run never changes the sound settings of the Mac it is on.
  const bin = process.env.ES_OSASCRIPT
    || (process.platform === 'darwin' && !process.env.NODE_TEST_CONTEXT ? '/usr/bin/osascript' : null);
  if (!bin) return { promise: Promise.resolve(null), kill() {} };
  let child = null;
  const promise = new Promise((resolve) => {
    try {
      child = execFile(bin, ['-l', 'JavaScript', '-e', SCRIPT, ...args], { timeout: EXEC_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 1 << 20 },
        (err, stdout) => resolve(err ? null : String(stdout)));
    } catch (_) { resolve(null); }
  });
  return { promise, kill: () => { try { if (child) child.kill('SIGKILL'); } catch (_) {} } };
}

/** Whether an OBS process runs on this Mac: true, false, or null when pgrep did not say. */
function obsProcess() {
  // Under `node --test` only a stand-in is asked, as with osascript above.
  const bin = process.env.ES_PGREP
    || (process.platform === 'darwin' && !process.env.NODE_TEST_CONTEXT ? '/usr/bin/pgrep' : null);
  if (!bin) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      execFile(bin, ['-x', 'OBS|obs'], { timeout: 5000 }, (err) => resolve(!err ? true : (err.code === 1 ? false : null)));
    } catch (_) { resolve(null); }
  });
}

/**
 * Whether OBS may be holding a take this process does not know of. OBS that cannot be
 * reached (busy, a refused password) says nothing: only no OBS process at all is a no.
 * proof() is false while GetRecordStatus says nothing about a take (master recording off).
 * options: connect() -> client, status(client) -> GetRecordStatus data, proof(), running().
 */
async function obsHoldsTake({ connect, status, proof, running = obsProcess }) {
  let client;
  try { client = await connect(); } catch (_) { return (await running()) !== false; }
  const data = await status(client);
  return !data || data.outputActive !== false || !proof();
}

const isInterface = (d) => /^AppleUSBAudioEngine:Audient:/i.test(d.uid || '')
  || (d.transport === 'usb ' && (/audient/i.test(d.maker || '') || /^EVO/i.test(d.name || '')));
const isLoopback = (d) => /rogue amoeba/i.test(d.maker || '') || /loopback/i.test(d.uid || '')
  || (d.transport === 'virt' && /loopback|\bEVO\b/i.test(d.name || ''));

/** -> { iface, loopback } (either may be null). The Loopback reported is one that is off, if any. */
function pickDevices(list) {
  const all = Array.isArray(list) ? list.filter((d) => d && typeof d.uid === 'string') : [];
  const iface = all.find(isInterface) || null;
  const loops = all.filter((d) => d !== iface && isLoopback(d));
  return { iface, loopback: loops.find((d) => d.rate !== TARGET_HZ) || loops[0] || null };
}

const offers = (d, hz) => !Array.isArray(d.rates) || !d.rates.length || d.rates.some(([lo, hi]) => hz >= lo && hz <= hi);

/**
 * options: busy() -> true while a take is starting, running, paused or stopping (sync);
 * obsRecording() -> true when OBS is recording though this process does not know it;
 * onChange() after a write; exec, sleep, now, log for tests.
 */
function createRateGuard(options) {
  const o = options || {};
  const exec = o.exec || osascript;
  const now = o.now || Date.now;
  const log = o.log || ((line) => console.log('[es-mini-agent] [sound] ' + line));
  const busy = () => !!(o.busy && o.busy());
  let status = null;
  let setAt = null;
  let writes = [];
  let gaveUpAt = null;
  let running = null;
  // A starting take moves this on: a pending write is stopped and every wait ends at once.
  let generation = 0;
  let cancelWrite = null;
  let wake = null;
  // For a take that starts while the interface may still be changing speed.
  let writing = 0;
  let lastWriteAt = -Infinity;
  let restarting = false;

  const sleep = o.sleep || ((ms) => new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); wake = null; resolve(); }
    wake = done;
  }));

  async function read() {
    const out = await exec(['read']).promise;
    try {
      const list = JSON.parse(out).devices;
      return Array.isArray(list) ? pickDevices(list) : null;
    } catch (_) { return null; }
  }

  /** abortable: a take that starts now stops it before it reaches CoreAudio. */
  async function write(uid, hz, abortable) {
    const job = exec(['set', uid, String(hz)]);
    if (abortable) cancelWrite = job.kill;
    writing += 1;
    try { await job.promise; } finally {
      writing -= 1;
      lastWriteAt = now();
      if (abortable) cancelWrite = null;
    }
  }

  // OBS that answered the connection but not the question is not a "no".
  async function recordingElsewhere() {
    if (!o.obsRecording) return false;
    try { return !!(await o.obsRecording()); } catch (_) { return true; }
  }

  function changed() { try { if (o.onChange) Promise.resolve(o.onChange()).catch(() => {}); } catch (_) {} }

  function report(state, extra) {
    const next = Object.assign({ state, rate: null, loopback: null, set_at: setAt, checked_at: new Date(now()).toISOString() }, extra);
    if (!status || status.state !== next.state || status.rate !== next.rate || status.loopback !== next.loopback) {
      const at = next.rate ? ` (interface ${next.rate} Hz, Loopback ${next.loopback || '?'} Hz)` : '';
      if (state === 'stuck') log(`WARN the interface keeps going back from ${TARGET_HZ} Hz${at}: something on this Mini sets it. Left as it is for an hour.`);
      else if (state === 'unsupported') log(`WARN the interface does not offer ${TARGET_HZ} Hz${at}`);
      else if (state === 'set') log(`interface set to ${TARGET_HZ} Hz (it was ${next.was} Hz)`);
      else if (state === 'waiting') log(`interface is not at ${TARGET_HZ} Hz${at}; it is set after the take`);
      else if (next.loopback && next.loopback !== TARGET_HZ) log(`WARN Loopback runs at ${next.loopback} Hz, not ${TARGET_HZ} Hz: set it in the Loopback app`);
    }
    status = next;
    return next;
  }

  async function checkNow() {
    const mine = generation;
    const found = await read();
    if (!found) return report('unreadable');
    if (!found.iface) {
      writes = [];
      gaveUpAt = null;
      return report('no_interface');
    }
    const { iface } = found;
    const loop = () => (found.loopback ? found.loopback.rate : null);
    const at = (rate) => ({ rate, loopback: loop() });
    if (iface.rate === TARGET_HZ) return report('ok', at(TARGET_HZ));
    if (busy()) return report('waiting', at(iface.rate));
    if (!offers(iface, TARGET_HZ)) return report('unsupported', at(iface.rate));
    if (gaveUpAt !== null && now() - gaveUpAt < HOUR_MS) return report('stuck', at(iface.rate));
    gaveUpAt = null;
    if (await recordingElsewhere()) return report('waiting', at(iface.rate));
    let rate = iface.rate;
    let wrote = false;
    try {
    for (let attempt = 0; attempt < TRIES_PER_CHECK; attempt += 1) {
      writes = writes.filter((t) => now() - t < HOUR_MS);
      if (writes.length >= WRITES_PER_HOUR) break;
      // Asked again right before the write: a take may have started while we read.
      if (mine !== generation || busy()) return report('waiting', at(rate));
      writes.push(now());
      wrote = true;
      await write(iface.uid, TARGET_HZ, true);
      // Read back after a wait, so a value put back at once is seen.
      await sleep(SETTLE_MS);
      const after = await read();
      if (!after) return report('unreadable');
      if (!after.iface) return report('no_interface');
      rate = after.iface.rate;
      if (rate === TARGET_HZ) {
        setAt = new Date(now()).toISOString();
        return report('set', Object.assign(at(TARGET_HZ), { was: iface.rate, set_at: setAt }));
      }
      if (mine !== generation) return report('waiting', at(rate));
    }
    gaveUpAt = now();
    return report('stuck', at(rate));
    } finally {
      // Also when the read-back failed: the sound may have changed.
      if (wrote) changed();
    }
  }

  /** One at a time. Never rejects. */
  function exclusive(job) {
    const next = (running || Promise.resolve()).then(job).catch((e) => report('unreadable', { detail: String((e && e.message) || e).slice(0, 120) }));
    running = next;
    next.then(() => { if (running === next) running = null; });
    return next;
  }

  const check = () => running || exclusive(checkNow);

  /**
   * A take is starting: nothing here may touch the interface from now on, except a restart
   * putting 48000 back. Never waits. -> true when the speed was changing just now.
   */
  function takeStarting() {
    const switching = restarting || writing > 0 || now() - lastWriteAt < SETTLE_MS;
    generation += 1;
    if (cancelWrite) cancelWrite();
    if (wake) wake();
    return switching;
  }

  /** The speed once the change under way is over, or null when it does not read. */
  async function afterSwitch() {
    while (running) await running;
    await (o.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(SETTLE_MS);
    const found = await read();
    return found && found.iface ? found.iface.rate : null;
  }

  /** To another speed and back, which makes the interface start its USB stream again. */
  function restart() {
    return exclusive(async () => {
      const mine = generation;
      if (busy()) return { ok: false, reason: 'busy_recording' };
      const found = await read();
      if (!found) return { ok: false, reason: 'sound_devices_unreadable' };
      if (!found.iface) return { ok: false, reason: 'no_interface' };
      const { iface } = found;
      const away = AWAY_HZ.find((hz) => hz !== iface.rate && offers(iface, hz));
      if (!away || !offers(iface, TARGET_HZ)) return { ok: false, reason: 'no_other_speed', rate_before: iface.rate };
      if (await recordingElsewhere() || busy() || mine !== generation) return { ok: false, reason: 'busy_recording' };
      let moved = false;
      let rate = null;
      restarting = true;
      try {
        await write(iface.uid, away, true);
        // A take that started meanwhile: straight back, nothing is asked or waited for first.
        if (mine === generation) {
          const there = await read();
          moved = !!(there && there.iface && there.iface.rate === away);
          // A starting take ends this wait at once; the write back is never stopped.
          if (moved && mine === generation) await sleep(AWAY_HOLD_MS);
        }
        // Written back once whatever was read; again only while it does not read back.
        for (let attempt = 0; attempt < TRIES_PER_CHECK && rate !== TARGET_HZ; attempt += 1) {
          await write(iface.uid, TARGET_HZ, false);
          await sleep(SETTLE_MS / 3);
          const back = await read();
          rate = back && back.iface ? back.iface.rate : null;
        }
      } finally {
        restarting = false;
      }
      writes = [];
      gaveUpAt = null;
      changed();
      const out = { ok: moved && rate === TARGET_HZ, rate_before: iface.rate, changed_to: moved ? away : null, rate_after: rate, loopback_rate: found.loopback ? found.loopback.rate : null };
      if (!out.ok) out.reason = rate !== TARGET_HZ ? 'did_not_return_to_48000' : (mine !== generation ? 'a_take_started' : 'speed_did_not_change');
      log(out.ok ? `interface restarted (${iface.rate} -> ${away} -> ${TARGET_HZ} Hz)` : `WARN interface restart: ${out.reason} (now ${rate || '?'} Hz)`);
      return out;
    });
  }

  let bootTimer = null;
  /** Right away and every few seconds while the Mini boots; later the agent's sampling timer calls check(). */
  function start() {
    const until = now() + BOOT_FOR_MS;
    check();
    bootTimer = setInterval(() => {
      if (now() >= until) clearInterval(bootTimer);
      else check();
    }, o.bootEveryMs || BOOT_EVERY_MS);
    if (bootTimer.unref) bootTimer.unref();
  }

  /** What the heartbeat's `iface` block carries, or null while there is nothing to say. */
  function heartbeat() {
    if (!status) return null;
    const out = {};
    if (status.state === 'stuck' || status.state === 'waiting' || status.state === 'unsupported') out.fix = status.state;
    if (setAt) out.set_at = setAt;
    return Object.keys(out).length ? out : null;
  }

  return { check, restart, takeStarting, afterSwitch, peek: read, start, heartbeat, status: () => status };
}

/**
 * A take that started while the interface was changing speed says so in its audio_health,
 * and says when the speed did not read back as 48000 afterwards. mark: { rate_after }.
 */
function markSoundSwitch(health, mark) {
  if (!mark) return health;
  const block = Object.assign({ level: 'ok', codes: [], tracks: [], identical_pairs: [] }, health);
  const codes = ['sound_switching'];
  if (mark.rate_after === null) codes.push('sound_speed_unknown');
  else if (mark.rate_after !== TARGET_HZ) codes.push('sound_not_48000');
  block.codes = [...new Set([...block.codes, ...codes])];
  block.sound_switching = { rate_after: mark.rate_after };
  // A file check still running stays 'unknown', so the app reads the verdict when it is in.
  if (!block.pending && block.level !== 'fail') block.level = 'warn';
  return block;
}

// ---------- the install line: node audio-rate.js --fix --plist <agent plist> ----------

const LINE = {
  ok: () => 'sound speed: ok (48000 Hz already)',
  set: (s) => `sound speed: ok (set to 48000 Hz, it was ${s.was} Hz)`,
  waiting: (s) => `sound speed: wrong (interface ${s.rate} Hz, not changed: the Mini is recording, or OBS did not say)`,
  stuck: (s) => `sound speed: wrong (interface keeps going back to ${s.rate} Hz: something on this Mini sets it)`,
  unsupported: (s) => `sound speed: wrong (interface ${s.rate} Hz and it does not offer 48000 Hz)`,
  agent: (s) => `sound speed: wrong (interface ${s.rate} Hz, the agent has not set it yet: it does when the room is idle and OBS answers)`,
  no_interface: () => 'sound speed: missing (no Audient interface)',
  unreadable: () => 'sound speed: not checked (the sound devices did not read)',
};

const reportLine = (s) => (LINE[s && s.state] || LINE.unreadable)(s);

/** The running agent on this Mac: 'absent' (nothing listens), 'busy' (a take), or 'up'. */
function askAgent(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: AGENT_ASK_MS }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let state = null;
        try { state = JSON.parse(body).state; } catch (_) { /* something else answers: not ours to write */ }
        // A real pause keeps `recording`; a pause with no take is not a take.
        resolve(state && state.recording ? 'busy' : 'up');
      });
    });
    req.on('timeout', () => { req.destroy(); resolve('up'); });
    req.on('error', (e) => resolve(e && e.code === 'ECONNREFUSED' ? 'absent' : 'up'));
  });
}

/**
 * The agent is running and only it knows of a take that is starting, so it does the writing
 * (at its start and then about every minute). This only reads until the speed is right.
 */
async function waitForAgent(guard, port, agent) {
  const waitMs = Number(process.env.ES_SOUND_WAIT_MS) || AGENT_WAIT_MS;
  const until = Date.now() + waitMs;
  let was = null;
  for (;;) {
    const found = await guard.peek();
    if (!found) return { state: 'unreadable' };
    if (!found.iface) return { state: 'no_interface' };
    const { rate } = found.iface;
    if (rate === TARGET_HZ) return was === null ? { state: 'ok' } : { state: 'set', was };
    was = rate;
    if (agent === 'busy') return { state: 'waiting', rate };
    if (Date.now() >= until) return { state: 'agent', rate };
    await new Promise((resolve) => setTimeout(resolve, Math.min(3000, waitMs)));
    agent = await askAgent(port);
  }
}

async function main(argv) {
  const plist = argv[argv.indexOf('--plist') + 1] || '';
  // The settings hold passwords: read into memory only, never printed.
  const env = await new Promise((resolve) => {
    execFile('/usr/bin/plutil', ['-extract', 'EnvironmentVariables', 'json', '-o', '-', plist], { timeout: 10000 },
      (err, stdout) => { try { resolve(err ? null : JSON.parse(stdout)); } catch (_) { resolve(null); } });
  });
  if (!env) return 'sound speed: not checked (no settings)';
  if (env.AUDIO_RATE_FIX === '0') return 'sound speed: not checked (turned off on this Mini)';
  const { ObsClient } = require('./obs-control');
  const client = new ObsClient({ url: env.OBS_WS_URL || 'ws://127.0.0.1:4455', password: env.OBS_WS_PASSWORD || '' });
  const guard = createRateGuard({
    log: () => {},
    obsRecording: () => obsHoldsTake({
      connect: async () => { await client.ensureConnected(); return client; },
      status: async () => (await client.request('GetRecordStatus')).responseData,
      proof: () => env.MASTER_RECORD !== '0',
    }),
  });
  const port = parseInt(env.PORT || '8787', 10);
  try {
    const agent = await askAgent(port);
    return reportLine(agent === 'absent' ? await guard.check() : await waitForAgent(guard, port, agent));
  } finally { client.close(); }
}

if (require.main === module) {
  if (!process.argv.includes('--fix')) process.exit(2);
  main(process.argv.slice(2)).then(
    (line) => process.stdout.write(`${line}\n`, () => process.exit(0)),
    () => process.exit(1),
  );
}

module.exports = { createRateGuard, markSoundSwitch, obsHoldsTake, pickDevices, reportLine, SCRIPT, TARGET_HZ, WRITES_PER_HOUR };
