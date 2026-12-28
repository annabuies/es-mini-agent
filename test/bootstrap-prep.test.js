'use strict';

// bootstrap.sh's prep for a brand-new Mini and its --check list, in the same sandbox as
// bootstrap.test.js. Every command that could change a Mac is a stub (brew, Homebrew's
// installer, sudo, pmset, curl, nc, route, networksetup, sw_vers) and HOME is a temp folder.
//
// What these tests cannot prove: a real first run on a clean Mac. Not covered: whether
// Homebrew's real installer accepts the one `sudo -v` ticket, the real brew and cask output,
// the password prompt in a real Terminal, what real route/networksetup print on a Mini, and
// the real OBS WebSocket. That proof is the runbook step "first new Mini" (Robbie on the phone).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { TEMPLATE, SKIP, CODE, sandbox, noSecrets } = require('./helpers/boot-sandbox');

const BREW_URL = 'https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh';
const installs = (sb) => sb.calls().filter((l) => /^(brew |homebrew-installer|pmset )/.test(l));
const sudoCalls = (sb) => sb.calls().filter((l) => l.startsWith('sudo '));
const brewArgs = (sb) => sb.calls().filter((l) => l.startsWith('brew ')).map((l) => l.replace(/ umask=.*$/, ''));
const curlLog = (sb) => (sb.has('curl-argv') ? sb.read('curl-argv') : '');
const line = (out, state, what) => assert.match(out, new RegExp(`^  ${state} +${what}`, 'm'), `${state}: ${what}\n${out}`);
const tree = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort();

test('a fresh Mini: one password, installs what is missing, then stops at OBS\'s own setup', SKIP, (t) => {
  const sb = sandbox(t, { fresh: true });
  const r = sb.run(['--code', CODE]);
  assert.equal(r.code, 4, r.out);
  // asked once (sudo -v), everything else uses that ticket, and it is dropped after
  assert.deepEqual(sudoCalls(sb), ['sudo -v', 'sudo -n pmset -a autorestart 1', 'sudo -k']);
  assert.match(r.out, /I need this Mac's password once: to install Homebrew and to make the Mini start again/);
  assert.ok(curlLog(sb).includes(BREW_URL), 'Homebrew from its own address');
  assert.ok(sb.calls().includes('homebrew-installer NONINTERACTIVE=1 umask=0022'), sb.calls().join('\n'));
  assert.deepEqual(brewArgs(sb), ['brew install node', 'brew install ffmpeg', 'brew install --cask obs']);
  // installs never run under the script's private umask or its C locale
  for (const l of sb.calls().filter((c) => c.startsWith('brew '))) assert.match(l, /umask=0022 lang=en_US\.UTF-8 lc_all=unset$/);
  assert.ok(sb.calls().includes('pmset -a autorestart 1 sudo=1'));
  for (const what of ['macOS 15\\.5', 'network: wired', 'Homebrew', 'Node v22\\.11\\.0', 'ffmpeg', 'OBS app',
    'starts again after a power cut', 'reach GitHub', 'reach api\\.evrybdystudios\\.com']) line(r.out, 'ok', what);
  for (const what of ['OBS plugin Source Record', 'OBS plugin DistroAV', 'NDI runtime', 'OBS WebSocket on port 4455']) line(r.out, 'missing', what);
  assert.match(r.out, /OBS NEEDS ITS OWN SETUP/);
  assert.match(r.out, /1\. Plugins\.[\s\S]*2\. WebSocket\.[\s\S]*3\. Cameras\.[\s\S]*Then run the line again\./);
  assert.match(r.out, /the agent is not installed yet and the setup code was not used/);
  assert.match(r.out, /NEXT: do steps 1 to 3 above, then run the same line again\. When it asks for the setup code, message Anna on Slack\./);
  // the code was never sent, the installer never downloaded or run
  assert.ok(!sb.has('enroll-body'));
  assert.ok(!sb.has('install-argv'));
  assert.ok(!curlLog(sb).includes('/releases/download/'));
  noSecrets(r.out, 'output');
  assert.deepEqual(sb.leftovers(), []);
});

test('a fresh Mini with a bare --code is not asked for the code until OBS is ready', SKIP, (t) => {
  const sb = sandbox(t, { fresh: true });
  const r = sb.run(['--code'], 'must-not-be-read\n');
  assert.equal(r.code, 4, r.out);
  assert.doesNotMatch(r.out, /Setup code from Anna/);
  assert.ok(!sb.has('enroll-body'));
});

test('run twice: nothing is reinstalled; after OBS is set up the same line finishes', SKIP, (t) => {
  const sb = sandbox(t, { fresh: true });
  assert.equal(sb.run(['--code', CODE]).code, 4);
  const first = installs(sb).length;
  const again = sb.run(['--code', CODE]);
  assert.equal(again.code, 4, again.out);
  assert.equal(installs(sb).length, first, 'second run installed something');
  assert.equal(sudoCalls(sb).length, 3, 'second run asked for the password');
  sb.obsSetUp();
  const done = sb.run(['--code', CODE], '\n\n\n');
  assert.equal(done.code, 0, done.out);
  assert.equal(installs(sb).length, first);
  assert.equal(sudoCalls(sb).length, 3);
  assert.equal(sb.read('enroll-body'), `{"code":"${CODE}","accepts":["S3_ENDPOINT"]}`);
  assert.match(done.out, /agent: SUCCESS/);
  assert.match(done.out, /^prep installed: nothing$/m);
});

test('a Mini with everything: no password, no brew call, straight on to the install', SKIP, (t) => {
  const sb = sandbox(t);
  const r = sb.run(['--code', CODE], '\n\n\n');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sudoCalls(sb), []);
  assert.deepEqual(installs(sb), []);
  assert.doesNotMatch(r.out, /^ {2}missing/m);
  assert.doesNotMatch(r.out, /^ {2}warn/m);
  assert.match(r.out, /^prep installed: nothing$/m);
  assert.match(r.out, /agent: SUCCESS/);
});

