'use strict';

// The starter's remote access step and the three Mac settings it reports, in the same
// sandbox as bootstrap.test.js. The step runs the real remote-access.js from a runtime
// folder, against the fake tailscale and launchctl: no download, no real daemon.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const {
  projectDir, SKIP, CODE, SECRETS, sandbox, noSecrets,
} = require('./helpers/boot-sandbox');
const { VERSION, URL_SECRET, FAKE_TAILSCALE, FAKE_LAUNCHCTL } = require('./helpers/fake-tailscale');
const { installerStep } = require('../remote-access');

const LOGIN = 'owner@example.com';
// For a sign-in that is expected to arrive: the step ends the moment it does, and a busy
// Mac can take well over 1.5 s for the fake's four status reads.
const ARRIVES = { REMOTE_ACCESS_WAIT_MS: '30000' };
const LINK_PART = 'TESTSIGNIN';

// A port with nothing on it, so the step's "is a take running?" meets no agent.
function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

// An update on a Mini whose plist names a runtime folder. `node` stands in for Node when
// given (a script); otherwise the real Node runs the real remote-access.js.
async function mini(t, { world = {}, node, stored } = {}) {
  const sb = sandbox(t);
  const runtime = path.join(sb.home, 'es-mini-agent-runtimes', 'now');
  fs.mkdirSync(runtime, { recursive: true });
  fs.copyFileSync(path.join(projectDir, 'remote-access.js'), path.join(runtime, 'remote-access.js'));
  let nodePath = process.execPath;
  if (node) { nodePath = path.join(sb.root, 'fake-node'); fs.writeFileSync(nodePath, node, { mode: 0o755 }); }
  const port = await freePort();
  sb.existingMini('room-1', { PORT: String(port) }, { dir: runtime, node: nodePath });
  sb.set('install-mode', 'already');

  const dir = path.join(sb.home, 'Library', 'Application Support', 'es-remote-access');
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin', 'tailscale'), FAKE_TAILSCALE, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'bin', 'tailscaled'), `#!/bin/sh\necho ${VERSION}\n`, { mode: 0o755 });
  if (stored) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(stored));
  const launchctl = path.join(sb.root, 'fake-launchctl');
  fs.writeFileSync(launchctl, FAKE_LAUNCHCTL, { mode: 0o755 });
  const worldFile = path.join(sb.state, 'ts-world.json');
  fs.writeFileSync(worldFile, JSON.stringify({ daemon: false, loaded: false, state: 'NeedsLogin', shields: false, login: null, calls: [], launchctl: [], ...world }));
  const env = {
    FAKE_TS_WORLD: worldFile, REMOTE_ACCESS_LAUNCHCTL: launchctl, REMOTE_ACCESS_PLATFORM: 'darwin-arm64',
    REMOTE_ACCESS_DARWIN: '24', REMOTE_ACCESS_WAIT_MS: '1500', REMOTE_ACCESS_POLL_MS: '100',
  };
  return {
    sb, dir,
    run: (args = [], extra = {}) => sb.run(args, '', { env: { ...env, ...extra } }),
    world: () => JSON.parse(fs.readFileSync(worldFile, 'utf8')),
    setWorld: (patch) => fs.writeFileSync(worldFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(worldFile, 'utf8')), ...patch })),
    config: () => JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')),
  };
}

// The link is for the Mini's screen: not the report, not anything the run prints, and not
// any file it leaves outside the screen.
function linkOnScreenOnly(sb, out) {
  assert.ok(!out.includes(LINK_PART), out);
  const walk = (folder) => fs.readdirSync(folder, { withFileTypes: true }).flatMap((e) => {
    const file = path.join(folder, e.name);
    return e.isDirectory() ? walk(file) : e.isFile() ? [file] : [];
  });
  for (const file of [...walk(sb.home), ...walk(sb.tmp)]) {
    if (file.endsWith(path.join('bin', 'tailscale'))) continue; // the fake itself names it
    assert.ok(!fs.readFileSync(file, 'utf8').includes(LINK_PART), file);
  }
}

test('the report always states screen sharing, automatic login and FileVault', SKIP, (t) => {
  const good = sandbox(t);
  good.existingMini();
  good.set('install-mode', 'already');
  const r = good.run();
  assert.match(r.out, /^screen sharing: on$/m, r.out);
  assert.match(r.out, /^automatic login: on$/m);
  assert.match(r.out, /^FileVault: off$/m);

  const bad = sandbox(t);
  bad.existingMini();
  bad.set('install-mode', 'stopped');
  for (const f of ['vnc-off', 'autologin-off', 'filevault-on']) bad.set(f, '1');
  const b = bad.run();
  assert.match(b.out, /^screen sharing: off \(turn it on in System Settings > General > Sharing\)$/m, b.out);
  assert.match(b.out, /^automatic login: off \(after a restart somebody has to log in\)$/m);
  assert.match(b.out, /^FileVault: on \(after a restart the Mini waits for the password\)$/m);
  assert.match(b.out, /^remote access: not checked \(the install did not finish\)$/m);

  const other = sandbox(t);
  other.existingMini();
  other.set('install-mode', 'already');
  other.set('autologin', 'somebody-else\n');
  assert.match(other.run().out, /^automatic login: wrong: another user logs in by itself$/m);
});

