'use strict';

// fleet-release/1 on the Mini (R46): the shared version vectors, and the `update` op's guard
// (self-update.js). The update op must install only an explicit pinned target, never an
// older, incomparable or same-version-other-commit one, and never while busy. Every refusal
// happens before any network call.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const su = require('../self-update');

const projectDir = path.resolve(__dirname, '..');
const vec = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'fleet-release-v1-vectors.json'), 'utf8'));
const SOURCE_VERSION = /const AGENT_VERSION = '([^']+)';/.exec(fs.readFileSync(path.join(projectDir, 'server.js'), 'utf8'))[1];
const BENCH_V = '2026.11.09-1';
const BENCH_C = 'd63bf49cec644b4304c9a7db903cb45915d50722';
const REG_V = '2026.11.05-1';
const REG_C = '20230f20fdd3345451e947e907b26455daed787b';

test('vectors: valid versions parse, invalid ones (lane builds, bad dates, padding) do not', () => {
  for (const v of vec.valid) assert.ok(su.parseAgentVersion(v), v);
  for (const v of vec.invalid) assert.equal(su.parseAgentVersion(v), null, String(v));
});

test('vectors: compare is numeric (date, N), null when not comparable', () => {
  for (const [a, b, want] of vec.compare) assert.equal(su.compareAgentVersions(a, b), want, `${a} vs ${b}`);
});

test('checkTarget: the 2026-11-12 bench case (registry 2026.11.05-1 over running 2026.11.09-1) is refused', () => {
  const d = su.checkTarget({ target: { version: REG_V, commit: REG_C }, agentVersion: BENCH_V, agentCommit: BENCH_C });
  assert.equal(d.ok, false);
  assert.equal(d.stage, 'downgrade_refused');
  assert.match(d.detail, /running 2026\.11\.09-1 is newer than target 2026\.11\.05-1/);
});

test('checkTarget: no target, short commit, malformed version, unknown running, other commit, bad digest', () => {
  const cases = [
    [{ target: undefined, agentVersion: BENCH_V }, 'target'],
    [{ target: { version: BENCH_V, commit: 'd63bf49' }, agentVersion: REG_V }, 'target'],
    [{ target: { version: '2026.11.09-s1', commit: BENCH_C }, agentVersion: REG_V }, 'target'],
    [{ target: { version: BENCH_V, commit: BENCH_C, modules_sha256: 'abc' }, agentVersion: REG_V }, 'target'],
    [{ target: { version: BENCH_V, commit: BENCH_C }, agentVersion: null }, 'version_order'],
    [{ target: { version: BENCH_V, commit: BENCH_C }, agentVersion: '2026.11.02-s3' }, 'version_order'],
    [{ target: { version: BENCH_V, commit: BENCH_C }, agentVersion: BENCH_V, agentCommit: REG_C }, 'version_order'],
  ];
  for (const [input, stage] of cases) {
    const d = su.checkTarget(input);
    assert.equal(d.ok, false, JSON.stringify(input));
    assert.equal(d.stage, stage, JSON.stringify(input));
  }
});

test('checkTarget: forward, same-version reinstall, and an AUTHORISED rollback are allowed', () => {
  assert.deepEqual(su.checkTarget({ target: { version: BENCH_V, commit: BENCH_C }, agentVersion: REG_V }), { ok: true, order: 1 });
  assert.deepEqual(su.checkTarget({ target: { version: BENCH_V, commit: BENCH_C }, agentVersion: BENCH_V, agentCommit: BENCH_C }), { ok: true, order: 0 });
  // allow_downgrade_from must name exactly what runs, and an authorization reference is required.
  assert.equal(su.checkTarget({ target: { version: REG_V, commit: REG_C, allow_downgrade_from: '2026.11.08-1', authorization: 'x' }, agentVersion: BENCH_V }).ok, false);
  assert.equal(su.checkTarget({ target: { version: REG_V, commit: REG_C, allow_downgrade_from: BENCH_V, authorization: '  ' }, agentVersion: BENCH_V }).ok, false);
  const d = su.checkTarget({ target: { version: REG_V, commit: REG_C, allow_downgrade_from: BENCH_V, authorization: 'C00 2026-11-12 #1' }, agentVersion: BENCH_V });
  assert.equal(d.ok, true);
  assert.equal(d.downgrade, true);
});

