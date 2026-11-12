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
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const projectDir = path.resolve(__dirname, '..');
const TEMPLATE = path.join(projectDir, 'bootstrap.sh');
const STAMP = path.join(projectDir, 'scripts', 'stamp-bootstrap.sh');
const onMac = process.platform === 'darwin';
const SKIP = { skip: !onMac && 'needs macOS (plutil, PlistBuddy, BSD tar)' };

const V = '2026.11.09-1';
const COMMIT = '20230f20fdd3345451e947e907b26455daed787b';
const TAR_SHA = 'a62d02a7d2d1a1c24f61383f5361a42f1a7a22c87da969af4f09addf8ab3c802';
const CODE = 'K7QP-4M2X';
// Synthetic secrets. None may ever appear in output, argv (ps) or files left behind.
const SECRETS = {
  RECORD_CONTROL_KEY: 'TEST-KEY-rck $HOME `x` "q" & <z>',
  S3_SECRET_ACCESS_KEY: 'TEST-KEY-s3secret-Q7r',
  S3_ACCESS_KEY_ID: 'TEST-KEY-AKIA0001',
  UPLOAD_CONFIRMED_WEBHOOK_URL: 'https://hooks.example.invalid/x?key=TEST-KEY-whk',
};
const TYPED = { obs: 'TEST-KEY-obs-pass $1', ptzUser: 'admin', ptzPass: 'TEST-KEY-ptz-pass', stripPass: 'TEST-KEY-strip-pass' };
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

// Stub install.sh. Records argv, ES_MINI_* (names + non-secret values), the settings file
// (mode + content) and a ps snapshot, then behaves as $FAKE_STATE/install-mode says.
const FAKE_INSTALL = `#!/bin/bash
S="$FAKE_STATE"
printf '%s\\n' "$@" > "$S/install-argv"
{ echo "V=$ES_MINI_VERSION"; echo "C=$ES_MINI_COMMIT"; echo "T=$ES_MINI_TAR_SHA256"; echo "CFG=\${ES_MINI_CONFIG:-}"; } > "$S/install-env"
if [ -n "\${ES_MINI_CONFIG:-}" ]; then stat -f %Lp "$ES_MINI_CONFIG" > "$S/cfg-mode"; cp "$ES_MINI_CONFIG" "$S/cfg-content"; fi
ps -axo args= > "$S/ps-install" 2>/dev/null || true
# A child that reads stdin must not eat the rest of the piped starter script.
cat > "$S/install-stdin" 2>/dev/null || true
mode="$(cat "$S/install-mode" 2>/dev/null || echo success)"
case "$mode" in
  success) printf '===== ES MINI INSTALL REPORT =====\\nresult: SUCCESS\\n==================================\\n\\nSUCCESS: agent x\\n'; exit 0 ;;
  already) printf 'ALREADY INSTALLED: nothing changed\\n===== ES MINI INSTALL REPORT =====\\nresult: ALREADY INSTALLED (no change)\\n'; exit 0 ;;
  dry)     printf '\\nDRY RUN: nothing was written or restarted.\\n'; exit 0 ;;
  rollback) printf 'ROLLED BACK\\n===== ES MINI ROLLBACK REPORT =====\\nresult: ROLLED BACK\\n'; exit 0 ;;
  stopped) printf '[error] the agent is RECORDING\\n\\nSTOPPED: nothing was changed by this step.\\n' >&2; exit 1 ;;
  rolledback) printf '[error] readback FAILED: x\\n\\nFAILURE, ROLLED BACK: x\\n' >&2; exit 1 ;;
  freshfail) printf '\\nFAILURE: fresh install did not read back (x).\\n' >&2; exit 1 ;;
  downgrade) printf '[error] DOWNGRADE REFUSED: this Mini runs agent 2026.11.10-1, which is NEWER than package x.\\n\\nSTOPPED: nothing was changed by this step.\\n' >&2; exit 1 ;;
esac
exit 9
`;

// Stub relay installer inside a kit tar with the real layout.
const FAKE_RELAY = `#!/bin/bash
S="$FAKE_STATE"
{ echo "HOST=$ES_RELAY_HOST"; echo "ROOM=$ES_RELAY_ROOM"; echo "SRC=$ES_RELAY_SRC"; echo "ARGS=$*"; } > "$S/relay-env"
[ -f "$ES_RELAY_SRC/mediamtx.yml" ] && [ -f "$ES_RELAY_SRC/com.es.preview-relay.plist" ] || { echo "relay files missing" >&2; exit 1; }
if [ -f "$S/relay-fail" ]; then echo "===== ES PREVIEW RELAY INSTALL REPORT ====="; echo "result: FAILED, rolled back"; exit 1; fi
echo "===== ES PREVIEW RELAY INSTALL REPORT ====="; echo "result: SUCCESS"
`;