test('Homebrew present and node too old: node is installed, upgraded when that is not enough', SKIP, (t) => {
  const sb = sandbox(t);
  fs.writeFileSync(path.join(sb.tools, 'node'), '#!/bin/sh\necho v18.20.0\n', { mode: 0o755 });
  sb.set('brew-node-install-noop', '1');
  const r = sb.run(['--code', CODE], '\n\n\n');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(brewArgs(sb), ['brew install node', 'brew upgrade node']);
  assert.deepEqual(sudoCalls(sb), [], 'no password for a brew install');
  assert.ok(!curlLog(sb).includes(BREW_URL));
  assert.match(r.out, /^prep installed: node$/m);
});

test('node stays too old: stop before the code is used', SKIP, (t) => {
  const sb = sandbox(t);
  fs.writeFileSync(path.join(sb.tools, 'node'), '#!/bin/sh\necho v18.20.0\n', { mode: 0o755 });
  sb.set('brew-node-install-noop', '1');
  sb.set('brew-node-upgrade-noop', '1');
  const r = sb.run(['--code', CODE]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Node 22 or newer did not install.*The setup code was not used/);
  assert.match(r.out, /STOPPED: the agent was not installed\. What the prep started on stays: node/);
  assert.ok(!sb.has('enroll-body'));
  assert.ok(!sb.has('install-argv'));
});

test('OBS does not install: stop, the password ticket is dropped, the code is not used', SKIP, (t) => {
  const sb = sandbox(t, { fresh: true });
  sb.set('brew-obs-fails', '1');
  const r = sb.run(['--code', CODE]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /OBS did not install/);
  assert.equal(sudoCalls(sb).at(-1), 'sudo -k');
  assert.ok(!sb.calls().some((l) => l.startsWith('pmset ')));
  assert.ok(!sb.has('enroll-body'));
  assert.deepEqual(sb.leftovers(), []);
});

test('password refused: nothing is installed and nothing is downloaded', SKIP, (t) => {
  const sb = sandbox(t, { fresh: true });
  sb.set('sudo-refused', '1');
  const r = sb.run(['--code', CODE]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /the Mac password was not accepted/);
  assert.match(r.out, /STOPPED: nothing was changed\./);
  assert.deepEqual(sudoCalls(sb), ['sudo -v']);
  assert.deepEqual(installs(sb), []);
  assert.ok(!curlLog(sb).includes(BREW_URL));
  assert.ok(!sb.has('enroll-body'));
  assert.ok(!fs.existsSync(path.join(sb.tools, 'brew')));
  assert.deepEqual(sb.leftovers(), []);
});

