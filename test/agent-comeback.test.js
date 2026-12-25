'use strict';

// The real server.js against a fake OBS, fake cameras and a fake Worker.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { close, listen, sleep, startAgent, waitFor } = require('./preview-harness');

const IDLE = { outputActive: false, outputPaused: false };

async function camera(t) {
  const recalls = [];
  const server = http.createServer((req, res) => {
    if (req.url.includes('poscall')) recalls.push(req.url.split('&').pop());
    res.writeHead(204, { connection: 'close' });
    res.end();
  });
  const port = await listen(server);
  let up = true;
  const down = async () => { if (up) { up = false; await close(server); } };
  const back = async () => { await new Promise((r) => server.listen(port, '127.0.0.1', r)); up = true; };
  t.after(down);
  return { host: `127.0.0.1:${port}`, recalls, down, back };
}

async function room(t, { record = IDLE, looks = { 1: { cam1: 1, cam2: 1 }, 2: { cam1: 2, cam2: 2 } }, before, env = {} } = {}) {
  const cams = [await camera(t), await camera(t)];
  if (before) await before(cams);
  const agent = await startAgent(t, {
    obs: { record },
    worker: { sources: [], cameras: cams.map((c, i) => ({ name: `cam${i + 1}`, host: c.host })), looks },
    env: { MASTER_RECORD: '1', CAM_REACH_MS: '200', ...env },
  });
  return { agent, cams };
}

test('agent: preset 1 once after start, then only for the camera that came back', { timeout: 20000 }, async (t) => {
  const { cams } = await room(t);
  await waitFor(() => cams[0].recalls.length && cams[1].recalls.length, 8000, 'first recall');
  await sleep(700);
  assert.deepEqual(cams.map((c) => c.recalls), [['1'], ['1']]);
  await cams[1].down();
  await sleep(700);
  await cams[1].back();
  await waitFor(() => cams[1].recalls.length === 2, 8000, 'recall after the comeback');
  await sleep(500);
  assert.deepEqual(cams.map((c) => c.recalls), [['1'], ['1', '1']]);
});

test('agent restarted in the middle of a take: OBS says recording, no camera moves', { timeout: 20000 }, async (t) => {
  const { agent, cams } = await room(t, { record: { outputActive: true, outputPaused: false } });
  await waitFor(() => agent.obsRequests.some((r) => r.type === 'GetRecordStatus'), 8000, 'the question to OBS');
  await sleep(700);
  assert.deepEqual(cams.map((c) => c.recalls), [[], []]);
});

test('agent: OBS not ready, no camera moves; once it answers idle, preset 1', { timeout: 20000 }, async (t) => {
  const { agent, cams } = await room(t, { record: null });
  await waitFor(() => agent.obsRequests.filter((r) => r.type === 'GetRecordStatus').length >= 2, 8000, 'two questions');
  assert.deepEqual(cams.map((c) => c.recalls), [[], []]);
  agent.obsControl.record = IDLE;
  await waitFor(() => cams[0].recalls.length === 1 && cams[1].recalls.length === 1, 8000, 'recall');
});

test('agent: a person\'s look, then the camera comes back: the person\'s shot is not overridden by look 1', { timeout: 20000 }, async (t) => {
  const { agent, cams } = await room(t, { before: (c) => c[1].down() });
  await waitFor(() => cams[0].recalls.length === 1, 8000, 'first recall');
  await agent.poll('look', { look: '2' });
  await cams[1].back();
  await sleep(900);
  assert.deepEqual(cams[1].recalls, []);
  assert.deepEqual(cams[0].recalls, ['1', '2']);
});

test('agent: no looks configured: the heartbeat says look_skipped no_looks', { timeout: 20000 }, async (t) => {
  const { agent, cams } = await room(t, { looks: {}, env: { POLL_IDLE_INTERVAL_MS: '1500' } });
  await waitFor(() => agent.worker.heartbeats.length, 10000, 'heartbeat');
  assert.equal(agent.worker.heartbeats[0].look_skipped, 'no_looks');
  assert.deepEqual(cams.map((c) => c.recalls), [[], []]);
});

/** A HOME whose installed "launcher" is `body`: the real one is never run here. */
function fakeHome(t, body) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'es-recover-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'Library', 'Application Support', 'es-mini-agent');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'obs-launcher.sh'), `# --recover\nd="$HOME/Library/Application Support/es-mini-agent"\necho "$1" >> "$d/runs"\nenv > "$d/env"\n${body}\n`);
  const runs = () => { try { return fs.readFileSync(path.join(dir, 'runs'), 'utf8').trim().split('\n'); } catch (_) { return []; } };
  return { home, dir, runs };
}
const writeState = (result) => `printf '{"at":"%s","result":"${result}"}\\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$d/obs-launcher-state.json"`;

test('agent obs_recover: relay only, off the poll loop, one run for two requests, ready OBS untouched', { timeout: 30000 }, async (t) => {
  const h = fakeHome(t, `while [ ! -f "$d/go" ]; do sleep 0.1; done\n${writeState('force_quit_recovered')}`);
  const agent = await startAgent(t, { obs: { record: IDLE }, env: { HOME: h.home, MASTER_RECORD: '1' } });
  assert.equal((await agent.op('obs_recover')).ok, false, 'not on the HTTP route');
  assert.deepEqual(await agent.poll('obs_recover'), { ok: true, result: 'already_ready' });
  agent.obsControl.record = { outputActive: true, outputPaused: false };
  assert.deepEqual(await agent.poll('obs_recover'), { ok: false, error: 'recording' });
  agent.obsControl.record = { outputActive: true, outputPaused: true };
  assert.deepEqual(await agent.poll('obs_recover'), { ok: false, error: 'paused' });
  assert.deepEqual(h.runs(), [], 'the launcher never ran');

  agent.obsControl.record = null;
  const first = agent.worker.enqueue('obs_recover');
  const second = agent.worker.enqueue('obs_recover');
  await waitFor(() => h.runs().length === 1, 8000, 'the launcher to start');
  assert.equal((await agent.poll('status')).ok, true, 'other ops are answered while it runs');
  assert.equal(agent.worker.resultFor(first), undefined);
  fs.writeFileSync(path.join(h.dir, 'go'), '');
  await waitFor(() => agent.worker.resultFor(first) && agent.worker.resultFor(second), 10000, 'both answers');
  for (const id of [first, second]) assert.deepEqual(agent.worker.resultFor(id).result, { ok: true, result: 'force_quit_recovered' });
  assert.deepEqual(h.runs(), ['--recover']);
  assert.doesNotMatch(fs.readFileSync(path.join(h.dir, 'env'), 'utf8'), /RECORD_CONTROL_KEY|fake-test-key/);
});

test('agent: an op it does not know is answered unsupported, and nothing is run', { timeout: 15000 }, async (t) => {
  const agent = await startAgent(t, { obs: { record: IDLE }, env: { MASTER_RECORD: '1' } });
  const before = agent.obsRequests.length;
  assert.deepEqual(await agent.poll('reboot_everything', { look: '1' }, 5000), { ok: false, error: 'unsupported' });
  assert.equal(agent.worker.results.at(-1).ok, false);
  assert.equal(agent.obsRequests.length, before);
});
