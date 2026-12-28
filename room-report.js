'use strict';

// Room read-back for the starter's report: one line per thing a visit used to find by eye.
// Reads only. Every line is "label: ok | wrong | missing | not checked (detail)", and says ok
// only for what was read here. The stream server and key are never asked for.
// Run by bootstrap.sh from the installed runtime: node room-report.js --plist <agent plist>

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { ObsClient } = require('./obs-control');
const { parseMicList, DEFAULT_MICS } = require('./audio-check');
const { parseAudioDevices, readLauncherState } = require('./room-state');

const NDI_DIRS = ['/usr/lib', '/usr/lib64', '/usr/local/lib'];
const STARTED_OK = ['started', 'already_ready', 'recovered', 'force_quit_recovered'];
const OPEN_OBS = 'OBS did not answer on this Mini: open OBS, then run the line again';
const REFUSED_OBS = 'OBS closed the connection: check that its WebSocket password is the one this Mini was set up with';

/** -> { code, out }, or null when it could not run or gave no answer in time. */
function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 20000, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err && typeof err.code !== 'number') return resolve(null);
      resolve({ code: err ? err.code : 0, out: String(stdout) });
    });
  });
}

const ok = (detail) => ['ok', detail];
const wrong = (detail) => ['wrong', detail];
const missing = (detail) => ['missing', detail];
const unread = (detail) => ['not checked', detail];

async function macLines(exec) {
  const [sw, audio, power, job] = await Promise.all([
    exec('sw_vers', ['-productVersion']),
    exec('system_profiler', ['SPAudioDataType']),
    exec('pmset', ['-g']),
    exec('launchctl', ['print', 'system/com.es.obs-preboot']),
  ]);
  const out = {};

  const version = sw && sw.code === 0 ? sw.out.trim() : '';
  const major = Number.parseInt(version, 10);
  if (!Number.isFinite(major)) out.macos = unread('the version did not read');
  else out.macos = major >= 14 ? ok(version) : wrong(`${version} is older than 14`);

  // No device line at all is a listing that did not read, not a room with no interface.
  if (!audio || audio.code !== 0 || !/^ {8}\S.*:$/m.test(audio.out)) {
    out.iface = unread('the sound devices did not read');
    out.rates = out.iface;
  } else {
    const { ok: found, r, l } = parseAudioDevices(audio.out);
    out.iface = found ? ok('Audient EVO found') : missing('no Audient EVO: check its USB cable and power');
    if (!found) out.rates = missing('no audio interface');
    else if (!r) out.rates = unread('the interface gave no sample rate');
    else if (!l) out.rates = missing(`no Loopback device; interface ${r} Hz`);
    else if (r !== l) out.rates = wrong(`interface ${r} Hz, Loopback ${l} Hz: set both the same`);
    else out.rates = ok(`interface ${r} Hz, Loopback ${l} Hz`);
  }

  // The exact key: macOS also lists autorestartatconnect.
  const auto = power && power.code === 0 ? (power.out.match(/^\s*autorestart\s+(\d)\s*$/m) || [])[1] : undefined;
  if (auto === '1') out.power = ok('on');
  else if (auto === '0') out.power = wrong('off: run "sudo pmset -a autorestart 1" on this Mini');
  else out.power = unread('the power settings did not read');

  // launchctl answers 113 for a job it does not have.
  if (job && job.code === 0) out.bootJob = ok('com.es.obs-preboot is loaded');
  else if (job && job.code === 113) out.bootJob = missing('run the line again in Terminal and type the Mac password');
  else out.bootJob = unread('launchd gave no answer');
  return out;
}