// curl shim. Logs its own argv, snapshots ps, serves by URL.
const CURL = `#!/bin/bash
S="$FAKE_STATE"
printf '%s\\n' "$*" >> "$S/curl-argv"
n=$(( $(cat "$S/curl-n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$S/curl-n"
ps -axo args= > "$S/ps-curl-$n" 2>/dev/null || true
out=""; w=""; data=0; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    -w) w="$2"; shift ;;
    --data-binary) [ "$2" = "@-" ] && data=1; shift ;;
    -H|-X|--retry|--max-time) shift ;;
    -*) ;;
    *) url="$1" ;;
  esac
  shift
done
[ "$data" = 1 ] && cat > "$S/enroll-body"
case "$url" in
  */api/mini-enroll)
    code="$(cat "$S/enroll-status" 2>/dev/null || echo 200)"
    [ "$code" = 000 ] && exit 7
    [ -f "$S/enroll-response.json" ] && cp "$S/enroll-response.json" "$out"
    printf '%s' "$code"; exit 0 ;;
  */releases/download/v*/install.sh) cp "$S/served-install.sh" "$out" ;;
  */releases/download/v*/relay-kit-*.tar) cp "$S/served-relay-kit.tar" "$out" ;;
  *) echo "curl shim: unexpected url $url" >&2; exit 22 ;;
esac
`;

const STTY = `#!/bin/bash
echo "stty $*" >> "$FAKE_STATE/stty.log"
`;

function enrollResponse(extra = {}) {
  return JSON.stringify({
    building_id: 'fsu-1',
    settings: {
      BUILDING_ID: 'fsu-1',
      RECORD_CONTROL_KEY: SECRETS.RECORD_CONTROL_KEY,
      OBS_SOURCES: 'cam1,cam2,cam3',
      UPLOAD_CONFIRMED_WEBHOOK_URL: SECRETS.UPLOAD_CONFIRMED_WEBHOOK_URL,
      S3_ACCESS_KEY_ID: SECRETS.S3_ACCESS_KEY_ID,
      S3_SECRET_ACCESS_KEY: SECRETS.S3_SECRET_ACCESS_KEY,
      S3_BUCKET: 'es-recordings',
      S3_REGION: 'us-east-1',
      ...extra,
    },
  });
}

