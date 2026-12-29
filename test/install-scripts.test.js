'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const projectDir = path.resolve(__dirname, '..');

test('installer and launcher shell scripts pass bash syntax checks', () => {
  for (const name of ['install.sh', 'uninstall.sh', 'obs-launcher.sh']) {
    execFileSync('/bin/bash', ['-n', path.join(projectDir, name)]);
  }
});

test('installer never ships an agent plist template and supports the opt-in OBS launcher', () => {
  const install = fs.readFileSync(path.join(projectDir, 'install.sh'), 'utf8');
  const uninstall = fs.readFileSync(path.join(projectDir, 'uninstall.sh'), 'utf8');
  const manifest = fs.readFileSync(path.join(projectDir, 'modules.txt'), 'utf8');
  const obsPlist = fs.readFileSync(path.join(projectDir, 'com.es.obs-launcher.plist'), 'utf8');
  const obsLauncher = fs.readFileSync(path.join(projectDir, 'obs-launcher.sh'), 'utf8');

  assert.doesNotMatch(manifest, /^com\.es\.mini-agent\.plist$/m);
  // v2 never downloads single files (no download() helper); the agent plist is built from the live one.
  assert.doesNotMatch(install, /download "com\.es\.mini-agent\.plist"|^download\(\)/m);

  assert.match(install, /--obs-launcher/);
  assert.match(install, /launchctl load "\$OBS_LAUNCHER_PLIST"/);
  assert.match(uninstall, /com\.es\.obs-launcher\.plist/);
  assert.match(obsPlist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(obsPlist, /<key>KeepAlive<\/key>\s*<false\/>/);
  assert.match(obsPlist, /__LAUNCHER_DIR__\/obs-launcher\.sh/);
  assert.doesNotMatch(obsPlist, /__PROJECT_DIR__/);
  assert.match(obsLauncher, /open -a OBS \|\|/);
  assert.match(obsLauncher, /pgrep -x OBS/);
});

test('--obs-launcher turns macOS session restore off so only the launcher starts OBS; uninstall restores it', () => {
  const install = fs.readFileSync(path.join(projectDir, 'install.sh'), 'utf8');
  const uninstall = fs.readFileSync(path.join(projectDir, 'uninstall.sh'), 'utf8');
  const block = install.slice(install.indexOf('# ---------- optional OBS login launcher ----------'), install.indexOf('# ---------- end OBS login launcher ----------'));
  assert.ok(block.length > 100);
  assert.match(block, /defaults write com\.apple\.loginwindow TALLogoutSavesState -bool false/);
  assert.match(block, /defaults write com\.apple\.loginwindow LoginwindowLaunchesRelaunchApps -bool false/);
  assert.match(block, /defaults -currentHost delete com\.apple\.loginwindow TALAppsToRelaunchAtLogin/);
  assert.match(uninstall, /defaults delete com\.apple\.loginwindow TALLogoutSavesState/);
  assert.match(uninstall, /defaults delete com\.apple\.loginwindow LoginwindowLaunchesRelaunchApps/);
});

// Runs obs-launcher.sh against stub pgrep/ps/sysctl/open/sleep and a temporary HOME.
// The stub `open` behaves like OBS 32's crash check (CrashHandler.cpp): if any
// .sentinel/run_* marker is left, its log says "Crash or unclean shutdown
// detected" and it waits at the dialog unless `fakeObs` says someone clicked.
// `markers` maps a marker name to its age in seconds relative to boot
// (negative = written before this boot).
// A `running` OBS has its log named for its start, as OBS does (`logNamed`
// seconds after it); `logWritten` sets that file's time, `log: null` leaves none.
// `logs` adds other runs' logs: `named` and `written` are seconds from now.
const LAUNCHER_ON_MAC = { skip: process.platform !== 'darwin' && 'needs BSD stat/date' };
const OBS_BIN = '/Applications/OBS.app/Contents/MacOS/OBS';

function lstart(epoch) {
  return execFileSync('/bin/date', ['-r', String(epoch), '+%a %b %e %T %Y']).toString().trim();
}

function runLauncher({ markers = {}, bootAgo = 120, dockAgo = 60, noBootTime = false, fakeObs = 'auto', running = null,
  args = [], env = {}, sleepDir = null, ignoreTerm = false, devices = null, oldLogText = null, listing = null, timeout = 0,
  extraLogs = [] } = {}) {
  const os = require('node:os');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'es-mini-obsrun-'));
  const bin = path.join(home, 'bin');
  const support = path.join(home, 'Library', 'Application Support');
  const sentinel = path.join(support, 'obs-studio', '.sentinel');
  const logs = path.join(support, 'obs-studio', 'logs');
  const archive = path.join(support, 'es-mini-agent', 'obs-sentinel-archive');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(sentinel, { recursive: true });
  fs.mkdirSync(logs, { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  const boot = now - bootAgo;
  for (const [name, ageVsBoot] of Object.entries(markers)) {
    const f = path.join(sentinel, name);
    fs.writeFileSync(f, '');
    fs.utimesSync(f, boot + ageVsBoot, boot + ageVsBoot);
  }
  // A log from an earlier OBS run that ended at the dialog must not be read as this run's.
  const oldLog = path.join(logs, '2026-10-01 08-00-00.txt');
  fs.writeFileSync(oldLog, oldLogText || '08:00:00.000: Crash or unclean shutdown detected\n');
  fs.utimesSync(oldLog, boot - 7200, boot - 7200);

  const writeLog = (named, written, text) => {
    const name = execFileSync('/bin/date', ['-r', String(named), '+%Y-%m-%d %H-%M-%S']).toString().trim();
    const f = path.join(logs, `${name}.txt`);
    fs.writeFileSync(f, text);
    fs.utimesSync(f, written, written);
    return f;
  };
  for (const { named, written = named, text, mode } of extraLogs) {
    const f = writeLog(now + named, now + written, text);
    if (mode !== undefined) fs.chmodSync(f, mode);
  }

  let obsPid = '';
  let runningLog = '';
  if (running) {
    const trap = ignoreTerm ? "trap '' TERM; " : '';
    obsPid = execFileSync('/bin/sh', ['-c', `${trap}/bin/sleep 300 >/dev/null 2>&1 & echo $!`]).toString().trim();
    const { startedAgo, log, logNamed = 1, logWritten } = running;
    if (log !== null) runningLog = writeLog(now - startedAgo + logNamed, logWritten === undefined ? now : now + logWritten, log);
  }
  fs.writeFileSync(path.join(bin, 'pgrep'), `#!/bin/sh
if [ "$2" = OBS ] && [ -n "$OBS_PID" ]; then
  case "$(/bin/ps -o stat= -p "$OBS_PID" 2>/dev/null)" in ''|Z*) ;; *) echo "$OBS_PID"; exit 0 ;; esac
fi
[ "$4" = Dock ] && [ -n "$DOCK_LSTART" ] && echo 647 && exit 0
exit 1
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ps'), `#!/bin/sh
case "$2" in
  args=) echo "${OBS_BIN}" ;;
  lstart=) if [ "$4" = 647 ]; then echo "$DOCK_LSTART"; else echo "$OBS_LSTART"; fi ;;
esac
`, { mode: 0o755 });
  // The launcher has no business with any of these: keep the real ones out of reach.
  for (const name of ['sudo', 'launchctl', 'defaults', 'chflags', 'chown', 'tailscale']) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "guard: ${name} called" >&2\nexit 1\n`, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(bin, 'sysctl'), `#!/bin/sh
[ -n "$BOOT_SEC" ] || exit 1
echo "{ sec = $BOOT_SEC, usec = 654321 } Mon Oct  5 09:00:00 2026"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'open'), `#!/bin/sh
[ "$1" = -Ra ] && exit 0
echo "OPENED $*" >> "$HOME/opened"
[ "$FAKE_OBS" = silent ] && exit 0
crash=""
for m in "$HOME/Library/Application Support/obs-studio/.sentinel"/run_*; do [ -f "$m" ] && crash=1; done
f="$HOME/Library/Application Support/obs-studio/logs/2099-01-01 00-00-00.txt"
echo "00:00:00.100: Platform: Apple" > "$f"
[ -n "$crash" ] && echo "00:00:00.200: Crash or unclean shutdown detected" >> "$f"
case "$FAKE_OBS" in
  normal) [ -n "$crash" ] && echo "00:00:09.000: [Safe Mode] Normal launch selected, loading third-party plugins is enabled" >> "$f" ;;
  safe) [ -n "$crash" ] && echo "00:00:09.000: [Safe Mode] Safe mode launch selected, loading third-party plugins is disabled" >> "$f" ;;
  other-prompt) exit 0 ;;