test('a Mac command that never answers reads not checked, and the run still ends', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini();
  sb.set('install-mode', 'already');
  sb.set('hang-fdesetup', '1');
  sb.set('hang-defaults', '1');
  const started = Date.now();
  const r = sb.run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^FileVault: not checked \(no answer\)$/m);
  assert.match(r.out, /^automatic login: not checked \(no answer\)$/m);
  assert.ok(Date.now() - started < 40000, 'each call is bounded');
  assert.doesNotMatch(r.out, /Alarm clock/);
});

test('--remote-login: the sign-in link goes to the screen only, and the account is stored', SKIP, async (t) => {
  const m = await mini(t);
  const r = m.run(['--remote-login', 'Owner@Example.com']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^remote access: sign-in needed \(run the line again to see the link\)$/m);
  // "Again" is not the line a new Mini was set up with: that one has --code, which now stops.
  assert.match(r.out, /^ {2}curl -fsSL https:\/\/evrybdystudios\.com\/install\/mini \| bash -s -- --remote-login ACCOUNT$/m);
  assert.ok(m.sb.screen().includes(URL_SECRET), 'shown on the screen');
  assert.match(m.sb.screen(), /sign in as owner@example\.com/);
  assert.ok(m.sb.screen().startsWith('\u001b[?1049h') && m.sb.screen().endsWith('\u001b[?1049l'), 'on the alternate screen, taken off again');
  linkOnScreenOnly(m.sb, r.out);
  assert.equal(m.config().expect_login, LOGIN);
  assert.equal(m.world().shields, true, 'nothing can connect before the account is verified');
  assert.match(m.world().calls.find((c) => c.startsWith('up ')), /--shields-up=true .*--hostname=room-1/);
  noSecrets(r.out + m.sb.screen(), 'output and screen');
});

test('the expected account signing in while the step waits reads connected; a later run touches nothing', SKIP, async (t) => {
  const m = await mini(t, { world: { loginAfter: 4, loginAs: LOGIN } });
  const r = m.run(['--remote-login', LOGIN], ARRIVES);
  assert.match(r.out, /^remote access: connected$/m, r.out);
  assert.equal(m.world().shields, false);
  linkOnScreenOnly(m.sb, r.out);
  assert.doesNotMatch(r.out, /NEXT for remote access/);

  const before = m.world().launchctl.length;
  const calls = m.world().calls.length;
  const again = m.run();
  assert.match(again.out, /^remote access: connected$/m, again.out);
  assert.equal(m.world().launchctl.length, before);
  assert.equal(m.world().calls.length, calls, 'no up, set or logout on a connected Mini');
});

test('another account is signed out and reads missing: the guard holds through the starter', SKIP, async (t) => {
  const m = await mini(t, { world: { loginAfter: 4, loginAs: 'stranger@elsewhere.test' } });
  const r = m.run(['--remote-login', LOGIN], ARRIVES);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^remote access: missing \(the account that signed in was not the expected one, so it was signed out\)$/m);
  assert.match(r.out, /bash -s -- --remote-login ACCOUNT$/m);
  assert.equal(m.world().login, null);
  assert.equal(m.world().loaded, false);
  assert.equal(m.config().blocked, 'wrong_account');
});

test('a run without the flags keeps the stored account and tailnet', SKIP, async (t) => {
  const m = await mini(t, { stored: { expect_login: LOGIN, expect_tailnet: 'team.example' } });
  const r = m.run();
  assert.match(r.out, /^remote access: sign-in needed/m, r.out);
  assert.match(m.sb.screen(), /sign in as owner@example\.com/);
  assert.equal(m.config().expect_tailnet, 'team.example');
  // The right account on another tailnet is still refused: signed out, never shields down,
  // then asked again with the same stored account and tailnet.
  m.setWorld({ login: LOGIN, tailnet: 'other.example', state: 'Running' });
  const again = m.run();
  assert.doesNotMatch(again.out, /^remote access: connected/m, again.out);
  assert.match(again.out, /^remote access: sign-in needed/m);
  assert.ok(m.world().calls.includes('logout'));
  assert.ok(!m.world().calls.includes('set --shields-up=false'));
  assert.equal(m.world().login, null);
  assert.equal(m.config().expect_tailnet, 'team.example');
});

test('never set up and no account given: missing, nothing changed, and the line to run', SKIP, async (t) => {
  const m = await mini(t);
  const r = m.run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^remote access: missing \(not set up\)$/m);
  assert.match(r.out, /bash -s -- --remote-login ACCOUNT$/m);
  assert.equal(m.sb.screen(), '');
  assert.deepEqual(m.world().launchctl, []);
  assert.deepEqual(m.world().calls, []);
});

