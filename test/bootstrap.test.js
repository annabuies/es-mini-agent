'use strict';

// bootstrap.sh (the one-line starter) in a sandbox, run exactly the way
// `curl -fsSL …/install/mini | bash -s -- …` runs it: the stamped script is piped into
// /bin/bash (3.2 on macOS) on stdin. PATH shims for curl (serves the release assets and
// the setup-code endpoint, and snapshots `ps` so we can prove nothing secret is on a
// command line) and stty (records echo on/off). /dev/tty is replaced by a file of answers
// through ES_BOOT_TTY, honoured only with ES_BOOT_TEST=1.
//
// install.sh and the relay installer are stubs here: bootstrap only wraps them (they have
// their own suites, install-v2.test.js and install-preview-relay.test.js). The stubs record
// their argv, env and the settings file so the hand-off can be checked.

const assert = require('node:assert/strict');
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  projectDir, TEMPLATE, STAMP, SKIP, V, COMMIT, TAR_SHA, CODE, SECRETS, TYPED, sha, enrollResponse, sandbox, noSecrets,
} = require('./helpers/boot-sandbox');

test('bootstrap.sh and stamp-bootstrap.sh parse under /bin/bash 3.2', () => {
  for (const f of [TEMPLATE, STAMP]) {
    const r = spawnSync('/bin/bash', ['-n', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${f}: ${r.stderr}`);
  }
});

test('everything runs from main(), called on the last line (a cut-off download runs nothing)', () => {
  const s = fs.readFileSync(TEMPLATE, 'utf8').trimEnd().split('\n');
  assert.equal(s[s.length - 1], 'main "$@"');
  // Above main() only assignments, comments and function definitions.
  const head = s.slice(0, s.findIndex((l) => l === 'main() {'));
  for (const l of head) assert.match(l, /^(#.*|\s*|[A-Z_]+=.*|boot_usage\(\) \{|  cat <<'EOF'|EOF|\}|[^#].*)$/);
  assert.ok(!head.some((l) => /^(curl|rm|mkdir|exec|cd) /.test(l)), 'no command runs before main');
  // A half-delivered script: bash must run nothing (no curl call recorded).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'es-boot-cut-'));
  try {
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(path.join(root, 'bin', 'curl'), `#!/bin/sh\ntouch "${root}/curl-called"\n`, { mode: 0o755 });
    const full = fs.readFileSync(TEMPLATE, 'utf8');
    const cut = full.slice(0, Math.floor(full.length * 0.6));
    spawnSync('/bin/bash', ['-s'], { input: cut, env: { PATH: `${root}/bin:/usr/bin:/bin`, HOME: root, ES_BOOT_TEST: '1' } });
    assert.ok(!fs.existsSync(path.join(root, 'curl-called')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('an unstamped script refuses before downloading anything', SKIP, (t) => {
  const sb = sandbox(t, { unstamped: true });
  sb.existingMini();
  const r = sb.run();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /not stamped with a release/);
  assert.match(r.out, /STOPPED: nothing was changed/);
  assert.ok(!sb.has('curl-argv'), 'no download');
  assert.deepEqual(sb.leftovers(), []);
});

test('stamp-bootstrap.sh refuses bad values and replaces exactly the five lines', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'es-stamp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, 'b.sh');
  const bad = spawnSync('/bin/bash', [STAMP, TEMPLATE, out, V, COMMIT, TAR_SHA, 'abc; rm -rf /', 'none'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.ok(!fs.existsSync(out));
  const good = spawnSync('/bin/bash', [STAMP, TEMPLATE, out, V, COMMIT, TAR_SHA, TAR_SHA, 'none'], { encoding: 'utf8' });
  assert.equal(good.status, 0, good.stderr);
  const a = fs.readFileSync(TEMPLATE, 'utf8').split('\n');
  const b = fs.readFileSync(out, 'utf8').split('\n');
  assert.equal(a.length, b.length);
  const changed = a.map((l, i) => (l === b[i] ? null : b[i])).filter(Boolean);
  assert.deepEqual(changed, [
    `ES_BOOT_VERSION="${V}"`, `ES_BOOT_COMMIT="${COMMIT}"`, `ES_BOOT_TAR_SHA256="${TAR_SHA}"`,
    `ES_BOOT_INSTALLER_SHA256="${TAR_SHA}"`, 'ES_BOOT_RELAY_SHA256="none"',
  ]);
});

test('a wrong install.sh hash stops before any code is used or anything is installed', SKIP, (t) => {
  const sb = sandbox(t, { installerSha: 'f'.repeat(64) });
  const r = sb.run(['--code', CODE]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /install\.sh SHA-256 MISMATCH/);
  assert.ok(!sb.has('install-argv'), 'install.sh never ran');
  assert.ok(!sb.has('enroll-body'), 'the code was never sent');
  assert.deepEqual(sb.leftovers(), []);
});

test('new Mini with a code: settings + typed room passwords reach install.sh in a 600 file, then the file is gone', SKIP, (t) => {
  const sb = sandbox(t);
  // code prompted (bare --code), then OBS folder, OBS password, PTZ user, PTZ password,
  // strip address typed as numbers only (The Florence, 2026-12-17) + user + password, mics
  const answers = `${CODE.toLowerCase().replace('-', ' ')}\n\n${TYPED.obs}\n${TYPED.ptzUser}\n${TYPED.ptzPass}\n192.168.1.40\nadmin\n${TYPED.stripPass}\n Mic 1 , Mic 2\n`;
  const r = sb.run(['--code'], answers);
  assert.equal(r.code, 0, r.out);
  // the code went to the endpoint in the body, normalised, never on a command line
  assert.equal(sb.read('enroll-body'), `{"code":"${CODE}","accepts":["S3_ENDPOINT"]}`);
  assert.ok(!sb.read('curl-argv').includes(CODE));
  // install.sh got the pinned release and --obs-launcher (fresh Mini), nothing else
  assert.deepEqual(sb.read('install-argv').trim().split('\n'), ['--obs-launcher']);
  const env = sb.read('install-env');
  assert.match(env, new RegExp(`^V=${V.replace(/\./g, '\\.')}$`, 'm'));
  assert.match(env, new RegExp(`^C=${COMMIT}$`, 'm'));
  assert.match(env, new RegExp(`^T=${TAR_SHA}$`, 'm'));
  assert.equal(sb.read('cfg-mode').trim(), '600');
  const cfg = sb.read('cfg-content');
  assert.ok(cfg.includes(`RECORD_CONTROL_KEY=${SECRETS.RECORD_CONTROL_KEY}\n`), 'special characters kept literally');
  assert.ok(cfg.includes('BUILDING_ID=fsu-1\n'));
  assert.ok(cfg.includes(`OBS_WS_PASSWORD=${TYPED.obs}\n`));
  assert.ok(cfg.includes(`PTZ_HTTP_USER=admin\nPTZ_HTTP_PASS=${TYPED.ptzPass}\n`));
  assert.ok(cfg.includes(`POWER_STRIP_URL=http://192.168.1.40\nPOWER_STRIP_USER=admin\nPOWER_STRIP_PASS=${TYPED.stripPass}\n`), 'http:// added to a bare address');
  // uploads: today's cloud answer has no address, and the starter never builds one
  assert.ok(!cfg.includes('S3_ENDPOINT'));
  assert.match(r.out, /uploads: missing \(the setup code brought no storage address\)/);
  assert.ok(cfg.includes('AUDIO_MICS=Mic 1,Mic 2\n'), 'mics trimmed, in order');
  // install.sh's stdin is not the piped script
  assert.equal(sb.read('install-stdin'), '');
  // the settings file is gone, the whole temp folder too
  const cfgPath = env.match(/^CFG=(.*)$/m)[1];
  assert.ok(cfgPath.startsWith(sb.tmp) && !fs.existsSync(cfgPath));
  assert.deepEqual(sb.leftovers(), []);
  // nothing secret on stdout/stderr or on any command line while curl and install.sh ran
  noSecrets(r.out, 'output');
  noSecrets(sb.allPs(), 'ps snapshot');
  assert.match(r.out, /room values typed \(names only\): OBS_WS_PASSWORD PTZ_HTTP_USER PTZ_HTTP_PASS POWER_STRIP_URL POWER_STRIP_USER POWER_STRIP_PASS AUDIO_MICS/);
  assert.match(r.out, /setup code: used for building fsu-1/);
  assert.match(r.out, /agent: SUCCESS/);
  assert.match(r.out, /preview relay: skipped \(no certificate yet\)/);
});

test('hidden input: echo is off for every password and back on after; plain answers are not hidden', SKIP, (t) => {
  const sb = sandbox(t);
  const r = sb.run(['--code', CODE], `\n${TYPED.obs}\nadmin\n${TYPED.ptzPass}\n\n`);
  assert.equal(r.code, 0, r.out);
  // OBS password, PTZ password: two hidden reads, each restored
  assert.deepEqual(sb.read('stty.log').trim().split('\n'), ['stty -echo', 'stty echo', 'stty -echo', 'stty echo']);
  noSecrets(r.out, 'output');
});

test('empty answers leave optional keys out; the power strip is skipped by default', SKIP, (t) => {
  const sb = sandbox(t);
  const r = sb.run(['--code', CODE], '\n\n\n\n');
  assert.equal(r.code, 0, r.out);
  const keys = sb.read('cfg-content').trim().split('\n').map((l) => l.split('=')[0]);
  assert.deepEqual(keys.sort(), ['BUILDING_ID', 'OBS_RECORD_DIR', 'OBS_SOURCES', 'RECORD_CONTROL_KEY', 'S3_ACCESS_KEY_ID', 'S3_BUCKET',
    'S3_REGION', 'S3_SECRET_ACCESS_KEY', 'UPLOAD_CONFIRMED_WEBHOOK_URL']);
  assert.match(r.out, /power strip: skipped, so the app cannot switch the lights in this room/);
  assert.match(r.out, /room values typed \(names only\): none/);
  // PTZ password is only asked when a PTZ user was given: only the OBS read was hidden
  assert.deepEqual(sb.read('stty.log').trim().split('\n'), ['stty -echo', 'stty echo']);
});

function writeObsWs(sb, obj) {
  const dir = path.join(sb.home, 'Library', 'Application Support', 'obs-studio', 'plugin_config', 'obs-websocket');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(obj));
}

test('OBS has a WebSocket password: it is read from OBS, never asked, never shown', SKIP, (t) => {
  const sb = sandbox(t);
  writeObsWs(sb, { first_load: false, server_enabled: true, server_port: 4455, alerts_enabled: false,
    auth_required: true, server_password: TYPED.obs });
  // the code is typed (bare --code) so the ps check below proves no command line carries it;
  // then OBS folder, PTZ user (none), strip (skip): no OBS password line
  const r = sb.run(['--code'], `${CODE}\n\n\n\n`);
  assert.equal(r.code, 0, r.out);
  assert.ok(sb.read('cfg-content').includes(`OBS_WS_PASSWORD=${TYPED.obs}\n`));
  assert.doesNotMatch(r.out, /OBS WebSocket password \(OBS > Tools/);
  assert.match(r.out, /OBS WebSocket password: read from OBS on this Mini \(not shown, nothing to type\)/);
  assert.match(r.out, /room values typed \(names only\): none\nread from OBS \(names only\): OBS_WS_PASSWORD/);
  assert.ok(!sb.has('stty.log') || sb.read('stty.log').trim() === '', 'nothing hidden was asked');
  assert.ok(!r.out.includes(TYPED.obs), 'password not on screen');
  noSecrets(r.out, 'output');
  noSecrets(sb.allPs(), 'ps snapshot');
});

test('OBS authentication off, or no password: the starter asks as before', SKIP, (t) => {
  for (const obj of [{ auth_required: false, server_password: TYPED.obs }, { auth_required: true, server_password: '' }]) {
    const sb = sandbox(t);
    writeObsWs(sb, obj);
    const r = sb.run(['--code', CODE], `\n${TYPED.obs}\n\n\n`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /OBS WebSocket password \(OBS > Tools/);
    assert.match(r.out, /room values typed \(names only\): OBS_WS_PASSWORD\n/);
    assert.doesNotMatch(r.out, /read from OBS/);
  }
});

test('plain-word prompts: setup code says Slack, camera login says what it is, lights and mics asked plainly, no bench Form 4', SKIP, (t) => {
  const sb = sandbox(t);
  const r = sb.run(['--code'], `${CODE}\n\n${TYPED.obs}\n\n\n`);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Setup code from Anna \(XXXX-XXXX\)\. Message her on Slack, then paste it here:/);
  assert.match(r.out, /Camera web login: the user name you type to open a camera's settings page in a browser/);
  assert.match(r.out, /Power strip for the room lights: its address \(like 192\.168\.1\.40\)\. No power strip in this room\? Press Return:/);
  assert.match(r.out, /Mics in OBS, in track order, with commas \(like Mic 1,Mic 2\)/);
  assert.doesNotMatch(r.out, /Type yes/);
  assert.doesNotMatch(r.out, /Form 4/);
});

test('power strip typed with https or junk: asked again (3 tries), then skipped; nothing usable reaches install.sh', SKIP, (t) => {
  const sb = sandbox(t);
  // OBS folder, OBS password, PTZ user (none), strip: https, junk, https -> skipped, mics: Return
  const r = sb.run(['--code', CODE], `\n${TYPED.obs}\n\nhttps://192.168.1.40\nnot an address\nhttps://x\n\n`);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(sb.read('cfg-content'), /POWER_STRIP_/);
  assert.equal((r.out.match(/not an address the power strip answers on/g) || []).length, 3);
  assert.match(r.out, /power strip: skipped/);
});

test('boot_strip_url takes only an address the agent reaches as typed (audit P2-3)', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'es-strip-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fns = path.join(root, 'fns.sh');
  // The starter without its last line (main "$@"), so its functions can be called alone.
  fs.writeFileSync(fns, fs.readFileSync(TEMPLATE, 'utf8').trimEnd().split('\n').slice(0, -1).join('\n'));
  const strip = (typed) => spawnSync('/bin/bash', ['-c', '. "$0"; boot_strip_url "$1"', fns, typed], { encoding: 'utf8' });
  const { readPowerConfig } = require('../power');
  // [typed, the address the agent ends up at]
  for (const [typed, origin] of [
    ['192.168.1.40', 'http://192.168.1.40'], ['http://10.0.0.5:8080/', 'http://10.0.0.5:8080'],
    ['192.168.001.007', 'http://192.168.1.7'], ['255.255.255.255:65535', 'http://255.255.255.255:65535'],
    ['strip.local', 'http://strip.local'], ['dli-2.lan:81', 'http://dli-2.lan:81'],
  ]) {
    const r = strip(typed);
    assert.equal(r.status, 0, typed);
    assert.equal(readPowerConfig({ POWER_STRIP_URL: r.stdout }).baseUrl, origin, typed);
  }
  for (const typed of [
    '192.168.1.40:99999', '192.168.1.40:65536', '192.168.1.40:0', '999.999.1.1', '192.168.1.256', '1.2.3.4.5',
    '192.168.1', // the agent would read it as 192.168.0.1
    '192.168.001.040', '192.168.1.010', // and these as .32 and .8
    '192.168.1.4O', '0xC0.168.1.1',
  ]) {
    const r = strip(typed);
    assert.equal(r.status, 1, `${typed} -> ${r.stdout}`);
    assert.equal(r.stdout, '', typed);
  }
});

test('mics typed wrong: asked again; a good answer after that is kept', SKIP, (t) => {
  const sb = sandbox(t);
  const r = sb.run(['--code', CODE], `\n${TYPED.obs}\n\n\nMic 1;Mic 2\nMic 1,Mic 2\n`);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /use 1 to 4 OBS mic names with commas only/);
  assert.ok(sb.read('cfg-content').includes('AUDIO_MICS=Mic 1,Mic 2\n'));
});

test('report room check (update): uploads from the region, bare strip address read as http, mics listed', SKIP, (t) => {
  const sb = sandbox(t);
  // The Florence on 2026-12-17: bucket + region but no endpoint, strip typed as a bare IP
  sb.existingMini('florence-1', { S3_BUCKET: 'es-recordings', S3_REGION: 'us-east-1', POWER_STRIP_URL: '192.168.1.250',
    POWER_STRIP_USER: 'admin', AUDIO_MICS: 'Mic 1,Mic 2' });
  sb.set('install-mode', 'already');
  const r = sb.run([], '');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^uploads: missing: no storage address, recordings stay on this Mini \(tell Anna\)$/m);
  assert.match(r.out, /bash -s -- --storage ~\/Downloads\/es-r2\.env$/m);
  assert.match(r.out, /^lights: power strip http:\/\/192\.168\.1\.250$/m);
  assert.match(r.out, /^mics: Mic 1,Mic 2$/m);
});

test('report room check (update): nothing set says missing, never blank', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini('bench-9', { POWER_STRIP_URL: 'https://192.168.1.250' });
  sb.set('install-mode', 'already');
  const r = sb.run([], '');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^uploads: missing: no upload bucket, recordings stay on this Mini \(tell Anna\)$/m);
  assert.match(r.out, /^lights: not usable: the power strip address is not an http address \(tell Anna\)$/m);
  assert.match(r.out, /^mics: Mic 1 to Mic 4 \(the default four\)$/m);
});

test('report room check: a failed or stopped install says not checked, never on (audit P2-1)', SKIP, (t) => {
  for (const [mode, agent] of [['rolledback', 'FAILED, ROLLED BACK'], ['stopped', 'STOPPED (nothing changed)']]) {
    const sb = sandbox(t);
    sb.existingMini('florence-1', { S3_BUCKET: 'es-recordings', S3_ENDPOINT: 'https://0123abcd.r2.cloudflarestorage.com',
      S3_ACCESS_KEY_ID: SECRETS.S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY: SECRETS.S3_SECRET_ACCESS_KEY,
      POWER_STRIP_URL: '192.168.1.250', POWER_STRIP_USER: 'admin', AUDIO_MICS: 'Mic 1,Mic 2' });
    sb.set('install-mode', mode);
    const r = sb.run([], '');
    assert.ok(r.out.includes(`agent: ${agent}`), r.out);
    for (const line of ['uploads', 'lights', 'mics']) {
      assert.match(r.out, new RegExp(`^${line}: not checked \\(the install did not finish\\)$`, 'm'), `${mode} ${line}`);
    }
    assert.doesNotMatch(r.out, /NEXT for uploads/);
  }
});

test('report room check: uploads says on only with bucket, address and both keys (audit P2-2)', SKIP, (t) => {
  const base = { S3_BUCKET: 'es-recordings', S3_ENDPOINT: 'https://0123abcd.r2.cloudflarestorage.com' };
  const id = SECRETS.S3_ACCESS_KEY_ID;
  const secret = SECRETS.S3_SECRET_ACCESS_KEY;
  const report = (env) => {
    const sb = sandbox(t);
    sb.existingMini('bench-9', env);
    sb.set('install-mode', 'already');
    const r = sb.run([], '');
    assert.equal(r.code, 0, r.out);
    noSecrets(r.out, 'report');
    return r.out;
  };
  for (const [label, env] of [
    ['no keys', base],
    ['no secret', { ...base, S3_ACCESS_KEY_ID: id }],
    ['no key id', { ...base, S3_SECRET_ACCESS_KEY: secret }],
    ['empty values', { ...base, S3_ACCESS_KEY_ID: '', S3_SECRET_ACCESS_KEY: '' }],
  ]) {
    const out = report(env);
    assert.match(out, /^uploads: missing: no storage keys, recordings stay on this Mini \(tell Anna\)$/m, label);
    assert.match(out, /NEXT for uploads/, label);
  }
  // The agent takes either spelling of each name (server.js), so the report does too.
  for (const env of [
    { ...base, S3_ACCESS_KEY_ID: id, S3_SECRET_ACCESS_KEY: secret },
    { R2_BUCKET: 'b', R2_ENDPOINT: base.S3_ENDPOINT, R2_ACCESS_KEY_ID: id, R2_SECRET_ACCESS_KEY: secret },
  ]) assert.match(report(env), /^uploads: on \(0123abcd\.r2\.cloudflarestorage\.com\)$/m);
});

test('update path (existing plist): no code, no questions, no settings file, no --obs-launcher', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini();
  sb.set('install-mode', 'already');
  const r = sb.run([], 'should-not-be-read\n');
  assert.equal(r.code, 0, r.out);
  assert.ok(!sb.has('enroll-body'));
  assert.ok(!sb.has('stty.log'), 'nothing asked');
  assert.equal(sb.read('install-argv').trim(), '');
  assert.match(sb.read('install-env'), /^CFG=$/m);
  assert.match(r.out, /mode: update/);
  assert.match(r.out, /agent: ALREADY INSTALLED/);
  assert.deepEqual(sb.leftovers(), []);
});

test('update path with the OBS launcher already installed: install.sh is asked to refresh it', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini();
  fs.writeFileSync(path.join(path.dirname(sb.plist), 'com.es.obs-launcher.plist'), '<plist version="1.0"><dict/></plist>\n');
  sb.set('install-mode', 'already');
  const r = sb.run([], '');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sb.read('install-argv').trim().split('\n'), ['--obs-launcher']);
});

