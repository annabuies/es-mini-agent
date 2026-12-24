'use strict';

// Remote access to a studio Mini without a visit: Tailscale in userspace mode, run as
// the Mini's own user (no root, no admin password). Queued through the relay as op
// `remote_access`, action `setup` | `status` | `remove`. See docs/REMOTE-ACCESS.md.
//
// The one rule that shapes this file: whoever opens the sign-in URL decides which
// tailnet the Mini joins. So the daemon is always brought up with --shields-up (it
// accepts no incoming connection), and shields are lowered only after `status --json`
// shows the expected login. Another login is logged out and its state deleted. If this
// process is not running when the URL is opened, shields simply stay up.
//
// The sign-in URL goes into setup's result only: never into a log line here, and the
// daemon runs with its own logging off (see plistText).

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

const TAILSCALE_VERSION = '1.106.7';
// Homebrew's arm64_sequoia bottle of tailscale 1.106.7 (two self-contained binaries,
// minimum macOS 15). The sha256 is also the blob's address in the registry.
const BOTTLE_SHA256 = 'b52ac0f4713fe7d1c95e6d3528cc366194989803a58f794715c3507650aafec9';
const MIN_DARWIN_MAJOR = 24; // macOS 15
const DEFAULT_REGISTRY_URL = 'https://ghcr.io';
const BOTTLE_REPO = 'homebrew/core/tailscale';
const LABEL = 'com.es.remote-access';
const MAX_DOWNLOAD_BYTES = 60 * 1024 * 1024; // the bottle is 15.7 MB
const DOWNLOAD_DEADLINE_MS = 5 * 60 * 1000;
const CLI_TIMEOUT_MS = 10000;
const DAEMON_WAIT_MS = 20000;
const SIGN_IN_WAIT_MS = 30000;
const PORT_PROBE_MS = 1000;
const WATCH_PENDING_MS = 10000;
const WATCH_STEADY_MS = 60000;
const SIGN_IN_URL_RE = /^https:\/\/login\.tailscale\.com\/[A-Za-z0-9/_-]+$/;
// An email, or Tailscale's "name@github" form.
const LOGIN_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}$/;
const TAILNET_RE = /^[A-Za-z0-9._%+@-]{1,190}$/;

const MISSING = 'missing';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Error text can quote a CLI's own output, which can quote the sign-in URL.
function safeDetail(value) {
  return String((value && value.message) || value || '').replace(/https?:\/\/\S+/g, '<url>').slice(0, 200);
}

function hostnameFor(buildingId) {
  const name = String(buildingId || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  return name || 'es-mini';
}

function run(file, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || (err && err.message) || '') });
    });
  });
}

