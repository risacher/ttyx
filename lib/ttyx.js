/**
 * ttyx.js
 * Copyright (C) 2016-2025 Dan Risacher, https://risacher.org/
 * 
 * based on tty.js, Copyright (c) 2012-2014, Christopher Jeffrey (MIT License)
 * updated to use xterm.js, Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com)
 * and a newer version of socket.io, Copyright (c) 2014-2016 Automattic <dev@cloudup.com>
 * and a newer version of express
 */

/**
 * Modules
 */

var path = require('path')
, fs = require('fs')
, Stream = require('stream').Stream
, EventEmitter = require('events').EventEmitter
, os = require('os')
, crypto = require('crypto');

var express = require('express')
, socketio = require('socket.io')
, pty = require('node-pty')
//, xterm = require('xterm')
, favicon = require('express-favicon');

var config = require('./config')
, logger = require('./logger');

/**
 * Client input
 *
 * Everything arriving on a socket is untrusted: anyone who can reach the
 * port can send it, before any login.  An exception thrown from a socket
 * handler is uncaught, and takes down every user's terminals.
 */

var MAX_SIZE = 1000;

// The session id a client asks for, or null.  A repeated query key is
// parsed into an array.  Knowing a tid is enough to resume a session.
function clientTid(query) {
  var tid = query && query.tid;
  return typeof tid === 'string' && /^[a-z]{1,32}$/.test(tid) ? tid : null;
}

// A terminal dimension as an integer in 1..MAX_SIZE, or null.
function dimension(n) {
  if (typeof n !== 'number' || !isFinite(n)) return null;
  return Math.min(MAX_SIZE, Math.max(1, Math.floor(n)));
}

// The client's ack function.  Acks are optional in socket.io.
function ack(func) {
  return typeof func === 'function' ? func : function() {};
}

/**
 * Spawning
 */

// node-pty doesn't mark pty masters close-on-exec on Linux (as of 1.1.0),
// so each shell would inherit a handle on every terminal already open,
// other users' included.  That lets it read and write them, and stops
// their shells from seeing a hangup when they close.  Close everything
// but stdio, then become the real shell (same pid).
var BASH = '/bin/bash'
  // No redirections on the loop: bash would park the real stdio on a high
  // fd meanwhile, and the loop would close it.
  , CLOSE_FDS = 'for f in /dev/fd/*; do f=${f##*/}; '
      + 'case $f in [0-2]|*[!0-9]*) ;; *) eval "exec $f>&-";; esac; done; '
      + 'exec "$@"'
  , haveBash = fs.existsSync(BASH);

function spawnShell(shell, args, options) {
  if (!haveBash) return pty.spawn(shell, args, options);
  return pty.spawn(BASH, ['-c', CLOSE_FDS, 'ttyx', shell].concat(args), options);
}

// Close a term and end its shell.  node-pty signals only the shell itself,
// but a script such as bin/ssh-localhost can't act on that until the
// command it is waiting for ends, so signal its whole process group.
function closeTerm(term) {
  term.destroy();
  if (term.exited) return; // the pid may have been reused
  try {
    process.kill(-term.pid, 'SIGHUP');
  } catch (e) {
    ; // already gone, or not ours (e.g. sudo)
  }
}

/**
 * Server
 */

function Server(conf) {
  if (!(this instanceof Server)) {
    return new Server(conf);
  }

  var self = this
    , conf = config.checkConfig(conf);

  this.app = express();
  this.server = conf.https && conf.https.key
    ? require('https').createServer(conf.https, this.app)
    : require('http').createServer(this.app);
  this.server.parent = this;
  
//  this.server.on('request', this.app);

  // No prototype: keys come from clients, so `constructor` etc. must miss.
  this.sessions = Object.create(null);
  this.termCount = 0;
  this.conf = conf;
  this._auth = this._basicAuth();
  this.io = socketio(this.server);

  this.on('listening', function() {
    self.log('Listening on port \x1b[1m%s\x1b[m.', self.conf.port);
  });

  this.init();
}