esac
if [ -z "$crash" ] || [ "$FAKE_OBS" = normal ] || [ "$FAKE_OBS" = safe ]; then
  echo "00:00:09.100: Current Date/Time: 2099-01-01, 00:00:09" >> "$f"
fi
[ -n "$LOG_STAMP" ] && /usr/bin/touch -t "$LOG_STAMP" "$f"
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\n/bin/sleep 0.01\n', { mode: 0o755 });
  // devices: what system_profiler lists, one entry per call (the last one repeats).
  const listings = devices || [[]];
  listings.forEach((list, i) => fs.writeFileSync(path.join(home, `audio.${i}`), list.map((d) => `        ${d}:\n`).join('')));
  // listing: shell run first by each call (slow or hung system_profiler).
  fs.writeFileSync(path.join(bin, 'system_profiler'), `#!/bin/sh
echo "$@" >> "$HOME/audio.args"
${listing || ''}
n=$(cat "$HOME/audio.n" 2>/dev/null || echo 0); echo $((n + 1)) > "$HOME/audio.n"
f="$HOME/audio.$n"; [ -f "$f" ] || f="$HOME/audio.${listings.length - 1}"
cat "$f"
`, { mode: 0o755 });
  try {
    const r = spawnSync('/bin/bash', [path.join(projectDir, 'obs-launcher.sh'), ...args], {
      timeout,
      env: {
        PATH: `${sleepDir ? `${sleepDir}:` : ''}${bin}:/usr/bin:/bin`, HOME: home, FAKE_OBS: fakeObs,
        BOOT_SEC: noBootTime ? '' : String(boot),
        DOCK_LSTART: dockAgo === null ? '' : lstart(now - dockAgo),
        RUNNING_LOG: runningLog, OBS_PID: obsPid, OBS_LSTART: running ? lstart(now - running.startedAgo) : '', ...env,
      },
    });
    const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.startsWith('run_')).sort() : []);
    const archived = {};
    if (fs.existsSync(archive)) {
      for (const batch of fs.readdirSync(archive)) {
        for (const n of list(path.join(archive, batch))) archived[n] = fs.statSync(path.join(archive, batch, n)).mtimeMs / 1000;
      }
    }
    const openedFile = path.join(home, 'opened');
    let alive = null;
    if (obsPid) alive = /^[^Z\s]/.test(spawnSync('/bin/ps', ['-o', 'stat=', '-p', obsPid]).stdout.toString());
    const stateFile = path.join(support, 'es-mini-agent', 'obs-launcher-state.json');
    const argsFile = path.join(home, 'audio.args');
    const listed = fs.existsSync(argsFile) ? fs.readFileSync(argsFile, 'utf8').trim().split('\n') : [];
    const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
    return {
      out: r.stdout.toString(), err: r.stderr.toString(), status: r.status, boot, alive,
      left: list(sentinel), archived, state, listed,
      opened: fs.existsSync(openedFile) ? fs.readFileSync(openedFile, 'utf8').trim().split('\n') : [],
    };
  } finally {
    if (obsPid) { try { process.kill(Number(obsPid), 'SIGKILL'); } catch {} }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('OBS launcher force quits only a proven dialog-blocked process and no longer passes the removed flag', () => {
  const launcher = fs.readFileSync(path.join(projectDir, 'obs-launcher.sh'), 'utf8');
  assert.match(launcher, /kill -TERM "\$pid"/);
  assert.equal(launcher.match(/kill -KILL/g).length, 1);
  assert.doesNotMatch(launcher, /kill -9|pkill|killall|osascript/);
  assert.doesNotMatch(launcher, /--args|open[^\n]*--disable-shutdown-check/);
  assert.doesNotMatch(launcher, /\brm\b/);
});

test('power cut or restart: cold login archives the marker from before this boot and OBS starts with no dialog', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({ markers: { 'run_before-power-cut': -900 } });
  assert.deepEqual(r.left, []);
  assert.deepEqual(Object.keys(r.archived), ['run_before-power-cut']);
  assert.equal(r.archived['run_before-power-cut'], r.boot - 900, 'archive keeps the marker and its time');
  assert.match(r.out, /archived OBS crash marker run_before-power-cut .*before this boot/);
  assert.equal(r.opened.length, 1);
  assert.match(r.opened[0], /^OPENED (\/Applications\/OBS\.app|-a OBS)$/);
  assert.match(r.out, /OBS started with no Safe Mode dialog \(log 2099-01-01 00-00-00\.txt\)$/m);
  assert.doesNotMatch(r.out + r.err, /ALERT/);
  assert.equal(r.status, 0);
});

