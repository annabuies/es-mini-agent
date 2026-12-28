'use strict';

// The installer's boot cleanup + reopen list block, run on its own in a temp folder.
// sudo, chown, chflags, launchctl and `ls -lO` are shims: nothing real is touched.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const projectDir = path.resolve(__dirname, '..');
const install = fs.readFileSync(path.join(projectDir, 'install.sh'), 'utf8');
const block = install.slice(install.indexOf('# ---------- boot cleanup and reopen lists'), install.indexOf('xml_escape() {'));
const SKIP = { skip: process.platform !== 'darwin' && 'needs macOS' };

function run(t, { sudo = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'es-boot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const byHost = path.join(home, 'Library', 'Preferences', 'ByHost');
  const group = path.join(home, 'Library', 'Group Containers', 'group.com.apple.loginwindow.persistent-apps');
  for (const d of [bin, byHost, group]) fs.mkdirSync(d, { recursive: true });
  const lists = [path.join(byHost, 'com.apple.loginwindow.ABC.plist'), path.join(group, 'persistantApps')];
  for (const f of lists) fs.writeFileSync(f, 'apps');
  const shim = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  shim('sudo', `echo "sudo $*" >> "${root}/calls"\n[ "$1" = -n ] && shift\n${sudo ? 'exec "$@"' : 'exit 1'}`);
  shim('chown', `echo "chown $*" >> "${root}/calls"`);
  shim('chflags', `echo "chflags $*" >> "${root}/calls"\necho "$2" >> "${root}/locked"`);
  shim('launchctl', `echo "launchctl $*" >> "${root}/calls"`);
  shim('ls', `if [ "$1" = -lO ]; then if grep -Fx -- "$2" "${root}/locked" >/dev/null 2>&1; then echo "-rw 1 root staff uchg $2"; else echo "-rw 1 room staff - $2"; fi; exit 0; fi\nexec /bin/ls "$@"`);
  const script = `set -euo pipefail
ok() { echo "$*"; }; info() { echo "$*"; }; warn() { echo "$*"; }
WORK="${root}"
${block}
install_boot_cleanup "${projectDir}"
lock_reopen_lists
echo "boot=$BOOT_REPORT"; echo "reopen=$REOPEN_REPORT"`;
  const r = spawnSync('/bin/bash', ['-c', script], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ES_MINI_SYS_ROOT: path.join(root, 'sys') } });
  const calls = fs.existsSync(path.join(root, 'calls')) ? fs.readFileSync(path.join(root, 'calls'), 'utf8') : '';
  return { out: r.stdout.toString() + r.stderr.toString(), status: r.status, calls, lists, home, sys: path.join(root, 'sys') };
}

test('installs the boot job root-owned, running as the Mini user, and empties and locks both lists', SKIP, (t) => {
  const r = run(t);
  assert.equal(r.status, 0, r.out);
  const daemon = fs.readFileSync(path.join(r.sys, 'Library', 'LaunchDaemons', 'com.es.obs-preboot.plist'), 'utf8');
  assert.match(daemon, /<key>UserName<\/key>/);
  assert.ok(daemon.includes(`<string>${r.home}</string>`));
  assert.doesNotMatch(daemon, /__/);
  assert.match(r.calls, /chown root:wheel .*com\.es\.obs-preboot\.plist/);
  assert.match(r.calls, /launchctl bootstrap system /);
  for (const f of r.lists) {
    assert.equal(fs.readFileSync(f, 'utf8'), '');
    assert.ok(r.calls.includes(`chflags uchg ${f}`), f);
  }
  assert.match(r.out, /boot=on/);
  assert.match(r.out, /reopen=old: locked; macOS 27: locked/);
});

test('without the Mac password nothing is changed and the report says what is missing', SKIP, (t) => {
  const r = run(t, { sudo: false });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /boot=missing \(no admin password\)/);
  assert.match(r.out, /reopen=old: not locked/);
  assert.equal(fs.readFileSync(r.lists[0], 'utf8'), 'apps');
});