test('no network: stops before the password and before anything is installed', SKIP, (t) => {
  const sb = sandbox(t, { fresh: true });
  sb.set('offline', '1');
  const r = sb.run(['--code', CODE]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /cannot reach https:\/\/github\.com/);
  assert.match(r.out, /STOPPED: nothing was changed\./);
  assert.deepEqual(sudoCalls(sb), []);
  assert.deepEqual(installs(sb), []);
  assert.ok(!sb.has('enroll-body'));
});

test('a mistyped code is caught before the prep starts', SKIP, (t) => {
  const sb = sandbox(t, { fresh: true });
  const r = sb.run(['--code', 'K0QP-4M2X']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /does not look like a setup code/);
  assert.deepEqual(sb.calls(), []);
  assert.equal(curlLog(sb), '');
});

test('older macOS and Wi-Fi are warnings only: the install goes on', SKIP, (t) => {
  const sb = sandbox(t);
  sb.set('macos', '13.6.1');
  sb.set('netport', 'Wi-Fi');
  const r = sb.run(['--code', CODE], '\n\n\n');
  assert.equal(r.code, 0, r.out);
  line(r.out, 'warn', 'macOS 13\\.6\\.1');
  line(r.out, 'warn', 'network: on Wi-Fi');
  assert.match(r.out, /agent: SUCCESS/);
});

test('--check prints the same list and changes nothing (no terminal, no password, no install, no files)', SKIP, (t) => {
  const sb = sandbox(t, { fresh: true });
  const before = [tree(sb.home), tree(sb.tools), tree(sb.tmp)];
  const r = sb.run(['--check'], '', { noTty: true });
  assert.equal(r.code, 1, r.out);
  for (const what of ['Homebrew', 'Node 22 or newer', 'ffmpeg', 'OBS app', 'OBS plugin Source Record', 'OBS plugin DistroAV',
    'NDI runtime', 'OBS WebSocket on port 4455', 'starts again after a power cut']) line(r.out, 'missing', what);
  assert.match(r.out, /CHECK: something is missing \(see above\)\. Nothing was changed\./);
  assert.deepEqual(sudoCalls(sb), []);
  assert.deepEqual(installs(sb), []);
  // the only requests are the two reach checks; nothing is downloaded or sent
  assert.deepEqual(curlLog(sb).trim().split('\n').map((l) => l.split(' ').at(-1)), ['https://github.com', 'https://api.evrybdystudios.com']);
  assert.ok(!sb.has('enroll-body'));
  assert.ok(!sb.has('install-argv'));
  assert.deepEqual([tree(sb.home), tree(sb.tools), tree(sb.tmp)], before);
  assert.equal(sb.read('autorestart'), '0');
});

test('--check on a prepared Mini: exit 0, also when the agent is already there', SKIP, (t) => {
  const sb = sandbox(t);
  sb.set('netport', 'Wi-Fi');
  sb.existingMini();
  const r = sb.run(['--check']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /CHECK: nothing is missing\. Nothing was changed\./);
  line(r.out, 'warn', 'network: on Wi-Fi');
  assert.deepEqual(installs(sb), []);
});

test('--check: DistroAV installed but no NDI runtime is missing, not ok (OBS: "NDI Library not loaded")', SKIP, (t) => {
  const sb = sandbox(t);
  fs.rmSync(path.join(sb.ndiDir, 'libndi.dylib'));
  const r = sb.run(['--check']);
  assert.equal(r.code, 1, r.out);
  line(r.out, 'ok', 'OBS plugin DistroAV');
  line(r.out, 'missing', 'NDI runtime \\(DistroAV needs it to see the cameras\\)');
  assert.match(r.out, /CHECK: something is missing/);
  // a Terminal export of DistroAV's override folder is not an ok: OBS opened from the Dock never sees it
  const alt = path.join(sb.root, 'ndi-v6');
  fs.mkdirSync(alt); fs.writeFileSync(path.join(alt, 'libndi.dylib'), '');
  const r2 = sb.run(['--check'], '', { env: { NDI_RUNTIME_DIR_V6: alt } });
  assert.equal(r2.code, 1, r2.out);
  line(r2.out, 'missing', 'NDI runtime');
  // back in /usr/local/lib: ok, and the line says the version is OBS's to judge
  fs.writeFileSync(path.join(sb.ndiDir, 'libndi.dylib'), '');
  const r3 = sb.run(['--check']);
  assert.equal(r3.code, 0, r3.out);
  line(r3.out, 'ok', 'NDI runtime found \\(version not checked: OBS shows no NDI message\\)');
});

