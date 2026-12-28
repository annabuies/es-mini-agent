'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createCameraComeback } = require('../camera-comeback');

const CAMERAS = [{ name: 'cam1', host: 'a' }, { name: 'cam2', host: 'b' }];
const LOOKS = { 1: { cam1: 1, cam2: 1 } };
const probe = (up, down = []) => ({ up, down });

function room(over = {}) {
  const r = {
    busy: false, active: false, clock: 1_000_000, asked: 0, recalls: [],
    config: { cameras: CAMERAS, looks: LOOKS, looksArrived: true },
    onAsk: null, ...over,
  };
  r.comeback = createCameraComeback({
    busy: () => r.busy,
    config: () => r.config,
    recordingActive: async () => {
      r.asked += 1;
      if (r.onAsk) await r.onAsk();
      if (r.active === 'throw') throw new Error('obs_connect_timeout');
      return r.active;
    },
    recall: (names) => r.recalls.push(names),
    now: () => r.clock,
    log: () => {},
  });
  return r;
}
/** Two missed checks a minute apart: the camera counts as gone. */
async function gone(r, up, down) {
  await r.comeback.observe(probe(up, down));
  r.clock += 60_000;
  await r.comeback.observe(probe(up, down));
}

test('first probe up: recalled once; up again: nothing; down then up: that camera only', async () => {
  const r = room();
  await r.comeback.observe(probe(['cam1', 'cam2']));
  assert.deepEqual(r.recalls, [['cam1', 'cam2']]);
  await r.comeback.observe(probe(['cam1', 'cam2']));
  assert.equal(r.recalls.length, 1);
  await gone(r, ['cam1'], ['cam2']);
  assert.equal(r.recalls.length, 1);
  await r.comeback.observe(probe(['cam1', 'cam2']));
  assert.deepEqual(r.recalls[1], ['cam2']);
});

test('one missed check does not move a framed camera; misses must be in a row', async () => {
  const r = room();
  await r.comeback.observe(probe(['cam1', 'cam2']));
  for (let i = 0; i < 3; i += 1) {
    r.clock += 60_000;
    await r.comeback.observe(probe(['cam1'], ['cam2']));
    r.clock += 60_000;
    await r.comeback.observe(probe(['cam1', 'cam2']));
  }
  assert.equal(r.recalls.length, 1);
});

test('two checks a moment apart are one miss', async () => {
  const r = room();
  await r.comeback.observe(probe(['cam1']));
  r.clock += 60_000;
  await r.comeback.observe(probe([], ['cam1']));
  r.clock += 500;
  await r.comeback.observe(probe([], ['cam1']));
  await r.comeback.observe(probe(['cam1']));
  assert.equal(r.recalls.length, 1);
});

test('a camera unknown at the first check gets preset 1 at its first up', async () => {
  const r = room();
  await r.comeback.observe(probe([], ['cam1']));
  await r.comeback.observe(probe(['cam1']));
  assert.deepEqual(r.recalls, [['cam1']]);
});

test('a camera still waiting on OBS that misses one check gets preset 1 at its next up', async () => {
  const r = room({ active: null });
  await r.comeback.observe(probe(['cam1']));
  r.clock += 60_000;
  await r.comeback.observe(probe([], ['cam1']));
  r.active = false;
  r.clock += 60_000;
  await r.comeback.observe(probe(['cam1']));
  assert.deepEqual(r.recalls, [['cam1']]);
});

test('recording or paused: nothing, and nothing saved up for after the take', async () => {
  for (const over of [{ busy: true }, { active: true }]) {
    const r = room(over);
    await r.comeback.observe(probe(['cam1']));
    r.busy = false; r.active = false;
    await r.comeback.observe(probe(['cam1']));
    assert.deepEqual(r.recalls, []);
  }
});

test('OBS gives no answer: nothing is recalled; a later probe asks again, for 10 minutes', async () => {
  for (const active of [null, undefined, 'throw']) {
    const r = room({ active });
    await r.comeback.observe(probe(['cam1']));
    assert.deepEqual(r.recalls, []);
    r.active = false;
    r.clock += 60_000;
    await r.comeback.observe(probe(['cam1']));
    assert.deepEqual(r.recalls, [['cam1']]);
  }
  const late = room({ active: null });
  await late.comeback.observe(probe(['cam1']));
  late.clock += 10 * 60_000;
  await late.comeback.observe(probe(['cam1']));
  late.active = false;
  await late.comeback.observe(probe(['cam1']));
  assert.deepEqual(late.recalls, []);
});

test('a Start or a person\'s look that arrives while OBS is being asked wins', async () => {
  const started = room();
  started.onAsk = () => { started.busy = true; };
  await started.comeback.observe(probe(['cam1']));
  assert.deepEqual(started.recalls, []);
  const looked = room();
  looked.onAsk = () => looked.comeback.personLook();
  await looked.comeback.observe(probe(['cam1']));
  assert.deepEqual(looked.recalls, []);
});

test('a camera that drops again while OBS is being asked is not recalled', async () => {
  const r = room();
  let release;
  r.onAsk = () => new Promise((resolve) => { release = resolve; });
  const first = r.comeback.observe(probe(['cam1', 'cam2']));
  await r.comeback.observe(probe(['cam2'], ['cam1']));
  release();
  await first;
  assert.deepEqual(r.recalls, [['cam2']]);
  assert.equal(r.asked, 1, 'one question at a time');
});

test('a person\'s look in the last 2 minutes: nothing; older: recalled', async () => {
  const r = room();
  r.comeback.personLook();
  r.clock += 30_000;
  await r.comeback.observe(probe(['cam1']));
  assert.deepEqual(r.recalls, []);
  r.clock += 120_000;
  await gone(r, [], ['cam1']);
  await r.comeback.observe(probe(['cam1']));
  assert.deepEqual(r.recalls, [['cam1']]);
  await gone(r, [], ['cam1']);
  await r.comeback.observe(probe(['cam1']));
  assert.equal(r.recalls.length, 2, 'its own recall does not count as a person');
});

test('the first probe beats the looks config: the camera is held until it arrives', async () => {
  const r = room({ config: { cameras: CAMERAS, looks: {}, looksArrived: false } });
  await r.comeback.observe(probe(['cam1']));
  r.clock += 60 * 60_000;
  await r.comeback.observe(probe(['cam1']));
  assert.deepEqual(r.recalls, []);
  assert.equal(r.comeback.skipped(), null);
  r.config = { cameras: CAMERAS, looks: LOOKS, looksArrived: true };
  await r.comeback.configChanged();
  assert.deepEqual(r.recalls, [['cam1']]);
});

test('no looks, or no look 1: nothing, reported as no_looks until look 1 exists', async () => {
  for (const looks of [{}, { 2: { cam1: 2 } }]) {
    const r = room({ config: { cameras: CAMERAS, looks, looksArrived: true } });
    await r.comeback.observe(probe(['cam1']));
    assert.deepEqual(r.recalls, []);
    assert.equal(r.comeback.skipped(), 'no_looks');
    r.config = { cameras: CAMERAS, looks: LOOKS, looksArrived: true };
    await r.comeback.configChanged();
    assert.equal(r.comeback.skipped(), null);
    assert.deepEqual(r.recalls, [], 'dropped, not saved up');
  }
});

test('a probe that could not run changes nothing', async () => {
  const r = room();
  await r.comeback.observe(probe(['cam1']));
  await r.comeback.observe({ error: 'fetch implementation unavailable', up: [], down: ['cam1'] });
  await r.comeback.observe(probe(['cam1']));
  assert.equal(r.recalls.length, 1);
});