test('a code on a Mini that is already set up is refused before it is sent', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini();
  const r = sb.run(['--code', CODE]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /already set up/);
  assert.ok(!sb.has('curl-argv'));
});

test('a new Mini without a code stops and says how to get one', SKIP, (t) => {
  const sb = sandbox(t);
  const r = sb.run([]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /needs a setup code/);
  assert.ok(!sb.has('curl-argv'));
});

test('setup code answers: 404, 429, 503, network error each stop with nothing installed', SKIP, (t) => {
  for (const [status, msg] of [['404', /not valid: wrong, already used, or expired/], ['429', /too many tries/],
    ['503', /code was NOT used/], ['000', /could not reach/], ['500', /HTTP 500\)\. The code may still be valid/]]) {
    const sb = sandbox(t);
    sb.set('enroll-status', status);
    if (status !== '200') fs.writeFileSync(path.join(sb.state, 'enroll-response.json'), '{"error":"x"}');
    const r = sb.run(['--code', CODE]);
    assert.equal(r.code, 1, `${status}: ${r.out}`);
    assert.match(r.out, msg, status);
    assert.ok(!sb.has('install-argv'), `${status}: install.sh never ran`);
    assert.deepEqual(sb.leftovers(), [], status);
  }
});

test('a malformed code is refused without calling the endpoint', SKIP, (t) => {
  const sb = sandbox(t);
  for (const bad of ['K7QP-4M2', 'K0QP-4M2X', 'K7QP-4M2X-1', 'k7qp"4m2x']) {
    const r = sb.run(['--code', bad]);
    assert.equal(r.code, 1, bad);
    assert.match(r.out, /does not look like a setup code/, bad);
  }
  assert.ok(!sb.has('enroll-body'));
});

