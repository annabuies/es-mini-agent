'use strict';

// The install line's part of the 29 Dec sound fixes: the speed, OBS in Login Items, and
// one report block to send. All against the starter sandbox: no real tool is reached.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { sandbox, noSecrets, SKIP, projectDir } = require('./helpers/boot-sandbox');
const { stubOsascript } = require('./helpers/fake-coreaudio');

const START = '===== ES MINI STARTER REPORT =====';
const END = '===== END OF REPORT =====';

function mini(t, mode = 'reportfile') {
  const sb = sandbox(t);
  const dir = path.join(sb.root, 'runtime');
  fs.mkdirSync(dir);
  for (const f of ['audio-rate.js', 'obs-control.js']) fs.copyFileSync(path.join(projectDir, f), path.join(dir, f));
  // Port 1: nothing listens, so no test ever reaches a real OBS on this Mac.
  // PORT 1 too: no agent answers there.
  sb.existingMini('bench-1', { OBS_WS_URL: 'ws://127.0.0.1:1', OBS_WS_PASSWORD: 'TEST-KEY-obs-pass $1', PORT: '1' }, { dir, node: process.execPath });
  sb.set('install-mode', mode);
  return sb;
}

/** A stand-in for osascript + System Events. body is shell. */
function events(sb, body) {
  const bin = path.join(sb.root, 'fake-events');
  fs.writeFileSync(bin, `#!/bin/sh\ncat > "$FAKE_STATE/applescript"\n${body}\n`, { mode: 0o755 });
  return { ES_BOOT_OSASCRIPT: bin };
}

const block = (out) => out.slice(out.indexOf(`\n${START}\n`) + 1, out.indexOf(`\n${END}\n`));
const count = (out, re) => (out.match(re) || []).length;
const loginState = (sb) => path.join(sb.home, 'Library', 'Application Support', 'es-mini-agent', 'login-items.json');

test('one block to send: one start, one end, the rollback line inside it, straight quotes', SKIP, (t) => {
  const sb = mini(t);
  const r = sb.run(['--no-relay']);
  assert.equal(r.code, 0, r.out);
  assert.equal(count(r.out, /^===== ES MINI STARTER REPORT =====$/gm), 1);
  assert.equal(count(r.out, /^===== END OF REPORT =====$/gm), 1);
  assert.equal(count(r.out, /ES MINI INSTALL REPORT/g), 0, 'no second block');
  assert.equal(count(r.out, /rollback: /g), 1);
  const rep = block(r.out);
  for (const line of [/^rollback: \/bin\/bash \/tmp\/b\/install\.sh --rollback \/tmp\/b$/m, /^agent: SUCCESS$/m,
    /^agent version: 2026\.12\.1 -> 2026\.12\.2$/m, /^backup: \/tmp\/b k$/m, /^sound speed: /m, /^login items: /m]) {
    assert.match(rep, line);
  }
  assert.doesNotMatch(r.out, /[‘’“”]/);
  assert.ok(r.out.trimEnd().endsWith(`Send Anna everything between ${START} and ${END}`), r.out.slice(-200));
  noSecrets(r.out, 'output');
});

test('a run that changed nothing still says the version and that there is nothing to roll back', SKIP, (t) => {
  const r = mini(t, 'alreadyfile').run(['--no-relay']);
  assert.match(block(r.out), /^agent version: 2026\.12\.2 {2}commit: abc$/m);
  assert.match(block(r.out), /^rollback: none from this run$/m);
});

test('H7: the one block keeps the reopen list, boot cleanup and the version a rollback restored', SKIP, (t) => {
  const done = block(mini(t).run(['--no-relay']).out);
  assert.match(done, /^obs boot cleanup: on$/m);
  assert.match(done, /^reopen lists: missing \(needs Full Disk Access\)$/m);
  const r = mini(t, 'rollbackfile').run(['--rollback', '--no-relay']);
  assert.equal(r.code, 0, r.out);
  assert.match(block(r.out), /^agent: ROLLED BACK$/m);
  assert.match(block(r.out), /^agent version: 2026\.12\.1$/m);
  assert.match(block(r.out), /^restored from: \/tmp\/b k$/m);
});

test('the line sets the sound speed with the installed agent', SKIP, (t) => {
  const sb = mini(t);
  const stub = stubOsascript(sb.root, { rate: 96000 });
  const r = sb.run(['--no-relay'], '', { env: { ES_BOOT_SOUND_OSASCRIPT: stub.bin } });
  assert.equal(r.code, 0, r.out);
  assert.match(block(r.out), /^sound speed: ok \(set to 48000 Hz, it was 96000 Hz\)$/m);
  assert.equal(stub.rate(), 48000);
});

test('a dry run and a stopped install leave the sound and Login Items alone', SKIP, (t) => {
  for (const [mode, args] of [['dry', ['--dry-run']], ['stopped', []]]) {
    const sb = mini(t, mode);
    const stub = stubOsascript(sb.root, { rate: 96000 });
    const r = sb.run([...args, '--no-relay'], '', { env: { ES_BOOT_SOUND_OSASCRIPT: stub.bin, ...events(sb, 'echo ES_LOGIN=removed') } });
    assert.match(block(r.out), /^sound speed: not checked$/m, r.out);
    assert.match(block(r.out), /^login items: not checked$/m);
    assert.deepEqual(stub.writes(), []);
    assert.equal(sb.has('applescript'), false);
  }
});

for (const [word, line, listed] of [
  ['none', /^login items: ok \(OBS is not under Open at Login\)$/m, false],
  ['removed', /^login items: ok \(OBS was under Open at Login and was removed\)$/m, false],
  ['still', /^login items: wrong \(OBS is still under Open at Login\. System Settings > General > Login Items: .*press the minus button\)$/m, true],
]) {
  test(`Login Items: ${word}`, SKIP, (t) => {
    const sb = mini(t);
    const r = sb.run(['--no-relay'], '', { env: events(sb, `echo ES_LOGIN=${word}`) });
    assert.equal(r.code, 0, r.out);
    assert.match(block(r.out), line);
    assert.equal(JSON.parse(fs.readFileSync(loginState(sb), 'utf8')).obs, listed);
    assert.match(sb.read('applescript'), /delete login item/);
  });
}

test('Login Items: a permission window nobody answers never hangs the line, and the clicks are named', SKIP, (t) => {
  const sb = mini(t);
  const from = Date.now();
  const r = sb.run(['--no-relay'], '', { env: { ...events(sb, 'exec sleep 60'), ES_BOOT_LOGIN_MAX: '2' } });
  assert.equal(r.code, 0, r.out);
  assert.ok(Date.now() - from < 30000);
  assert.match(block(r.out), /^login items: not checked \(macOS did not allow it\. Look in System Settings > General > Login Items: if OBS is under Open at Login, select it and press the minus button\)$/m);
  assert.equal(fs.existsSync(loginState(sb)), false, 'nothing known, nothing written');
});

test('Login Items: macOS refusing is not ok', SKIP, (t) => {
  const sb = mini(t);
  const r = sb.run(['--no-relay'], '', { env: events(sb, 'echo "execution error: Not authorised (-1743)" >&2; exit 1') });
  assert.match(block(r.out), /^login items: not checked /m);
});