function portAnswers(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (answer) => { socket.destroy(); resolve(answer); };
    socket.setTimeout(PORT_PROBE_MS, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

// Who the node is signed in as, from `tailscale status --json`; nulls when unknown.
function identityOf(st) {
  const self = st && st.Self;
  const user = self && self.UserID && st.User ? st.User[String(self.UserID)] : null;
  return {
    login: user && typeof user.LoginName === 'string' && user.LoginName ? user.LoginName.toLowerCase() : null,
    tailnet: st && st.CurrentTailnet && typeof st.CurrentTailnet.Name === 'string' && st.CurrentTailnet.Name
      ? st.CurrentTailnet.Name.toLowerCase() : null,
  };
}

// 'match' | 'mismatch' | 'unknown'
function accountCheck(st, config) {
  const { login, tailnet } = identityOf(st);
  if (!login) return 'unknown';
  if (login !== config.expect_login) return 'mismatch';
  if (config.expect_tailnet) {
    if (!tailnet) return 'unknown';
    if (tailnet !== config.expect_tailnet) return 'mismatch';
  }
  return 'match';
}

function createRemoteAccess(options) {
  const o = options || {};
  const home = o.homeDir || os.homedir();
  const dir = o.dir || path.join(home, 'Library', 'Application Support', 'es-remote-access');
  const launchAgentsDir = o.launchAgentsDir || path.join(home, 'Library', 'LaunchAgents');
  const launchctl = o.launchctl || '/bin/launchctl';
  const registryUrl = (o.registryUrl || DEFAULT_REGISTRY_URL).replace(/\/$/, '');
  const sha256 = o.sha256 || BOTTLE_SHA256;
  const version = o.version || TAILSCALE_VERSION;
  const platform = o.platform || `${process.platform}-${process.arch}`;
  const darwinMajor = o.darwinMajor || Number.parseInt(os.release(), 10);
  const hostname = hostnameFor(o.buildingId);
  const busyReason = o.busyReason || (() => null);
  const log = o.log || ((line) => console.log('[es-mini-agent] [remote-access] ' + line));
  const ports = o.ports || [5900, 22];
  const signInWaitMs = o.signInWaitMs || SIGN_IN_WAIT_MS;
  const daemonWaitMs = o.daemonWaitMs || DAEMON_WAIT_MS;
  const downloadDeadlineMs = o.downloadDeadlineMs || DOWNLOAD_DEADLINE_MS;
  const maxDownloadBytes = o.maxDownloadBytes || MAX_DOWNLOAD_BYTES;

  const binDir = path.join(dir, 'bin');
  const tailscale = path.join(binDir, 'tailscale');
  const tailscaled = path.join(binDir, 'tailscaled');
  const stateDir = path.join(dir, 'state');
  const socketPath = path.join(dir, 'tailscaled.sock');
  const configPath = path.join(dir, 'config.json');
  const downloadDir = path.join(dir, 'download');
  const logsDir = path.join(dir, 'logs');
  const plistPath = path.join(launchAgentsDir, LABEL + '.plist');

  let changing = null; // 'setup' | 'remove' while one of them runs
  let chain = Promise.resolve();
  let watchTimer = null;
  let watching = false;
  let cached = null; // the heartbeat's value; null = never set up

  // Everything that changes the daemon or the config runs one at a time.
  function withLock(fn) {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  }

  function readConfig() {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      return parsed && typeof parsed.expect_login === 'string' ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  async function writeConfig(config) {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsp.writeFile(configPath + '.tmp', JSON.stringify(config) + '\n', { mode: 0o600 });
    await fsp.rename(configPath + '.tmp', configPath);
  }

  const cli = (args, timeoutMs) => run(tailscale, ['--socket=' + socketPath, ...args], timeoutMs || CLI_TIMEOUT_MS);

  async function cliJson(args) {
    const result = await cli(args);
    try {
      const parsed = JSON.parse(result.stdout);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  const readStatus = async () => (fs.existsSync(tailscale) ? cliJson(['status', '--json']) : null);
  async function shieldsUp() {
    const prefs = await cliJson(['debug', 'prefs']);
    return prefs && typeof prefs.ShieldsUp === 'boolean' ? prefs.ShieldsUp : null;
  }
  const setShields = async (up) => (await cli(['set', '--shields-up=' + (up ? 'true' : 'false')])).ok;

  const isLoaded = async () => (await run(launchctl, ['list', LABEL], CLI_TIMEOUT_MS)).ok;

  async function unload() {
    if (fs.existsSync(plistPath)) await run(launchctl, ['unload', plistPath], CLI_TIMEOUT_MS);
    // By label too: it needs no plist, so a failed unload can be tried again later.
    if (await isLoaded()) await run(launchctl, ['remove', LABEL], CLI_TIMEOUT_MS);
  }

  // Stops the daemon for good: unloaded now, and no plist left for the next login.
  async function stopDaemon() {
    await unload();
    await fsp.rm(plistPath, { force: true });
    // A daemon that would not unload keeps its socket: it is the only way to reach it.
    if (!(await isLoaded())) await fsp.rm(socketPath, { force: true });
  }

  function plistText() {
    const args = [tailscaled, '--tun=userspace-networking', '--statedir=' + stateDir, '--socket=' + socketPath];
    // The daemon prints the sign-in URL. Its output is discarded, and TS_NO_LOGS_NO_SUPPORT
    // stops its own log files and their upload. TS_LOGS_DIR (used only if it exists) keeps
    // the little it still writes there inside our folder, so `remove` deletes it.
    return '<?xml version="1.0" encoding="UTF-8"?>\n'
      + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
      + '<plist version="1.0"><dict>\n'
      + `<key>Label</key><string>${LABEL}</string>\n`
      + '<key>ProgramArguments</key><array>\n'
      + args.map((a) => `<string>${xmlEscape(a)}</string>\n`).join('')
      + '</array>\n'
      + '<key>EnvironmentVariables</key><dict>\n'
      + '<key>TS_NO_LOGS_NO_SUPPORT</key><string>true</string>\n'
      + `<key>TS_LOGS_DIR</key><string>${xmlEscape(logsDir)}</string>\n`
      + '</dict>\n'
      + '<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n'
      + '<key>ProcessType</key><string>Background</string>\n'
      + '<key>StandardOutPath</key><string>/dev/null</string>\n'
      + '<key>StandardErrorPath</key><string>/dev/null</string>\n'
      + '</dict></plist>\n';
  }

  async function installedVersion() {
    if (!fs.existsSync(tailscale) || !fs.existsSync(tailscaled)) return null;
    const result = await run(tailscale, ['--version'], CLI_TIMEOUT_MS);
    const first = result.stdout.split('\n')[0].trim();
    return result.ok && first ? first : null;
  }

  // ---------- download ----------

  class Refusal extends Error {
    constructor(reason, detail) {
      super(detail || reason);
      this.reason = reason;
    }
  }

  function refuseIfBusy() {
    const reason = busyReason();
    if (reason) throw new Refusal('busy', reason);
  }

  async function downloadBottle(target) {
    const signal = AbortSignal.timeout(downloadDeadlineMs);
    const tokenRes = await fetch(`${registryUrl}/token?service=ghcr.io&scope=repository:${BOTTLE_REPO}:pull`, { signal });
    if (!tokenRes.ok) throw new Refusal('download_failed', `token HTTP ${tokenRes.status}`);
    const token = (await tokenRes.json().catch(() => ({}))).token;
    if (!token) throw new Refusal('download_failed', 'no anonymous token');
    const res = await fetch(`${registryUrl}/v2/${BOTTLE_REPO}/blobs/sha256:${sha256}`, {
      headers: { Authorization: 'Bearer ' + token, 'User-Agent': 'es-mini-agent' },
      signal,
    });
    if (!res.ok || !res.body) throw new Refusal('download_failed', `blob HTTP ${res.status}`);
    const hash = crypto.createHash('sha256');
    const file = await fsp.open(target, 'w', 0o600);
    let size = 0;
    try {
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > maxDownloadBytes) throw new Refusal('download_too_large');
        refuseIfBusy(); // a take that starts mid-download gets the network back
        hash.update(chunk);
        await file.write(chunk);
      }
    } finally {
      await file.close();
    }
    if (hash.digest('hex') !== sha256) throw new Refusal('hash_mismatch', `${size} bytes did not match the pinned sha256`);
  }

  // Returns true when the binaries were replaced.
  async function ensureBinaries() {
    if (await installedVersion() === version) return false;
    await fsp.rm(downloadDir, { recursive: true, force: true });
    await fsp.mkdir(downloadDir, { recursive: true, mode: 0o700 });
    try {
      const blob = path.join(downloadDir, 'bottle.tar.gz');
      try {
        await downloadBottle(blob);
      } catch (e) {
        throw e instanceof Refusal ? e : new Refusal('download_failed', safeDetail(e));
      }
      refuseIfBusy();
      const names = ['tailscale', 'tailscaled'];
      const members = names.map((n) => `tailscale/${version}/bin/${n}`);
      const tar = await run('/usr/bin/tar', ['-xzf', blob, '-C', downloadDir, ...members], 60000);
      if (!tar.ok) throw new Refusal('extract_failed', safeDetail(tar.stderr));
      await fsp.mkdir(binDir, { recursive: true, mode: 0o700 });
      for (let i = 0; i < names.length; i += 1) {
        const from = path.join(downloadDir, members[i]);
        if (!(await fsp.lstat(from)).isFile()) throw new Refusal('extract_failed', `${names[i]} is not a regular file`);
        await fsp.chmod(from, 0o755);
        const check = await run(from, ['--version'], CLI_TIMEOUT_MS);
        if (!check.ok || check.stdout.split('\n')[0].trim() !== version) {
          throw new Refusal('version_check_failed', safeDetail(check.stderr || check.stdout));
        }
      }
      for (let i = 0; i < names.length; i += 1) {
        await fsp.rename(path.join(downloadDir, members[i]), path.join(binDir, names[i]));
      }
      return true;
    } finally {
      await fsp.rm(downloadDir, { recursive: true, force: true });
    }
  }

  // ---------- account guard ----------

  async function rejectAccount(config) {
    await setShields(true);
    const shielded = (await shieldsUp()) === true;
    const logout = await cli(['logout'], 15000);
    await stopDaemon();
    const notDone = [];
    if (!shielded) notDone.push('shields_up');
    if (await isLoaded()) notDone.push('unload');
    // Deleting the state removes the node key even when logout could not reach Tailscale.
    await fsp.rm(stateDir, { recursive: true, force: true });
    await writeConfig({ ...config, blocked: 'wrong_account', ...(notDone.length ? { not_done: notDone } : {}) });
    cached = 'wrong_account';
    log(`signed in to another account: ${logout.ok ? 'logged out' : 'logout failed, local key deleted'}, ${notDone.length ? 'NOT DONE: ' + notDone.join(',') : 'daemon stopped'}`);
  }

  // What the wrong-account path could not do, for the result; empty when it all worked.
  function notDoneFields() {
    const config = readConfig();
    return config && config.blocked && config.not_done ? { not_done: config.not_done } : {};
  }

  // Looks at who the node is signed in as and moves the shields to match. Returns
  // { state, st, verified }. Call only under the lock.
  async function enforce(config) {
    const st = await readStatus();
    if (!st) return { state: 'down', st: null, verified: false };
    const account = accountCheck(st, config);
    if (account === 'mismatch') {
      await rejectAccount(config);
      return { state: 'wrong_account', st, verified: false };
    }
    const backend = st.BackendState;
    if (account === 'match' && backend === 'Running') {
      if (await shieldsUp() !== false && !(await setShields(false))) {
        return { state: 'unverified', st, verified: false };
      }
      return { state: 'connected', st, verified: true };
    }
    // Signed out, expired or unreadable: close up, so a later sign-in starts closed.
    // 'Starting' and 'Stopped' after a reboot keep what a verified login left behind.
    if (backend === 'NeedsLogin' || backend === 'NeedsMachineAuth' || backend === 'Running') {
      if (await shieldsUp() !== true) await setShields(true);
    }
    if (backend === 'NeedsLogin') return { state: 'sign_in_needed', st, verified: false };
    if (backend === 'NeedsMachineAuth') return { state: 'needs_approval', st, verified: false };
    return { state: 'unverified', st, verified: false };
  }

  const signInUrl = (st) => (st && typeof st.AuthURL === 'string' && SIGN_IN_URL_RE.test(st.AuthURL) ? st.AuthURL : null);

  async function waitForStatus(ms, ready) {
    const deadline = Date.now() + ms;
    for (;;) {
      const st = await readStatus();
      if (st && ready(st)) return st;
      if (Date.now() >= deadline) return st;
      await sleep(250);
    }
  }

  const PREF_FLAGS = () => ['--hostname=' + hostname, '--accept-dns=false', '--accept-routes=false',
    '--ssh=false', '--advertise-routes=', '--advertise-exit-node=false', '--exit-node='];

  // `up` waits for the sign-in, so it is left running only until the URL appears.
  // The daemon keeps the pending login after the command is gone.
  async function requestSignIn() {
    const child = spawn(tailscale, ['--socket=' + socketPath, 'up', '--reset', '--shields-up=true',
      ...PREF_FLAGS(), '--timeout=' + Math.ceil(signInWaitMs / 1000) + 's'], { stdio: 'ignore' });
    let exited = false;
    child.on('exit', () => { exited = true; });
    child.on('error', () => { exited = true; });
    try {
      const deadline = Date.now() + signInWaitMs;
      for (;;) {
        const st = await readStatus();
        if (st && (signInUrl(st) || st.BackendState === 'Running' || st.BackendState === 'NeedsMachineAuth')) return st;
        if (exited || Date.now() >= deadline) return st;
        await sleep(250);
      }
    } finally {
      if (!exited) child.kill('SIGKILL');
    }
  }

  // ---------- actions ----------

  async function setup(payload) {
    const expectLogin = typeof payload.expect_login === 'string' ? payload.expect_login.trim().toLowerCase() : '';
    if (!LOGIN_RE.test(expectLogin)) return { ok: false, reason: 'bad_expect_login' };
    let expectTailnet = null;
    if (payload.expect_tailnet !== undefined && payload.expect_tailnet !== null) {
      expectTailnet = String(payload.expect_tailnet).trim().toLowerCase();
      if (!TAILNET_RE.test(expectTailnet)) return { ok: false, reason: 'bad_expect_tailnet' };
    }
    refuseIfBusy();
    if (platform !== 'darwin-arm64') return { ok: false, reason: 'unsupported_arch', detail: `needs an Apple silicon Mac, this is ${platform}` };
    if (!(darwinMajor >= MIN_DARWIN_MAJOR)) return { ok: false, reason: 'macos_too_old', detail: `needs macOS 15 or later (Darwin ${MIN_DARWIN_MAJOR}), this is Darwin ${darwinMajor}` };

    cached = 'setting_up';
    const replaced = await ensureBinaries();
    refuseIfBusy();

    const config = { expect_login: expectLogin };
    if (expectTailnet) config.expect_tailnet = expectTailnet;
    await writeConfig(config); // before the daemon: the guard must know whom to expect
    await fsp.mkdir(stateDir, { recursive: true, mode: 0o700 });
    await fsp.chmod(stateDir, 0o700);
    await fsp.mkdir(launchAgentsDir, { recursive: true });
    await fsp.mkdir(logsDir, { recursive: true, mode: 0o700 }); // before the daemon starts

    const plist = plistText();
    let current = null;
    try { current = await fsp.readFile(plistPath, 'utf8'); } catch (_) { /* first setup */ }
    if (replaced || current !== plist || !(await isLoaded())) {
      await unload();
      await fsp.writeFile(plistPath, plist, { mode: 0o644 });
      const load = await run(launchctl, ['load', plistPath], CLI_TIMEOUT_MS);
      if (!load.ok || !(await isLoaded())) throw new Refusal('launchctl_load_failed', safeDetail(load.stderr));
    }
    const first = await waitForStatus(daemonWaitMs, (st) => !!st.BackendState && st.BackendState !== 'NoState' && st.BackendState !== 'Starting');
    if (!first) throw new Refusal('daemon_not_answering');

    let outcome = await enforce(config);
    if (outcome.state === 'wrong_account') return { ok: false, reason: 'wrong_account', state: 'wrong_account', connected: false, ...notDoneFields() };
    if (outcome.state === 'connected') {
      const set = await cli(['set', ...PREF_FLAGS()]);
      if (!set.ok) return { ok: false, reason: 'settings_failed', detail: safeDetail(set.stderr), state: 'connected', connected: true };
      return { ok: true, state: 'connected', connected: true };
    }

    const asked = await requestSignIn();
    outcome = await enforce(config);
    if (outcome.state === 'wrong_account') return { ok: false, reason: 'wrong_account', state: 'wrong_account', connected: false, ...notDoneFields() };
    if (outcome.state === 'connected') return { ok: true, state: 'connected', connected: true };
    const url = signInUrl(outcome.st) || signInUrl(asked);
    if (outcome.state === 'sign_in_needed' && url) {
      return { ok: true, state: 'sign_in_needed', connected: false, sign_in_url: url };
    }
    if (outcome.state === 'needs_approval') return { ok: true, state: 'needs_approval', connected: false };
    return { ok: false, reason: 'no_sign_in_url', state: outcome.state, connected: false, backend_state: (outcome.st && outcome.st.BackendState) || MISSING };
  }

  async function status() {
    const config = readConfig();
    const idle = changing === 'setup' ? 'setting_up' : 'not_set_up';
    let outcome = { state: config ? 'down' : idle, st: null, verified: false };
    if (config && config.blocked) {
      outcome.state = config.blocked;
    } else if (config && changing) {
      outcome = { state: 'setting_up', st: await readStatus(), verified: false };
    } else if (config) {
      outcome = await withLock(async () => {
        const latest = readConfig();
        if (!latest || latest.blocked) return { state: latest ? latest.blocked : 'not_set_up', st: null, verified: false };
        return enforce(latest);
      });
    }
    if (config) cached = outcome.state;
    const st = outcome.state === 'wrong_account' ? null : outcome.st;
    const self = (st && st.Self) || {};
    const ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : [];
    const up = st ? await shieldsUp() : null;
    const out = {
      ok: true,
      state: outcome.state,
      connected: outcome.verified,
      running: changing || 'nothing',
      installed_version: (await installedVersion()) || MISSING,
      launch_agent: (await isLoaded()) ? 'loaded' : 'not_loaded',
      backend_state: (st && st.BackendState) || MISSING,
      tailnet_ip: ips.find((ip) => ip.includes('.')) || MISSING,
      // The tailnet machine name once signed in (first label only), else the OS name.
      hostname: String(self.DNSName || '').split('.')[0] || self.HostName || MISSING,
      key_expiry: self.KeyExpiry || MISSING,
      shields_up: up === null ? MISSING : up,
    };
    const answers = await Promise.all(ports.map(portAnswers));
    ports.forEach((port, i) => { out['local_' + port] = answers[i] ? 'answers' : 'no_answer'; });
    // No sign_in_url here: every status row would store another copy. `setup` returns it.
    return { ...out, ...notDoneFields() };
  }

  async function remove() {
    let loggedOut = false;
    if (fs.existsSync(tailscale)) {
      const st = await readStatus();
      if (st && st.BackendState !== 'NeedsLogin') loggedOut = (await cli(['logout'], 15000)).ok;
    }
    await stopDaemon();
    if (await isLoaded()) return { ok: false, reason: 'still_loaded', logged_out: loggedOut };
    // Only what this module made. No recursive delete of the parent folder.
    await fsp.rm(stateDir, { recursive: true, force: true });
    await fsp.rm(downloadDir, { recursive: true, force: true });
    await fsp.rm(logsDir, { recursive: true, force: true });
    for (const file of [tailscale, tailscaled, configPath, configPath + '.tmp']) await fsp.rm(file, { force: true });
    for (const folder of [binDir, dir]) await fsp.rmdir(folder).catch(() => {});
    cached = null;
    return { ok: true, state: 'not_set_up', connected: false, logged_out: loggedOut, left_behind: fs.existsSync(dir) ? 'other files in the folder' : 'nothing' };
  }

  async function handle(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const action = p.action;
    if (action !== 'setup' && action !== 'status' && action !== 'remove') return { ok: false, reason: 'bad_action' };
    let before = cached;
    // For a refusal or a failure: what was true before it still is.
    const unchanged = () => {
      const config = readConfig();
      return config ? (config.blocked || (before && before !== 'setting_up' ? before : 'down')) : null;
    };
    try {
      if (action === 'status') return { action, ...(await status()) };
      if (changing) return { ok: false, action, reason: 'already_running', detail: changing };
      changing = action;
      before = cached;
      try {
        const result = await withLock(() => (action === 'setup' ? setup(p) : remove()));
        if (action === 'setup') cached = result.state && readConfig() ? result.state : unchanged();
        log(`${action} ${result.ok ? 'ok' : 'refused'} ${result.reason || result.state || ''}`);
        return { action, ...result };
      } finally {
        changing = null;
        schedule();
      }
    } catch (e) {
      const reason = (e && e.reason) || 'failed';
      cached = unchanged(); // busy, a bad download
      log(`${action} refused ${reason}`);
      return { ok: false, action, reason, detail: safeDetail(e), connected: false };
    }
  }

  // ---------- watcher ----------
  // Lowers the shields soon after the right person signs in, and logs out a wrong one,
  // without waiting for a status op. It also feeds the heartbeat.

  async function tick() {
    const config = readConfig();
    if (!config || config.blocked || changing) return;
    const outcome = await withLock(async () => {
      const latest = readConfig();
      return latest && !latest.blocked ? enforce(latest) : null;
    });
    if (outcome) cached = outcome.state;
  }

  function schedule() {
    if (!watching) return;
    if (watchTimer) clearTimeout(watchTimer);
    watchTimer = null;
    const config = readConfig();
    if (!config || config.blocked) return;
    const delay = o.watchMs || (cached === 'connected' ? WATCH_STEADY_MS : WATCH_PENDING_MS);
    watchTimer = setTimeout(() => {
      tick().catch((e) => log('check failed: ' + safeDetail(e))).finally(schedule);
    }, delay);
    watchTimer.unref();
  }

  const initial = readConfig();
  if (initial) cached = initial.blocked || 'unverified';

  return {
    handle,
    start() { watching = true; schedule(); },
    stop() { watching = false; if (watchTimer) clearTimeout(watchTimer); watchTimer = null; },
    // setup or remove in progress: the self-update must not exit underneath it.
    running: () => !!changing,
    heartbeatState: () => cached,
  };
}

module.exports = {
  BOTTLE_SHA256,
  LABEL,
  TAILSCALE_VERSION,
  createRemoteAccess,
  hostnameFor,
};
