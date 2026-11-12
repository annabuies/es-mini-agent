'use strict';

// A1: the release package is reproducible from the repo, not from a wiki worktree.
// scripts/build-mini-package.sh for 20230f2 / 2026.11.05-1 must give the exact
// tar the 2026-11-05 runbook built: a62d02a7…c802 (29 files, 23 modules).

const assert = require('node:assert/strict');
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const projectDir = path.resolve(__dirname, '..');
const script = path.join(projectDir, 'scripts', 'build-mini-package.sh');
const REPO = process.env.ES_MINI_PKG_REPO || projectDir;
const COMMIT = '20230f20fdd3345451e947e907b26455daed787b';
const VERSION = '2026.11.05-1';
const TAR_SHA = 'a62d02a7d2d1a1c24f61383f5361a42f1a7a22c87da969af4f09addf8ab3c802';
const SUMS_SHA = '3151edbaeb9589ebfaf5fc0ba2c0267ec6b96abac2c46e133f4765564be2141a';

const hasCommit = spawnSync('git', ['-C', REPO, 'cat-file', '-e', `${COMMIT}^{commit}`]).status === 0;
const SKIP = { skip: !hasCommit && `commit ${COMMIT.slice(0, 7)} not in ${REPO}` };

function sha(file) {
  return require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test('package script passes bash 3.2 syntax check', () => {
  const r = spawnSync('/bin/bash', ['-n', script]);
  assert.equal(r.status, 0, r.stderr.toString());
});

test('package for 20230f2 / 2026.11.05-1 reproduces the 2026-11-05 tar byte for byte', SKIP, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'es-mini-pkg-'));
  try {
    const r = spawnSync('/bin/bash', [script, REPO, out, '20230f2', VERSION]);
    assert.equal(r.status, 0, r.stderr.toString());
    assert.match(r.stdout.toString(), /^files=29 modules=23$/m);
    const tar = path.join(out, `es-mini-agent-${VERSION}-20230f2.tar`);
    assert.equal(sha(tar), TAR_SHA);
    assert.equal(sha(path.join(out, `SHA256SUMS-files-${VERSION}.txt`)), SUMS_SHA);
    assert.equal(fs.readFileSync(path.join(out, 'SHA256SUMS-archive.txt'), 'utf8'),
      `${TAR_SHA}  es-mini-agent-${VERSION}-20230f2.tar\n`);
    const rel = fs.readFileSync(path.join(out, 'RELEASE.txt'), 'utf8');
    assert.match(rel, new RegExp(`^version=${VERSION.replace(/\./g, '\\.')}$`, 'm'));
    assert.match(rel, new RegExp(`^commit=${COMMIT}$`, 'm'));
    assert.match(rel, new RegExp(`^tar_sha256=${TAR_SHA}$`, 'm'));
    assert.match(rel, /^files=29$/m);
    assert.match(rel, /^built_at=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/m);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('package script refuses a version that does not match the commit', SKIP, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'es-mini-pkg-'));
  try {
    const r = spawnSync('/bin/bash', [script, REPO, out, '20230f2', '2026.11.02-1']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr.toString(), /package\.json version at 20230f2 is '2026\.11\.05-1', not '2026\.11\.02-1'/);
    assert.deepEqual(fs.readdirSync(out), []);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

// A2 (one-stop install): packaging stamps bootstrap.sh and ships the relay kit next to
// the tar. The stamping never enters the tar, so 20230f2 still gives a62d02a7…c802.
const headHasBoot = spawnSync('git', ['-C', REPO, 'cat-file', '-e', 'HEAD:bootstrap.sh']).status === 0;
const SKIP_TOOLS = { skip: (!hasCommit && `commit ${COMMIT.slice(0, 7)} not in ${REPO}`) || (!headHasBoot && 'HEAD has no bootstrap.sh') };

test('tools commit HEAD: tar unchanged; install.sh, relay kit and stamped bootstrap match RELEASE.txt', SKIP_TOOLS, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'es-mini-pkg-'));
  try {
    const r = spawnSync('/bin/bash', [script, REPO, out, '20230f2', VERSION, 'HEAD']);
    assert.equal(r.status, 0, r.stderr.toString());
    const tar = path.join(out, `es-mini-agent-${VERSION}-20230f2.tar`);
    assert.equal(sha(tar), TAR_SHA, 'the agent tar does not change');
    const rel = Object.fromEntries(fs.readFileSync(path.join(out, 'RELEASE.txt'), 'utf8').trim().split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2)));
    const head = spawnSync('git', ['-C', REPO, 'rev-parse', 'HEAD']).stdout.toString().trim();
    assert.equal(rel.tools_commit, head);
    assert.equal(rel.installer_sha256, sha(path.join(out, 'install.sh')));
    assert.equal(fs.readFileSync(path.join(out, 'install.sh'), 'utf8'),
      spawnSync('git', ['-C', REPO, 'show', 'HEAD:install.sh']).stdout.toString());
    assert.equal(rel.relay_kit, `relay-kit-${VERSION}.tar`);
    assert.equal(rel.relay_sha256, sha(path.join(out, rel.relay_kit)));
    assert.deepEqual(spawnSync('tar', ['-tf', path.join(out, rel.relay_kit)]).stdout.toString().trim().split('\n'),
      ['relay/', 'relay/com.es.preview-relay.plist', 'relay/mediamtx.yml', 'scripts/', 'scripts/install-preview-relay.sh']);
    const boot = path.join(out, 'bootstrap.sh');
    assert.equal(rel.bootstrap_sha256, sha(boot));
    const b = fs.readFileSync(boot, 'utf8');
    assert.match(b, new RegExp(`^ES_BOOT_VERSION="${VERSION.replace(/\./g, '\\.')}"$`, 'm'));
    assert.match(b, new RegExp(`^ES_BOOT_COMMIT="${rel.commit}"$`, 'm'));
    assert.match(b, new RegExp(`^ES_BOOT_TAR_SHA256="${rel.tar_sha256}"$`, 'm'));
    assert.match(b, new RegExp(`^ES_BOOT_INSTALLER_SHA256="${rel.installer_sha256}"$`, 'm'));
    assert.match(b, new RegExp(`^ES_BOOT_RELAY_SHA256="${rel.relay_sha256}"$`, 'm'));
    assert.ok(!b.includes('__ES_BOOT_'), 'no placeholder left');
    // a rebuild is byte-identical (built_at aside)
    const out2 = fs.mkdtempSync(path.join(os.tmpdir(), 'es-mini-pkg-'));
    try {
      assert.equal(spawnSync('/bin/bash', [script, REPO, out2, '20230f2', VERSION, 'HEAD']).status, 0);
      for (const f of ['install.sh', 'bootstrap.sh', rel.relay_kit, `es-mini-agent-${VERSION}-20230f2.tar`]) {
        assert.equal(sha(path.join(out2, f)), sha(path.join(out, f)), f);
      }
    } finally { fs.rmSync(out2, { recursive: true, force: true }); }
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('default tools commit = the agent commit: 20230f2 has no starter or relay kit, RELEASE.txt says none', SKIP, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'es-mini-pkg-'));
  try {
    const r = spawnSync('/bin/bash', [script, REPO, out, '20230f2', VERSION]);
    assert.equal(r.status, 0, r.stderr.toString());
    const rel = fs.readFileSync(path.join(out, 'RELEASE.txt'), 'utf8');
    assert.match(rel, new RegExp(`^tools_commit=${COMMIT}$`, 'm'));
    assert.match(rel, /^bootstrap_sha256=none$/m);
    assert.match(rel, /^relay_sha256=none$/m);
    assert.ok(!fs.existsSync(path.join(out, 'bootstrap.sh')));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('fleet-release/1 completeness: a module required by a listed module but missing from modules.txt fails the build', SKIP, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'es-pkg-missing-'));
  try {
    const repo = path.join(root, 'repo');
    execFileSync('git', ['clone', '-q', '--shared', '--no-checkout', projectDir, repo]);
    execFileSync('git', ['-C', repo, 'checkout', '-q', 'd63bf49cec644b4304c9a7db903cb45915d50722']);
    const mods = fs.readFileSync(path.join(repo, 'modules.txt'), 'utf8').split('\n').filter((l) => l.trim() !== 'auto-stop.js').join('\n');
    fs.writeFileSync(path.join(repo, 'modules.txt'), mods);
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', 'drop auto-stop.js from the manifest']);
    const r = spawnSync('/bin/bash', [path.join(projectDir, 'scripts', 'build-mini-package.sh'), repo, path.join(root, 'out'), 'HEAD', '2026.11.09-1'], { encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /server\.js requires \.\/auto-stop\.js, which modules\.txt at [0-9a-f]{7} does not list/);
    assert.ok(!fs.existsSync(path.join(root, 'out', 'es-mini-agent-2026.11.09-1-' + execFileSync('git', ['-C', repo, 'rev-parse', '--short=7', 'HEAD']).toString().trim() + '.tar')), 'no tar written');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