test('a bad answer from the cloud (bad key name, line break, building mismatch) stops before install', SKIP, (t) => {
  for (const extra of [{ 'bad.key': 'x' }, { OBS_SOURCES: 'a\nEVIL=1' }, { BUILDING_ID: 'other-1' }, { RECORD_CONTROL_KEY: '' },
    { NODE_OPTIONS: '--require /tmp/evil.js' }, { PATH: '/tmp' }]) {
    const sb = sandbox(t);
    fs.writeFileSync(path.join(sb.state, 'enroll-response.json'), enrollResponse(extra));
    const r = sb.run(['--code', CODE], '\n\n\n');
    assert.equal(r.code, 1, `${JSON.stringify(extra)}: ${r.out}`);
    assert.ok(!sb.has('install-argv'), JSON.stringify(extra));
    assert.deepEqual(sb.leftovers(), []);
  }
});

test('install.sh failure modes map to exit codes and the settings file is still removed', SKIP, (t) => {
  for (const [mode, code, re] of [['stopped', 1, /STOPPED: the agent was not installed\..*The setup code is used up/], ['rolledback', 2, /agent: FAILED, ROLLED BACK/],
    ['freshfail', 2, /agent: FAILED \(new Mini, nothing to roll back to\)/]]) {
    const sb = sandbox(t);
    sb.set('install-mode', mode);
    sb.cert();
    const r = sb.run(['--code', CODE], '\n\n\n');
    assert.equal(r.code, code, `${mode}: ${r.out}`);
    assert.match(r.out, re, mode);
    assert.ok(sb.has('cfg-content'), mode);
    const cfgPath = sb.read('install-env').match(/^CFG=(.*)$/m)[1];
    assert.ok(!fs.existsSync(cfgPath), `${mode}: settings file removed`);
    assert.deepEqual(sb.leftovers(), [], mode);
    // a failed agent install never goes on to the relay
    assert.ok(!sb.has('relay-env'), mode);
    noSecrets(r.out, mode);
  }
});

