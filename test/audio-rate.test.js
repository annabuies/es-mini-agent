'use strict';

// Sound speed: the interface goes back to 48000 Hz after a boot, a reappearance and a
// revert, never during a take, and a Start never waits for it. All against a stand-in.

const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRateGuard, pickDevices, reportLine, TARGET_HZ, WRITES_PER_HOUR } = require('../audio-rate');
const { EVO_UID, devices, fakeMac, stubOsascript } = require('./helpers/fake-coreaudio');

function guard(mac, over = {}) {
  const clock = { at: Date.parse('2026-12-29T23:03:00Z') };
  const logs = [];
  const state = { busy: false, obs: false };
  const g = createRateGuard(Object.assign({
    exec: mac.exec,
    sleep: async () => {},
    now: () => clock.at,
    log: (line) => logs.push(line),
    busy: () => state.busy,
    obsRecording: async () => state.obs,
  }, over));
  return { g, clock, logs, state };
}

test('the interface at 96000 is set to 48000, read back, and only the Audient is ever written', async () => {
  const mac = fakeMac({ rate: 96000 });
  const { g, logs } = guard(mac);
  const s = await g.check();
  assert.equal(s.state, 'set');
  assert.equal(s.rate, TARGET_HZ);
  assert.deepEqual(mac.writes, [[EVO_UID, 48000]]);
  assert.match(logs.join('\n'), /set to 48000 Hz \(it was 96000 Hz\)/);
  assert.ok(g.heartbeat().set_at);
  assert.equal(g.heartbeat().fix, undefined);
  assert.equal((await g.check()).state, 'ok');
  assert.equal(mac.writes.length, 1);
  assert.equal(reportLine(s), 'sound speed: ok (set to 48000 Hz, it was 96000 Hz)');
});

test('it is set again after every revert and every time the interface comes back', async () => {
  const mac = fakeMac({ rate: 96000 });
  const { g } = guard(mac);
  assert.equal((await g.check()).state, 'set');
  mac.present = false; // the power cut
  assert.equal((await g.check()).state, 'no_interface');
  mac.present = true;
  mac.rate = 96000; // it came back at the old speed
  assert.equal((await g.check()).state, 'set');
  mac.rate = 96000; // and something changed it while idle
  assert.equal((await g.check()).state, 'set');
  assert.equal(mac.writes.length, 3);
});

test('a speed that will not stay is reported, not fought for ever', async () => {
  const mac = fakeMac({ rate: 96000, revert: 96000 });
  const { g, clock, logs } = guard(mac);
  const s = await g.check();
  assert.equal(s.state, 'stuck');
  assert.equal(mac.writes.length, 3);
  for (let i = 0; i < 20; i += 1) { clock.at += 60000; assert.equal((await g.check()).state, 'stuck'); }
  assert.ok(mac.writes.length <= WRITES_PER_HOUR, `${mac.writes.length} writes in 20 minutes`);
  assert.equal(g.heartbeat().fix, 'stuck');
  assert.equal(logs.filter((l) => /keeps going back/.test(l)).length, 1);
  clock.at += 61 * 60000;
  mac.revert = null;
  assert.equal((await g.check()).state, 'set');
});

test('never during a take, whether this process knows of it or only OBS does', async () => {
  const mac = fakeMac({ rate: 96000 });
  const { g, state } = guard(mac);
  state.busy = true;
  assert.equal((await g.check()).state, 'waiting');
  state.busy = false;
  state.obs = true;
  assert.equal((await g.check()).state, 'waiting');
  assert.deepEqual(mac.writes, []);
  assert.equal(g.heartbeat().fix, 'waiting');
  state.obs = false;
  assert.equal((await g.check()).state, 'set');
  const mute = fakeMac({ rate: 96000 });
  const asked = guard(mute, { obsRecording: async () => { throw new Error('get_record_status_failed'); } });
  assert.equal((await asked.g.check()).state, 'waiting', 'OBS that does not answer is not a no');
  assert.deepEqual(mute.writes, []);
});

test('a Start stops a pending write and is not made to wait', async () => {
  const mac = fakeMac({ rate: 96000, hold: true });
  const { g } = guard(mac);
  const pending = g.check();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  g.takeStarting();
  const s = await pending;
  assert.equal(mac.killed, 1);
  assert.equal(s.state, 'waiting');
  assert.deepEqual(mac.writes, []);
});

