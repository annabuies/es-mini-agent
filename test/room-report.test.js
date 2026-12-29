'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { roomReport } = require('../room-report');
const { sandbox, noSecrets, SKIP, projectDir } = require('./helpers/boot-sandbox');

const AUDIO = (evo, loop) => `Audio:\n\n    Devices:\n\n        EVO8:\n\n          Manufacturer: Audient\n          Current SampleRate: ${evo}\n\n        Room Mix:\n\n          Manufacturer: Rogue Amoeba Software, Inc.\n          Current SampleRate: ${loop}\n`;

const GOOD_MAC = {
  sw_vers: { code: 0, out: '15.5\n' },
  system_profiler: { code: 0, out: AUDIO(48000, 48000) },
  pmset: { code: 0, out: ' autorestartatconnect 1\n autorestart          1\n' },
  launchctl: { code: 0, out: '' },
};

// OBS as obs-websocket answers: { requestStatus, responseData }.
function fakeObs({ inputs = ['Mic 1', 'Mic 2'], profile = {}, down = false } = {}) {
  const asked = [];
  const answer = (responseData) => ({ requestStatus: { result: true }, responseData });
  return {
    asked,
    request: async (type, data) => {
      asked.push(type);
      if (down) throw new Error(down === true ? 'obs_connect_failed' : down);
      if (type === 'GetVersion') return answer({ obsVersion: '32.1.0' });
      if (type === 'GetInputList') return answer({ inputs: inputs.map((inputName) => ({ inputName })) });
      if (type === 'GetProfileParameter') return answer({ parameterValue: profile[`${data.parameterCategory}/${data.parameterName}`] ?? null, defaultParameterValue: null });
      throw new Error(`not expected: ${type}`);
    },
  };
}

async function report(t, { mac = {}, obs = {}, env = { AUDIO_MICS: 'Mic 1,Mic 2' }, ndi = true, state } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (ndi) fs.writeFileSync(path.join(dir, 'libndi.dylib'), '');
  const statePath = path.join(dir, 'state.json');
  if (state) fs.writeFileSync(statePath, JSON.stringify(state));
  const answers = { ...GOOD_MAC, ...mac };
  const fake = fakeObs(obs);
  const lines = await roomReport({ env, request: fake.request, exec: async (cmd) => answers[cmd], ndiDirs: [dir], statePath });
  const get = (label) => lines.find((l) => l.startsWith(`${label}: `)).slice(label.length + 2);
  return { lines, get, asked: fake.asked };
}

test('a room that is right: ok on everything it could read, and the two it cannot are not checked', async (t) => {
  const r = await report(t, {
    obs: { profile: { 'Output/Mode': 'Advanced', 'AdvOut/RecEncoder': 'com.apple.videotoolbox.videoencoder.ave.avc' } },
    state: { result: 'started', at: '2026-12-28T10:00:00Z', aud: 'ok' },
  });
  assert.equal(r.lines.length, 11);
  for (const l of r.lines) assert.match(l, /^[A-Za-z][A-Za-z -]*: (ok|wrong|missing|not checked)( \(.*\))?$/);
  for (const label of ['OBS', 'OBS last start', 'macOS', 'audio interface', 'sample rates', 'mics in OBS', 'NDI runtime',
    'stream settings', 'power-cut restart', 'boot job']) assert.match(r.get(label), /^ok/, `${label}: ${r.get(label)}`);
  assert.match(r.get('people limit'), /^not checked .*2 mics/);
  assert.ok(!r.asked.includes('GetStreamServiceSettings'), 'the stream key is never asked for');
});

