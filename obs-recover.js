'use strict';

// Op `obs_recover` (relay queue only): bring OBS back without a visit, by running
// the installed launcher with --recover. The launcher does the dangerous part and
// keeps its own proofs: it never stops an OBS that finished starting. This file
// only decides whether to run it, and turns what it wrote into an answer:
//   { ok: true, result: started | already_ready | recovered | force_quit_recovered }
//   { ok: false, error: recording | paused | uploading | stuck_dialog | safe_mode |
//                       not_found | launcher_too_old | busy | failed }

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// The launcher's own waits add up to about 3 minutes at worst.
const TIMEOUT_MS = 4 * 60 * 1000;
// obs-websocket can answer a few seconds after OBS finished starting.
const CONFIRM_MS = 10000;
const OK_RESULTS = ['started', 'already_ready', 'recovered', 'force_quit_recovered'];
const ERROR_RESULTS = ['stuck_dialog', 'safe_mode', 'not_found'];
const EXIT_LOCKED = 3;

const fail = (error) => ({ ok: false, error });
const done = (result) => ({ ok: true, result });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const defaultDir = () => path.join(os.homedir(), 'Library', 'Application Support', 'es-mini-agent');

// What the LaunchAgent would give it. The agent's own settings hold keys, and `open`
// can hand its environment on to OBS.
function launcherEnv() {
  const keep = /^(HOME|PATH|USER|LOGNAME|SHELL|TMPDIR|LANG|ES_OBS_[A-Z_]+)$/;
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => keep.test(k)));
}

/** Exit code of `obs-launcher.sh --recover`, or null when it could not run or took too long. */
function runLauncher(script, dir, timeoutMs) {
  return new Promise((resolve) => {
    let fds = [];
    let child;
    try {
      // The same two files the LaunchAgent writes.
      fds = ['obs-launcher.log', 'obs-launcher.error.log'].map((name) => fs.openSync(path.join(dir, name), 'a'));
      child = spawn('/bin/bash', [script, '--recover'], { stdio: ['ignore', ...fds], env: launcherEnv() });
    } catch (_) {
      resolve(null);
      return;
    } finally {
      for (const fd of fds) fs.closeSync(fd);
    }
    // KILL: a shell waiting on a hung command would sit on anything gentler. Its lock is
    // taken over by the next run, and OBS is not its child.
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.once('error', () => { clearTimeout(timer); resolve(null); });
    child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
}

/** The result this run wrote to the launcher's state file, or null. */
function freshResult(statePath, sinceMs) {
  try {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    // `at` has whole seconds.
    return Date.parse(state.at) >= Math.floor(sinceMs / 1000) * 1000 ? state.result : null;
  } catch (_) {
    return null;
  }
}

/**
 * busyReason(): 'recording' | 'paused' | 'uploading' | null.
 * obsStatus(): 'ready' | 'recording' | 'paused', or null when OBS gives no usable
 * answer. Pass none on a machine with no OBS.
 */
function createObsRecover({ busyReason, obsStatus, dir = defaultDir(), statePath, timeoutMs = TIMEOUT_MS, confirmMs = CONFIRM_MS, log = console.log }) {
  let inFlight = null;

  async function status() {
    try { return await obsStatus(); } catch (_) { return null; }
  }

  async function confirmReady() {
    const until = Date.now() + confirmMs;
    for (;;) {
      const s = await status();
      if (s === 'ready') return done('already_ready');
      if (s) return fail(s);
      if (Date.now() >= until) return fail('failed');
      await sleep(Math.min(1000, confirmMs));
    }
  }

  async function recover() {
    let reason = busyReason();
    if (reason) return fail(reason);
    if (!obsStatus) return fail('not_found');
    const before = await status();
    if (before === 'ready') return done('already_ready');
    if (before) return fail(before);
    // A Start or an upload can have begun while OBS was being asked.
    reason = busyReason();
    if (reason) return fail(reason);

    const script = path.join(dir, 'obs-launcher.sh');
    let source = '';
    try { source = fs.readFileSync(script, 'utf8'); } catch (_) { /* never installed */ }
    // An older launcher ignores the argument and does its login run instead.
    if (!source.includes('--recover')) return fail('launcher_too_old');

    const startedAt = Date.now();
    log('[es-mini-agent] obs_recover: running the OBS launcher');
    const code = await runLauncher(script, dir, timeoutMs);
    const result = freshResult(statePath || path.join(dir, 'obs-launcher-state.json'), startedAt);
    log(`[es-mini-agent] obs_recover: launcher exit ${code === null ? 'none' : code}, result ${result || 'none'}`);
    if (code === EXIT_LOCKED) return fail('busy');
    if (ERROR_RESULTS.includes(result)) return fail(result);
    if (code !== 0) return fail('failed');
    // "Left it running" is only good news when OBS answers.
    if (result === 'already_ready' || !OK_RESULTS.includes(result)) return confirmReady();
    return done(result);
  }

  /** One run at a time: a second request gets the same answer. */
  function handle() {
    if (!inFlight) inFlight = recover().finally(() => { inFlight = null; });
    return inFlight;
  }

  return { handle, running: () => !!inFlight };
}

module.exports = { createObsRecover };
