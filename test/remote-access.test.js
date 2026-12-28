'use strict';

// Remote access (op `remote_access`). Nothing here touches Tailscale, ghcr.io or launchd:
// the binaries, launchctl and the blob server are fakes, HOME is a temp folder.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const test = require('node:test');

const projectDir = path.resolve(__dirname, '..');
const skip = process.platform === 'win32' && 'needs a POSIX shell and tar';
const { VERSION, URL_SECRET, FAKE_TAILSCALE, FAKE_LAUNCHCTL } = require('./helpers/fake-tailscale');

// Loaded inside each test so the parent commit fails test by test, not at load.
const load = () => require('../remote-access');

// daemonScript replaces the fake `tailscaled`; linked makes `tailscale` a symlink.
function makeBottle(root, { daemonScript, linked } = {}) {
  const bin = path.join(root, 'bottle', 'tailscale', VERSION, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  if (linked) {
    fs.writeFileSync(path.join(root, 'elsewhere'), FAKE_TAILSCALE, { mode: 0o755 });
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(bin, 'tailscale'));
  } else {
    fs.writeFileSync(path.join(bin, 'tailscale'), FAKE_TAILSCALE, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(bin, 'tailscaled'), daemonScript || `#!/bin/sh\necho ${VERSION}\n`, { mode: 0o755 });
  const tar = path.join(root, 'bottle.tar.gz');
  execFileSync('tar', ['-czf', tar, '-C', path.join(root, 'bottle'), 'tailscale']);
  return fs.readFileSync(tar);
}

// A stand-in for ghcr.io: anonymous token, then the blob.
async function registry(t, blob, mode, onBlob) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization || null });
    if (req.url.startsWith('/token')) { res.end(JSON.stringify({ token: 'anon-token' })); return; }
    if (onBlob) onBlob();
    if (mode === 'hang') { res.writeHead(200); res.write(blob.subarray(0, 10)); return; }
    if (mode === 'partial') {
      res.writeHead(200, { 'content-length': blob.length });
      res.write(blob.subarray(0, 200), () => res.destroy());
      return;
    }
    res.end(blob);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

async function world(t, { mode, ts, options, bottle, onBlob } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'es-ra-'));
  const worldFile = path.join(root, 'world.json');
  fs.writeFileSync(worldFile, JSON.stringify({ daemon: false, loaded: false, state: 'NeedsLogin', shields: false, login: null, calls: [], launchctl: [], ...ts }));
  process.env.FAKE_TS_WORLD = worldFile;
  const launchctl = path.join(root, 'launchctl');
  fs.writeFileSync(launchctl, FAKE_LAUNCHCTL, { mode: 0o755 });
  const blob = makeBottle(root, bottle);
  const lines = [];
  const busy = { reason: null };
  const reg = await registry(t, blob, mode, onBlob && (() => onBlob(busy)));
  const home = path.join(root, 'home');
  const make = (extra) => load().createRemoteAccess({
    homeDir: home, launchctl, registryUrl: reg.url, platform: 'darwin-arm64', darwinMajor: 24,
    sha256: crypto.createHash('sha256').update(blob).digest('hex'), buildingId: 'room-1',
    busyReason: () => busy.reason, log: (line) => lines.push(line), ports: [1],
    signInWaitMs: 4000, daemonWaitMs: 3000, ...options, ...extra,
  });
  const ra = make();
  t.after(() => { ra.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const dir = path.join(home, 'Library', 'Application Support', 'es-remote-access');
  return {
    ra, make, root, home, dir, reg, lines, busy, blob,
    plist: path.join(home, 'Library', 'LaunchAgents', 'com.es.remote-access.plist'),
    get: () => JSON.parse(fs.readFileSync(worldFile, 'utf8')),
    set: (patch) => fs.writeFileSync(worldFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(worldFile, 'utf8')), ...patch })),
  };
}

const SETUP = { action: 'setup', expect_login: 'Owner@Example.com' };
const T = { skip, timeout: 30000 };