test('--dry-run on a new Mini uses no code and passes --dry-run with placeholders only', SKIP, (t) => {
  const sb = sandbox(t);
  sb.set('install-mode', 'dry');
  const r = sb.run(['--dry-run', '--code', CODE]);
  assert.equal(r.code, 0, r.out);
  assert.ok(!sb.has('enroll-body'), 'no code used');
  assert.deepEqual(sb.read('install-argv').trim().split('\n'), ['--dry-run', '--obs-launcher']);
  assert.equal(sb.read('cfg-content'), 'BUILDING_ID=dry-run\nRECORD_CONTROL_KEY=dry-run-placeholder\n');
  assert.match(r.out, /agent: DRY RUN/);
});

test('a Mini on a newer agent is not taken back: stop before any download, --allow-older for going back on purpose', SKIP, (t) => {
  // The sandbox release is 2026.12.25-1.
  const sb = sandbox(t);
  const dir = path.join(sb.root, 'runtime');
  fs.mkdirSync(dir);
  const runs = (version) => {
    fs.writeFileSync(path.join(dir, 'server.js'), version ? `const AGENT_VERSION = '${version}';\n` : 'no version here\n');
    sb.existingMini('bench-1', {}, { dir, node: process.execPath });
    fs.rmSync(path.join(sb.state, 'install-argv'), { force: true });
    fs.rmSync(path.join(sb.state, 'curl-argv'), { force: true });
  };
  for (const newer of ['2026.12.25-2', '2026.12.25-10', '2026.12.28-1', '2027.01.02-1']) {
    runs(newer);
    for (const args of [['--no-relay'], ['--no-relay', '--dry-run']]) {
      const r = sb.run(args);
      assert.equal(r.code, 1, `${newer}: ${r.out}`);
      assert.match(r.out, new RegExp(`runs agent ${newer}, newer than this release \\(2026\\.12\\.25-1\\)`));
      assert.match(r.out, /STOPPED: nothing was changed/);
      assert.equal(sb.has('install-argv'), false);
      assert.equal(sb.has('curl-argv'), false, 'nothing is downloaded');
    }
    const forced = sb.run(['--no-relay', '--allow-older']);
    assert.equal(forced.code, 0, forced.out);
    assert.match(forced.out, new RegExp(`over the newer ${newer} \\(--allow-older\\)`));
    assert.equal(sb.has('install-argv'), true);
  }
  for (const same of ['2026.12.25-1', '2026.12.16-2', '2026.11.09-1']) {
    runs(same);
    const r = sb.run(['--no-relay']);
    assert.equal(r.code, 0, `${same}: ${r.out}`);
    assert.doesNotMatch(r.out, /newer|not checked \(it could not/);
  }
  runs('');
  const unread = sb.run(['--no-relay']);
  assert.equal(unread.code, 0, unread.out);
  assert.match(unread.out, /installed version: not checked/);
});

test('--list-obs-backups and --restore-obs go to install.sh alone: no code, no questions, no relay', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini();
  sb.cert();
  for (const args of [['--list-obs-backups'], ['--restore-obs'], ['--restore-obs', '/Users/x/es-backups/mini-1']]) {
    const r = sb.run(args);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(sb.read('install-argv').trim().split('\n'), args);
    assert.equal(sb.has('relay-env'), false, 'the relay is not touched');
    assert.equal(sb.has('enroll-body'), false);
  }
  sb.set('install-mode', 'stopped');
  assert.equal(sb.run(['--restore-obs']).code, 1, 'the installer\'s exit code is the starter\'s');
  fs.rmSync(path.join(sb.state, 'install-argv'));
  for (const extra of [['--code', CODE], ['--rollback'], ['--storage', 'x.env'], ['--dry-run'], ['--check'],
    ['--remote-login', 'a@example.com'], ['--list-obs-backups']]) {
    const r = sb.run(['--restore-obs', ...extra]);
    assert.equal(r.code, 1, `${extra}: ${r.out}`);
    assert.equal(sb.has('install-argv'), false, `${extra}: install.sh is not run`);
    noSecrets(r.out, 'output');
  }
});