test('no interface, no 48000 on offer, and no answer are each said, with nothing written', async () => {
  for (const [over, want] of [
    [{ present: false }, 'no_interface'],
    [{ rate: 96000, rates: [[96000, 96000]] }, 'unsupported'],
  ]) {
    const mac = fakeMac(over);
    assert.equal((await guard(mac).g.check()).state, want);
    assert.deepEqual(mac.writes, []);
  }
  const silent = createRateGuard({ exec: () => ({ promise: Promise.resolve(null), kill() {} }), log: () => {} });
  assert.equal((await silent.check()).state, 'unreadable');
  assert.equal(pickDevices(devices()).iface.uid, EVO_UID);
  assert.equal(pickDevices(devices({ present: false })).iface, null, 'Loopback and the speakers are never the interface');
});

test('the boot checks set it without anyone asking', async () => {
  const mac = fakeMac({ rate: 48000 });
  const { g } = guard(mac, { bootEveryMs: 20, now: Date.now });
  g.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  mac.rate = 96000; // the interface finishes starting late, at the wrong speed
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(mac.rate, 48000);
});

test('restart goes to another speed and back, and is refused during a take', async () => {
  const mac = fakeMac();
  const { g, state } = guard(mac);
  state.busy = true;
  assert.deepEqual(await g.restart(), { ok: false, reason: 'busy_recording' });
  state.busy = false;
  state.obs = true;
  assert.deepEqual(await g.restart(), { ok: false, reason: 'busy_recording' });
  assert.deepEqual(mac.writes, []);
  state.obs = false;
  const r = await g.restart();
  assert.deepEqual(r, { ok: true, rate_before: 48000, changed_to: 44100, rate_after: 48000, loopback_rate: 48000 });
  assert.deepEqual(mac.writes.map((w) => w[1]), [44100, 48000]);
});

test('restart says so when the interface does not move', async () => {
  const mac = fakeMac({ stuckAt: 48000 });
  const r = await guard(mac).g.restart();
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'speed_did_not_change');
});

test('a Start during a restart ends the wait and the speed still goes back', async () => {
  const mac = fakeMac();
  const g = createRateGuard({ exec: mac.exec, log: () => {} }); // real waits
  const running = g.restart();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const from = Date.now();
  g.takeStarting();
  const r = await running;
  assert.ok(Date.now() - from < 1900, 'the 2 s hold ended at once');
  assert.equal(mac.rate, 48000);
  assert.equal(r.rate_after, 48000);
});

// The install line runs the installed module by itself.
const ON_MAC = { skip: process.platform !== 'darwin' && 'needs plutil' };

function cli(t, env, stubOptions) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-rate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = stubOsascript(dir, stubOptions);
  const plist = path.join(dir, 'agent.plist');
  const keys = Object.entries(Object.assign({ OBS_WS_URL: 'ws://127.0.0.1:1', OBS_WS_PASSWORD: 'TEST-obs-pass' }, env))
    .map(([k, v]) => `<key>${k}</key><string>${v}</string>`).join('');
  fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>EnvironmentVariables</key><dict>${keys}</dict></dict></plist>`);
  const run = () => new Promise((resolve) => execFile(process.execPath, [path.join(__dirname, '..', 'audio-rate.js'), '--fix', '--plist', plist],
    { env: { ...process.env, ES_OSASCRIPT: stub.bin } }, (err, stdout) => resolve(stdout.trim())));
  return { run, stub };
}

test('install line: one line, the speed set, no password in it', ON_MAC, async (t) => {
  const { run, stub } = cli(t, {});
  assert.equal(await run(), 'sound speed: ok (set to 48000 Hz, it was 96000 Hz)');
  assert.equal(stub.rate(), 48000);
  assert.equal(await run(), 'sound speed: ok (48000 Hz already)');
});

test('install line: AUDIO_RATE_FIX=0 touches nothing', ON_MAC, async (t) => {
  const { run, stub } = cli(t, { AUDIO_RATE_FIX: '0' });
  assert.equal(await run(), 'sound speed: not checked (turned off on this Mini)');
  assert.deepEqual(stub.writes(), []);
});

test('under the test runner nothing reaches the real sound devices', async () => {
  const before = process.env.ES_OSASCRIPT;
  delete process.env.ES_OSASCRIPT;
  try {
    assert.ok(process.env.NODE_TEST_CONTEXT, 'run with node --test');
    assert.equal((await createRateGuard({ log: () => {} }).check()).state, 'unreadable');
  } finally {
    if (before !== undefined) process.env.ES_OSASCRIPT = before;
  }
});

// Read only: that the script macOS is given parses and lists devices.
test('the macOS script reads the devices of this Mac', { skip: process.platform !== 'darwin' && 'needs osascript' }, () => {
  const { SCRIPT } = require('../audio-rate');
  const out = JSON.parse(execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SCRIPT, 'read'], { encoding: 'utf8', timeout: 30000 }));
  assert.ok(Array.isArray(out.devices));
  for (const d of out.devices) {
    assert.equal(typeof d.uid, 'string');
    assert.ok(d.rate === null || d.rate > 0);
  }
});
