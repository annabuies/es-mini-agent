'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const projectDir = path.resolve(__dirname, '..');
const SKIP = { skip: process.platform !== 'darwin' && 'needs BSD stat' };

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'es-preboot-'));
  t.after(() => { spawnSync('/bin/chmod', ['-R', 'u+rwx', root]); fs.rmSync(root, { recursive: true, force: true }); });
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'Users', 'room');
  const sentinel = path.join(home, 'Library', 'Application Support', 'obs-studio', '.sentinel');
  const archive = path.join(home, 'Library', 'Application Support', 'es-mini-agent', 'obs-sentinel-archive');
  fs.mkdirSync(bin);
  fs.mkdirSync(sentinel, { recursive: true });
  const boot = Math.floor(Date.now() / 1000) - 100;
  fs.writeFileSync(path.join(bin, 'sysctl'), `#!/bin/sh\necho "{ sec = ${boot}, usec = 1 } x"\n`, { mode: 0o755 });
  const marker = (dir, name, age) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, '');
    fs.utimesSync(f, boot + age, boot + age);
    return f;
  };
  const run = (arg = home) => spawnSync('/bin/bash', [path.join(projectDir, 'obs-preboot.sh'), arg], {
    env: { PATH: `${bin}:/usr/bin:/bin`, ES_PREBOOT_HOME_PREFIX: path.join(root, 'Users') },
  }).stdout.toString();
  const archived = () => (fs.existsSync(archive)
    ? fs.readdirSync(archive).flatMap((d) => fs.readdirSync(path.join(archive, d))) : []);
  return { root, home, sentinel, marker, run, archived };
}

test('boot job archives only run_* markers from before the boot', SKIP, (t) => {
  const s = sandbox(t);
  s.marker(s.sentinel, 'run_before', -500);
  s.marker(s.sentinel, 'run_since', 50);
  s.marker(s.sentinel, 'other-file', -500);
  assert.match(s.run(), /1 marker\(s\)/);
  assert.deepEqual(s.archived(), ['run_before']);
  assert.deepEqual(fs.readdirSync(s.sentinel).sort(), ['other-file', 'run_since']);
});

test('boot job refuses a symlinked marker folder and a path that is not a user home', SKIP, (t) => {
  const s = sandbox(t);
  const elsewhere = path.join(s.root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  s.marker(elsewhere, 'run_x', -500);
  fs.rmdirSync(s.sentinel);
  fs.symlinkSync(elsewhere, s.sentinel);
  assert.match(s.run(), /symlink/);
  assert.deepEqual(fs.readdirSync(elsewhere), ['run_x']);
  for (const bad of [s.root, path.join(s.home, '..', '..'), '', '/etc']) assert.match(s.run(bad), /refused/);
});

test('boot job: unreadable home says why and exits 0', SKIP, (t) => {
  const s = sandbox(t);
  fs.chmodSync(s.home, 0o000);
  assert.match(s.run(), /FileVault/);
});