test('pinnedRawBase: the default branch URL becomes the target commit; a mirror is kept', () => {
  assert.equal(su.pinnedRawBase('https://raw.githubusercontent.com/annabuies/es-mini-agent/main', BENCH_C),
    `https://raw.githubusercontent.com/annabuies/es-mini-agent/${BENCH_C}`);
  assert.equal(su.pinnedRawBase(undefined, BENCH_C), `https://raw.githubusercontent.com/annabuies/es-mini-agent/${BENCH_C}`);
  assert.equal(su.pinnedRawBase('http://127.0.0.1:9/x/', BENCH_C), 'http://127.0.0.1:9/x');
});

// ---------- runSelfUpdate end to end against a local file server ----------
function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function withServer(fn, { mutate } = {}) {
  const manifest = fs.readFileSync(path.join(projectDir, 'modules.txt'), 'utf8');
  let hits = 0;
  const server = http.createServer(async (req, res) => {
    hits += 1;
    const name = decodeURIComponent((req.url || '/').slice(1));
    try {
      let body = name === 'modules.txt' ? manifest : await fsp.readFile(path.join(projectDir, name), 'utf8');
      if (mutate) body = mutate(name, body);
      res.writeHead(200); res.end(body);
    } catch (_) { res.writeHead(404); res.end('nf'); }
  });
  const port = await listen(server);
  const projectTmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'es-fr1-'));
  const env = { RECORD_CONTROL_KEY: process.env.RECORD_CONTROL_KEY, BUILDING_ID: process.env.BUILDING_ID };
  process.env.RECORD_CONTROL_KEY = 'fr1-test-key'; process.env.BUILDING_ID = 'fr1-test';
  try {
    return await fn({ base: `http://127.0.0.1:${port}`, dir: projectTmp, hits: () => hits });
  } finally {
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise((r) => server.close(r));
    await fsp.rm(projectTmp, { recursive: true, force: true });
  }
}

test('runSelfUpdate: every refusal happens before any network call and touches nothing', async () => {
  await withServer(async ({ base, dir, hits }) => {
    const target = { version: REG_V, commit: REG_C };
    const refusals = [
      [{ busyReason: () => null }, 'target'],                                            // legacy call shape: no target
      [{ busyReason: () => null, target, agentVersion: BENCH_V }, 'downgrade_refused'],  // the bench case
      [{ target: { version: SOURCE_VERSION, commit: 'b'.repeat(40) }, agentVersion: REG_V }, 'busy'], // no busy check = refusal
      [{ busyReason: () => 'paused', target: { version: SOURCE_VERSION, commit: 'b'.repeat(40) }, agentVersion: REG_V }, 'busy'],
      [{ busyReason: () => 'uploading', target: { version: SOURCE_VERSION, commit: 'b'.repeat(40) }, agentVersion: REG_V }, 'busy'],
    ];
    for (const [opts, stage] of refusals) {
      const r = await su.runSelfUpdate({ projectDir: dir, repoRawBase: base, ...opts });
      assert.equal(r.ok, false, JSON.stringify(opts));
      assert.equal(r.stage, stage, `${JSON.stringify(opts)} -> ${r.stage}: ${r.detail}`);
    }
    assert.equal(hits(), 0, 'no request made');
    assert.deepEqual(await fsp.readdir(dir), [], 'nothing written');
  });
});