test('normal restart where OBS quit cleanly: no markers, nothing archived, OBS starts', LAUNCHER_ON_MAC, () => {
  const r = runLauncher();
  assert.deepEqual(r.archived, {});
  assert.doesNotMatch(r.out, /archived/);
  assert.equal(r.opened.length, 1);
  assert.match(r.out, /OBS started with no Safe Mode dialog/);
  assert.equal(r.status, 0);
});

test('crash during this boot: its marker is left, OBS is started once and the dialog raises an alert', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({ markers: { 'run_crashed-this-boot': 30 } });
  assert.deepEqual(r.left, ['run_crashed-this-boot']);
  assert.deepEqual(r.archived, {});
  assert.match(r.out, /leaving 1 OBS crash marker\(s\) .*written since this boot/);
  assert.equal(r.opened.length, 1, 'one launch attempt only');
  assert.match(r.out, /ALERT: OBS is waiting at the Safe Mode dialog \(log 2099-01-01 00-00-00\.txt\)\. Someone at the Mini must choose Run in Normal Mode/);
  assert.match(r.err, /ALERT: OBS is waiting at the Safe Mode dialog/);
  assert.equal(r.status, 1);
});

test('markers from before and since this boot: only the old one is archived', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({ markers: { 'run_before-power-cut': -60, 'run_crashed-this-boot': 45 } });
  assert.deepEqual(r.left, ['run_crashed-this-boot']);
  assert.deepEqual(Object.keys(r.archived), ['run_before-power-cut']);
  assert.match(r.out, /ALERT: OBS is waiting at the Safe Mode dialog/);
  assert.equal(r.opened.length, 1);
});

test('not a cold login (installer reloaded mid-day): markers are left as they are', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({ markers: { 'run_before-power-cut': -900 }, bootAgo: 9000, dockAgo: 7200 });
  assert.deepEqual(r.left, ['run_before-power-cut']);
  assert.deepEqual(r.archived, {});
  assert.match(r.out, /not a cold login \(7[0-9]{3} s after login; launcher reloaded or login time unknown\)/);
  assert.equal(r.opened.length, 1);
  assert.match(r.out, /ALERT: OBS is waiting at the Safe Mode dialog/);
});

test('login time or boot time unknown: markers are left as they are', LAUNCHER_ON_MAC, () => {
  const noDock = runLauncher({ markers: { 'run_before-power-cut': -900 }, dockAgo: null });
  assert.deepEqual(noDock.left, ['run_before-power-cut']);
  assert.match(noDock.out, /not a cold login \(launcher reloaded or login time unknown\)/);
  const noBoot = runLauncher({ markers: { 'run_before-power-cut': -900 }, noBootTime: true });
  assert.deepEqual(noBoot.left, ['run_before-power-cut']);
  assert.match(noBoot.out, /cannot read the boot time; leaving OBS crash markers as they are/);
});