Server.prototype.init = function() {
  this.init = function() {};
  if (this.conf.localOnly) this.initLocal();
  this.initMiddleware();
  this.initRoutes();
  this.initIO();
};

Server.prototype.initLocal = function() {
  var self = this;
  this.warning('Only accepting local connections.'),
  this.server.on('connection', function(socket) {
    var address = socket.remoteAddress;
    if (address !== '127.0.0.1' && address !== '::1') {
      try {
        socket.destroy();
      } catch (e) {
        ;
      }
      self.log('Attempted connection from %s. Refused.', address);
    }
  });
};

Server.prototype.initMiddleware = function() {
    var self = this
    , conf = this.conf;
    
    this.use(function(req, res, next) {
        var setHeader = res.setHeader;
        res.setHeader = function(name) {
            switch (name) {
            case 'Cache-Control':
            case 'Last-Modified':
            case 'ETag':
                return;
            }
            return setHeader.apply(res, arguments);
        };
        next();
    });
    
    this.use(function(req, res, next) {
        return self._auth(req, res, next);
    });

    console.log(__dirname + '/../node_modules/@xterm');
    this.use('/xterm', express.static(__dirname + '/../node_modules/@xterm'));
    //  this.use(xterm.middleware());
//    this.use(express.static(__dirname + "/../node_modules/xterm/build"));
 //   this.use(express.static(__dirname + "/../node_modules/xterm/dist"));
 //   this.use(express.static(__dirname + "/../node_modules/css-element-queries/src"));
    
    this.use(function(req, res, next) {
      console.log("req", req.url);
      next();
    });

    if (conf.static) {
        this.use(express.static(conf.static));
    }
    
    // If there is a custom favicon in the custom
    // static directory, this will be ignored.
    this.use(favicon(__dirname + '/../static/favicon.ico'));
    
    // not needed in Express v4
    //this.use(this.app.router);
    
    this.use(express.static(__dirname + '/../static'));
};

Server.prototype.setAuth = function(func) {
    this._auth = func;
};

Server.prototype.initRoutes = function() {
    var self = this;
    this.get('/options.js', function(req, res, next) {
        return self.handleOptions(req, res, next);
    });
};

Server.prototype.handleOptions = function(req, res, next) {
    var self = this
    , conf = this.conf;
    
    res.contentType('.js');
    fs.readFile(conf.json, 'utf8', function(err, data) {
        try {
            data = JSON.parse(data) || {};
        } catch(e) {
            data = {};
        }
        
        if (data.term) {
            Object.keys(data.term).forEach(function(key) {
                conf.term[key] = data.term[key];
            });
        }
        
        res.send('Terminal._opts = '
                 + JSON.stringify(conf.term, null, 2)
                 + ';\n'
                 + '('
                 + applyConfig
                 + ')();');
    });
};

Server.prototype.initIO = function() {
  var self = this
    , io = this.io;

  // io.configure deprecated.  FIXME  
//  io.configure(function() {
//    io.disable('log');
//  });

// this crashes stuff on connect
//    io.set('authorization', function(data, next) {
//        return self.handleAuth(data, next);
//    });

   io.sockets.on('connection', function(socket) {
     return self.handleConnection(socket);
   });
 };

Server.prototype.handleAuth = function(data, next) {
  var io = this.io;
  data.__proto__ = Stream.prototype;
  this._auth(data, null, function(err) {
    data.user = data.remoteUser || data.user;
    return !err
      ? next(null, true)
      : next(err);
  });
};

Server.prototype.handleConnection = function(socket) {
  var session = new Session(this, socket);
  console.log("new session soc/sess id", socket.id, session.id);
  // XXX Possibly wrap socket events from inside Session
  // constructor, and do: session.on('create')
  // or session.on('create term').
  socket.on('create', function(cols, rows, func) {
    return session.handleCreate(cols, rows, func);
  });

  socket.on('data', function(id, data) {
    return session.handleData(id, data);
  });

  socket.on('kill', function(id) {
    return session.handleKill(id);
  });

  socket.on('resize', function(id, cols, rows) {
    return session.handleResize(id, cols, rows);
  });

  socket.on('process', function(id, func) {
    return session.handleProcess(id, func);
  });

  socket.on('disconnect', function() {
    return session.handleDisconnect();
  });
};

