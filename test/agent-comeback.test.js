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
  // A preset recall is answered after recallMs with recallStatus.
  const cam = { recalls, recallMs: 0, recallStatus: 204, answeredAt: null };
  const server = http.createServer((req, res) => {
    const reply = (status) => { res.writeHead(status, { connection: 'close' }); res.end(); };
    if (!req.url.includes('poscall')) return reply(204);
    recalls.push(req.url.split('&').pop());
    setTimeout(() => { cam.answeredAt = Date.now(); reply(cam.recallStatus); }, cam.recallMs);
  });
  const port = await listen(server);
  let up = true;
  const down = async () => { if (up) { up = false; await close(server); } };
  const back = async () => { await new Promise((r) => server.listen(port, '127.0.0.1', r)); up = true; };
  t.after(down);
  return Object.assign(cam, { host: `127.0.0.1:${port}`, down, back });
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

// Audit r1 F1: a take must not start while the comeback recall is still moving a camera.
const startRecordAt = (agent) => (agent.obsRequests.find((r) => r.type === 'StartRecord') || {}).at;
const slow = (ms, status = 204) => (cams) => cams.forEach((c) => { c.recallMs = ms; c.recallStatus = status; });
const bothRecalled = (cams) => waitFor(() => cams[0].recalls.length && cams[1].recalls.length, 8000, 'the comeback recall');
/** ms from the last recall answer to StartRecord; negative when the take began first. */
async function recordedAfterRecall(agent, cams) {
  await waitFor(() => cams.every((c) => c.answeredAt), 8000, 'the recall answers');
  return startRecordAt(agent) - Math.max(...cams.map((c) => c.answeredAt));
}

for (const route of ['relay', 'http']) {
  test(`agent: a ${route} Start during a comeback recall records only after the look settle time`, { timeout: 30000 }, async (t) => {
    const { agent, cams } = await room(t, { before: slow(800), env: { LOOK_SETTLE_MS: '1500' } });
    await bothRecalled(cams);
    const body = { session_ref: 'f1' };
    const out = await (route === 'relay' ? agent.poll('start', body) : agent.op('start', body));
    assert.equal(out.recording, true);
    const after = await recordedAfterRecall(agent, cams);
    assert.ok(after >= 1450, `StartRecord ${after} ms after the recall answer`);
  });
}

test('agent: one camera of two answered ok: a Start still waits the settle time', { timeout: 30000 }, async (t) => {
  const { agent, cams } = await room(t, { before: (c) => { slow(800)(c); c[1].recallStatus = 500; }, env: { LOOK_SETTLE_MS: '1500' } });
  await bothRecalled(cams);
  assert.equal((await agent.poll('start', { session_ref: 'f1' })).recording, true);
  assert.ok(await recordedAfterRecall(agent, cams) >= 1450);
});

test('agent: every camera refused the comeback recall: a Start does not wait', { timeout: 30000 }, async (t) => {
  const { agent, cams } = await room(t, { before: slow(500, 500), env: { LOOK_SETTLE_MS: '15000' } });
  await bothRecalled(cams);
  assert.equal((await agent.poll('start', { session_ref: 'f1' }, 6000)).recording, true);
});

test('agent: while a Start waits out a comeback, status and a person\'s look are answered at once and Stop stays behind it', { timeout: 30000 }, async (t) => {
  const { agent, cams } = await room(t, { before: slow(500), env: { LOOK_SETTLE_MS: '4000' } });
  await bothRecalled(cams);
  const start = agent.worker.enqueue('start', { session_ref: 'f1' });
  await waitFor(() => cams[0].answeredAt && cams[1].answeredAt, 8000, 'the recall answers');
  assert.equal((await agent.poll('status', {}, 1500)).recording, false);
  assert.equal((await agent.poll('look', { look: '2' }, 2500)).ok, true);
  assert.equal(cams[0].recalls.at(-1), '2');
  assert.equal(startRecordAt(agent), undefined, 'both were answered before the take began');
  const stop = agent.worker.enqueue('stop');
  await waitFor(() => agent.worker.resultFor(stop), 12000, 'the stop');
  assert.equal(agent.worker.resultFor(start).result.recording, true);
  const types = agent.obsRequests.map((r) => r.type).filter((type) => type === 'StartRecord' || type === 'StopRecord');
  assert.deepEqual(types, ['StartRecord', 'StopRecord']);
});

test('agent: an op let in while a Start waits is finished before the take begins', { timeout: 30000 }, async (t) => {
  const { agent, cams } = await room(t, { before: slow(500), env: { LOOK_SETTLE_MS: '1000' } });
  await bothRecalled(cams);
  agent.obsControl.delayMs = { GetStats: 3000 };
  agent.worker.enqueue('start', { session_ref: 'f1' });
  const diag = agent.worker.enqueue('diag');
  await waitFor(() => startRecordAt(agent) && agent.worker.resultFor(diag), 12000, 'both');
  const asked = agent.obsRequests.find((r) => r.type === 'GetStats').at;
  assert.ok(startRecordAt(agent) - asked >= 2950, `StartRecord ${startRecordAt(agent) - asked} ms after diag asked OBS`);
});

test('agent: a person\'s look let in while a Start waits is answered before the take begins', { timeout: 30000 }, async (t) => {
  const { agent, cams } = await room(t, { before: slow(500), env: { LOOK_SETTLE_MS: '800' } });
  await bothRecalled(cams);
  agent.worker.enqueue('start', { session_ref: 'f1' });
  await waitFor(() => cams.every((c) => c.answeredAt), 8000, 'the recall answers');
  cams.forEach((c) => { c.recallMs = 2500; });
  const look = agent.worker.enqueue('look', { look: '2' });
  await waitFor(() => startRecordAt(agent) && agent.worker.resultFor(look), 12000, 'both');
  assert.equal(cams[0].recalls.at(-1), '2');
  assert.ok(startRecordAt(agent) >= Math.max(...cams.map((c) => c.answeredAt)), 'the take began with the look still on the wire');
  assert.equal(agent.worker.resultFor(look).result.ok, true);
});

// Audit r2 N3: a comeback recall is queued behind another one that is still on the wire,
// and asks again when its turn comes.
async function secondRecallQueued(t) {
  const before = async (c) => { await c[1].down(); c[0].recallMs = 2500; };
  const { agent, cams } = await room(t, { before, env: { LOOK_SETTLE_MS: '500' } });
  await waitFor(() => cams[0].recalls.length === 1, 8000, 'the first recall');
  await cams[1].back();
  await waitFor(() => /recalling look 1 for cam2/.test(agent.output()), 8000, 'the second recall');
  assert.equal(cams[0].answeredAt, null, 'the first recall is still on the wire');
  return { agent, cams };
}

// The HTTP route: the relay loop waits for the queue before it hands a Start over.
test('agent: a queued comeback recall gives way to a Start that was let in', { timeout: 30000 }, async (t) => {
  const { agent, cams } = await secondRecallQueued(t);
  assert.equal((await agent.op('start', { session_ref: 'n3' })).recording, true);
  assert.deepEqual(cams[1].recalls, [], 'cam2 was moved for a Start that was already waiting');
});

test('agent: a queued comeback recall gives way to a person\'s look', { timeout: 30000 }, async (t) => {
  const { agent, cams } = await secondRecallQueued(t);
  assert.equal((await agent.poll('look', { look: '2' })).ok, true);
  assert.deepEqual(cams[1].recalls, ['2']);
});