test('a macOS-reopened OBS stuck at the dialog is stopped and relaunched after its markers are archived', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({
    markers: { 'run_before-power-cut': -900, 'run_reopened-by-macos': 78 },
    bootAgo: 120,
    running: { startedAgo: 45, log: '00:00:00.200: Crash or unclean shutdown detected\n' },
  });
  assert.equal(r.alive, false);
  assert.deepEqual(r.left, []);
  assert.deepEqual(Object.keys(r.archived).sort(), ['run_before-power-cut', 'run_reopened-by-macos']);
  assert.equal(r.opened.length, 1);
  assert.match(r.out, /dialog-blocked OBS exited and its markers were archived; starting a fresh OBS/);
  assert.equal(r.status, 0);
});

test('same-boot crash or extra marker does not allow recovery of a running OBS', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({
    markers: { run_crashed: 20, run_current: 78 }, bootAgo: 120,
    running: { startedAgo: 45, log: '00:00:00.200: Crash or unclean shutdown detected\n' },
  });
  assert.equal(r.alive, true);
  assert.deepEqual(r.opened, []);
  assert.deepEqual(r.left, ['run_crashed', 'run_current']);
  assert.equal(r.status, 1);
});

test('a reopened OBS that finished startup is never stopped, even with a preboot marker', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({
    markers: { 'run_before-power-cut': -900, 'run_reopened-by-macos': 78 }, bootAgo: 120,
    running: { startedAgo: 45, log: '00:00:00.200: Crash or unclean shutdown detected\n00:00:03.000: [Safe Mode] Normal launch selected\n00:00:03.100: Current Date/Time: x\n00:00:30.000: ==== Recording Start ===\n' },
  });
  assert.equal(r.alive, true);
  assert.deepEqual(r.opened, []);
  assert.deepEqual(r.left, ['run_before-power-cut', 'run_reopened-by-macos']);
  assert.equal(r.status, 0);
});

test('an OBS opened by hand right after login and recording is left alone with no alert', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({
    markers: { 'run_opened-by-hand': 20 },
    running: { startedAgo: 40, log: '00:00:00.200: Crash or unclean shutdown detected\n00:00:03.000: [Safe Mode] Normal launch selected, loading third-party plugins is enabled\n00:00:03.100: Current Date/Time: x\n00:00:30.000: ==== Recording Start ===\n' },
  });
  assert.equal(r.alive, true);
  assert.deepEqual(r.opened, []);
  assert.match(r.out, /OBS \(pid \d+\) got past the Safe Mode dialog: someone chose Run in Normal Mode/);
  assert.doesNotMatch(r.out + r.err, /ALERT/);
  assert.equal(r.status, 0);
});

test('someone at the Mini answers the dialog: Normal Mode is logged, Safe Mode raises an alert', LAUNCHER_ON_MAC, () => {
  const normal = runLauncher({ markers: { 'run_crashed-this-boot': 30 }, fakeObs: 'normal' });
  assert.match(normal.out, /OBS got past the Safe Mode dialog: someone chose Run in Normal Mode/);
  assert.equal(normal.status, 0);
  const safe = runLauncher({ markers: { 'run_crashed-this-boot': 30 }, fakeObs: 'safe' });
  assert.match(safe.out, /ALERT: OBS was started in Safe Mode by someone at the Mini: obs-websocket is off/);
  assert.equal(safe.status, 1);
});

test('OBS writes no new log, or stops at another prompt: alert, and an old log is not mistaken for this run', LAUNCHER_ON_MAC, () => {
  const silent = runLauncher({ fakeObs: 'silent' });
  assert.match(silent.out, /ALERT: OBS wrote no startup log within 90 s/);
  assert.equal(silent.opened.length, 1);
  const other = runLauncher({ fakeObs: 'other-prompt' });
  assert.match(other.out, /ALERT: OBS has not finished starting after 90 s and shows no Safe Mode dialog/);
});

