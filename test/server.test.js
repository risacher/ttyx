'use strict';

// Integration tests for lib/ttyx.js: a real Server on a random port,
// driven through socket.io-client, with simple shells in place of
// bin/ssh-localhost.
//
// Tests marked `todo` describe known bugs. They run and report, but
// don't fail `npm test`. When a fix lands, drop the `todo` option.

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { io } = require('socket.io-client');
const { Server } = require('../lib/ttyx');

// A shell that echoes input back. `exec` so the pty's pid is cat's pid.
const CAT = ['-c', 'exec cat'];

// Like CAT, but ignores SIGHUP, as bin/ssh-localhost effectively does
// (it traps HUP but waits for ssh first). Such a shell only exits when
// read() on its tty fails, which needs every copy of the pty master
// closed.
const CAT_IGNORING_HUP = ['-c', 'trap "" HUP; exec cat'];

function startServer(t, overrides = {}) {
  const server = new Server({
    shell: '/bin/sh',
    shellArgs: CAT,
    shellEnv: { PATH: process.env.PATH },
    https: { disabled: true },
    syncSession: false,
    ...overrides,
  });

  t.after(() => stopServer(server));

  return new Promise((resolve, reject) => {
    // Server.listen() treats port 0 as "use the default", so go direct.
    server.server.once('error', reject);
    server.server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.server.address().port });
    });
  });
}

function stopServer(server) {
  // Close sockets first: with syncSession, each disconnect arms the
  // session's timeout, which would keep the process alive.
  server.io.close();
  for (const session of Object.values(server.sessions)) {
    session.clearTimeout();
    for (const term of Object.values(session.terms)) {
      try { term.destroy(); } catch (e) { /* already gone */ }
    }
  }
  server.server.close();
}

function connect(t, port, tid) {
  const sock = io(`http://127.0.0.1:${port}`, {
    query: { tid },
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
  });
  t.after(() => sock.disconnect());
  return new Promise((resolve, reject) => {
    sock.once('connect', () => resolve(sock));
    sock.once('connect_error', reject);
  });
}

function create(sock, cols = 80, rows = 24) {
  return new Promise((resolve, reject) => {
    sock.emit('create', cols, rows, (err, data) => {
      if (err) reject(new Error(JSON.stringify(err)));
      else resolve(data);
    });
  });
}

// Round trip through the server: 'process' replies via callback, and
// socket.io handles a client's events in order, so once this resolves
// every earlier event from `sock` has been processed. `id` must name a
// live term: for an unknown id the server never calls back.
function roundTrip(sock, id) {
  return new Promise((resolve) => sock.emit('process', id, resolve));
}

function waitForEvent(sock, event, pred = () => true, ms = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.off(event, handler);
      reject(new Error(`timed out waiting for '${event}'`));
    }, ms);
    function handler(...args) {
      if (!pred(...args)) return;
      clearTimeout(timer);
      sock.off(event, handler);
      resolve(args);
    }
    sock.on(event, handler);
  });
}

// Collects 'data' output for one terminal until it contains `text`.
function waitForOutput(sock, id, text, ms = 3000) {
  let buf = '';
  return waitForEvent(sock, 'data', (tid, data) => {
    if (tid !== id) return false;
    buf += data;
    return buf.includes(text);
  }, ms);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

async function waitUntil(cond, ms = 2000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await sleep(25);
  }
  return false;
}

function waitForExit(pid, ms) {
  return waitUntil(() => !isAlive(pid), ms);
}

function serverTerm(server, tid, id) {
  return server.sessions[tid].terms[id];
}

test('create spawns a pty and echoes data back', async (t) => {
  const { server, port } = await startServer(t);
  const sock = await connect(t, port, 'echo');

  const res = await create(sock);
  assert.equal(typeof res.id, 'string');
  assert.ok(res.id.length > 0);
  assert.ok(serverTerm(server, 'echo', res.id), 'server tracks the term');

  const got = waitForOutput(sock, res.id, 'hello ttyx');
  sock.emit('data', res.id, 'hello ttyx\n');
  await got;
});

test('resize updates the pty size', async (t) => {
  const { server, port } = await startServer(t);
  const sock = await connect(t, port, 'resize');
  const { id } = await create(sock, 80, 24);

  sock.emit('resize', id, 100, 40);
  await roundTrip(sock, id);

  const term = serverTerm(server, 'resize', id);
  assert.equal(term.cols, 100);
  assert.equal(term.rows, 40);
});