test('setup installs the two pinned binaries, loads the LaunchAgent, comes up shields up and returns the sign-in URL', T, async (t) => {
  const w = await world(t);
  const out = await w.ra.handle(SETUP);
  assert.deepEqual(out, { action: 'setup', ok: true, state: 'sign_in_needed', connected: false, sign_in_url: URL_SECRET });
  assert.deepEqual(fs.readdirSync(path.join(w.dir, 'bin')).sort(), ['tailscale', 'tailscaled']);
  assert.equal(fs.existsSync(path.join(w.dir, 'download')), false, 'the tarball is not kept');
  assert.equal(fs.statSync(path.join(w.dir, 'state')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(w.dir, 'config.json')).mode & 0o777, 0o600);
  const plist = fs.readFileSync(w.plist, 'utf8');
  for (const bit of ['com.es.remote-access', '--tun=userspace-networking', '<key>RunAtLoad</key><true/>', '<key>KeepAlive</key><true/>', '<key>StandardErrorPath</key><string>/dev/null</string>']) assert.ok(plist.includes(bit), bit);
  const up = w.get().calls.find((c) => c.startsWith('up '));
  for (const flag of ['--shields-up=true', '--hostname=room-1', '--accept-dns=false', '--accept-routes=false', '--ssh=false', '--advertise-routes= ', '--advertise-exit-node=false', '--exit-node= ']) assert.ok(up.includes(flag), flag);
  assert.equal(w.get().shields, true, 'nothing can connect before the login is verified');
  assert.equal(w.reg.seen[1].auth, 'Bearer anon-token');
  assert.ok(!w.lines.join('\n').includes('TESTSIGNIN'), 'the URL is never logged');
  assert.equal(w.ra.heartbeatState(), 'sign_in_needed');
});

test('the right login lowers the shields on the next check and only then reads connected', T, async (t) => {
  const w = await world(t);
  await w.ra.handle(SETUP);
  const pending = await w.ra.handle({ action: 'status' });
  assert.equal(pending.connected, false);
  assert.equal(pending.state, 'sign_in_needed');
  assert.equal(pending.sign_in_url, undefined, 'status rows never store the link');
  assert.equal((await w.ra.handle(SETUP)).sign_in_url, URL_SECRET, 'setup again shows it again');
  w.set({ login: 'owner@example.com', state: 'Running' });
  const out = await w.ra.handle({ action: 'status' });
  assert.equal(out.connected, true);
  assert.equal(out.state, 'connected');
  assert.equal(out.shields_up, false);
  assert.equal(out.tailnet_ip, '100.64.0.7');
  assert.equal(out.installed_version, VERSION);
  assert.equal(out.launch_agent, 'loaded');
  assert.equal(out.local_1, 'no_answer');
  assert.equal(out.sign_in_url, undefined);
  assert.equal(w.ra.heartbeatState(), 'connected');
});