test('what Florence had: rates apart, a mic not in OBS, no NDI, shared encoder, restart off, no boot job', async (t) => {
  const r = await report(t, {
    mac: { system_profiler: { code: 0, out: AUDIO(96000, 48000) }, pmset: { code: 0, out: ' autorestart          0\n' }, launchctl: { code: 113, out: '' }, sw_vers: { code: 0, out: '13.6\n' } },
    obs: { inputs: ['Mic 1'] }, ndi: false,
    state: { result: 'safe_mode', at: '2026-12-28T10:00:00Z' },
  });
  assert.equal(r.get('sample rates'), 'wrong (interface 96000 Hz, Loopback 48000 Hz: set both the same)');
  assert.equal(r.get('mics in OBS'), 'wrong (1 of 2; not in OBS: Mic 2)');
  assert.match(r.get('NDI runtime'), /^missing /);
  assert.match(r.get('stream settings'), /^wrong \(the recording uses the stream encoder/);   // nothing set = Simple, "same as stream"
  assert.match(r.get('power-cut restart'), /^wrong /);
  assert.match(r.get('boot job'), /^missing /);
  assert.match(r.get('macOS'), /^wrong \(13\.6/);
  assert.match(r.get('OBS last start'), /^wrong \(safe_mode/);
});

test('no answer is never ok: OBS shut, commands failing, no interface', async (t) => {
  const down = await report(t, { obs: { down: true }, mac: { sw_vers: null, system_profiler: null, pmset: null, launchctl: null } });
  for (const label of ['OBS', 'OBS last start', 'macOS', 'audio interface', 'sample rates', 'mics in OBS', 'stream settings', 'power-cut restart', 'boot job']) {
    assert.match(down.get(label), /^not checked/, `${label}: ${down.get(label)}`);
  }
  const bare = await report(t, { mac: { system_profiler: { code: 0, out: '        Speakers:\n          Current SampleRate: 48000\n' } } });
  assert.match(bare.get('audio interface'), /^missing /);
  assert.equal(bare.get('sample rates'), 'missing (no audio interface)');
  const noMics = await report(t, { env: {}, obs: { inputs: [] } });
  assert.equal(noMics.get('mics in OBS'), 'wrong (0 of 4; not in OBS: Mic 1, Mic 2, Mic 3, Mic 4)');
});

test('what could not be told apart is not reported as a fault of the room', async (t) => {
  const none = await report(t, { mac: { system_profiler: { code: 0, out: 'Audio:\n\n    Devices:\n\n' } } });
  assert.equal(none.get('audio interface'), 'not checked (the sound devices did not read)');
  const refused = await report(t, { obs: { down: 'obs_socket_closed_during_handshake' } });
  assert.match(refused.get('OBS'), /^not checked \(OBS closed the connection: check that its WebSocket password/);
  const blank = await report(t, { state: { result: null, at: '2026-12-28T10:00:00Z' } });
  assert.equal(blank.get('OBS last start'), 'not checked (the start at 2026-12-28T10:00:00Z recorded no result: look at OBS on this Mini)');
});

// ---------- through the starter ----------

// An installed agent that has the report, with shims for every Mac command it reads.
function installed(t, { report: withReport = true } = {}) {
  const sb = sandbox(t);
  const dir = path.join(sb.root, 'runtime');
  fs.mkdirSync(dir);
  for (const f of withReport ? ['room-report.js', 'obs-control.js', 'audio-check.js', 'mic-watch.js', 'audio-health.js', 'evo-audio.js', 'room-state.js'] : []) {
    fs.copyFileSync(path.join(projectDir, f), path.join(dir, f));
  }
  fs.writeFileSync(path.join(sb.bin, 'system_profiler'), `#!/bin/sh\nprintf '%b' '${AUDIO(96000, 48000).replace(/\n/g, '\\n')}'\n`, { mode: 0o755 });
  // Port 1: nothing listens, so no test ever reaches a real OBS on this Mac.
  sb.existingMini('bench-1', { OBS_WS_URL: 'ws://127.0.0.1:1', OBS_WS_PASSWORD: 'TEST-KEY-obs-pass $1', AUDIO_MICS: 'Mic 1,Mic 2' }, { dir, node: process.execPath });
  return sb;
}

test('the starter report carries the read-back lines of the installed agent, with no password', SKIP, (t) => {
  const sb = installed(t);
  const r = sb.run(['--no-relay'], '', { env: { ROOM_REPORT_NDI_DIRS: path.join(sb.root, 'no-ndi') } });
  assert.equal(r.code, 0, r.out);
  const rep = r.out.slice(r.out.indexOf('===== ES MINI STARTER REPORT ====='));
  assert.match(rep, /^sample rates: wrong \(interface 96000 Hz/m);
  assert.match(rep, /^mics in OBS: not checked \(OBS did not answer/m);
  assert.match(rep, /^NDI runtime: missing /m);
  assert.match(rep, /^people limit: not checked /m);
  noSecrets(r.out, 'output');
});

test('the starter says not checked when the agent has no report, the install stopped, or on a dry run', SKIP, (t) => {
  const old = installed(t, { report: false });
  assert.match(old.run(['--no-relay']).out, /^room read-back: not checked \(no installed agent that has it\)$/m);
  const sb = installed(t);
  sb.set('install-mode', 'stopped');
  assert.match(sb.run([]).out, /^room read-back: not checked \(the install did not finish\)$/m);
  sb.set('install-mode', 'dry');
  assert.match(sb.run(['--dry-run']).out, /^room read-back: not checked \(dry run\)$/m);
});
