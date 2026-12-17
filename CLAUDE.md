# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Project Is

ttyx is a web-based terminal emulator — a fork of tty.js that replaces Term.js with xterm.js and updates Socket.io/Express to current versions. Users access shell sessions through a browser via WebSocket-backed PTYs.

## Running the Server

```bash
npm install
node bin/ttyx-server.js                      # default port 8080
node bin/ttyx-server.js --port 3000
node bin/ttyx-server.js --config ~/cfg.json
node bin/ttyx-server.js --daemonize
node bin/ttyx-server.js --kill
```

There is no build step.

```bash
npm test                                              # all tests (node:test)
node --test-name-pattern='resumes' test/server.test.js # one test
```

`test/server.test.js` runs a real `Server` on a random port, drives it with `socket.io-client`, and uses `/bin/sh -c 'exec cat'` as the shell instead of `ssh-localhost`. To document a known bug, give its test a `todo` option: it runs and reports but doesn't fail `npm test`.

Tests need Node 22 or later. After any Node.js version change, native modules must be rebuilt: `npm rebuild node-pty`

## Architecture

### Data Flow

```
Browser (xterm.js)  <-->  Socket.io WebSocket  <-->  ttyx.js (Server/Session)  <-->  node-pty  <-->  System shell
```

Socket.io events:
- `create` (client→server): spawn a new PTY; server replies with `{ id, pty, process }`
- `data` (bidirectional): keystrokes client→server→PTY; PTY output server→client
- `resize` (client→server): new `{ cols, rows }` → `pty.resize()` (SIGWINCH)
- `kill` (bidirectional): client requests teardown, or server notifies client PTY closed
- `sync` (server→client): emitted on every connect — map of the session's live terminals, empty for a new session. The client marks any others it shows as closed
- `process` (client→server): client queries the current process name for a terminal

### Server Side (`lib/ttyx.js`)

Two classes:

- **`Server`**: Express + Socket.io setup, static file serving, HTTP/HTTPS creation, connection/authentication handling. Inherits Express application methods and Node.js EventEmitter methods via prototype copying at the bottom of the file.
- **`Session`**: Owns one Socket.io socket and one or more `Term` instances (PTYs). Manages per-terminal lifecycle (create, destroy, resize, I/O). The session ID is `socket.handshake.query.tid` if it is 1-32 letters a-z, else the authenticated username, else random. Knowing a `tid` is enough to resume that session's logged-in terminals.

Socket handlers run before any login, and an exception in one is uncaught and kills the server with everyone's terminals. Treat every argument as hostile: use `getTerm(id)`, `dimension(n)` and `ack(func)`, and wrap node-pty calls in `try`. Add a case to the "Hostile clients" tests for any new event.

The `/options.js` route reads the config file at request time and serializes `conf.term` as `Terminal._opts`, then runs `applyConfig()` in the browser to apply those settings to the xterm.js `Terminal` object.

### Client Side (`static/ttyx-client-new.js`)

Manages a tabbed UI of xterm.js (v5) terminals over a single Socket.io connection. Each tab maps to a terminal ID on the server. This is the client `index.html` loads. `static/ttyx-client.js` is the older pre-xterm-v5 client; no page loads it. `ttyx-client-single.js` is a stripped-down single-terminal variant used with `basic.html`.

### Configuration (`lib/config.js`)

Config is loaded from `~/.ttyx/config.json` by default. Override with `--config <path>` or the `TTYX_PATH` environment variable (sets the config directory). `config.json.example` is an annotated reference.

Key config options:
- `shell` / `shellArgs` / `shellEnv`: can be functions receiving the `Session` object, allowing per-connection customization (see `bin/ttyx-server.js` for an example that passes session ID and X-Forwarded-For as shell args)
- `syncSession`: when true, sessions survive disconnect and are resumed by matching `tid`; timeout controlled by `sessionTimeout` (ms, default 10 min)
- `users`: map of username→password (plaintext or SHA1); empty means no auth
- `https`: set `key`/`cert` paths (resolved relative to config dir) to enable TLS
- `localOnly`: reject non-loopback connections at the TCP level
- `limitPerUser` / `limitGlobal`: cap PTY counts per session / across the server
- `static`: path to a directory served before the built-in `static/`

### Shell Wrappers (`bin/ssh-localhost*`)

The default shell spawner is `bin/ssh-localhost` (a bash script). It prompts for a username then SSHs to localhost, providing an authentication boundary. Variants exist in Node.js (`ssh-localhost-node`) and pure bash (`ssh-localhost-bash`).

### Client-Side Customization

Place files in `~/.ttyx/static/` (or the path set by `conf.static`) to override or extend the browser UI:
- `user.js` — loaded by `index.html`; can hook into the `ttyx` EventEmitter (see `static/user-example.js`)
- `user.css` — loaded by `index.html` for style overrides

## Key Files

| File | Purpose |
|------|---------|
| `lib/ttyx.js` | Core server logic — `Server` and `Session` classes |
| `lib/config.js` | Config loading, CLI arg parsing, and defaults |
| `lib/logger.js` | Colored console logger with level support |
| `bin/ttyx-server.js` | CLI entry point; also shows `shellArgs` function pattern |
| `static/ttyx-client-new.js` | Browser client (tabbed multi-terminal), loaded by `index.html` |
| `static/ttyx-client.js` | Older client, not loaded by any page |
| `static/ttyx-client-single.js` | Stripped-down single-terminal client for `basic.html` |
| `static/index.html` | Default served page |
| `static/user-example.js` | Example browser-side customization |
| `config.json.example` | Annotated config reference |
| `contrib/systemd/ttyx.service` | systemd unit (restarts the server if it dies) |
| `contrib/fail2ban/` | fail2ban jail and filter for failed logins |

## Dependencies

- `express` — HTTP server
- `socket.io` — WebSocket transport
- `node-pty` — PTY spawning (native module)
- `xterm` — browser terminal renderer (front-end, served from `node_modules`)
- `css-element-queries` — browser polyfill served from `node_modules`

## Known Issues

- node-pty (including 1.1.0) leaks pty master fds into every shell spawned later on Linux, which exposes terminals to each other and stops shells seeing a hangup. Always spawn with `spawnShell()` and end terminals with `closeTerm()`, not `pty.spawn()` / `term.destroy()`.
- `express.basicAuth` (used in `Server._basicAuth`) was removed in Express 4 — authentication is broken unless a custom auth function is set via `server.setAuth()`.
- `term.rows` / `term.cols` are patched manually after `pty.spawn()` and `pty.resize()` as a workaround for a missing property in older `node-pty` versions.