test('the watcher alone lifts the shields after sign-in, and a new process resumes it', T, async (t) => {
  const w = await world(t);
  await w.ra.handle(SETUP);
  w.set({ login: 'owner@example.com', state: 'Running' });
  const restarted = w.make({ watchMs: 30 });
  t.after(() => restarted.stop());
  assert.equal(restarted.heartbeatState(), 'unverified', 'nothing is claimed before a check');
  restarted.start();
  const deadline = Date.now() + 5000;
  while (restarted.heartbeatState() !== 'connected' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
  assert.equal(restarted.heartbeatState(), 'connected');
  assert.equal(w.get().shields, false);
});

test('another account is logged out, the daemon stopped and its state deleted', T, async (t) => {
  const w = await world(t);
  await w.ra.handle(SETUP);
  w.set({ login: 'stranger@elsewhere.test', state: 'Running' });
  const out = await w.ra.handle({ action: 'status' });
  assert.equal(out.state, 'wrong_account');
  assert.equal(out.connected, false);
  assert.equal(out.launch_agent, 'not_loaded');
  assert.equal(out.tailnet_ip, 'missing');
  assert.equal(w.get().login, null);
  assert.equal(w.get().shields, true);
  assert.ok(w.get().calls.includes('logout'));
  assert.equal(fs.existsSync(w.plist), false, 'does not come back at login');
  assert.equal(fs.existsSync(path.join(w.dir, 'state')), false);
  assert.equal((await w.ra.handle({ action: 'status' })).state, 'wrong_account', 'remembered');
  assert.equal(w.ra.heartbeatState(), 'wrong_account');
});

test('setup itself answers wrong_account when the sign-in completes as someone else; a right login on another tailnet too', T, async (t) => {
  const w = await world(t, { ts: { instantLogin: 'stranger@elsewhere.test' } });
  assert.deepEqual(await w.ra.handle(SETUP), { action: 'setup', ok: false, reason: 'wrong_account', state: 'wrong_account', connected: false });
  w.set({ instantLogin: 'owner@example.com' });
  const other = await w.ra.handle({ ...SETUP, expect_tailnet: 'mine.example' });
  assert.equal(other.reason, 'wrong_account');
  w.set({ instantLogin: 'owner@example.com' });
  assert.equal((await w.ra.handle(SETUP)).state, 'connected', 'setup again recovers');
});

test('a signed-out node is shielded again before anyone can sign it back in', T, async (t) => {
  const w = await world(t, { ts: { instantLogin: 'owner@example.com' } });
  assert.equal((await w.ra.handle(SETUP)).state, 'connected');
  assert.equal(w.get().shields, false);
  w.set({ login: null, state: 'NeedsLogin' });
  assert.equal((await w.ra.handle({ action: 'status' })).state, 'sign_in_needed');
  assert.equal(w.get().shields, true);
});

test('already installed: no second download and no reload', T, async (t) => {
  const w = await world(t, { ts: { instantLogin: 'owner@example.com' } });
  await w.ra.handle(SETUP);
  const downloads = w.reg.seen.length;
  assert.equal((await w.ra.handle(SETUP)).state, 'connected');
  assert.equal(w.reg.seen.length, downloads);
  assert.deepEqual(w.get().launchctl, ['load']);
  assert.equal(w.get().shields, false, 'a working connection is not interrupted');
});

for (const [name, opts, reason] of [
  ['hash mismatch', { options: { sha256: 'a'.repeat(64) } }, 'hash_mismatch'],
  ['partial download', { mode: 'partial' }, 'download_failed'],
  ['download past the deadline', { mode: 'hang', options: { downloadDeadlineMs: 300 } }, 'download_failed'],
  ['download over the size cap', { options: { maxDownloadBytes: 100 } }, 'download_too_large'],
  ['wrong architecture', { options: { platform: 'darwin-x64' } }, 'unsupported_arch'],
  ['old macOS', { options: { darwinMajor: 23 } }, 'macos_too_old'],
]) {
  test(`${name}: refused as ${reason}, nothing installed or loaded`, T, async (t) => {
    const w = await world(t, opts);
    const out = await w.ra.handle(SETUP);
    assert.equal(out.ok, false);
    assert.equal(out.reason, reason);
    assert.equal(fs.existsSync(path.join(w.dir, 'bin', 'tailscale')), false);
    assert.equal(fs.existsSync(path.join(w.dir, 'download')), false);
    assert.equal(fs.existsSync(w.plist), false);
    assert.deepEqual(w.get().launchctl, []);
    assert.equal(w.ra.heartbeatState(), null);
  });
}

test('busy refuses setup before any request; a take that starts mid-download stops it', T, async (t) => {
  const w = await world(t);
  for (const reason of ['recording', 'paused', 'uploading']) {
    w.busy.reason = reason;
    const out = await w.ra.handle(SETUP);
    assert.deepEqual([out.ok, out.reason, out.detail], [false, 'busy', reason]);
  }
  assert.equal(w.reg.seen.length, 0);
  let calls = 0;
  const late = w.make({ busyReason: () => (++calls > 1 ? 'recording' : null) });
  assert.equal((await late.handle(SETUP)).reason, 'busy');
  assert.equal(fs.existsSync(path.join(w.dir, 'bin', 'tailscale')), false);
});

test('a busy refusal leaves a connected Mini reading connected', T, async (t) => {
  const w = await world(t, { ts: { instantLogin: 'owner@example.com' } });
  await w.ra.handle(SETUP);
  w.busy.reason = 'recording';
  assert.equal((await w.ra.handle(SETUP)).reason, 'busy');
  assert.equal(w.ra.heartbeatState(), 'connected');
  assert.equal((await w.ra.handle({ action: 'status' })).connected, true);
  assert.equal(w.get().shields, false);
});

test('bad payloads are refused', T, async (t) => {
  const w = await world(t);
  assert.equal((await w.ra.handle({})).reason, 'bad_action');
  assert.equal((await w.ra.handle(null)).reason, 'bad_action');
  for (const login of [undefined, '', 'nobody', 'a@b.com --ssh', ['a@b.com']]) {
    assert.equal((await w.ra.handle({ action: 'setup', expect_login: login })).reason, 'bad_expect_login');
  }
  assert.equal((await w.ra.handle({ ...SETUP, expect_tailnet: 'a b' })).reason, 'bad_expect_tailnet');
  assert.equal(w.reg.seen.length, 0);
});

test('status while recording works; a Mini never set up says so with every field', T, async (t) => {
  const w = await world(t);
  w.busy.reason = 'recording';
  const out = await w.ra.handle({ action: 'status' });
  assert.equal(out.ok, true);
  assert.equal(out.state, 'not_set_up');
  for (const field of ['installed_version', 'backend_state', 'tailnet_ip', 'hostname', 'key_expiry', 'shields_up']) assert.equal(out[field], 'missing', field);
  assert.equal(out.launch_agent, 'not_loaded');
  assert.equal(w.ra.heartbeatState(), null);
});

test('one change at a time: a second setup is refused and status reports it running', T, async (t) => {
  const w = await world(t, { mode: 'hang', options: { downloadDeadlineMs: 1500 } });
  const first = w.ra.handle(SETUP);
  assert.equal(w.ra.running(), true);
  assert.equal((await w.ra.handle(SETUP)).reason, 'already_running');
  assert.equal((await w.ra.handle({ action: 'remove' })).reason, 'already_running');
  const during = await w.ra.handle({ action: 'status' });
  assert.deepEqual([during.running, during.state, during.connected], ['setup', 'setting_up', false]);
  await first;
  assert.equal(w.ra.running(), false);
});

test('remove logs out, unloads and deletes only its own files', T, async (t) => {
  const w = await world(t, { ts: { instantLogin: 'owner@example.com' } });
  await w.ra.handle(SETUP);
  fs.writeFileSync(path.join(w.dir, 'someone-elses.txt'), 'keep');
  const out = await w.ra.handle({ action: 'remove' });
  assert.deepEqual(out, { action: 'remove', ok: true, state: 'not_set_up', connected: false, logged_out: true, left_behind: 'other files in the folder' });
  assert.deepEqual(fs.readdirSync(w.dir), ['someone-elses.txt']);
  assert.equal(fs.existsSync(w.plist), false);
  assert.equal(w.get().loaded, false);
  assert.equal(w.ra.heartbeatState(), null);
  assert.equal((await w.ra.handle({ action: 'remove' })).ok, true, 'safe to repeat');
});

test('heartbeat carries remote_access, and it is the first thing dropped at the cap', () => {
  const { heartbeatStateJson } = require('../heartbeat-state');
  const base = { recording: false, cameraReachability: { down: ['cam1'], checked_at: new Date().toISOString() } };
  assert.equal(JSON.parse(heartbeatStateJson({ ...base, remoteAccess: 'sign_in_needed' })).remote_access, 'sign_in_needed');
  assert.equal('remote_access' in JSON.parse(heartbeatStateJson(base)), false);
  const without = heartbeatStateJson(base);
  assert.equal(heartbeatStateJson({ ...base, remoteAccess: 'wrong_account' }, Buffer.byteLength(without)), without);
});

// ---------- safeguards ----------

test('a take that starts while the download is running stops it before the deadline', T, async (t) => {
  const w = await world(t, { mode: 'hang', options: { downloadDeadlineMs: 2000 }, onBlob: (busy) => { busy.reason = 'recording'; } });
  assert.equal((await w.ra.handle(SETUP)).reason, 'busy');
});

test('a take that starts as the download ends stops before anything is unpacked into bin', T, async (t) => {
  const w = await world(t);
  const blobFile = path.join(w.dir, 'download', 'bottle.tar.gz');
  const late = w.make({ busyReason: () => (fs.existsSync(blobFile) && fs.statSync(blobFile).size === w.blob.length ? 'recording' : null) });
  assert.equal((await late.handle(SETUP)).reason, 'busy');
  assert.equal(fs.existsSync(path.join(w.dir, 'bin', 'tailscale')), false);
});

test('a take that starts during the install stops setup before the daemon is loaded', T, async (t) => {
  const w = await world(t);
  const installed = path.join(w.dir, 'bin', 'tailscaled');
  const late = w.make({ busyReason: () => (fs.existsSync(installed) ? 'recording' : null) });
  assert.equal((await late.handle(SETUP)).reason, 'busy');
  assert.equal(fs.existsSync(w.plist), false);
  assert.deepEqual(w.get().launchctl, []);
});

test('a wrong account on an open node is shielded before it is logged out', T, async (t) => {
  const w = await world(t, { ts: { instantLogin: 'owner@example.com' } });
  await w.ra.handle(SETUP);
  assert.equal(w.get().shields, false);
  w.set({ login: 'stranger@elsewhere.test', calls: [] });
  const out = await w.ra.handle({ action: 'status' });
  assert.equal(out.state, 'wrong_account');
  assert.equal('not_done' in out, false);
  assert.deepEqual(w.get().calls, ['set --shields-up=true', 'logout']);
  assert.equal(w.get().shields, true);
});

test('a wrong account that cannot be shielded or unloaded says what was not done', T, async (t) => {
  const w = await world(t, { ts: { instantLogin: 'owner@example.com' } });
  await w.ra.handle(SETUP);
  w.set({ login: 'stranger@elsewhere.test', deafShields: true, stuck: 'all' });
  const out = await w.ra.handle({ action: 'status' });
  assert.deepEqual(out.not_done, ['shields_up', 'unload']);
  assert.deepEqual((await w.ra.handle({ action: 'status' })).not_done, ['shields_up', 'unload'], 'remembered');
  assert.ok(w.lines.some((l) => l.includes('NOT DONE: shields_up,unload')));
});

test('setup answers not_done too', T, async (t) => {
  const w = await world(t, { ts: { instantLogin: 'stranger@elsewhere.test', stuck: 'all' } });
  const out = await w.ra.handle(SETUP);
  assert.equal(out.reason, 'wrong_account');
  assert.deepEqual(out.not_done, ['unload']);
});

test('a failed unload falls back to removing the job by label', T, async (t) => {
  const w = await world(t, { ts: { instantLogin: 'owner@example.com' } });
  await w.ra.handle(SETUP);
  w.set({ stuck: 'unload' });
  assert.equal((await w.ra.handle({ action: 'remove' })).ok, true);
  assert.equal(w.get().loaded, false);
});

test('when nothing unloads, a second remove can still do it after the plist is gone', T, async (t) => {
  const w = await world(t, { ts: { instantLogin: 'owner@example.com' } });
  await w.ra.handle(SETUP);
  w.set({ stuck: 'all' });
  assert.equal((await w.ra.handle({ action: 'remove' })).reason, 'still_loaded');
  assert.equal(fs.existsSync(w.plist), false, 'does not come back at login');
  w.set({ stuck: null });
  assert.equal((await w.ra.handle({ action: 'remove' })).ok, true);
  assert.equal(w.get().loaded, false);
  assert.equal(fs.existsSync(w.dir), false);
});

test('a refused setup on a connected Mini leaves the heartbeat saying connected', T, async (t) => {
  const w = await world(t, { ts: { instantLogin: 'owner@example.com' } });
  await w.ra.handle(SETUP);
  assert.equal((await w.ra.handle({ action: 'setup', expect_login: 'nope' })).reason, 'bad_expect_login');
  assert.equal(w.ra.heartbeatState(), 'connected');
  assert.equal((await w.ra.handle({ ...SETUP, expect_tailnet: 'a b' })).reason, 'bad_expect_tailnet');
  assert.equal(w.ra.heartbeatState(), 'connected');
});

test('the daemon runs with its logging off and its log folder inside ours, which remove deletes', T, async (t) => {
  const w = await world(t);
  await w.ra.handle(SETUP);
  const plist = fs.readFileSync(w.plist, 'utf8');
  const logs = path.join(w.dir, 'logs');
  assert.ok(plist.includes(`<key>EnvironmentVariables</key><dict>\n<key>TS_NO_LOGS_NO_SUPPORT</key><string>true</string>\n<key>TS_LOGS_DIR</key><string>${logs}</string>\n</dict>`), plist);
  assert.equal(fs.statSync(logs).isDirectory(), true, 'tailscaled ignores a folder that does not exist');
  fs.writeFileSync(path.join(logs, 'tailscaled.log.conf'), '{}');
  assert.equal((await w.ra.handle({ action: 'remove' })).left_behind, 'nothing');
});

test('a download that unpacks to a symlink is refused', T, async (t) => {
  const w = await world(t, { bottle: { linked: true } });
  const out = await w.ra.handle(SETUP);
  assert.equal(out.reason, 'extract_failed');
  assert.match(out.detail, /not a regular file/);
  assert.equal(fs.existsSync(path.join(w.dir, 'bin', 'tailscale')), false);
});

test('a binary of another version is refused, and a link it prints is redacted', T, async (t) => {
  const w = await world(t, { bottle: { daemonScript: `#!/bin/sh\necho "9.9.9 ${URL_SECRET}"\n` } });
  const out = await w.ra.handle(SETUP);
  assert.equal(out.reason, 'version_check_failed');
  assert.equal(out.detail.trim(), '9.9.9 <url>');
  assert.equal(fs.existsSync(path.join(w.dir, 'bin', 'tailscaled')), false);
});

test('only a login.tailscale.com link is handed back', T, async (t) => {
  for (const upUrl of ['https://evil.example/a/x', 'https://login.tailscale.com.evil.example/a/x', 'http://login.tailscale.com/a/x', 'https://login.tailscale.com/a/x?next=//evil.example']) {
    const w = await world(t, { ts: { upUrl }, options: { signInWaitMs: 600 } });
    const out = await w.ra.handle(SETUP);
    assert.equal(out.reason, 'no_sign_in_url', upUrl);
    assert.equal('sign_in_url' in out, false);
  }
});

// ---------- uninstall.sh ----------

// HOME is a temp folder; launchctl, defaults and pgrep are stubs, so nothing real is touched.
function uninstall(t, { had }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'es-ra-un-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const calls = path.join(root, 'launchctl.log');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'launchctl'), `#!/bin/sh\necho "$@" >> '${calls}'\n[ "$1" = list ] && exit 113\nexit 0\n`, { mode: 0o755 });
  for (const name of ['defaults', 'pgrep']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const plist = path.join(home, 'Library', 'LaunchAgents', 'com.es.remote-access.plist');
  const dir = path.join(home, 'Library', 'Application Support', 'es-remote-access');
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  if (had) {
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', 'tailscaled.state'), '{}');
    fs.writeFileSync(plist, '<plist/>');
  }
  const out = execFileSync('/bin/bash', [path.join(projectDir, 'uninstall.sh')], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
  return { out, plist, dir, calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '' };
}

test('uninstall.sh unloads remote access and deletes its plist and folder', T, (t) => {
  const r = uninstall(t, { had: true });
  assert.ok(r.calls.includes(`unload ${r.plist}`), r.calls);
  assert.equal(fs.existsSync(r.plist), false);
  assert.equal(fs.existsSync(r.dir), false);
});

test('uninstall.sh does nothing about remote access on a Mini that never had it', T, (t) => {
  const r = uninstall(t, { had: false });
  assert.equal(r.calls.includes('remote-access'), false, r.calls);
  assert.equal(/remote access/i.test(r.out.split('has been uninstalled')[0]), false, r.out);
  assert.match(r.out, /has been uninstalled/);
});

// ---------- wiring in server.js ----------

async function freePort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startAgent(t, commands, extraEnv, seedHome) {
  const results = [];
  const polls = [];
  const queue = [...commands];
  const relay = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST') { results.push(JSON.parse(body)); res.end('{"ok":true}'); return; }
      polls.push(req.url);
      const command = req.url.includes('want_sources') ? null : queue.shift() || null;
      res.end(JSON.stringify({ ok: true, command }));
    });
  });
  await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'es-ra-home-'));
  if (seedHome) seedHome(home);
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: projectDir,
    env: {
      ...process.env, HOME: home, BUILDING_ID: 'bench-1', RECORD_CONTROL_KEY: 'fake-test-key',
      RECORD_POLL_URL: `http://127.0.0.1:${relay.address().port}`, PORT: String(port), OBS_SOURCES: '',
      POLL_IDLE_INTERVAL_MS: '100', POLL_INTERVAL_MS: '100', ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = { text: '' };
  child.stdout.on('data', (c) => { output.text += c; });
  child.stderr.on('data', (c) => { output.text += c; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    relay.closeAllConnections();
    relay.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const until = async (what, check, ms = 6000) => {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`${what}\n${output.text}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  await until('agent did not start', () => output.text.includes('listening on'));
  return { port, results, until, output, queue, polls };
}

test('wiring: the relay delivers the payload to the op and the result is posted back', T, async (t) => {
  const agent = await startAgent(t, [{ id: 'c1', op: 'remote_access', payload: { action: 'setup', expect_login: 'nope' } }]);
  await agent.until('no result posted', () => agent.results.length === 1);
  assert.deepEqual(agent.results[0], { mini_result: true, id: 'c1', ok: false, result: { ok: false, reason: 'bad_expect_login', action: 'setup' } });
});

test('wiring: a slow setup holds up neither the poll loop nor a Start, and blocks update', T, async (t) => {
  const reg = await registry(t, Buffer.alloc(64), 'hang');
  const agent = await startAgent(t, [
    { id: 'slow', op: 'remote_access', payload: { action: 'setup', expect_login: 'owner@example.com' } },
    { id: 'upd', op: 'update' },
    { id: 'st', op: 'remote_access', payload: { action: 'status' } },
    { id: 'go', op: 'start', payload: { session_ref: 's1' } },
  ], { REMOTE_ACCESS_REGISTRY_URL: reg.url, REMOTE_ACCESS_PLATFORM: 'darwin-arm64' });
  // Darwin below 24 (or Linux CI) refuses before the download: then there is nothing slow to check.
  if (!(process.platform === 'darwin' && Number.parseInt(os.release(), 10) >= 24)) return t.skip('needs macOS 15+');
  await agent.until('later commands never answered', () => agent.results.filter((r) => r.id !== 'slow').length === 3);
  const byId = Object.fromEntries(agent.results.map((r) => [r.id, r.result]));
  assert.equal(byId.go.recording, true);
  assert.equal(byId.st.running, 'setup');
  assert.equal(byId.upd.stage, 'busy');
  assert.equal(byId.upd.detail, 'remote_access_running');
  // Still downloading, or it saw the take start and gave up: never anything else.
  assert.ok(byId.slow === undefined || byId.slow.reason === 'busy', JSON.stringify(byId.slow));
});

// A registry that answers 404: if a guard is missing, setup stops at the download and never
// reaches the real launchctl.
async function deadRegistry(t) {
  const server = http.createServer((req, res) => { res.statusCode = 404; res.end(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { REMOTE_ACCESS_REGISTRY_URL: `http://127.0.0.1:${server.address().port}`, REMOTE_ACCESS_PLATFORM: 'darwin-arm64' };
}
const REMOTE_SETUP = { id: 'ra', op: 'remote_access', payload: { action: 'setup', expect_login: 'owner@example.com' } };

test('wiring: a paused take refuses setup', T, async (t) => {
  const agent = await startAgent(t, [{ id: 'p', op: 'pause' }, REMOTE_SETUP], await deadRegistry(t));
  await agent.until('no result', () => agent.results.some((r) => r.id === 'ra'));
  const { result } = agent.results.find((r) => r.id === 'ra');
  assert.deepEqual([result.reason, result.detail], ['busy', 'paused']);
});

test('wiring: a Start still in flight refuses setup', T, async (t) => {
  // An OBS that accepts the connection and never answers, so the Start stays in flight.
  const sockets = new Set();
  const obs = require('node:net').createServer((s) => { sockets.add(s); s.on('error', () => {}); });
  await new Promise((resolve) => obs.listen(0, '127.0.0.1', resolve));
  const recordDir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-ra-rec-'));
  t.after(() => { for (const s of sockets) s.destroy(); obs.close(); fs.rmSync(recordDir, { recursive: true, force: true }); });
  const agent = await startAgent(t, [], {
    ...(await deadRegistry(t)), OBS_WS_URL: `ws://127.0.0.1:${obs.address().port}`, OBS_SOURCES: 'cam1', OBS_RECORD_DIR: recordDir,
  });
  const start = fetch(`http://127.0.0.1:${agent.port}/record/start`, {
    method: 'POST', headers: { Authorization: 'Bearer fake-test-key', 'Content-Type': 'application/json' }, body: '{"session_ref":"s1"}',
  }).catch(() => null);
  await new Promise((resolve) => setTimeout(resolve, 500));
  agent.queue.push(REMOTE_SETUP);
  await agent.until('no result', () => agent.results.some((r) => r.id === 'ra'));
  const { result } = agent.results.find((r) => r.id === 'ra');
  assert.deepEqual([result.reason, result.detail], ['busy', 'recording']);
  void start;
});

// A Mini already set up and signed in, with shields still up.
test('wiring: the heartbeat carries the state and the watcher runs', T, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'es-ra-watch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worldFile = path.join(root, 'world.json');
  fs.writeFileSync(worldFile, JSON.stringify({ daemon: true, loaded: true, state: 'Running', shields: true, login: 'owner@example.com', calls: [], launchctl: [] }));
  const agent = await startAgent(t, [], { FAKE_TS_WORLD: worldFile }, (home) => {
    const dir = path.join(home, 'Library', 'Application Support', 'es-remote-access');
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'bin', 'tailscale'), FAKE_TAILSCALE, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'config.json'), '{"expect_login":"owner@example.com"}');
  });
  const beat = () => agent.polls.find((u) => u.includes('hb=1'));
  await agent.until('no heartbeat', () => !!beat());
  const sent = JSON.parse(Buffer.from(new URL(beat(), 'http://relay').searchParams.get('state'), 'base64url').toString('utf8'));
  assert.equal(sent.remote_access, 'unverified');
  // The first check is 10 s after boot.
  await agent.until('the watcher never lowered the shields', () => JSON.parse(fs.readFileSync(worldFile, 'utf8')).shields === false, 15000);
});