const STUCK = '00:00:00.200: Crash or unclean shutdown detected\n';
const REOPENED = { markers: { 'run_before-power-cut': -900, 'run_reopened-by-macos': 78 }, bootAgo: 120, running: { startedAgo: 45, log: STUCK } };
// A `sleep` shim that appends to OBS's log after TERM was sent: something changes during the wait.
function sleepThatWrites(t, line) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'es-sleep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'sleep'), `#!/bin/sh
n=$(cat "${dir}/n" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${dir}/n"
[ $n -eq 3 ] && echo "${line}" >> "$RUNNING_LOG"
/bin/sleep 0.01
`, { mode: 0o755 });
  return dir;
}

test('dialog-blocked OBS that ignores TERM is force quit, its markers archived and one OBS started', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({ ...REOPENED, ignoreTerm: true });
  assert.equal(r.alive, false);
  assert.match(r.out, /ALERT: force quit dialog-blocked OBS \(pid \d+\) after TERM failed/);
  assert.deepEqual(r.left, []);
  assert.deepEqual(Object.keys(r.archived).sort(), ['run_before-power-cut', 'run_reopened-by-macos']);
  assert.equal(r.opened.length, 1);
  assert.equal(r.state.result, 'force_quit_recovered');
});

for (const [what, line] of [['finished starting', '00:00:09.000: Current Date/Time: x'], ['was answered by a person', '00:00:09.000: [Safe Mode] Normal launch selected']]) {
  test(`no force quit when OBS ${what} during the TERM wait`, LAUNCHER_ON_MAC, (t) => {
    const r = runLauncher({ ...REOPENED, ignoreTerm: true, sleepDir: sleepThatWrites(t, line) });
    assert.equal(r.alive, true);
    assert.match(r.out, /no longer proven stuck/);
    assert.deepEqual(r.opened, []);
    assert.equal(r.state.result, 'stuck_dialog');
  });
}

test('not a cold login: a dialog-blocked OBS is neither stopped nor force quit', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({ markers: { 'run_before-power-cut': -900, 'run_reopened-by-macos': 8902 }, bootAgo: 9000, dockAgo: 7200, ignoreTerm: true, running: { startedAgo: 98, log: STUCK } });
  assert.equal(r.alive, true);
  assert.deepEqual(r.opened, []);
  assert.equal(r.state.result, 'stuck_dialog');
});

test('--recover clears a crash from this boot at any time of day, and never a started OBS', LAUNCHER_ON_MAC, () => {
  const midDay = { bootAgo: 9000, dockAgo: 7200, args: ['--recover'], ignoreTerm: true };
  const stuck = runLauncher({ ...midDay, markers: { run_crashed: 100, run_now: 8902 }, running: { startedAgo: 98, log: STUCK } });
  assert.equal(stuck.alive, false);
  assert.deepEqual(stuck.left, []);
  assert.equal(stuck.opened.length, 1);
  assert.equal(stuck.state.result, 'force_quit_recovered');
  const ready = runLauncher({ ...midDay, markers: { run_now: 8902 }, running: { startedAgo: 98, log: '00:00:03.100: Current Date/Time: x\n' } });
  assert.equal(ready.alive, true);
  assert.deepEqual(ready.opened, []);
  assert.equal(ready.state.result, 'already_ready');
  const closed = runLauncher({ ...midDay, markers: { run_crashed: 100 } });
  assert.deepEqual(closed.left, []);
  assert.equal(closed.opened.length, 1);
  assert.equal(closed.state.result, 'started');
});

// Audit r3 G1: the clock set back after an earlier OBS run stuck at the dialog, so
// that run's log carries a later name and time than the running OBS's own.
const HEALTHY = '00:00:09.100: Current Date/Time: x\n00:00:30.000: ==== Recording Start ===\n';
const earlierStuck = (named) => ({ named, text: STUCK });
const MODES = {
  '--recover': { markers: { 'run_current': 78 }, bootAgo: 120, args: ['--recover'] },
  'a cold login': { markers: { 'run_before-power-cut': -900, 'run_current': 78 }, bootAgo: 120 },
};

function leftRunning(r) {
  assert.equal(r.alive, true, r.out);
  assert.doesNotMatch(r.out, /requesting a clean stop|force quit/);
  assert.deepEqual(r.opened, []);
  assert.ok(r.left.includes('run_current'), 'its marker stays');
  assert.deepEqual(r.archived, {});
}

for (const [mode, options] of Object.entries(MODES)) {
  for (const [when, named] of [['still in the future', 1800], ['passed by the clock again', -5]]) {
    test(`${mode}: an earlier stuck run's log ${when} does not get a recording OBS quit or reported stuck`, LAUNCHER_ON_MAC, () => {
      const r = runLauncher({ ...options, running: { startedAgo: 45, log: HEALTHY }, extraLogs: [earlierStuck(named)] });
      leftRunning(r);
      assert.equal(r.state.result, 'already_ready');
      assert.doesNotMatch(r.out + r.err, /ALERT/);
    });
  }

  test(`${mode}: the clock set back again, so the running OBS's log is older than its start: left alone`, LAUNCHER_ON_MAC, () => {
    const r = runLauncher({ ...options, running: { startedAgo: 45, log: HEALTHY, logWritten: -3600 }, extraLogs: [earlierStuck(1800)] });
    leftRunning(r);
    assert.equal(r.state.result, 'already_ready');
  });

  // No log: not opened yet, or deleted by OBS itself, which keeps 10 and drops the first by name.
  for (const [what, log] of [['is still empty', ''], ['is not there', null]]) {
    test(`${mode}: the running OBS's own log ${what}: another run's stuck log does not get it quit`, LAUNCHER_ON_MAC, () => {
      leftRunning(runLauncher({ ...options, running: { startedAgo: 45, log }, extraLogs: [earlierStuck(1800)] }));
    });
  }

  for (const [when, named] of [['still in the future', 1800], ['passed by the clock again', -5]]) {
    test(`${mode}: a really stuck OBS is still recovered with an earlier stuck run's log ${when}`, LAUNCHER_ON_MAC, () => {
      const r = runLauncher({
        ...options, ignoreTerm: true, running: { startedAgo: 45, log: STUCK },
        extraLogs: [earlierStuck(named), { named: -86400, text: HEALTHY }],
      });
      assert.equal(r.alive, false, r.out);
      assert.equal(r.opened.length, 1);
      assert.equal(r.state.result, 'force_quit_recovered');
      assert.deepEqual(r.left, []);
    });
  }
}

test('a really stuck OBS that opened its log 20 s after it started is still recovered', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({ ...MODES['a cold login'], running: { startedAgo: 45, log: STUCK, logNamed: 20 } });
  assert.equal(r.alive, false, r.out);
  assert.equal(r.state.result, 'recovered');
});

test('stuck logs named before OBS started or long after it, none of them its own: left alone', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({
    ...MODES['--recover'], running: { startedAgo: 45, log: null },
    extraLogs: [{ named: -600, written: -5, text: STUCK }, earlierStuck(1800)],
  });
  leftRunning(r);
  assert.equal(r.state.result, 'stuck_dialog', 'with no log of its own the report reads the newest');
});

test('a stuck log of its own that carries a time before OBS started is no proof', LAUNCHER_ON_MAC, () => {
  leftRunning(runLauncher({ ...MODES['--recover'], running: { startedAgo: 45, log: STUCK, logWritten: -3600 } }));
});

