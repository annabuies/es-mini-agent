'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRoomState, parseAudioDevices, readLauncherState } = require('../room-state');

const PROFILE = `Audio:\n\n    Devices:\n\n        EVO8:\n\n          Manufacturer: Audient\n          Current SampleRate: 96000\n\n        Room Mix:\n\n          Manufacturer: Rogue Amoeba Software, Inc.\n          Current SampleRate: 48000\n`;

test('audio devices: interface and Loopback rates, or not found', () => {
  assert.deepEqual(parseAudioDevices(PROFILE), { ok: 1, r: 96000, l: 48000 });
  assert.deepEqual(parseAudioDevices('        Speakers:\n          Current SampleRate: 48000\n'), { ok: 0, r: null, l: null });
});

test('obs block: unknown is left out, a missing or garbled state file gives st null', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-room-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'state.json');
  const warnings = [];
  let up = false;
  const room = createRoomState({
    statePath,
    obsVersion: async () => { if (!up) throw new Error('down'); return '33.0.3'; },
    exec: async (cmd) => (cmd === 'sw_vers' ? '26.5.1\n' : PROFILE),
    log: (l) => warnings.push(l),
  });
  assert.equal(room.obs(), null);
  assert.equal(room.iface(), null);
  await room.sampleObs();
  assert.deepEqual(room.obs(), { ws: 0, st: null, aud: null, mac: '26.5.1' });
  fs.writeFileSync(statePath, '{not json');
  assert.equal(readLauncherState(statePath).st, null);
  fs.writeFileSync(statePath, JSON.stringify({ at: '2026-12-25T01:02:03Z', result: 'force_quit_recovered', aud: 'waited' }));
  up = true;
  await room.sampleObs();
  assert.deepEqual(room.obs(), { ws: 1, st: 'force_quit_recovered', aud: 'waited', at: '2026-12-25T01:02:03Z', v: '33.0.3', mac: '26.5.1' });
  await room.sampleIface();
  await room.sampleIface();
  assert.equal(warnings.length, 1);
  assert.equal(room.diag().iface.rate_mismatch, true);
});

test('the Mac facts for diag: each one yes, no or not known', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-mac-facts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const loginItemsPath = path.join(dir, 'login-items.json');
  const { readMacFacts } = require('../room-state');
  const exec = async (cmd) => (cmd === 'defaults' ? 'room\n' : ' autorestart          1\n');
  const before = await readMacFacts({ exec, alive: async (n) => n === 'loopbackd', loginItemsPath, user: 'room' });
  assert.deepEqual(before, { auto_login: true, auto_restart: true, loopback_running: true, obs_in_login_items: null, login_items_checked_at: null });
  fs.writeFileSync(loginItemsPath, '{"obs":true,"at":"2026-12-29T23:10:00Z"}\n');
  const listed = await readMacFacts({ exec: async () => null, alive: async () => false, loginItemsPath, user: 'room' });
  assert.deepEqual(listed, { auto_login: null, auto_restart: null, loopback_running: false, obs_in_login_items: true, login_items_checked_at: '2026-12-29T23:10:00Z' });
});
