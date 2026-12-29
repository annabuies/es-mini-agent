'use strict';

// The sandbox shared by bootstrap.test.js and bootstrap-prep.test.js: the stamped starter,
// a temp HOME, and PATH stubs for every command that could reach the network or change the
// Mac (curl, sudo, pmset, brew, stty, nc, route, networksetup, sw_vers).

const assert = require('node:assert/strict');
const { spawnSync, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const projectDir = path.resolve(__dirname, '..', '..');
const TEMPLATE = path.join(projectDir, 'bootstrap.sh');
const STAMP = path.join(projectDir, 'scripts', 'stamp-bootstrap.sh');
const onMac = process.platform === 'darwin';
const SKIP = { skip: !onMac && 'needs macOS (plutil, PlistBuddy, BSD tar)' };

const V = '2026.12.25-1';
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

// A secret on a command line is what these snapshots look for, so they list this test run's
// own processes and no others: other programs' arguments can hold real keys.
const OWN_PS = `#!/bin/bash
[ -n "\$ES_TEST_ROOT_PID" ] || exit 0
ids="$(/bin/ps -axo pid=,ppid= | awk -v root="$ES_TEST_ROOT_PID" '{ p[$1] = $2 } END { for (i in p) { x = i; for (n = 0; n < 64 && x > 1; n++) { if (x == root) { printf "%s%s", sep, i; sep = ","; break } x = p[x] } } }')"
[ -z "$ids" ] || /bin/ps -o args= -p "$ids"
`;

// Stub install.sh. Records argv, ES_MINI_* (names + non-secret values), the settings file
// (mode + content) and a ps snapshot, then behaves as $FAKE_STATE/install-mode says.
const FAKE_INSTALL = `#!/bin/bash
S="$FAKE_STATE"
printf '%s\\n' "$@" > "$S/install-argv"
{ echo "V=$ES_MINI_VERSION"; echo "C=$ES_MINI_COMMIT"; echo "T=$ES_MINI_TAR_SHA256"; echo "CFG=\${ES_MINI_CONFIG:-}"; } > "$S/install-env"
if [ -n "\${ES_MINI_CONFIG:-}" ]; then stat -f %Lp "$ES_MINI_CONFIG" > "$S/cfg-mode"; cp "$ES_MINI_CONFIG" "$S/cfg-content"; fi
own-ps > "$S/ps-install" 2>/dev/null || true
# A child that reads stdin must not eat the rest of the piped starter script.
cat > "$S/install-stdin" 2>/dev/null || true
# A new Mini gets its plist from the installer: tests that need one leave it here.
if [ -f "$S/install-plist" ]; then mkdir -p "$HOME/Library/LaunchAgents"; cp "$S/install-plist" "$HOME/Library/LaunchAgents/com.es.mini-agent.plist"; fi
mode="$(cat "$S/install-mode" 2>/dev/null || echo success)"
case "$mode" in
  success) printf '===== ES MINI INSTALL REPORT =====\\nresult: SUCCESS\\n==================================\\n\\nSUCCESS: agent x\\n'; exit 0 ;;
  already) printf 'ALREADY INSTALLED: nothing changed\\n===== ES MINI INSTALL REPORT =====\\nresult: ALREADY INSTALLED (no change)\\n'; exit 0 ;;
  dry)     printf '\\nDRY RUN: nothing was written or restarted.\\n'; exit 0 ;;
  rollback) printf 'ROLLED BACK\\n===== ES MINI ROLLBACK REPORT =====\\nresult: ROLLED BACK\\n'; exit 0 ;;
  reportfile) printf '===== ES MINI INSTALL REPORT =====\\nresult: SUCCESS\\nagent: 2026.12.1 -> 2026.12.2\\nbackup: /tmp/b k\\nobs boot cleanup: on\\nreopen lists: missing (needs Full Disk Access)\\nwarnings: none\\nrollback: /bin/bash /tmp/b/install.sh --rollback /tmp/b\\n==================================\\n' > "$ES_MINI_REPORT_OUT"; echo 'installer working'; exit 0 ;;
  alreadyfile) printf '===== ES MINI INSTALL REPORT =====\\nresult: ALREADY INSTALLED (no change)\\nagent: 2026.12.2  commit: abc\\n' > "$ES_MINI_REPORT_OUT"; echo 'ALREADY INSTALLED: nothing changed'; exit 0 ;;
  rollbackfile) printf '===== ES MINI ROLLBACK REPORT =====\\nresult: ROLLED BACK\\nagent: 2026.12.1\\nfolder: /tmp/a\\nrestored from: /tmp/b k\\n' > "$ES_MINI_REPORT_OUT"; echo 'ROLLED BACK'; exit 0 ;;
  stopped) printf '[error] the agent is RECORDING\\n\\nSTOPPED: nothing was changed by this step.\\n' >&2; exit 1 ;;
  rolledback) printf '[error] readback FAILED: x\\n\\nFAILURE, ROLLED BACK: x\\n' >&2; exit 1 ;;
  freshfail) printf '\\nFAILURE: fresh install did not read back (x).\\n' >&2; exit 1 ;;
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
own-ps > "$S/ps-curl-$n" 2>/dev/null || true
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
  https://github.com|https://api.evrybdystudios.com)
    [ -f "$S/offline" ] && exit 6
    exit 0 ;;
  https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)
    cp "$S/served-brew-installer.sh" "$out"; exit 0 ;;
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
# Ctrl-C at the first hidden question.
if [ "$1" = -echo ] && [ -f "$FAKE_STATE/interrupt-at-password" ]; then kill -INT $PPID; fi
`;

// The Mac's own tools, all stubbed: no test may reach the real sudo, pmset or Homebrew.
// Each call is logged to $FAKE_STATE/calls.log. The sudo stub runs nothing but the pmset stub.
const SUDO = `#!/bin/bash
S="$FAKE_STATE"
echo "sudo $*" >> "$S/calls.log"
while [ $# -gt 0 ]; do
  case "$1" in
    -n) shift ;;
    -v) [ -f "$S/sudo-refused" ] && exit 1; exit 0 ;;
    -k) exit 0 ;;
    *) break ;;
  esac
done
[ "$1" = pmset ] || { echo "sudo stub: refusing $*" >&2; exit 99; }
shift
SUDO_STUB=1 exec "$(dirname "$0")/pmset" "$@"
`;

const PMSET = `#!/bin/bash
S="$FAKE_STATE"
if [ "$1" = -g ]; then printf ' autorestartatconnect %s\\n autorestart          %s\\n' "$(cat "$S/autorestartatconnect" 2>/dev/null || echo 1)" "$(cat "$S/autorestart" 2>/dev/null || echo 1)"; exit 0; fi
echo "pmset $* sudo=\${SUDO_STUB:-0}" >> "$S/calls.log"
[ "$SUDO_STUB" = 1 ] && [ "$*" = "-a autorestart 1" ] || exit 1
echo 1 > "$S/autorestart"
`;

const BREW = `#!/bin/bash
S="$FAKE_STATE"
D="$(dirname "$0")"
echo "brew $* umask=$(umask) lang=$LANG lc_all=\${LC_ALL:-unset}" >> "$S/calls.log"
cat > /dev/null
case "$*" in
  "install node") [ -f "$S/brew-node-install-noop" ] || cp "$S/node22" "$D/node" ;;
  "upgrade node") [ -f "$S/brew-node-upgrade-noop" ] || cp "$S/node22" "$D/node" ;;
  "install ffmpeg") cp "$S/ffmpeg" "$D/ffmpeg" ;;
  "install --cask obs")
    [ -f "$S/brew-obs-fails" ] && exit 1
    mkdir -p "$ES_BOOT_OBS_APP/Contents"; : > "$ES_BOOT_OBS_APP/Contents/Info.plist" ;;
  *) echo "brew stub: unexpected $*" >&2; exit 1 ;;
esac
`;

const BREW_INSTALLER = `#!/bin/bash
echo "homebrew-installer NONINTERACTIVE=\${NONINTERACTIVE:-} umask=$(umask)" >> "$FAKE_STATE/calls.log"
cat > /dev/null
mkdir -p "$ES_BOOT_TOOL_DIR"
cp "$FAKE_STATE/brew-stub" "$ES_BOOT_TOOL_DIR/brew"
`;

const SW_VERS = `#!/bin/bash
cat "$FAKE_STATE/macos" 2>/dev/null || echo 15.5
`;
const ROUTE = `#!/bin/bash
printf '   route to: default\\n  interface: en0\\n'
`;
const NETWORKSETUP = `#!/bin/bash
printf 'Hardware Port: %s\\nDevice: en0\\nEthernet Address: 00:00:00:00:00:00\\n\\nHardware Port: Thunderbolt Bridge\\nDevice: bridge0\\n' "$(cat "$FAKE_STATE/netport" 2>/dev/null || echo Ethernet)"
`;
const NC = `#!/bin/bash
case "$*" in *" 5900") [ -f "$FAKE_STATE/vnc-off" ] && exit 1; exit 0 ;; esac
echo "nc $*" >> "$FAKE_STATE/calls.log"
[ -f "$FAKE_STATE/ws-off" ] && exit 1
exit 0
`;

// Automatic login and FileVault, as macOS words them. $FAKE_STATE/autologin names the user
// (no file = this user), autologin-off and filevault-on switch them; hang-* never answers.
const DEFAULTS = `#!/bin/bash
S="$FAKE_STATE"
[ "$*" = "read /Library/Preferences/com.apple.loginwindow autoLoginUser" ] || { echo "defaults stub: refusing $*" >&2; exit 99; }
[ -f "$S/hang-defaults" ] && exec sleep 60
if [ -f "$S/autologin-off" ]; then
  echo "2026-12-28 defaults[1:2] The domain/default pair of (/Library/Preferences/com.apple.loginwindow, autoLoginUser) does not exist" >&2
  exit 1
fi
cat "$S/autologin" 2>/dev/null || id -un
`;
const FDESETUP = `#!/bin/bash
[ "$*" = status ] || { echo "fdesetup stub: refusing $*" >&2; exit 99; }
[ -f "$FAKE_STATE/hang-fdesetup" ] && exec sleep 60
if [ -f "$FAKE_STATE/filevault-on" ]; then echo "FileVault is On."; else echo "FileVault is Off."; fi
`;
const REFUSE = `#!/bin/bash
echo "REFUSED $(basename "$0") $*" >> "$FAKE_STATE/calls.log"
exit 99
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
  fs.writeFileSync(path.join(bin, 'own-ps'), OWN_PS, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'stty'), STTY, { mode: 0o755 });
  for (const [name, body] of [['sudo', SUDO], ['pmset', PMSET], ['sw_vers', SW_VERS], ['route', ROUTE],
    ['networksetup', NETWORKSETUP], ['nc', NC], ['defaults', DEFAULTS], ['fdesetup', FDESETUP],
    ['launchctl', REFUSE], ['tailscale', REFUSE]]) fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
  // Stand-ins for Homebrew's folder (not on PATH, like a new Mac), /Applications and /Library.
  const tools = path.join(root, 'tools');
  const obsApp = path.join(root, 'Applications', 'OBS.app');
  const sysPlugins = path.join(root, 'Library', 'obs-studio', 'plugins');
  const ndiDir = path.join(root, 'usr', 'local', 'lib');
  fs.mkdirSync(tools, { recursive: true });
  fs.writeFileSync(path.join(state, 'served-brew-installer.sh'), BREW_INSTALLER, { mode: 0o755 });
  fs.writeFileSync(path.join(state, 'brew-stub'), BREW, { mode: 0o755 });
  fs.writeFileSync(path.join(state, 'node22'), '#!/bin/sh\necho v22.11.0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(state, 'ffmpeg'), '#!/bin/sh\n', { mode: 0o755 });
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
    root, home, state, tmp, tty, boot, bin, tools, obsApp, sysPlugins, ndiDir,
    // What the Mac already has. The default sandbox is a fully prepared Mini; { fresh: true } has nothing.
    brewPresent() { fs.copyFileSync(path.join(state, 'brew-stub'), path.join(tools, 'brew')); fs.chmodSync(path.join(tools, 'brew'), 0o755); },
    toolsPresent() {
      this.brewPresent();
      fs.copyFileSync(path.join(state, 'node22'), path.join(tools, 'node'));
      fs.copyFileSync(path.join(state, 'ffmpeg'), path.join(tools, 'ffmpeg'));
      for (const n of ['node', 'ffmpeg']) fs.chmodSync(path.join(tools, n), 0o755);
      fs.mkdirSync(path.join(obsApp, 'Contents'), { recursive: true });
      fs.writeFileSync(path.join(obsApp, 'Contents', 'Info.plist'), '');
    },
    obsSetUp() {   // the by-hand part: both plugins, the NDI runtime, WebSocket listening
      const dir = path.join(home, 'Library', 'Application Support', 'obs-studio', 'plugins');
      fs.mkdirSync(path.join(dir, 'source-record.plugin'), { recursive: true });
      fs.mkdirSync(path.join(sysPlugins, 'distroav.plugin'), { recursive: true });
      fs.mkdirSync(ndiDir, { recursive: true });
      fs.writeFileSync(path.join(ndiDir, 'libndi.dylib'), '');
      fs.rmSync(path.join(state, 'ws-off'), { force: true });
    },
    calls() { return fs.existsSync(path.join(state, 'calls.log')) ? fs.readFileSync(path.join(state, 'calls.log'), 'utf8').trim().split('\n') : []; },
    plist: path.join(home, 'Library', 'LaunchAgents', 'com.es.mini-agent.plist'),
    inbox: path.join(home, 'es-preview-certs-inbox'),
    // runtime: { dir, node } = where the plist says the agent runs from, and with which node.
    existingMini(buildingId = 'bench-1', extra = {}, runtime = null) {
      const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const more = Object.entries(extra).map(([k, v]) => `<key>${k}</key><string>${esc(v)}</string>`).join('');
      fs.mkdirSync(path.dirname(this.plist), { recursive: true });
      fs.writeFileSync(this.plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>com.es.mini-agent</string>
${runtime ? `<key>WorkingDirectory</key><string>${esc(runtime.dir)}</string>
<key>ProgramArguments</key><array><string>${esc(runtime.node)}</string><string>server.js</string></array>
` : ''}<key>EnvironmentVariables</key><dict><key>BUILDING_ID</key><string>${buildingId}</string>
<key>RECORD_CONTROL_KEY</key><string>${esc(SECRETS.RECORD_CONTROL_KEY)}</string>${more}</dict></dict></plist>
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
          ES_BOOT_TEST: '1', ES_BOOT_TTY: tty, FAKE_STATE: state, ES_TEST_ROOT_PID: String(process.pid), LANG: 'C.UTF-8',
          ES_BOOT_TOOL_DIR: tools, ES_BOOT_OBS_APP: obsApp, ES_BOOT_SYS_PLUGINS: sysPlugins, ES_BOOT_NDI_DIR: ndiDir,
          // Should a test reach remote-access.js: never the real launchctl, never a download.
          REMOTE_ACCESS_LAUNCHCTL: path.join(bin, 'launchctl'), REMOTE_ACCESS_REGISTRY_URL: 'http://127.0.0.1:1',
          ...opts.env,
        },
      });
      return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout, stderr: r.stderr };
    },
    // What was shown on the terminal and nowhere else (the remote access sign-in link).
    screen() { return fs.existsSync(`${tty}.screen`) ? fs.readFileSync(`${tty}.screen`, 'utf8') : ''; },
    leftovers() { return fs.readdirSync(tmp).filter((n) => n.startsWith('es-mini-start.')); },
    allPs() {
      return fs.readdirSync(state).filter((n) => n.startsWith('ps-')).map((n) => fs.readFileSync(path.join(state, n), 'utf8')).join('\n');
    },
  };
  if (opts.fresh) { sb.set('ws-off', '1'); sb.set('autorestart', '0'); } else { sb.toolsPresent(); sb.obsSetUp(); }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return sb;
}

function noSecrets(text, label) {
  for (const v of [...Object.values(SECRETS), TYPED.obs, TYPED.ptzPass, TYPED.stripPass, CODE, CODE.replace('-', '')]) {
    assert.ok(!text.includes(v), `${label} contains a secret or the code: ${v}`);
  }
}

module.exports = {
  projectDir, TEMPLATE, STAMP, SKIP, V, COMMIT, TAR_SHA, CODE, SECRETS, TYPED, sha, enrollResponse, sandbox, noSecrets,
};
