'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createObsRecover } = require('../obs-recover');

const ON_MAC_OR_LINUX = { skip: process.platform === 'win32' && 'needs bash' };

/** A recover op over a temp folder holding a fake launcher (the real one is never run). */
function setup(t, { body = 'exit 0', launcher, busy = [], obs = [null], timeoutMs = 5000, obsStatus } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-recover-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = launcher === undefined ? `# --recover\nd="$(dirname "$0")"\necho ran >> "$d/runs"\n${body}\n` : launcher;
  if (script !== null) fs.writeFileSync(path.join(dir, 'obs-launcher.sh'), script);
  // Each call takes the next answer; the last one repeats.
  const next = (list) => (list.length > 1 ? list.shift() : list[0] ?? null);
  const recover = createObsRecover({
    dir, timeoutMs, confirmMs: 50, log: () => {},
    busyReason: () => next(busy),
    obsStatus: obsStatus !== undefined ? obsStatus : async () => next(obs),
  });
  return { recover, dir, ran: () => fs.existsSync(path.join(dir, 'runs')) };
}
const state = (result, at = '"$(date -u \'+%Y-%m-%dT%H:%M:%SZ\')"') => `printf '{"at":"%s","result":"${result}"}\\n' ${at} > "$d/obs-launcher-state.json"`;

test('busy, or OBS already ready or in a take: nothing runs', async (t) => {
  for (const [over, answer] of [
    [{ busy: ['recording'] }, { ok: false, error: 'recording' }],
    [{ busy: ['paused'] }, { ok: false, error: 'paused' }],
    [{ busy: ['uploading'] }, { ok: false, error: 'uploading' }],
    [{ busy: [null, 'recording'] }, { ok: false, error: 'recording' }],
    [{ obs: ['ready'] }, { ok: true, result: 'already_ready' }],
    [{ obs: ['recording'] }, { ok: false, error: 'recording' }],
    [{ obs: ['paused'] }, { ok: false, error: 'paused' }],
    [{ obsStatus: null }, { ok: false, error: 'not_found' }],
  ]) {
    const s = setup(t, over);
    assert.deepEqual(await s.recover.handle(), answer);
    assert.equal(s.ran(), false, JSON.stringify(over));
  }
});

test('a launcher that is missing or has no --recover is not run', ON_MAC_OR_LINUX, async (t) => {
  for (const launcher of [null, 'echo ran >> "$(dirname "$0")/runs"\n']) {
    const s = setup(t, { launcher });
    assert.deepEqual(await s.recover.handle(), { ok: false, error: 'launcher_too_old' });
    assert.equal(s.ran(), false);
  }
});

test('what the launcher wrote becomes the answer', ON_MAC_OR_LINUX, async (t) => {
  for (const result of ['started', 'recovered', 'force_quit_recovered']) {
    assert.deepEqual(await setup(t, { body: state(result) }).recover.handle(), { ok: true, result });
  }
  for (const error of ['stuck_dialog', 'safe_mode', 'not_found']) {
    assert.deepEqual(await setup(t, { body: `${state(error)}\nexit 1` }).recover.handle(), { ok: false, error });
  }
  assert.deepEqual(await setup(t, { body: 'exit 3' }).recover.handle(), { ok: false, error: 'busy' });
  assert.deepEqual(await setup(t, { body: 'exit 1' }).recover.handle(), { ok: false, error: 'failed' });
  // A result left over from an earlier run is not this run's.
  assert.deepEqual(await setup(t, { body: `d="$(dirname "$0")"\n${state('not_found', '2020-01-01T00:00:00Z')}\nexit 1` }).recover.handle(), { ok: false, error: 'failed' });
});

test('"left it running" is only already_ready when OBS then answers', ON_MAC_OR_LINUX, async (t) => {
  const body = state('already_ready');
  assert.deepEqual(await setup(t, { body, obs: [null, null, 'ready'] }).recover.handle(), { ok: true, result: 'already_ready' });
  assert.deepEqual(await setup(t, { body, obs: [null] }).recover.handle(), { ok: false, error: 'failed' });
  assert.deepEqual(await setup(t, { body, obs: [null, 'recording'] }).recover.handle(), { ok: false, error: 'recording' });
  // OBS appeared while the launcher ran: it wrote no result.
  assert.deepEqual(await setup(t, { body: 'exit 0', obs: [null, 'ready'] }).recover.handle(), { ok: true, result: 'already_ready' });
});

test('a hung launcher is ended at the time limit, and the next request runs again', ON_MAC_OR_LINUX, async (t) => {
  const s = setup(t, { body: 'trap "" TERM\nwhile :; do sleep 0.1; done', timeoutMs: 400 });
  const running = s.recover.handle();
  assert.equal(s.recover.running(), true);
  assert.equal(s.recover.handle(), running, 'one run at a time');
  assert.deepEqual(await running, { ok: false, error: 'failed' });
  assert.equal(s.recover.running(), false);
  assert.deepEqual(await s.recover.handle(), { ok: false, error: 'failed' });
  assert.equal(fs.readFileSync(path.join(s.dir, 'runs'), 'utf8'), 'ran\nran\n');
});

test('the shipped launcher is one that --recover accepts', () => {
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'obs-launcher.sh'), 'utf8'), /"\$\{1:-\}" != "--recover"/);
});