Server.prototype._basicAuth = function() {
  var self = this
    , conf = this.conf;

  if (!Object.keys(conf.users).length) {
    return function(req, res, next) {
      next();
    };
  }

  var users = conf.users
    , hashedUsers = {}
    , saidWarning;

  function sha1(text) {
    return crypto
      .createHash('sha1')
      .update(text)
      .digest('hex');
  }

  function hashed(hash) {
    if (!hash) return;
    return hash.length === 40 && !/[^a-f0-9]/.test(hash);
  }

  function verify(user, pass, next) {
    var username = sha1(user)
      , password;

    if (!Object.hasOwnProperty.call(hashedUsers, username)) {
      return next();
    }

    password = hashedUsers[username];

    if (sha1(pass) !== password) return next(true);

    next(null, user);
  }

  // Hash everything for consistency.
  Object.keys(users).forEach(function(name) {
    if (!saidWarning && !hashed(users[name])) {
      self.warning('You should sha1 your user information.');
      saidWarning = true;
    }

    var username = !hashed(name)
      ? sha1(name)
      : name;

    hashedUsers[username] = !hashed(users[name])
      ? sha1(users[name])
      : users[name];
  });

  return express.basicAuth(verify);
};

Server.prototype.log = function() {
  return this._log('log', slice.call(arguments));
};

Server.prototype.error = function() {
  return this._log('error', slice.call(arguments));
};

Server.prototype.warning = function() {
  return this._log('warning', slice.call(arguments));
};

Server.prototype._log = function(level, args) {
  if (this.conf.log === false) return;
  args.unshift(level);
  return logger.apply(null, args);
};

Server.prototype.listen = function(port, hostname, func) {
  port = port || this.conf.port || 8080;
  hostname = hostname || this.conf.hostname;
  return this.server.listen(port, hostname, func);
};

/**
 * Session
 */

function Session(server, socket) {
  this.server = server;
  this.socket = socket;
  this.terms = Object.create(null);
  this.req = socket.handshake;

  var conf = this.server.conf
    , terms = this.terms
    , sessions = this.server.sessions
    , req = socket.handshake;

  this.user = req.user;
  // Without a usable tid the session can't be resumed, so make the id
  // unguessable rather than deriving it from the client's address.
  this.id = clientTid(req.query) || req.user
    || crypto.randomBytes(16).toString('hex');
  console.log("id:", this.id);
  
  // Kill/sync older session.
  if (conf.syncSession) {
    var stale = sessions[this.id];
    if (stale) {
      // Possibly do something like this instead:
      // if (!stale.socket.disconnected)
      //   return this.id += '~', sessions[this.id] = this;
      stale.disconnect();
      stale.socket = socket;
      // shellArgs may log the client's address for fail2ban, so it has to
      // be the current one, not that of whoever opened the session.
      stale.req = req;
      stale.sync();
      stale.log('Session \x1b[1m%s\x1b[m resumed. (%s)', stale.id, this.id);
      return stale;
    }
  }

  sessions[this.id] = this;

  this.log('Session \x1b[1m%s\x1b[m created.', this.id);

  // If the client is reconnecting, its old terms are gone: tell it so.
  this.sync();
}

Session.prototype.disconnect = function() {
  try {
    this.socket._events = {};
    this.socket.$emit = function() {};
    this.socket.disconnect();
  } catch (e) {
    ;
  }
  this.clearTimeout();
};

Session.prototype.log = function() {
  return this._log('log', slice.call(arguments));
};

Session.prototype.error = function() {
  return this._log('error', slice.call(arguments));
};

Session.prototype.warning = function() {
  return this._log('warning', slice.call(arguments));
};

Session.prototype._log = function(level, args) {
  if (typeof args[0] !== 'string') args.unshift('');
  args[0] = '\x1b[1m' + this.id + '\x1b[m ' + args[0];
  return this.server._log(level, args);
};