test('a recent log that cannot be read is no proof', LAUNCHER_ON_MAC, () => {
  leftRunning(runLauncher({
    ...MODES['--recover'], running: { startedAgo: 45, log: STUCK },
    extraLogs: [{ named: -600, written: -5, text: STUCK, mode: 0o000 }],
  }));
});

test('a log whose time cannot be read is no proof', LAUNCHER_ON_MAC, (t) => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'es-stat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Named 2000-01-01, so no other call of stat is changed.
  fs.writeFileSync(path.join(dir, 'stat'), '#!/bin/sh\ncase "$3" in */2000-01-01*) exit 1 ;; esac\nexec /usr/bin/stat "$@"\n', { mode: 0o755 });
  const noon = Math.floor(new Date(2000, 0, 1, 12).getTime() / 1000) - Math.floor(Date.now() / 1000);
  leftRunning(runLauncher({ ...MODES['--recover'], running: { startedAgo: 45, log: STUCK }, extraLogs: [earlierStuck(noon)], sleepDir: dir }));
});

// The new log's name sorts before the stuck one's, as after a clock set back.
test('no force quit when a log that is past startup shows up during the TERM wait', LAUNCHER_ON_MAC, (t) => {
  const dir = realSleep(t);
  fs.writeFileSync(path.join(dir, 'sleep'), `#!/bin/sh
n=$(cat "${dir}/n" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${dir}/n"
[ $n -eq 3 ] && echo "00:00:09.000: Current Date/Time: x" > "$HOME/Library/Application Support/obs-studio/logs/2000-01-01 00-00-00.txt"
/bin/sleep 0.01
`, { mode: 0o755 });
  const r = runLauncher({ ...MODES['a cold login'], ignoreTerm: true, running: { startedAgo: 45, log: STUCK }, sleepDir: dir });
  assert.equal(r.alive, true, r.out);
  assert.match(r.out, /requesting a clean stop/);
  assert.match(r.out, /no longer proven stuck/);
  assert.deepEqual(r.opened, []);
  assert.equal(r.state.result, 'stuck_dialog');
});

test('mid-day, with no --recover: the report of a running OBS reads its own log, not an earlier stuck one', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({ bootAgo: 9000, dockAgo: 7200, running: { startedAgo: 98, log: HEALTHY }, extraLogs: [earlierStuck(1800)] });
  assert.equal(r.alive, true);
  assert.equal(r.state.result, 'already_ready', r.out);
  assert.doesNotMatch(r.out + r.err, /ALERT/);
});

test('cold login waits for the audio devices OBS uses, then opens OBS either way', LAUNCHER_ON_MAC, (t) => {
  const env = { ES_OBS_AUDIO_DEVICES: 'EVO8,Room Loopback' };
  const there = runLauncher({ env, devices: [['EVO8', 'Room Loopback']] });
  assert.equal(there.state.aud, 'ok');
  const late = runLauncher({ env, devices: [['EVO8'], ['EVO8'], ['EVO8', 'Room Loopback']] });
  assert.equal(late.state.aud, 'waited');
  assert.equal(late.opened.length, 1);
  // A real sleep: the limit is time waited, so a shortened one would list hundreds of times.
  const never = runLauncher({ env: { ...env, ES_OBS_AUDIO_WAIT_S: '6' }, devices: [['EVO8']], sleepDir: realSleep(t) });
  assert.equal(never.state.aud, 'missing');
  assert.equal(never.state.missing, 'Room Loopback');
  assert.equal(never.opened.length, 1);
  assert.equal(never.state.result, 'started');
});

// Audit r1 F2: the listings count against the wait, however long each takes. These count the
// listings rather than time the run, so a busy Mac does not fail them. `sleep` is the real one.
function realSleep(t) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'es-sleep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'sleep'), '#!/bin/sh\nexec /bin/sleep "$@"\n', { mode: 0o755 });
  return dir;
}

test('slow device listings count against the audio wait', LAUNCHER_ON_MAC, (t) => {
  const r = runLauncher({ env: { ES_OBS_AUDIO_DEVICES: 'EVO8', ES_OBS_AUDIO_WAIT_S: '6' }, listing: '/bin/sleep 5', devices: [['Other']], sleepDir: realSleep(t) });
  // 5 s each against a 6 s limit: the first, and at most one more.
  assert.ok(r.listed.length <= 2, r.listed.join(' | '));
  assert.ok(r.listed.every((args) => /^-timeout ([3-9]|10) SPAudioDataType$/.test(args)), r.listed.join(' | '));
  assert.equal(r.state.missing, 'EVO8');
  assert.equal(r.opened.length, 1);
  assert.ok(Number(r.out.match(/audio: missing EVO8 after (\d+) s/)[1]) >= 6, r.out);
});

for (const [what, listing] of [['hangs', '/bin/sleep 60'], ['hangs and ignores TERM', "trap '' TERM; /bin/sleep 60"]]) {
  test(`a device listing that ${what} is given up on, and OBS is still opened`, LAUNCHER_ON_MAC, (t) => {
    const from = Date.now();
    const r = runLauncher({ env: { ES_OBS_AUDIO_DEVICES: 'EVO8', ES_OBS_AUDIO_WAIT_S: '4' }, listing, sleepDir: realSleep(t) });
    // Waiting for even one listing to end would take 60 s.
    assert.ok(Date.now() - from < 50_000, `took ${Date.now() - from} ms`);
    assert.equal(r.listed.length, 1);
    assert.equal(r.opened.length, 1);
    assert.equal(r.state.aud, 'missing');
    assert.match(r.out, /macOS never answered with a device list/);
  });
}