test('--restore-obs on a Mini with no agent stops before anything is installed or downloaded', SKIP, (t) => {
  const sb = sandbox(t, { fresh: true });
  const r = sb.run(['--restore-obs']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /no saved OBS settings on it/);
  assert.equal(sb.has('install-argv'), false);
  assert.deepEqual(sb.calls(), []);
});

test('--rollback passes through (with a folder) and skips the relay', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini();
  sb.cert();
  sb.set('install-mode', 'rollback');
  const r = sb.run(['--rollback', '/Users/x/es-backups/mini-1']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sb.read('install-argv').trim().split('\n'), ['--rollback', '/Users/x/es-backups/mini-1']);
  assert.match(r.out, /preview relay: skipped \(rollback\)/);
  assert.ok(!sb.has('relay-env'));
});

test('relay: certificate waiting -> relay kit verified, extracted outside the temp folder, run with host + room', SKIP, (t) => {
  const sb = sandbox(t);
  sb.cert('preview-fsu1.evrybdystudios.com');
  const r = sb.run(['--code', CODE], '\n\n\n');
  assert.equal(r.code, 0, r.out);
  const env = sb.read('relay-env');
  assert.match(env, /^HOST=preview-fsu1\.evrybdystudios\.com$/m);
  assert.match(env, /^ROOM=fsu-1$/m);
  const kit = path.join(sb.home, 'es-mini-agent-runtimes', `relay-kit-${V}`);
  assert.match(env, new RegExp(`^SRC=${kit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/relay$`, 'm'));
  assert.ok(fs.existsSync(path.join(kit, 'scripts', 'install-preview-relay.sh')), 'kit kept for the undo line');
  assert.match(r.out, /preview relay: SUCCESS \(preview-fsu1\.evrybdystudios\.com, room fsu-1\)/);
});