test('a step that hangs, crashes or prints something else reads missing, and nothing it printed is shown', SKIP, async (t) => {
  for (const [label, script] of [
    ['hang', '#!/bin/sh\nexec sleep 60\n'],
    ['crash', `#!/bin/sh\necho "${URL_SECRET}"\necho "${URL_SECRET}" >&2\nexit 1\n`],
  ]) {
    const m = await mini(t, { node: script });
    const r = m.run(['--remote-login', LOGIN], { ES_BOOT_RA_MAX: '2' });
    assert.equal(r.code, 0, `${label}: ${r.out}`);
    assert.match(r.out, /^remote access: missing \(no answer\)$/m, label);
    assert.ok(!r.out.includes(LINK_PART), label);
    assert.match(r.out, /^uploads: /m, 'the report still prints');
  }
});

test('a dry run and a failed install do not touch remote access', SKIP, async (t) => {
  for (const [args, mode, why] of [[['--dry-run'], 'dry', 'dry run'], [[], 'rolledback', 'the install did not finish']]) {
    const m = await mini(t);
    m.sb.set('install-mode', mode);
    const r = m.run([...args, '--remote-login', LOGIN]);
    assert.ok(r.out.includes(`remote access: not checked (${why})`), r.out);
    assert.deepEqual(m.world().calls, []);
    assert.deepEqual(m.world().launchctl, []);
  }
});

test('a wrong --remote-login stops before the code is used', SKIP, (t) => {
  for (const args of [['--remote-login'], ['--remote-login', 'ACCOUNT'], ['--remote-tailnet', 'x']]) {
    const sb = sandbox(t);
    const r = sb.run(['--code', CODE, ...args]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /--remote-login needs the account Anna gives you/);
    assert.match(r.out, /nothing was changed/);
    assert.ok(!sb.has('enroll-body') && !sb.has('install-argv'));
  }
});

test('a new Mini is asked for the account; it goes to the step and never into the agent settings', SKIP, (t) => {
  const sb = sandbox(t);
  // The installer stub leaves this plist, naming a runtime whose "node" records its arguments.
  const runtime = path.join(sb.home, 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, 'remote-access.js'), '');
  const node = path.join(sb.root, 'fake-node');
  fs.writeFileSync(node, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$FAKE_STATE/ra-argv"\necho RA=connected\n', { mode: 0o755 });
  sb.existingMini('fsu-1', {}, { dir: runtime, node });
  sb.set('install-plist', fs.readFileSync(sb.plist, 'utf8'));
  fs.rmSync(sb.plist);
  // Folder, OBS password, camera user (none), strip (none), mics (default), account: wrong then right.
  const r = sb.run(['--code', CODE], `\nobs-pass\n\n\n\nnot-an-account\n${LOGIN}\n`);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Remote access: the account Anna signs in with/);
  assert.match(r.out, /that is not an account name/);
  assert.ok(!sb.read('cfg-content').includes(LOGIN));
  const argv = sb.read('ra-argv').trim().split('\n');
  assert.equal(argv[0], path.join(runtime, 'remote-access.js'));
  assert.equal(argv[1], 'installer');
  assert.equal(argv[argv.indexOf('--login') + 1], LOGIN);
  assert.equal(argv[argv.indexOf('--screen') + 1], `${sb.tty}.screen`);
  assert.match(r.out, /^remote access: connected$/m);
  assert.ok(!r.out.includes(SECRETS.RECORD_CONTROL_KEY));
});

test('a typo in --remote-login or --remote-tailnet does not sign out a connected Mini', SKIP, async (t) => {
  const m = await mini(t, { world: { state: 'NeedsLogin' }, stored: { expect_login: LOGIN } });
  m.setWorld({ login: LOGIN, state: 'Running', daemon: true, loaded: true, shields: false });
  assert.match(m.run().out, /^remote access: connected$/m);
  const calls = m.world().calls.length;
  for (const args of [['--remote-login', 'ownr@example.com'], ['--remote-login', LOGIN, '--remote-tailnet', 'teem.example']]) {
    const r = m.run(args);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^remote access: connected \(not changed: this Mini was not set up with that account and tailnet name\)$/m, r.out);
    assert.doesNotMatch(r.out, /NEXT for remote access/);
    assert.equal(m.world().login, LOGIN);
    assert.equal(m.world().shields, false);
    assert.equal(m.world().calls.length, calls, 'no up, set or logout');
    assert.equal(m.config().expect_login, LOGIN);
    assert.equal(m.config().expect_tailnet, undefined);
  }
});

test('a different account is taken only when nobody can be signed in', async () => {
  const stored = { expect_login: LOGIN };
  for (const [state, want, setups] of [['connected', 'connected_unchanged', 0], ['unverified', 'unchanged', 0],
    ['down', 'unchanged', 0], ['needs_approval', 'unchanged', 0], ['wrong_account', 'wrong_account', 0], ['sign_in_needed', 'sign_in_needed', 1]]) {
    let ran = 0;
    const remoteAccess = {
      stored: () => stored,
      handle: async ({ action }) => {
        if (action === 'setup') { ran += 1; return { ok: true, state: 'sign_in_needed' }; }
        return { state };
      },
    };
    const got = await installerStep({ remoteAccess, login: 'other@example.com', show: () => {}, hide: () => {} });
    assert.equal(got, want, state);
    assert.equal(ran, setups, state);
  }
});