test('kill from the client ends the shell', async (t) => {
  const { server, port } = await startServer(t);
  const sock = await connect(t, port, 'kill');
  const { id } = await create(sock);
  const pid = serverTerm(server, 'kill', id).pid;

  sock.emit('kill', id);

  assert.ok(await waitUntil(() => !server.sessions.kill.terms[id]),
    'server forgets the term');
  assert.ok(await waitForExit(pid), `shell ${pid} should have exited`);
});

test('server sends kill when the shell exits', async (t) => {
  const { port } = await startServer(t);
  const sock = await connect(t, port, 'exit');
  const { id } = await create(sock);

  const killed = waitForEvent(sock, 'kill', (kid) => kid === id);
  sock.emit('data', id, '\x04'); // ^D: cat sees EOF and exits
  await killed;
});

test('disconnect without syncSession destroys the terms', async (t) => {
  const { server, port } = await startServer(t);
  const sock = await connect(t, port, 'nosync');
  const { id } = await create(sock);
  const pid = serverTerm(server, 'nosync', id).pid;

  sock.disconnect();

  assert.ok(await waitForExit(pid), `shell ${pid} should have exited`);
  assert.equal(server.sessions.nosync, undefined);
});

test('reconnecting with the same tid resumes the session', async (t) => {
  const { server, port } = await startServer(t, { syncSession: true });
  const first = await connect(t, port, 'resume');
  const { id } = await create(first);
  const pid = serverTerm(server, 'resume', id).pid;

  first.disconnect();
  await sleep(100);

  const synced = new Promise((resolve) => {
    // 'sync' is emitted during the handshake, so listen before connecting.
    const sock = io(`http://127.0.0.1:${port}`, {
      query: { tid: 'resume' },
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
    });
    t.after(() => sock.disconnect());
    sock.once('sync', (terms) => resolve({ sock, terms }));
  });
  const { sock, terms } = await synced;

  assert.ok(terms[id], 'sync lists the existing term');
  assert.ok(isAlive(pid), 'shell survived the disconnect');

  const got = waitForOutput(sock, id, 'still here');
  sock.emit('data', id, 'still here\n');
  await got;

  // Session.sync() resizes each term again 30ms after a resume. Let it
  // run before cleanup destroys the term: resizing a destroyed pty
  // throws EBADF from a timer, which would crash a real server too.
  await sleep(100);
});

test('sessionTimeout destroys the terms of an abandoned session', async (t) => {
  const { server, port } = await startServer(t, {
    syncSession: true,
    sessionTimeout: 200,
  });
  const sock = await connect(t, port, 'timeout');
  const { id } = await create(sock);
  const pid = serverTerm(server, 'timeout', id).pid;

  sock.disconnect();
  await sleep(100);
  assert.ok(isAlive(pid), 'shell survives until the timeout');

  assert.ok(await waitForExit(pid), `shell ${pid} should have exited`);
  assert.equal(server.sessions.timeout, undefined);
});

test('after a timeout, the client is told its terms are gone', {
  todo: 'server silently drops writes to unknown terms; the browser keeps showing dead windows',
}, async (t) => {
  const { port } = await startServer(t, {
    syncSession: true,
    sessionTimeout: 100,
  });
  const first = await connect(t, port, 'stale');
  const { id } = await create(first);

  first.disconnect();
  await sleep(400);

  const sock = await connect(t, port, 'stale');
  const killed = waitForEvent(sock, 'kill', (kid) => kid === id, 1000);
  sock.emit('data', id, 'anyone there?\n');
  await killed;
});

test('closing one term ends its shell while another term is open', {
  todo: 'node-pty 0.10.1 leaks pty master fds into later children, so the shell never sees a hangup',
}, async (t) => {
  const { server, port } = await startServer(t, { shellArgs: CAT_IGNORING_HUP });
  const sock = await connect(t, port, 'leak');
  const a = await create(sock);
  const b = await create(sock);
  const pidA = serverTerm(server, 'leak', a.id).pid;
  const pidB = serverTerm(server, 'leak', b.id).pid;

  sock.emit('kill', a.id);
  await roundTrip(sock, b.id);

  const exited = await waitForExit(pidA);
  if (!exited) process.kill(pidA, 'SIGKILL'); // don't leave it behind
  assert.ok(exited, `shell ${pidA} should have exited`);
  assert.ok(isAlive(pidB), 'the other shell is untouched');
});