test('relay on an update takes the room from the plist BUILDING_ID', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini('bench-1');
  sb.cert('preview-bench1.evrybdystudios.com');
  sb.set('install-mode', 'already');
  const r = sb.run();
  assert.equal(r.code, 0, r.out);
  assert.match(sb.read('relay-env'), /^ROOM=bench-1$/m);
});

test('relay failure is reported (exit 3) and does not roll back the agent', SKIP, (t) => {
  const sb = sandbox(t);
  sb.cert();
  sb.set('relay-fail', '1');
  const r = sb.run(['--code', CODE], '\n\n\n');
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /agent: SUCCESS/);
  assert.match(r.out, /preview relay: FAILED \(the agent is not affected/);
  assert.match(r.out, /AGENT DONE, RELAY FAILED/);
  // install.sh ran once (no rollback call)
  assert.deepEqual(sb.read('install-argv').trim().split('\n'), ['--obs-launcher']);
});

test('relay kit with a wrong hash or an extra file is refused (exit 3), agent untouched', SKIP, (t) => {
  for (const opts of [{ relaySha: 'e'.repeat(64) }, { extraKitEntry: true, relaySha: undefined }]) {
    const sb = sandbox(t, opts);
    sb.existingMini();
    sb.cert();
    sb.set('install-mode', 'already');
    const r = sb.run();
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /SHA-256 mismatch|unexpected entry in the relay kit/);
    assert.ok(!sb.has('relay-env'), 'relay installer never ran');
  }
});

test('relay is skipped with --no-relay, with two certificates, or when the release has no kit', SKIP, (t) => {
  let sb = sandbox(t);
  sb.cert();
  let r = sb.run(['--no-relay', '--code', CODE], '\n\n\n');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /preview relay: skipped \(--no-relay\)/);
  sb = sandbox(t);
  sb.cert('a.evrybdystudios.com'); sb.cert('b.evrybdystudios.com');
  r = sb.run(['--code', CODE], '\n\n\n');
  assert.match(r.out, /more than one certificate/);
  sb = sandbox(t, { relaySha: 'none' });
  sb.cert();
  r = sb.run(['--code', CODE], '\n\n\n');
  assert.match(r.out, /this release has no relay kit/);
  assert.ok(!sb.has('relay-env'));
});

test('no terminal to answer in: stops before downloading', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini();
  const r = sb.run([], '', { noTty: true });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /no terminal to answer in/);
  assert.ok(!sb.has('curl-argv'));
});