// Resize a pty.  Throws nothing: the fd may already be closed.
Session.prototype.resizeTerm = function(term, cols, rows) {
  try {
    term.resize(cols, rows);
  } catch (e) {
    this.warning('Resize of pty %s failed: %s', term.id, e.message);
    return;
  }
  term.cols = cols; //workaround for missing from node_pty
  term.rows = rows;
};

Session.prototype.processName = function(term) {
  try {
    return term.process;
  } catch (e) {
    return '';
  }
};

Session.prototype.sync = function() {
  var self = this
    , terms = {}
    , queue = [];

  Object.keys(this.terms).forEach(function(key) {
    var term = self.terms[key];
    terms[key] = {
      id: term.id,
      pty: term._pty,
      cols: term.cols,
      rows: term.rows,
      process: sanitize(self.processName(term))
    };
  });

  Object.keys(self.terms).forEach(function(key) {
    var term = self.terms[key]
      , cols = term.cols
      , rows = term.rows;

    // A tricky way to get processes to redraw.
    // Some programs won't redraw unless the
    // terminal has actually been resized.
    console.log("COLS ROWS", cols, rows);
    self.resizeTerm(term, cols + 1, rows + 1);
    queue.push(function() {
      // The term may have closed since.
      if (self.terms[key] !== term) return;
      self.resizeTerm(term, cols, rows);
    });

    // Send SIGWINCH to our processes, and hopefully
    // they will redraw for our resumed session.
    // self.terms[key].kill('SIGWINCH');
  });

  setTimeout(function() {
    queue.forEach(function(item) {
      item();
    });
  }, 30);

  this.socket.emit('sync', terms);
};

// create a new terminal
Session.prototype.handleCreate = function(cols, rows, cb) {
  var self = this
    , terms = this.terms
    , server = this.server
    , conf = server.conf;

  cb = ack(cb);
  cols = dimension(cols) || 80;
  rows = dimension(rows) || 24;

  var len = Object.keys(terms).length
    , term
    , id;

  if (len >= conf.limitPerUser || server.termCount >= conf.limitGlobal) {
    this.warning('Terminal limit reached.');
    return cb({ error: 'Terminal limit.' });
  }

  var shell;
  try {
    shell = typeof conf.shell === 'function'
      ? conf.shell(this)
      : conf.shell;

    var shellArgs = typeof conf.shellArgs === 'function'
      ? conf.shellArgs(this)
      : conf.shellArgs;

    var shellEnv = typeof conf.shellEnv === 'function'
      ? conf.shellEnv(this)
      : conf.shellEnv;

    term = spawnShell(shell, shellArgs, {
      name: conf.termName,
      cols: cols,
      rows: rows,
      cwd: conf.cwd || process.env.HOME,
      env: shellEnv
    });
  } catch (e) {
    this.error('Could not create pty: %s', e.message);
    return cb({ error: 'Could not create terminal.' });
  }
  server.termCount++;

  // fixed in https://github.com/microsoft/node-pty/pull/290
  // when PR290 makes it into npm, remove this and the resize code.
  term.rows = rows; //missing from new microsoft/node-pty
  term.cols = cols;
  
  //id = term._pty;
  id = crypto.randomBytes(8).toString('hex');
  term.id = id;
  terms[id] = term;

  term.on('data', function(data) {
    self.socket.emit('data', id, data);
  });

  // node-pty throws unexpected I/O errors unless someone is listening.
  // It emits 'close' after them.
  term.on('error', function(err) {
    if (err.code === 'EIO' || err.code === 'EAGAIN') return;
    self.warning('pty %s error: %s', id, err.message);
  });

  term.on('exit', function() {
    term.exited = true;
  });

  term.on('close', function() {
    server.termCount--;

    // Make sure it closes
    // on the clientside.
    self.socket.emit('kill', id);

    // Ensure removal.
    if (terms[id]) delete terms[id];

    self.log(
      'Closed pty (%s): %d, %s.',
      term._pty, term._fd, term.id);
  });

  this.log(
    'Created pty (id: %s, master: %d, pid: %d).',
    id, term._fd, term.pid);
//  this.log('Term: ' + JSON.stringify(term));
  
  return cb(null, {
    id: id,
    pty: term._pty,
    process: sanitize(shell)
  });
};