test('runSelfUpdate: staged code that is not the target version is refused at verify (nothing swapped)', async () => {
  await withServer(async ({ base, dir }) => {
    const r = await su.runSelfUpdate({ projectDir: dir, repoRawBase: base, busyReason: () => null,
      target: { version: '2026.12.01-1', commit: 'c'.repeat(40) }, agentVersion: REG_V });
    assert.equal(r.ok, false);
    assert.equal(r.stage, 'verify');
    assert.match(r.detail, /staged server\.js is not version 2026\.12\.01-1/);
    assert.deepEqual(await fsp.readdir(dir), []);
  });
});

test('runSelfUpdate: a module-set digest mismatch is refused; the right digest installs and records version + commit', async () => {
  const modules = fs.readFileSync(path.join(projectDir, 'modules.txt'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const digest = su.modulesDigest(projectDir, modules);
  await withServer(async ({ base, dir }) => {
    const bad = await su.runSelfUpdate({ projectDir: dir, repoRawBase: base, busyReason: () => null,
      target: { version: SOURCE_VERSION, commit: 'd'.repeat(40), modules_sha256: 'e'.repeat(64) }, agentVersion: REG_V });
    assert.equal(bad.stage, 'verify');
    assert.match(bad.detail, /digest mismatch/);
    const ok = await su.runSelfUpdate({ projectDir: dir, repoRawBase: base, busyReason: () => null,
      target: { version: SOURCE_VERSION, commit: 'd'.repeat(40), modules_sha256: digest }, agentVersion: REG_V });
    assert.equal(ok.ok, true, ok.detail);
    assert.equal(ok.version, SOURCE_VERSION);
    const st = JSON.parse(await fsp.readFile(path.join(dir, 'update-state.json'), 'utf8'));
    assert.equal(st.commit, 'd'.repeat(40));
    assert.equal(st.version, SOURCE_VERSION);
    assert.equal(st.previousVersion, REG_V);
    assert.equal(st.downgrade, undefined);
  });
});

test('runSelfUpdate: one tampered module fails the digest, so a mirror cannot swap code in', async () => {
  const modules = fs.readFileSync(path.join(projectDir, 'modules.txt'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const digest = su.modulesDigest(projectDir, modules);
  await withServer(async ({ base, dir }) => {
    const r = await su.runSelfUpdate({ projectDir: dir, repoRawBase: base, busyReason: () => null,
      target: { version: SOURCE_VERSION, commit: 'd'.repeat(40), modules_sha256: digest }, agentVersion: REG_V });
    assert.equal(r.stage, 'verify');
  }, { mutate: (name, body) => (name === 'power.js' ? body + '\n// tampered\n' : body) });
});

test('R46 fail-before: the pre-guard self-update (c2b719f) installs whatever the base serves, with no target at all', async (t) => {
  const { spawnSync, execFileSync } = require('node:child_process');
  const PRE = 'c2b719f31d533b3dbd2f170fe49081bb7b171295';
  if (spawnSync('git', ['-C', projectDir, 'cat-file', '-e', `${PRE}^{commit}`]).status !== 0) { t.skip('needs c2b719f'); return; }
  const oldDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'es-fr1-old-'));
  const originalFetch = global.fetch;
  try {
    await fsp.writeFile(path.join(oldDir, 'self-update.js'), execFileSync('git', ['-C', projectDir, 'show', `${PRE}:self-update.js`]));
    const old = require(path.join(oldDir, 'self-update.js'));
    // Its "label" call to the GitHub API is answered locally: no network from a test.
    global.fetch = (url, o) => (String(url).startsWith('https://api.github.com/') ? Promise.resolve(new Response('{"sha":"main-tip"}', { status: 200 })) : originalFetch(url, o));
    await withServer(async ({ base, dir }) => {
      const r = await old.runSelfUpdate({ projectDir: dir, repoRawBase: base, busyReason: () => null });
      assert.equal(r.ok, true, 'old updater swaps in unpinned code');
      assert.equal(r.commit, 'main-tip');
    });
  } finally {
    global.fetch = originalFetch;
    await fsp.rm(oldDir, { recursive: true, force: true });
  }
});