test('test hooks are honoured only with ES_BOOT_TEST=1', () => {
  const s = fs.readFileSync(TEMPLATE, 'utf8').split('\n');
  const guard = s.findIndex((l) => l.includes('if [ "${ES_BOOT_TEST:-}" = "1" ]; then'));
  assert.ok(guard > 0);
  const end = s.findIndex((l, i) => i > guard && l === '  fi');
  assert.ok(end > guard, 'the guard closes');
  for (const hook of ['ES_BOOT_TTY', 'ES_BOOT_API', 'ES_BOOT_TOOL_DIR', 'ES_BOOT_OBS_APP', 'ES_BOOT_SYS_PLUGINS', 'ES_BOOT_NDI_DIR']) {
    const uses = s.map((l, i) => (l.includes(hook) && !l.trim().startsWith('#') ? i : -1)).filter((i) => i >= 0);
    assert.ok(uses.length > 0 && uses.every((i) => i > guard && i < end), `${hook} only inside the guard`);
  }
});

test('bootstrap.sh is not in modules.txt (a non-.js entry makes self-update reject the whole update)', () => {
  const mods = fs.readFileSync(path.join(projectDir, 'modules.txt'), 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);
  assert.ok(!mods.includes('bootstrap.sh'));
  assert.ok(mods.every((m) => m.endsWith('.js')), 'every module is a .js file');
});

test('OBS_RECORD_DIR: Return keeps the documented default ~/es-mini-recordings; a typed folder wins', SKIP, (t) => {
  let sb = sandbox(t);
  // OBS dir (Return), OBS password (skip), PTZ user (skip), strip (skip)
  let r = sb.run(['--code', CODE], '\n\n\n\n');
  assert.equal(r.code, 0, r.out);
  assert.ok(sb.read('cfg-content').includes(`OBS_RECORD_DIR=${sb.home}/es-mini-recordings\n`), sb.read('cfg-content'));
  sb = sandbox(t);
  r = sb.run(['--code', CODE], '/Volumes/Rec/obs\n\n\n\n');
  assert.equal(r.code, 0, r.out);
  assert.ok(sb.read('cfg-content').includes('OBS_RECORD_DIR=/Volumes/Rec/obs\n'));
  assert.match(r.out, /room values typed \(names only\): OBS_RECORD_DIR/);
});

test('install.sh exit 0 with output it does not recognise is still DONE (exit 0), never INSTALL FAILED', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini();
  sb.set('install-mode', 'quiet');
  // the stub exits 9 for unknown modes: make a quiet success instead
  const inst = path.join(sb.state, 'served-install.sh');
  fs.writeFileSync(inst, fs.readFileSync(inst, 'utf8').replace('exit 9', 'echo "something new"; exit 0'));
  execFileSync('/bin/bash', [STAMP, TEMPLATE, sb.boot, V, COMMIT, TAR_SHA, sha(inst), 'none']);
  const r = sb.run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /agent: DONE \(exit 0\)/);
  assert.doesNotMatch(r.out, /INSTALL FAILED/);
});

test('after the cloud accepts the code, every stop says it is used up and none says nothing was changed', SKIP, (t) => {
  const cases = [
    ['an unexpected setting', (sb) => fs.writeFileSync(path.join(sb.state, 'enroll-response.json'), enrollResponse({ NODE_OPTIONS: 'x' }))],
    ['no settings', (sb) => fs.writeFileSync(path.join(sb.state, 'enroll-response.json'), '{"building_id":"fsu-1"}')],
    ['Ctrl-C at a room question', (sb) => sb.set('interrupt-at-password', '1')],
    ['install.sh stops', (sb) => sb.set('install-mode', 'stopped')],
  ];
  for (const [name, arrange] of cases) {
    const sb = sandbox(t);
    arrange(sb);
    const r = sb.run(['--code', CODE], '\n\n\n');
    assert.notEqual(r.code, 0, `${name}: ${r.out}`);
    assert.match(r.out, /The setup code is used up: ask Anna for a new one/, `${name}: ${r.out}`);
    // install.sh's own "nothing was changed by this step" is about that step only.
    assert.doesNotMatch(r.out, /STOPPED[^\n]{0,12}: nothing was changed\./, `${name}: ${r.out}`);
    assert.deepEqual(sb.leftovers(), [], name);
  }
});

test('--dry-run with a certificate waiting leaves HOME as it was: no relay kit is written or replaced', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini('bench-1');
  sb.cert('preview-bench1.evrybdystudios.com');
  sb.set('install-mode', 'dry');
  const kit = path.join(sb.home, 'es-mini-agent-runtimes', `relay-kit-${V}`);
  fs.mkdirSync(kit, { recursive: true });
  fs.writeFileSync(path.join(kit, 'installed-earlier'), 'keep');
  const r = sb.run(['--dry-run']);
  assert.equal(r.code, 0, r.out);
  assert.match(sb.read('relay-env'), /^ARGS=--dry-run$/m);
  assert.deepEqual(fs.readdirSync(kit), ['installed-earlier']);
  assert.deepEqual(fs.readdirSync(path.dirname(kit)), [`relay-kit-${V}`]);
  assert.deepEqual(sb.leftovers(), []);
});

// ---------- storage address (28 Dec 2026: Cloudflare R2; Amazon is suspended) ----------
const R2 = 'https://0123abcd.r2.cloudflarestorage.com';
const STORAGE_FILE = [`S3_ENDPOINT=${R2}`, 'S3_BUCKET=es-session-captures', 'S3_ACCESS_KEY_ID=TEST-KEY-r2id',
  'S3_SECRET_ACCESS_KEY=TEST-KEY-r2secret', ''].join('\n');
