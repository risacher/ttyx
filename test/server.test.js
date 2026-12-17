'use strict';

// Integration tests for lib/ttyx.js: a real Server on a random port,
// driven through socket.io-client, with simple shells in place of
// bin/ssh-localhost.

const fs = require('node:fs');
const path = require('node:path');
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
      try { process.kill(-term.pid, 'SIGKILL'); } catch (e) { /* ditto */ }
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

// Like connect(), but also returns the 'sync' the server sends at once,
// which is missed unless you listen before connecting.
function connectAndSync(t, port, tid, options = {}) {
  const sock = io(`http://127.0.0.1:${port}`, {
    query: { tid },
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    ...options,
  });
  t.after(() => sock.disconnect());
  return waitForEvent(sock, 'sync').then(([terms]) => ({ sock, terms }));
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
// every earlier event from `sock` has been processed.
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

test('bin/ssh-localhost shows its login prompt', async (t) => {
  const { port } = await startServer(t, {
    shell: path.join(__dirname, '../bin/ssh-localhost'),
    shellArgs: ['test', '127.0.0.1'],
  });
  const sock = await connect(t, port, 'login');
  // The prompt can arrive before the reply to 'create'.
  const prompt = waitForEvent(sock, 'data', (id, data) => data.includes('Login: '));
  await create(sock);
  await prompt;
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

  const { sock, terms } = await connectAndSync(t, port, 'resume');

  assert.ok(terms[id], 'sync lists the existing term');
  assert.ok(isAlive(pid), 'shell survived the disconnect');

  const got = waitForOutput(sock, id, 'still here');
  sock.emit('data', id, 'still here\n');
  await got;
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

test('after a timeout, the client is told its terms are gone', async (t) => {
  const { port } = await startServer(t, {
    syncSession: true,
    sessionTimeout: 100,
  });
  const first = await connect(t, port, 'stale');
  const { id } = await create(first);

  first.disconnect();
  await sleep(400);

  const { sock, terms } = await connectAndSync(t, port, 'stale');
  assert.deepEqual(terms, {});

  // And again if it writes to one regardless.
  const killed = waitForEvent(sock, 'kill', (kid) => kid === id, 1000);
  sock.emit('data', id, 'anyone there?\n');
  await killed;
});

test('a resumed session uses the new client address', async (t) => {
  const seen = [];
  const { port } = await startServer(t, {
    syncSession: true,
    shellArgs: (session) => {
      seen.push(session.req.headers['x-forwarded-for']);
      return CAT;
    },
  });
  for (const addr of ['192.0.2.1', '192.0.2.2']) {
    const { sock } = await connectAndSync(t, port, 'moved', {
      extraHeaders: { 'x-forwarded-for': addr },
    });
    await create(sock);
  }
  assert.deepEqual(seen, ['192.0.2.1', '192.0.2.2']);
});

// Closing a term must end its shell even while later terms are open.
const STUBBORN_SHELLS = {
  'ignores SIGHUP': CAT_IGNORING_HUP,
  // As bin/ssh-localhost does while ssh runs.
  'traps SIGHUP while waiting for a command':
    ['-c', 'trap "exit 129" HUP; sleep 300; exit 1'],
};

for (const [name, shellArgs] of Object.entries(STUBBORN_SHELLS)) {
  test(`closing a term ends a shell that ${name}`, async (t) => {
    const { server, port } = await startServer(t, { shellArgs });
    const sock = await connect(t, port, 'leak');
    const a = await create(sock);
    const b = await create(sock);
    const pidA = serverTerm(server, 'leak', a.id).pid;
    const pidB = serverTerm(server, 'leak', b.id).pid;
    await sleep(200); // let the shells start

    sock.emit('kill', a.id);
    await roundTrip(sock, b.id);

    const exited = await waitForExit(pidA);
    if (!exited) process.kill(-pidA, 'SIGKILL'); // don't leave it behind
    assert.ok(exited, `shell ${pidA} should have exited`);
    assert.ok(isAlive(pidB), 'the other shell is untouched');
  });
}

test('a shell gets no handles on other terminals', {
  skip: !fs.existsSync('/proc/self/fd') && 'needs /proc',
}, async (t) => {
  const { server, port } = await startServer(t);
  const sock = await connect(t, port, 'fds');
  await create(sock);
  const { id } = await create(sock);
  const { pid } = serverTerm(server, 'fds', id);
  const isCat = () => fs.readFileSync(`/proc/${pid}/comm`, 'utf8') === 'cat\n';
  assert.ok(await waitUntil(isCat), 'the shell starts, with its own pid');
  assert.deepEqual(fs.readdirSync(`/proc/${pid}/fd`), ['0', '1', '2']);
  // And stdio, stderr included, must still be its own terminal.
  for (const fd of [0, 1, 2]) {
    assert.equal(fs.readlinkSync(`/proc/${pid}/fd/${fd}`),
      serverTerm(server, 'fds', id)._pty);
  }
});

// ─── Hostile clients ─────────────────────────────────────────────────────────
//
// An exception in a socket handler is uncaught and kills the server, along
// with everyone's terminals. In here it fails the test run instead.

// After the hostile input, a second client must still get a working term.
async function assertStillServing(t, port) {
  await sleep(100); // let timers and async callbacks fire
  const sock = await connect(t, port, 'bystander');
  const { id } = await create(sock);
  const got = waitForOutput(sock, id, 'still up');
  sock.emit('data', id, 'still up\n');
  await got;
}

// Open a socket.io connection by hand, for queries the client library
// can't produce.
function rawConnect(t, port, query) {
  const ws = new WebSocket( // global since Node 22
    `ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket&${query}`);
  t.after(() => ws.close());
  return new Promise((resolve, reject) => {
    ws.onerror = () => reject(new Error('websocket error'));
    ws.onmessage = ({ data }) => {
      if (data[0] === '0') ws.send('40');          // engine.io open
      else if (data.startsWith('40')) resolve(ws); // socket.io connected
    };
  });
}

const BAD_TIDS = {
  // Computed key: a plain '__proto__' would set the prototype instead.
  ['__proto__']: 'tid=__proto__',
  'empty': 'tid=',
  'too long': `tid=${'a'.repeat(33)}`,
  'control characters': 'tid=a%0Ab%1B',
  'missing': 'x=1',
};

// engine.io before 6.6.13 parsed this into an array; later ones keep the
// last value. Either way the session id must end up a safe string.
test('a repeated tid is harmless', async (t) => {
  const { server, port } = await startServer(t, { syncSession: true });
  await rawConnect(t, port, 'tid=a&tid=b');
  const ids = Object.keys(server.sessions);
  assert.equal(ids.length, 1);
  assert.match(ids[0], /^(b|[0-9a-f]{32})$/);
  await assertStillServing(t, port);
});

for (const [name, query] of Object.entries(BAD_TIDS)) {
  test(`bad tid (${name}) gets a random session id`, async (t) => {
    const { server, port } = await startServer(t, { syncSession: true });
    await rawConnect(t, port, query);
    const ids = Object.keys(server.sessions);
    assert.equal(ids.length, 1);
    assert.match(ids[0], /^[0-9a-f]{32}$/);
    await assertStillServing(t, port);
  });
}

// Each gets a connected socket and the id of a live term.
const HOSTILE = {
  'create without ack': (s) => s.emit('create', 80, 24),
  'create with non-function ack': (s) => s.emit('create', 80, 24, 'x'),
  'create with bad sizes': (s) => s.emit('create', 'x', { a: 1 }, () => {}),
  'resize with strings': (s, id) => s.emit('resize', id, 'x', 'y'),
  'resize with zero, negative and huge sizes': (s, id) => {
    s.emit('resize', id, 0, 0);
    s.emit('resize', id, -5, 1e308);
    s.emit('resize', id, null);
  },
  'process without ack': (s, id) => s.emit('process', id),
  'request paste': (s) => {
    s.emit('request paste');
    s.emit('request paste', () => {});
  },
  'data that is not a string': (s, id) => {
    for (const d of [null, undefined, 1, {}, [], Buffer.from('x')]) {
      s.emit('data', id, d);
    }
  },
  'ids that name Object.prototype members': (s) => {
    for (const id of ['constructor', '__proto__', 'toString']) {
      s.emit('data', id, 'x');
      s.emit('resize', id, 80, 24);
      s.emit('process', id, () => {});
      s.emit('kill', id);
    }
  },
  'ids that are not strings': (s) => {
    for (const id of [null, undefined, 1, [], { toString: 1, valueOf: 1 }]) {
      s.emit('data', id, 'x');
      s.emit('resize', id, 80, 24);
      s.emit('process', id, () => {});
      s.emit('kill', id);
    }
  },
  'an error event': (s) => s.emit('error', 'x'),
};

for (const [name, attack] of Object.entries(HOSTILE)) {
  test(`server survives ${name}`, async (t) => {
    const { port } = await startServer(t);
    const sock = await connect(t, port, 'hostile');
    const { id } = await create(sock);
    attack(sock, id);
    await assertStillServing(t, port);
  });
}

test('server survives a term closing right after a resume', async (t) => {
  const { port } = await startServer(t, { syncSession: true });
  const first = await connect(t, port, 'race');
  const { id } = await create(first);
  // Session.sync() has a resize pending for 30ms after this.
  const second = await connect(t, port, 'race');
  second.emit('kill', id);
  await assertStillServing(t, port);
});

test('a shell that cannot be spawned is reported to the client', async (t) => {
  const { port } = await startServer(t, {
    shellArgs: () => { throw new Error('boom'); },
  });
  const sock = await connect(t, port, 'nospawn');
  await assert.rejects(create(sock), /Could not create terminal/);
});

test('sizes are clamped to 1..1000', async (t) => {
  const { server, port } = await startServer(t);
  const sock = await connect(t, port, 'clamp');
  const { id } = await create(sock, 99999, 0);
  const term = serverTerm(server, 'clamp', id);
  assert.deepEqual([term.cols, term.rows], [1000, 1]);

  sock.emit('resize', id, 100.7, 5000);
  await roundTrip(sock, id);
  assert.deepEqual([term.cols, term.rows], [100, 1000]);
});

test('process replies with an error for an unknown term', async (t) => {
  const { port } = await startServer(t);
  const sock = await connect(t, port, 'unknown');
  const err = await roundTrip(sock, 'nosuchterm');
  assert.ok(err.error);
});

test('limitGlobal counts terms across sessions and frees them', async (t) => {
  const { server, port } = await startServer(t, { limitGlobal: 2 });
  const a = await connect(t, port, 'one');
  const b = await connect(t, port, 'two');
  const { id } = await create(a);
  await create(b);
  await assert.rejects(create(b), /Terminal limit/);

  a.emit('kill', id);
  assert.ok(await waitUntil(() => server.termCount === 1));
  await create(b);
});
