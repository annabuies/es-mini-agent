'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { contentTypeForKey } = require('../storage-upload');

test('contentTypeForKey identifies inline-playable audio and video uploads', () => {
  assert.equal(contentTypeForKey('recordings/bench-1/audio/take-mic1.m4a'), 'audio/mp4');
  assert.equal(contentTypeForKey('recordings/bench-1/audio/take.aac'), 'audio/aac');
  assert.equal(contentTypeForKey('recordings/bench-1/audio/take.wav'), 'audio/wav');
  assert.equal(contentTypeForKey('recordings/bench-1/master/take.mov'), 'video/quicktime');
  assert.equal(contentTypeForKey('recordings/bench-1/master/take.MP4'), 'video/mp4');
  assert.equal(contentTypeForKey('recordings/bench-1/master/take.mkv'), 'video/x-matroska');
  assert.equal(contentTypeForKey('recordings/bench-1/notes.txt'), null);
});

test('the agent never builds a storage address: a bucket with no S3_ENDPOINT means uploads are off', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'es-noaddr-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: home,
    env: { PATH: '/usr/bin:/bin', HOME: home, PORT: '0', BUILDING_ID: 't', RECORD_CONTROL_KEY: 'k',
      S3_BUCKET: 'b', S3_REGION: 'us-east-1', S3_ACCESS_KEY_ID: 'a', S3_SECRET_ACCESS_KEY: 's' },
  });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const until = Date.now() + 20000;
  while (!/uploads: off|amazonaws|listening/i.test(out) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!out.includes('amazonaws'), out);
  assert.match(out, /uploads: off, no storage address/);
});