// Audit r2 F-B: bash's SECONDS follows the Mac's clock. This steps it from inside the
// launcher's own shell, once, after the first `sleep $JUMP_AFTER` (0.2: while a listing
// runs; 2: between two listings). The Mac's clock is never touched.
function clockJump(t, after, by) {
  const dir = realSleep(t);
  const file = path.join(dir, 'jump.sh');
  fs.writeFileSync(file, `sleep() {
  command sleep "$@"
  if [ "$1" = ${after} ] && [ -z "\${jumped:-}" ]; then jumped=1; SECONDS=$((SECONDS + (${by}))); echo "clock jumped" >&2; fi
}
`);
  return { sleepDir: dir, env: { BASH_ENV: file }, timeout: 40_000 };
}

function jumped(t, after, by, { env, ...options }) {
  const jump = clockJump(t, after, by);
  const r = runLauncher({ ...options, ...jump, env: { ...env, ...jump.env } });
  assert.match(r.err, /clock jumped/);
  assert.equal(r.opened.length, 1, `OBS was not opened:\n${r.out}`);
  return r;
}

for (const [way, by] of [['back', -3600], ['forward', 3600]]) {
  test(`the clock jumps ${way} between two device listings: the audio wait keeps its length`, LAUNCHER_ON_MAC, (t) => {
    const env = { ES_OBS_AUDIO_DEVICES: 'EVO8', ES_OBS_AUDIO_WAIT_S: '8' };
    const late = jumped(t, 2, by, { env, devices: [['Other'], ['Other'], ['EVO8']] });
    assert.equal(late.state.aud, 'waited', late.out);
    const never = jumped(t, 2, by, { env, devices: [['Other']] });
    assert.equal(never.state.missing, 'EVO8');
    const seconds = Number(never.out.match(/audio: missing EVO8 after (\d+) s/)[1]);
    assert.ok(seconds >= 8 && seconds <= 14, never.out);
  });

  test(`the clock jumps ${way} while a device listing runs: it is neither cut short nor waited on for good`, LAUNCHER_ON_MAC, (t) => {
    const env = { ES_OBS_AUDIO_DEVICES: 'EVO8', ES_OBS_AUDIO_WAIT_S: '8' };
    const slow = jumped(t, 0.2, by, { env, listing: '/bin/sleep 1', devices: [['EVO8']] });
    assert.equal(slow.state.aud, 'ok', slow.out);
    const hung = jumped(t, 0.2, by, { env: { ...env, ES_OBS_AUDIO_WAIT_S: '4' }, listing: '/bin/sleep 60' });
    assert.equal(hung.state.aud, 'missing', hung.out);
    assert.equal(hung.listed.length, 1);
  });
}

test('the clock is set back as OBS starts: its own log is still read, not reported as missing', LAUNCHER_ON_MAC, () => {
  const stamp = execFileSync('/bin/date', ['-r', String(Math.floor(Date.now() / 1000) - 3600), '+%Y%m%d%H%M.%S']).toString().trim();
  const r = runLauncher({ env: { LOG_STAMP: stamp } });
  assert.equal(r.opened.length, 1);
  assert.equal(r.state.result, 'started', r.out);
  assert.equal(r.err, '');
});

test('a listing with no answer does not undo the devices an earlier one showed', LAUNCHER_ON_MAC, (t) => {
  const r = runLauncher({ env: { ES_OBS_AUDIO_DEVICES: 'EVO8,Room Loopback', ES_OBS_AUDIO_WAIT_S: '8' }, devices: [['EVO8'], []], sleepDir: realSleep(t) });
  assert.ok(r.listed.length >= 2, 'a later listing answered nothing');
  assert.equal(r.state.missing, 'Room Loopback');
});

test('audio device names come from what OBS logged the last time it opened them', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({ env: { ES_OBS_AUDIO_WAIT_S: '4' }, devices: [['Other']], oldLogText: "08:00:00.000: coreaudio: Device 'EVO8' [48000 Hz] initialized\n" });
  assert.equal(r.state.missing, 'EVO8');
});

test('outside a cold login there is no audio wait and aud stays unknown', LAUNCHER_ON_MAC, () => {
  const r = runLauncher({ bootAgo: 9000, dockAgo: 7200, env: { ES_OBS_AUDIO_DEVICES: 'EVO8' } });
  assert.equal(r.state.result, 'started');
  assert.equal(r.state.aud, null);
});