const storageFile = (sb, text = STORAGE_FILE) => { const f = path.join(sb.root, 'es-r2.env'); fs.writeFileSync(f, text); return f; };

test('the starter asks the cloud for the storage address and takes an R2 one', SKIP, (t) => {
  const sb = sandbox(t);
  sb.set('enroll-response.json', enrollResponse({ S3_ENDPOINT: R2, S3_REGION: 'auto' }));
  const r = sb.run(['--code', CODE]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(sb.read('enroll-body')).accepts, ['S3_ENDPOINT']);
  assert.ok(sb.read('cfg-content').includes(`S3_ENDPOINT=${R2}\n`));
  assert.match(r.out, /uploads: storage address received/);
  assert.ok(!sb.read('cfg-content').includes('amazonaws'));
});

test('a storage address that is not https R2 is left out, and the install goes on', SKIP, (t) => {
  for (const bad of ['https://evil.example.com', 'http://0123abcd.r2.cloudflarestorage.com', `${R2}/bucket`,
    'https://user@0123abcd.r2.cloudflarestorage.com', 'https://0123abcd.r2.cloudflarestorage.com.evil.com',
    'https://s3.us-east-1.amazonaws.com']) {
    const sb = sandbox(t);
    sb.set('enroll-response.json', enrollResponse({ S3_ENDPOINT: bad }));
    const r = sb.run(['--code', CODE]);
    assert.equal(r.code, 0, `${bad}: ${r.out}`);
    assert.ok(!sb.read('cfg-content').includes('S3_ENDPOINT'), bad);
    assert.match(r.out, /not a Cloudflare R2 address, so it was left out/, bad);
  }
  const sb = sandbox(t);
  sb.set('enroll-response.json', enrollResponse({ S3_ENDPOINT: `${R2}\nNODE_OPTIONS=x` }));
  const r = sb.run(['--code', CODE]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /setting S3_ENDPOINT has a line break/);
  assert.ok(!sb.has('install-argv'));
});

test('--storage wins over the cloud on a new Mini, and needs no code on a set-up one', SKIP, (t) => {
  const fresh = sandbox(t);
  const r = fresh.run(['--code', CODE, '--storage', storageFile(fresh)]);
  assert.equal(r.code, 0, r.out);
  const cfg = fresh.read('cfg-content');
  for (const line of [`S3_ENDPOINT=${R2}`, 'S3_BUCKET=es-session-captures', 'S3_REGION=auto', 'AWS_ROLE_ARN=',
    'S3_ACCESS_KEY_ID=TEST-KEY-r2id']) assert.ok(cfg.split('\n').includes(line), line);
  assert.equal(cfg.match(/^S3_BUCKET=/gm).length, 1, 'the cloud bucket is replaced, not kept beside it');
  assert.ok(!cfg.includes('es-recordings') && !r.out.includes('TEST-KEY-r2'));

  const mini = sandbox(t);
  mini.existingMini();
  const u = mini.run(['--storage', storageFile(mini)]);
  assert.equal(u.code, 0, u.out);
  assert.equal(mini.read('cfg-mode').trim(), '600');
  assert.ok(mini.read('cfg-content').includes(`S3_ENDPOINT=${R2}\n`));
  assert.ok(!mini.has('enroll-body'), 'no code, no call');
  assert.deepEqual(mini.leftovers(), []);
});

test('a wrong storage file stops before the code is used', SKIP, (t) => {
  for (const [text, why] of [
    ['S3_BUCKET=b\n', /S3_ENDPOINT is missing/],
    [STORAGE_FILE.replace(R2, 'https://s3.us-east-1.amazonaws.com'), /not a Cloudflare R2 address/],
    [`${STORAGE_FILE}NODE_OPTIONS=x\n`, /not a storage setting/],
  ]) {
    const sb = sandbox(t);
    const r = sb.run(['--code', CODE, '--storage', storageFile(sb, text)]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, why);
    assert.match(r.out, /nothing was changed/);
    assert.ok(!sb.has('enroll-body') && !sb.has('install-argv'));
    assert.ok(!r.out.includes('TEST-KEY-r2'));
  }
});

test('an agent file that cannot be opened reads not checked, never a silent stop', SKIP, (t) => {
  const sb = sandbox(t);
  const dir = path.join(sb.home, 'agent');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'server.js'), "const AGENT_VERSION = '2026.12.01-1';\n");
  sb.existingMini('bench-1', {}, { dir, node: process.execPath });
  // What macOS folder privacy does: the file lists as readable and cannot be opened.
  fs.writeFileSync(path.join(sb.bin, 'sed'), '#!/bin/sh\nfor a in "$@"; do case "$a" in */server.js) echo "sed: Operation not permitted" >&2; exit 1 ;; esac; done\nexec /usr/bin/sed "$@"\n', { mode: 0o755 });
  const r = sb.run(['--no-relay']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /installed version: not checked/);
  assert.ok(sb.has('install-argv'), 'the update goes on');
});

test('the ps snapshots hold this test run\'s own processes and no others', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini();
  sb.set('install-mode', 'already');
  // Started and left behind at once, so it is not one of this run's processes. Ends by itself.
  spawnSync('/bin/bash', ['-c', '(exec -a es-test-stranger sleep 15 </dev/null >/dev/null 2>&1 &)'], { stdio: 'ignore' });
  assert.equal(sb.run(['--no-relay']).code, 0);
  assert.match(sb.allPs(), /install\.sh/, 'the snapshot is not empty');
  assert.doesNotMatch(sb.allPs(), /es-test-stranger/);
});