function sandbox(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'es-boot-test-'));
  const home = path.join(root, 'home dir');
  const state = path.join(root, 'state');
  const bin = path.join(root, 'bin');
  const tmp = path.join(root, 'tmp');
  for (const d of [home, state, bin, tmp]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bin, 'curl'), CURL, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'stty'), STTY, { mode: 0o755 });
  const installer = path.join(state, 'served-install.sh');
  fs.writeFileSync(installer, FAKE_INSTALL, { mode: 0o755 });
  // relay kit tar: scripts/install-preview-relay.sh + relay/{mediamtx.yml, com.es.preview-relay.plist}
  const kitSrc = path.join(root, 'kit-src');
  fs.mkdirSync(path.join(kitSrc, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(kitSrc, 'relay'), { recursive: true });
  fs.writeFileSync(path.join(kitSrc, 'scripts', 'install-preview-relay.sh'), FAKE_RELAY, { mode: 0o755 });
  fs.copyFileSync(path.join(projectDir, 'relay', 'mediamtx.yml'), path.join(kitSrc, 'relay', 'mediamtx.yml'));
  fs.copyFileSync(path.join(projectDir, 'relay', 'com.es.preview-relay.plist'), path.join(kitSrc, 'relay', 'com.es.preview-relay.plist'));
  const kit = path.join(state, 'served-relay-kit.tar');
  execFileSync('tar', ['-cf', kit, '-C', kitSrc, 'scripts', 'relay'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  if (opts.extraKitEntry) {
    fs.writeFileSync(path.join(kitSrc, 'evil.sh'), 'echo hi');
    execFileSync('tar', ['-cf', kit, '-C', kitSrc, 'scripts', 'relay', 'evil.sh'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  }
  const boot = path.join(root, 'bootstrap.sh');
  const instSha = opts.installerSha || sha(installer);
  const relaySha = opts.relaySha || sha(kit);
  if (opts.unstamped) fs.copyFileSync(TEMPLATE, boot);
  else execFileSync('/bin/bash', [STAMP, TEMPLATE, boot, V, COMMIT, TAR_SHA, instSha, relaySha]);
  fs.writeFileSync(path.join(state, 'enroll-response.json'), enrollResponse());
  const tty = path.join(root, 'tty');
  fs.writeFileSync(tty, '');
  const sb = {
    root, home, state, tmp, tty, boot,
    plist: path.join(home, 'Library', 'LaunchAgents', 'com.es.mini-agent.plist'),
    inbox: path.join(home, 'es-preview-certs-inbox'),
    existingMini(buildingId = 'bench-1', runningVersion = undefined) {
      fs.mkdirSync(path.dirname(this.plist), { recursive: true });
      // With a running version: a WorkingDirectory whose server.js declares it.
      let wd = '';
      if (runningVersion !== undefined) {
        const dir = path.join(home, 'es-mini-agent-runtimes', 'live');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'server.js'), `const AGENT_VERSION = '${runningVersion}';\n`);
        wd = `<key>WorkingDirectory</key><string>${dir}</string>`;
      }
      fs.writeFileSync(this.plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>com.es.mini-agent</string>${wd}
<key>EnvironmentVariables</key><dict><key>BUILDING_ID</key><string>${buildingId}</string>
<key>RECORD_CONTROL_KEY</key><string>${SECRETS.RECORD_CONTROL_KEY.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</string></dict></dict></plist>
`);
    },
    cert(host = 'preview-fsu1.evrybdystudios.com') {
      fs.mkdirSync(this.inbox, { recursive: true });
      fs.writeFileSync(path.join(this.inbox, `${host}.crt`), 'CERT');
      fs.writeFileSync(path.join(this.inbox, `${host}.key`), 'KEY');
    },
    set(name, value) { fs.writeFileSync(path.join(state, name), value); },
    has(name) { return fs.existsSync(path.join(state, name)); },
    read(name) { return fs.readFileSync(path.join(state, name), 'utf8'); },
    run(args = [], answers = '', opts = {}) {
      if (opts.noTty) fs.rmSync(tty, { force: true }); else fs.writeFileSync(tty, answers);
      const script = fs.readFileSync(boot, 'utf8');
      // `curl … | bash -s -- args`: the script arrives on bash's stdin.
      const r = spawnSync('/bin/bash', ['-s', '--', ...args], {
        input: script, encoding: 'utf8', timeout: 60000,
        env: {
          PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, TMPDIR: tmp,
          ES_BOOT_TEST: '1', ES_BOOT_TTY: tty, FAKE_STATE: state, LANG: 'C.UTF-8',
        },
      });
      return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout, stderr: r.stderr };
    },
    leftovers() { return fs.readdirSync(tmp).filter((n) => n.startsWith('es-mini-start.')); },
    allPs() {
      return fs.readdirSync(state).filter((n) => n.startsWith('ps-')).map((n) => fs.readFileSync(path.join(state, n), 'utf8')).join('\n');
    },
  };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return sb;
}

function noSecrets(text, label) {
  for (const v of [...Object.values(SECRETS), TYPED.obs, TYPED.ptzPass, TYPED.stripPass, CODE, CODE.replace('-', '')]) {
    assert.ok(!text.includes(v), `${label} contains a secret or the code: ${v}`);
  }
}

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
  // code prompted (bare --code), then OBS password, PTZ user, PTZ password, strip: yes + 3
  const answers = `${CODE.toLowerCase().replace('-', ' ')}\n\n${TYPED.obs}\n${TYPED.ptzUser}\n${TYPED.ptzPass}\nyes\nhttp://192.168.1.40\nadmin\n${TYPED.stripPass}\n`;
  const r = sb.run(['--code'], answers);
  assert.equal(r.code, 0, r.out);
  // the code went to the endpoint in the body, normalised, never on a command line
  assert.equal(sb.read('enroll-body'), `{"code":"${CODE}"}`);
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
  assert.ok(cfg.includes(`POWER_STRIP_URL=http://192.168.1.40\nPOWER_STRIP_USER=admin\nPOWER_STRIP_PASS=${TYPED.stripPass}\n`));
  // install.sh's stdin is not the piped script
  assert.equal(sb.read('install-stdin'), '');
  // the settings file is gone, the whole temp folder too
  const cfgPath = env.match(/^CFG=(.*)$/m)[1];
  assert.ok(cfgPath.startsWith(sb.tmp) && !fs.existsSync(cfgPath));
  assert.deepEqual(sb.leftovers(), []);
  // nothing secret on stdout/stderr or on any command line while curl and install.sh ran
  noSecrets(r.out, 'output');
  noSecrets(sb.allPs(), 'ps snapshot');
  assert.match(r.out, /room values typed \(names only\): OBS_WS_PASSWORD PTZ_HTTP_USER PTZ_HTTP_PASS POWER_STRIP_URL POWER_STRIP_USER POWER_STRIP_PASS/);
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
  assert.match(r.out, /room values typed \(names only\): none/);
  // PTZ password is only asked when a PTZ user was given: only the OBS read was hidden
  assert.deepEqual(sb.read('stty.log').trim().split('\n'), ['stty -echo', 'stty echo']);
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
  for (const [mode, code, re] of [['stopped', 1, /STOPPED: nothing was changed/], ['rolledback', 2, /agent: FAILED, ROLLED BACK/],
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
  for (const hook of ['ES_BOOT_TTY', 'ES_BOOT_API']) {
    const uses = s.map((l, i) => (l.includes(hook) && !l.trim().startsWith('#') ? i : -1)).filter((i) => i >= 0);
    assert.ok(uses.length > 0 && uses.every((i) => i > guard && i < guard + 5), `${hook} only inside the guard`);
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


// ---------------------------------------------------------------- fleet-release/1 (R46)
// The starter is stamped with 2026.11.09-1 (V). A Mini already on something newer must stop
// before anything is downloaded; the bench-1 field case is the same shape one release down.
test('R46: a Mini running a NEWER agent stops before any download (DOWNGRADE REFUSED)', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini('bench-1', '2026.11.10-1');
  const r = sb.run();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /DOWNGRADE REFUSED: this Mini runs agent 2026\.11\.10-1, which is NEWER than this starter's release 2026\.11\.09-1/);
  assert.match(r.out, /STOPPED: nothing was changed/);
  assert.ok(!sb.has('curl-argv'), 'no download');
  assert.ok(!sb.has('install-argv'), 'install.sh never ran');
  assert.deepEqual(sb.leftovers(), []);
});

test('R46: string order is not used ("2026.11.09-10" running is newer than "2026.11.09-1")', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini('bench-1', '2026.11.09-10');
  const r = sb.run();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /DOWNGRADE REFUSED/);
  assert.ok(!sb.has('install-argv'));
});

test('R46: a running lane build cannot be ordered: stop, nothing downloaded', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini('bench-1', '2026.11.02-s3');
  const r = sb.run();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /cannot compare this release \(2026\.11\.09-1\) with the agent on this Mini \(2026\.11\.02-s3\)/);
  assert.ok(!sb.has('curl-argv'));
});

test('R46: an older or equal running agent continues to install.sh, which re-checks', SKIP, (t) => {
  for (const [running, line] of [['2026.11.05-1', /version order: upgrade 2026\.11\.05-1 -> 2026\.11\.09-1/], ['2026.11.09-1', /version order: this Mini already runs 2026\.11\.09-1/]]) {
    const sb = sandbox(t);
    sb.existingMini('bench-1', running);
    sb.set('install-mode', 'already');
    const r = sb.run();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, line);
    assert.ok(sb.has('install-argv'));
  }
});

test('R46: install.sh refusing a downgrade is reported as STOPPED (exit 1), not a failed install', SKIP, (t) => {
  const sb = sandbox(t);
  sb.existingMini();
  sb.set('install-mode', 'downgrade');
  const r = sb.run();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /agent: STOPPED: DOWNGRADE REFUSED \(nothing changed\)/);
  assert.match(r.out, /STOPPED: nothing was changed/);
});

test('E15: a second property enrols as its own building; nothing names bench-1', SKIP, (t) => {
  const sb = sandbox(t);
  sb.set('enroll-response.json', enrollResponse({ BUILDING_ID: 'prop-b-room-1' }).replace('"building_id":"fsu-1"', '"building_id":"prop-b-room-1"'));
  const r = sb.run(['--code', CODE], '\n\n\n\n');
  assert.equal(r.code, 0, r.out);
  const cfg = sb.read('cfg-content');
  assert.match(cfg, /^BUILDING_ID=prop-b-room-1$/m);
  assert.ok(!/bench-1/.test(cfg), 'no bench-1 spillover in the room settings');
  assert.match(r.out, /setup code: used for building prop-b-room-1/);
});