test('wiring: the HTTP route refuses remote_access even with the key', T, async (t) => {
  const agent = await startAgent(t, []);
  const res = await fetch(`http://127.0.0.1:${agent.port}/record/remote_access`, {
    method: 'POST',
    headers: { Authorization: 'Bearer fake-test-key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'status' }),
  });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { ok: false, reason: 'not_found' });
});

test('the watcher picks up a setup made by another process (the starter) and lifts the shields', T, async (t) => {
  const w = await world(t);
  const agent = w.make({ watchMs: 30 });
  t.after(() => agent.stop());
  agent.start(); // nothing set up yet
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(agent.heartbeatState(), null);
  await w.make().handle(SETUP);
  w.set({ login: 'owner@example.com', state: 'Running' });
  const deadline = Date.now() + 5000;
  while (agent.heartbeatState() !== 'connected' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
  assert.equal(agent.heartbeatState(), 'connected');
  assert.equal(w.get().shields, false);
});

test('installerStep: a take that is running refuses setup and nothing is loaded', T, async (t) => {
  const w = await world(t);
  w.busy.reason = 'recording';
  const shown = [];
  const word = await load().installerStep({ remoteAccess: w.ra, login: 'owner@example.com', show: (s) => shown.push(s), hide() {} });
  assert.equal(word, 'busy');
  assert.deepEqual(shown, []);
  assert.deepEqual(w.get().launchctl, []);
});

test('installerStep: "go on" ends the wait at once and takes the link off the screen', T, async (t) => {
  const w = await world(t);
  const seen = [];
  const started = Date.now();
  const word = await load().installerStep({
    remoteAccess: w.ra, login: 'owner@example.com', skip: Promise.resolve(),
    show: (s) => seen.push(s), hide: () => seen.push('hidden'), waitMs: 20000, pollMs: 5000,
  });
  assert.equal(word, 'sign_in_needed');
  assert.ok(seen[0].includes(URL_SECRET));
  assert.equal(seen[1], 'hidden');
  assert.ok(Date.now() - started < 4000);
  assert.ok(!w.lines.join('\n').includes('TESTSIGNIN'));
});

// The starter's step asks the installed agent whether a take or an upload is running.
test('agentBusy reads the real agent: idle, recording, paused, wrong key, no agent', { ...T, timeout: 30000 }, async (t) => {
  const { agentBusy } = load();
  const port = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
  });
  assert.equal(await agentBusy(port, 'fake-test-key'), null, 'nothing listens: no take to protect');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-busy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env };
  for (const key of ['POWER_STRIP_URL', 'POWER_STRIP_USER', 'POWER_STRIP_PASS', 'RECORD_POLL_URL', 'OBS_WS_URL']) delete env[key];
  const child = spawn(process.execPath, ['server.js'], {
    cwd: projectDir, stdio: 'ignore',
    env: {
      ...env, HOME: dir, BUILDING_ID: 'bench-1', RECORD_CONTROL_KEY: 'fake-test-key', PORT: String(port),
      OBS_SOURCES: '', UPLOAD_STATE_DIR: dir, AUTO_STOP_STATE_FILE: path.join(dir, 'auto-stop.json'),
    },
  });
  t.after(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise((r) => child.once('exit', r)); } });
  const deadline = Date.now() + 10000;
  for (;;) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch (_) { /* starting */ }
    assert.ok(Date.now() < deadline, 'agent did not start');
    await new Promise((r) => setTimeout(r, 50));
  }
  const op = async (name) => (await fetch(`http://127.0.0.1:${port}/record/${name}`, {
    method: 'POST', headers: { Authorization: 'Bearer fake-test-key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_ref: 'take-busy-1', client_code: 'member-1' }),
  })).json();

  assert.equal(await agentBusy(port, 'fake-test-key'), null, 'idle');
  assert.equal(await agentBusy(port, 'not-the-key'), 'the agent did not answer');
  assert.equal((await op('start')).ok, true);
  assert.equal(await agentBusy(port, 'fake-test-key'), 'recording');
  assert.equal((await op('pause')).ok, true);
  assert.match(await agentBusy(port, 'fake-test-key'), /^(recording|paused)$/);
});

test('modules.txt ships remote-access.js', () => {
  assert.ok(fs.readFileSync(path.join(projectDir, 'modules.txt'), 'utf8').split('\n').includes('remote-access.js'));
});

// A mistyped or cut-off checksum would only show up on a real Mini, as a failed download.
test('the pinned checksum is a whole SHA-256: 64 lowercase hex characters', () => {
  const { BOTTLE_SHA256 } = load();
  assert.equal(BOTTLE_SHA256.length, 64);
  assert.match(BOTTLE_SHA256, /^[0-9a-f]{64}$/);
});