async function obsLines(request, mics) {
  const out = {};
  const ask = async (type, data) => {
    const res = await request(type, data);
    if (!res || !res.requestStatus || !res.requestStatus.result) throw new Error('refused');
    return res.responseData || {};
  };
  let version = '';
  let why = OPEN_OBS;
  try { version = String((await ask('GetVersion')).obsVersion || ''); } catch (e) {
    // OBS closes a connection it refuses; nothing listening is an error instead.
    if (e && e.message === 'obs_socket_closed_during_handshake') why = REFUSED_OBS;
  }
  if (!version) {
    out.obs = unread(why);
    out.mics = unread(why);
    out.stream = unread(why);
    return out;
  }
  out.obs = ok(version);

  try {
    const names = new Set((await ask('GetInputList')).inputs.map((i) => i && i.inputName));
    const absent = mics.filter((m) => !names.has(m));
    out.mics = absent.length
      ? wrong(`${mics.length - absent.length} of ${mics.length}; not in OBS: ${absent.join(', ')}`)
      : ok(`${mics.length} of ${mics.length}: ${mics.join(', ')}; sound is not checked here, do the test take`);
  } catch (_) { out.mics = unread('OBS did not give its input list'); }

  // A recording that shares the stream's encoder changes whenever the stream settings do.
  try {
    const param = async (parameterCategory, parameterName) => {
      const d = await ask('GetProfileParameter', { parameterCategory, parameterName });
      return d.parameterValue || d.defaultParameterValue || '';
    };
    const advanced = /^advanced$/i.test(await param('Output', 'Mode'));
    let shared;
    if (advanced) {
      const ffmpeg = /^ffmpeg$/i.test(await param('AdvOut', 'RecType'));
      shared = !ffmpeg && ((await param('AdvOut', 'RecEncoder')) || 'none') === 'none';
    } else shared = ((await param('SimpleOutput', 'RecQuality')) || 'Stream') === 'Stream';
    out.stream = shared
      ? wrong('the recording uses the stream encoder: give the recording its own in OBS > Settings > Output before any live stream')
      : ok(`the recording has its own encoder, ${advanced ? 'Advanced' : 'Simple'} output; server and key are not read`);
  } catch (_) { out.stream = unread('OBS did not give its output settings'); }
  return out;
}

function lastStartLine(statePath) {
  const { st, at, aud } = readLauncherState(statePath);
  if (!st) return unread(at ? `the start at ${at} recorded no result: look at OBS on this Mini` : 'no start recorded yet: it is written when the Mini next starts OBS');
  const when = at ? ` at ${at}` : '';
  if (!STARTED_OK.includes(st)) return wrong(`${st}${when}`);
  if (aud === 'missing') return wrong(`${st}${when}, but the audio devices were not there`);
  return ok(`${st}${when}${aud ? `, audio devices ${aud}` : ''}`);
}

/** env = the agent's plist environment. -> report lines. */
async function roomReport({ env, request, exec = run, ndiDirs = NDI_DIRS, statePath }) {
  const mics = parseMicList(env.AUDIO_MICS) || DEFAULT_MICS;
  const [mac, obs] = await Promise.all([macLines(exec), obsLines(request, mics)]);
  const ndi = ndiDirs.some((d) => fs.existsSync(path.join(d, 'libndi.dylib')));
  return [
    ['OBS', obs.obs],
    ['OBS last start', lastStartLine(statePath)],
    ['macOS', mac.macos],
    ['audio interface', mac.iface],
    ['sample rates', mac.rates],
    ['mics in OBS', obs.mics],
    ['people limit', unread(`set in the app, this Mini cannot read it; it must not be more than the ${mics.length} mics here`)],
    ['NDI runtime', ndi ? ok('found, version not checked') : missing('OBS cannot see NDI cameras without it: https://distroav.org/ndi/redist-macos')],
    ['stream settings', obs.stream],
    ['power-cut restart', mac.power],
    ['boot job', mac.bootJob],
  ].map(([label, [state, detail]]) => `${label}: ${state}${detail ? ` (${detail})` : ''}`);
}

async function main(argv) {
  const plist = argv[argv.indexOf('--plist') + 1] || '';
  // The settings hold passwords: read into memory only, never printed.
  const read = await run('/usr/bin/plutil', ['-extract', 'EnvironmentVariables', 'json', '-o', '-', plist]);
  if (!read || read.code !== 0) throw new Error('no settings');
  const env = JSON.parse(read.out);
  const client = new ObsClient({ url: env.OBS_WS_URL || 'ws://127.0.0.1:4455', password: env.OBS_WS_PASSWORD || '' });
  try {
    return await roomReport({
      env,
      request: (type, data) => client.request(type, data),
      ndiDirs: process.env.ROOM_REPORT_NDI_DIRS ? process.env.ROOM_REPORT_NDI_DIRS.split(':') : NDI_DIRS,
      statePath: path.join(os.homedir(), 'Library', 'Application Support', 'es-mini-agent', 'obs-launcher-state.json'),
    });
  } finally { client.close(); }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (lines) => process.stdout.write(`${lines.join('\n')}\n`, () => process.exit(0)),
    () => process.exit(1),
  );
}

module.exports = { roomReport };
