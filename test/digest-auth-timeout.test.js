'use strict';

// The caller's timeout is for the whole request: connecting, both attempts and the answer.
// Requests that must not outlive it run in a child process, which has to exit by itself:
// a timer or socket left behind keeps it alive.

const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { requestWithDigest } = require('../digest-auth');
const { runPower } = require('../power');

const ROOT = path.join(__dirname, '..');
const CHALLENGE = 'Digest realm="fake", nonce="n1", qop="auth", algorithm=MD5';

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return `127.0.0.1:${server.address().port}`;
}

/** 401 to a request with no Authorization, then `answer` for the signed one. */
const challenged = (answer) => (req, res) => {
  if (!req.headers.authorization) { res.writeHead(401, { 'WWW-Authenticate': CHALLENGE, connection: 'close' }); res.end(); return; }
  answer(req, res);
};

/** 200 at once, then a byte every 100 ms: never idle, done only after `ms`. */
const trickle = (ms, text = 'true') => (req, res) => {
  const count = Math.ceil(ms / 100);
  res.writeHead(200, { 'content-length': count + text.length, connection: 'close' });
  let sent = 0;
  const timer = setInterval(() => {
    if (sent++ < count) return res.write(' ');
    clearInterval(timer);
    res.end(text);
  }, 100);
  res.on('close', () => clearInterval(timer));
};

/**
 * A port that never accepts: the listener's process is stuck, so once its queue is full
 * the system drops new connection requests, as with a camera that does not answer them.
 */
async function unacceptedPort(t) {
  const listener = spawn(process.execPath, ['-e', `
    const server = require('net').createServer();
    server.listen({ port: 0, host: '127.0.0.1', backlog: 1 }, () => {
      require('fs').writeSync(1, server.address().port + '\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
    });`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => listener.kill('SIGKILL'));
  const port = await new Promise((resolve) => listener.stdout.once('data', (d) => resolve(Number(String(d).trim()))));
  const fillers = [];
  t.after(() => fillers.forEach((s) => s.destroy()));
  for (let i = 0; i < 8; i += 1) {
    const socket = net.connect(port, '127.0.0.1').on('error', () => {});
    fillers.push(socket);
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (socket.connecting) return port;
  }
  throw new Error('the listener accepted every connection');
}

/** Runs `body` (async, returns a value) in a fresh node: { out, ms of the whole process }. */
function inChild(body, arg) {
  const code = `const [root, arg] = process.argv.slice(1);
    (async () => { ${body} })().then((out) => process.stdout.write('\\nRESULT ' + JSON.stringify(out)));`;
  const from = Date.now();
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['-e', code, ROOT, String(arg)], { timeout: 8000, killSignal: 'SIGKILL' }, (error, stdout) => {
      if (error) return reject(new Error(`still running after ${Date.now() - from} ms: ${error.message}`));
      resolve({ out: JSON.parse(stdout.split('RESULT ')[1]), ms: Date.now() - from });
    });
  });
}

test('a camera that never accepts the connection: the recall ends within its timeout and leaves nothing', { timeout: 30000 }, async (t) => {
  const port = await unacceptedPort(t);
  const { out, ms } = await inChild(`const { recall } = require(root + '/ptz');
    const from = Date.now();
    const outcome = await recall('127.0.0.1:' + arg, 1, { timeoutMs: 700 });
    return { outcome, took: Date.now() - from };`, port);
  assert.equal(out.outcome, 'timeout');
  assert.ok(out.took >= 650 && out.took < 2500, `recall took ${out.took} ms`);
  assert.ok(ms < 5000, `the process took ${ms} ms to end`);
});

test('every way out clears the timer: nothing keeps the process alive for the rest of a long timeout', { timeout: 30000 }, async (t) => {
  const host = await serve(t, (req, res) => {
    if (req.url === '/nocreds') { res.writeHead(401, { 'WWW-Authenticate': CHALLENGE, connection: 'close' }); res.end(); return; }
    res.writeHead(req.url === '/bad' ? 500 : 200, { connection: 'close' });
    res.end('ok');
  });
  const { out } = await inChild(`const { requestWithDigest } = require(root + '/digest-auth');
    const codes = [];
    for (const url of ['http://' + arg + '/', 'http://' + arg + '/bad', 'http://' + arg + '/nocreds', 'http://127.0.0.1:1/', 'not a url']) {
      for (const includeBody of [false, true]) codes.push((await requestWithDigest({ url, timeoutMs: 30000, includeBody })).statusCode);
    }
    return codes;`, host);
  assert.deepEqual(out, [200, 200, 500, 500, 401, 401, null, null, null, null]);
});

test('the clock jumping back between the two attempts does not stretch the timeout', { timeout: 30000 }, async (t) => {
  const host = await serve(t, challenged(() => {}));
  const { out } = await inChild(`const { requestWithDigest } = require(root + '/digest-auth');
    const real = Date.now; let calls = 0;
    Date.now = () => real() - (calls++ ? 3600000 : 0);
    const result = await requestWithDigest({ url: 'http://' + arg + '/', username: 'u', password: 'p', timeoutMs: 700 });
    return { timedOut: result.timedOut };`, host);
  assert.equal(out.timedOut, true);
});

test('a slow but real answer inside the limit works, both attempts together', { timeout: 30000 }, async (t) => {
  const slow = challenged((req, res) => setTimeout(() => trickle(300)(req, res), 300));
  const host = await serve(t, (req, res) => setTimeout(() => slow(req, res), 300));
  const result = await requestWithDigest({ url: `http://${host}/`, username: 'u', password: 'p', timeoutMs: 3000, includeBody: true });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.trim(), 'true');
});

test('the limit is for the whole request: an answer that keeps trickling past it is cut off', { timeout: 30000 }, async (t) => {
  const host = await serve(t, trickle(2500));
  const from = Date.now();
  const result = await requestWithDigest({ url: `http://${host}/`, timeoutMs: 500 });
  assert.equal(result.timedOut, true);
  assert.equal(result.statusCode, null);
  assert.ok(Date.now() - from < 1800, `took ${Date.now() - from} ms`);
});

for (const [what, answer] of [['never answered', () => {}], ['answered too slowly', trickle(2500)]]) {
  test(`a power strip write that is ${what}: outlet state not known, and the write is not sent again`, { timeout: 10000 }, async (t) => {
    const seen = [];
    const strip = challenged(answer);
    const host = await serve(t, (req, res) => { seen.push(`${req.method} ${req.headers.authorization ? 'signed' : 'unsigned'}`); req.resume(); strip(req, res); });
    const config = { baseUrl: `http://${host}`, credentials: { username: 'u', password: 'p' }, switchable: ['lights'] };
    const result = await runPower(config, { action: 'off', outlets: ['lights'] }, {}, { timeoutMs: 500 });
    assert.deepEqual(result, { ok: false, action: 'off', outlets: { lights: { outlet: 4, result: 'timeout', on: null } } });
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.deepEqual(seen, ['PUT unsigned', 'PUT signed']);
  });
}