test('agent release version is 2026.12.29-1 (server.js and package.json; standard install)', () => {
  const server = fs.readFileSync(path.join(projectDir, 'server.js'), 'utf8');
  assert.match(server, /const AGENT_VERSION = '2026\.12\.29-1';/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8')).version, '2026.12.29-1');
});

test('modules.txt ships every local module server.js needs, followed through every require', () => {
  const manifest = new Set(fs.readFileSync(path.join(projectDir, 'modules.txt'), 'utf8')
    .split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean));
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    const src = fs.readFileSync(path.join(projectDir, name), 'utf8');
    for (const m of src.matchAll(/require\(\s*['"]\.\/([A-Za-z0-9._-]+?)(?:\.js)?['"]\s*\)/g)) visit(m[1] + '.js');
  };
  visit('server.js');
  assert.ok(seen.has('webhook-outbox.js') && seen.has('heartbeat-state.js'), 'Build 45 modules are reached');
  assert.deepEqual([...seen].filter((name) => !manifest.has(name)).sort(), []);
});

test('modules.txt lists every module server.js requires above server.js (self-update copies in list order)', () => {
  const list = fs.readFileSync(path.join(projectDir, 'modules.txt'), 'utf8')
    .split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);
  const server = fs.readFileSync(path.join(projectDir, 'server.js'), 'utf8');
  const required = [...server.matchAll(/require\(\s*['"]\.\/([A-Za-z0-9._-]+?)(?:\.js)?['"]\s*\)/g)].map((m) => m[1] + '.js');
  assert.ok(required.includes('remote-access.js'));
  assert.deepEqual(required.filter((name) => !(list.indexOf(name) >= 0 && list.indexOf(name) < list.indexOf('server.js'))), []);
});

test('modules.txt: every module sits after the local modules it requires, server.js last (an update cut off half-way still starts)', () => {
  const list = fs.readFileSync(path.join(projectDir, 'modules.txt'), 'utf8')
    .split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);
  assert.equal(list[list.length - 1], 'server.js');
  const late = [];
  list.forEach((name, at) => {
    const src = fs.readFileSync(path.join(projectDir, name), 'utf8');
    // Requires at any depth of the file count, lazy ones too.
    for (const m of src.matchAll(/require\(\s*['"]\.\/([A-Za-z0-9._-]+?)(?:\.js)?['"]\s*\)/g)) {
      const needs = list.indexOf(m[1] + '.js');
      if (needs < 0 || needs > at) late.push(`${name} requires ${m[1]}.js`);
    }
  });
  assert.deepEqual(late, []);
});

test('modules.txt ships the Build 42 modules server.js requires', () => {
  const manifest = fs.readFileSync(path.join(projectDir, 'modules.txt'), 'utf8');
  for (const name of ['audio-check.js', 'audio-health.js', 'watch-rendition.js']) assert.match(manifest, new RegExp('^' + name.replace('.', '\\.') + '$', 'm'));
});

test('installer v2 has no fixed env-key list (power strip keys are carried like every other key) and modules.txt ships power.js', () => {
  const install = fs.readFileSync(path.join(projectDir, 'install.sh'), 'utf8');
  const manifest = fs.readFileSync(path.join(projectDir, 'modules.txt'), 'utf8');
  // v1 rebuilt the plist from a heredoc of 22 keys; v2 keeps the live EnvironmentVariables dict.
  for (const key of ['POWER_STRIP_URL', 'POWER_STRIP_USER', 'POWER_STRIP_PASS', 'POWER_OUTLETS_SWITCHABLE']) {
    assert.doesNotMatch(install, new RegExp(`<key>${key}</key>`));
  }
  assert.match(install, /plutil -convert json -o "\$WORK\/old\.json" "\$PL"/);
  assert.match(manifest, /^power\.js$/m);
  // The carry-over itself (every key and value, unknown keys included) is proven in install-v2.test.js (a).
});

test('modules.txt lists only .js runtime modules (deployed self-update rejects anything else)', () => {
  const manifest = fs.readFileSync(path.join(projectDir, 'modules.txt'), 'utf8')
    .split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);
  assert.ok(manifest.length > 0);
  assert.deepEqual(manifest.filter((m) => !/^[A-Za-z0-9._-]+\.js$/.test(m)), []);
});

test('OBS launcher runs from Application Support, never ~/Documents (launchd bash gets EPERM there)', () => {
  const os = require('node:os');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'es-mini-obs-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'es-mini-bin-'));
  try {
    fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
    fs.writeFileSync(path.join(bin, 'launchctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    // Never touch the real user's loginwindow defaults from a test.
    fs.writeFileSync(path.join(bin, 'defaults'), '#!/bin/sh\necho "defaults $*" >> "$HOME/defaults.log"\nexit 0\n', { mode: 0o755 });
    const install = fs.readFileSync(path.join(projectDir, 'install.sh'), 'utf8');
    const start = install.indexOf('# ---------- optional OBS login launcher ----------');
    const end = install.indexOf('# ---------- end OBS login launcher ----------');
    assert.ok(start > 0 && end > start);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'es-mini-work-'));
    const script = `set -euo pipefail
ok() { :; }; warn() { :; }; err() { echo "$*" >&2; }
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
APP_SUPPORT="$HOME/Library/Application Support/es-mini-agent"
WORK=${JSON.stringify(work)}
${install.slice(start, end)}
install_obs_launcher ${JSON.stringify(projectDir)}`;
    execFileSync('/bin/bash', ['-c', script], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: home } });
    fs.rmSync(work, { recursive: true, force: true });
    const plist = fs.readFileSync(path.join(home, 'Library', 'LaunchAgents', 'com.es.obs-launcher.plist'), 'utf8');
    const dir = path.join(home, 'Library', 'Application Support', 'es-mini-agent');
    assert.ok(plist.includes(`<string>${dir}/obs-launcher.sh</string>`));
    assert.ok(plist.includes(`<string>${dir}/obs-launcher.error.log</string>`));
    assert.doesNotMatch(plist, /Documents|__LAUNCHER_DIR__/);
    assert.ok(fs.statSync(path.join(dir, 'obs-launcher.sh')).mode & 0o100);
    assert.match(fs.readFileSync(path.join(home, 'defaults.log'), 'utf8'), /TALLogoutSavesState -bool false/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  }
});