// Look up a term by a client-supplied id.  Only strings: merely using an
// object as a key can throw.
Session.prototype.getTerm = function(id) {
  return typeof id === 'string' ? this.terms[id] : undefined;
};

Session.prototype.handleData = function(id, data) {
  var term = this.getTerm(id);
  if (!term) {
    this.warning(''
      + 'Client attempting to'
      + ' write to a non-existent terminal.'
      + ' (id: %s)', typeof id === 'string'
        ? JSON.stringify(id.slice(0, 40)) : typeof id);
    // The client missed the term closing.
    if (typeof id === 'string' && id.length <= 40) this.socket.emit('kill', id);
    return;
  }
  if (typeof data !== 'string') return;
  try {
    term.write(data);
  } catch (e) {
    this.warning('Write to pty %s failed: %s', term.id, e.message);
  }
};

Session.prototype.handleKill = function(id) {
  var term = this.getTerm(id);
  if (!term) return;
  delete this.terms[id];
  closeTerm(term);
};

Session.prototype.handleResize = function(id, cols, rows) {
  var term = this.getTerm(id);
  cols = dimension(cols);
  rows = dimension(rows);
  if (!term || !cols || !rows) return;
  this.resizeTerm(term, cols, rows);
};

Session.prototype.handleProcess = function(id, func) {
  var term = this.getTerm(id);
  func = ack(func);
  if (!term) return func({ error: 'No such terminal.' });
  return func(null, sanitize(this.processName(term)));
};

Session.prototype.handleDisconnect = function() {
  var self = this
    , terms = this.terms
    , sessions = this.server.sessions
    , conf = this.server.conf;

  // XXX Possibly create a second/different
  // destroy function to accompany the one
  // above?
  function destroy() {
    var key = Object.keys(terms)
      , i = key.length
      , term;

    while (i--) {
      term = terms[key[i]];
      delete terms[key[i]];
      closeTerm(term);
    }

    if (sessions[self.id] === self) {
      delete sessions[self.id];
    }

    self.log('Killing all pty\'s.');
  }

  this.log('Client disconnected.');

  if (!conf.syncSession) {
    return destroy();
  }

  if (conf.sessionTimeout <= 0 || conf.sessionTimeout === Infinity) {
    return this.log('Preserving session forever.');
  }

  // XXX This could be done differently.
  this.setTimeout(conf.sessionTimeout, destroy);
  this.log(
    'Preserving session for %d minutes.',
    conf.sessionTimeout / 1000 / 60 | 0);
};

Session.prototype.setTimeout = function(time, func) {
  this.clearTimeout();
  this.timeout = setTimeout(func.bind(this), time);
};

Session.prototype.clearTimeout = function() {
  if (!this.timeout) return;
  clearTimeout(this.timeout);
  delete this.timeout;
};

/**
 * "Inherit" Express Methods
 */

// Methods
Object.keys(express.application).forEach(function(key) {
  if (Server.prototype[key]) return;
  Server.prototype[key] = function() {
    return this.app[key].apply(this.app, arguments);
  };
});

// Middleware
Object.getOwnPropertyNames(express).forEach(function(key) {
  var prop = Object.getOwnPropertyDescriptor(express, key);
  if (typeof prop.get !== 'function') return;
  Object.defineProperty(Server, key, prop);
});

// Server Methods
Object.keys(EventEmitter.prototype).forEach(function(key) {
  if (Server.prototype[key]) return;
  Server.prototype[key] = function() {
    return this.server[key].apply(this.server, arguments);
  };
});

/**
 * Helpers
 */

var slice = Array.prototype.slice;

function sanitize(file) {
  if (!file) return '';
  if (typeof file !== 'string') return file;
  file = file.split(' ')[0] || '';
  return path.basename(file) || '';
}

function applyConfig() {
  window.ttyx_opts = Terminal._opts || {};

  delete Terminal._opts;
}

/**
 * Expose
 */

exports = Server;
exports.Server = Server;
exports.Session = Session;
exports.config = config;
exports.logger = logger;

module.exports = exports;