test('a new Mini without the NDI runtime stops at OBS\'s own setup with the runtime link, code unused', SKIP, (t) => {
  const sb = sandbox(t);
  fs.rmSync(path.join(sb.ndiDir, 'libndi.dylib'));
  const r = sb.run(['--code', CODE]);
  assert.equal(r.code, 4, r.out);
  line(r.out, 'missing', 'NDI runtime');
  assert.match(r.out, /https:\/\/distroav\.org\/ndi\/redist-macos/);
  assert.ok(!sb.has('enroll-body'));
  assert.ok(!sb.has('install-argv'));
});

test('--check reads only the autorestart key: macOS also lists autorestartatconnect (Florence Mini, 2026-12-16)', SKIP, (t) => {
  // Robbie's Mini: "autorestartatconnect 1" and "autorestart 1". The old prefix match read "1 1" and said missing.
  const on = sandbox(t);
  on.existingMini();
  on.set('autorestartatconnect', '1'); on.set('autorestart', '1');
  const a = on.run(['--check']);
  assert.equal(a.code, 0, a.out);
  line(a.out, 'ok', 'starts again after a power cut');
  // The other key never stands in for autorestart: autorestart 0 stays missing.
  const off = sandbox(t);
  off.existingMini();
  off.set('autorestartatconnect', '1'); off.set('autorestart', '0');
  const b = off.run(['--check']);
  line(b.out, 'missing', 'starts again after a power cut');
  assert.deepEqual(sudoCalls(off), []);
});

test('--check refuses --code and --rollback without using them', SKIP, (t) => {
  for (const args of [['--check', '--code', CODE], ['--code', CODE, '--check'], ['--check', '--rollback']]) {
    const sb = sandbox(t);
    const r = sb.run(args);
    assert.equal(r.code, 1, `${args}: ${r.out}`);
    assert.match(r.out, /--check goes on its own/);
    assert.equal(curlLog(sb), '');
    assert.ok(!sb.has('install-argv'));
    noSecrets(r.out, 'output');
  }
});

test('a Mini that is already set up installs nothing new, whatever it lacks', SKIP, (t) => {
  const sb = sandbox(t, { fresh: true });
  sb.existingMini();
  sb.set('install-mode', 'already');
  const r = sb.run();
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sb.calls(), [], 'no password, no brew, no check list on an update');
  assert.doesNotMatch(r.out, /What this Mac has/);
  assert.match(r.out, /^prep installed: not run \(this Mini is already set up\)$/m);
});

test('--dry-run on a new Mini shows the list and installs nothing', SKIP, (t) => {
  const sb = sandbox(t, { fresh: true });
  sb.set('install-mode', 'dry');
  const r = sb.run(['--dry-run']);
  assert.equal(r.code, 0, r.out);
  line(r.out, 'missing', 'Homebrew');
  assert.deepEqual(sudoCalls(sb), []);
  assert.deepEqual(installs(sb), []);
  assert.ok(!curlLog(sb).includes(BREW_URL));
});

test('install.sh stops after the code was used: the summary says to get a new code', SKIP, (t) => {
  const sb = sandbox(t);
  sb.set('install-mode', 'stopped');
  const r = sb.run(['--code', CODE], '\n\n\n');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /The setup code is used up: ask Anna for a new one first\./);
});

test('the usage text lists --check, and the new test hooks stay behind ES_BOOT_TEST=1', () => {
  const s = fs.readFileSync(TEMPLATE, 'utf8');
  const usage = s.slice(s.indexOf('boot_usage() {'), s.indexOf('\n}\n', s.indexOf('boot_usage() {')));
  assert.match(usage, /curl -fsSL https:\/\/evrybdystudios\.com\/install\/mini \| bash -s -- --check/);
  const lines = s.split('\n');
  const guard = lines.findIndex((l) => l.includes('if [ "${ES_BOOT_TEST:-}" = "1" ]; then'));
  const end = lines.findIndex((l, i) => i > guard && l === '  fi');
  for (const hook of ['ES_BOOT_TOOL_DIR', 'ES_BOOT_OBS_APP', 'ES_BOOT_SYS_PLUGINS']) {
    const uses = lines.map((l, i) => (l.includes(hook) && !l.trim().startsWith('#') ? i : -1)).filter((i) => i >= 0);
    assert.ok(uses.length > 0 && uses.every((i) => i > guard && i < end), `${hook} only inside the guard`);
  }
});
