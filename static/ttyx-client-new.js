/**
 * ttyx-client-new.js, Copyright (C) 2016-2025, Dan Risacher (MIT License)
 * based on tty.js, Copyright (c) 2012-2013, Christopher Jeffrey (MIT License)
 * Updated for xterm.js v5
 */

;(function() {

  var document = this.document
    , window = this
    , root
    , body
    , h1
    , open
    , lights;

  var focusedTab = null;

  var initialTitle = document.title;

  // ─── Helpers ────────────────────────────────────────────────────────────────

  function cancel(ev) {
    if (ev.preventDefault) ev.preventDefault();
    ev.returnValue = false;
    if (ev.stopPropagation) ev.stopPropagation();
    ev.cancelBubble = true;
    return false;
  }

  function on(el, type, handler, capture) {
    if (!Array.isArray(el)) el = [el];
    el.forEach(function(element) {
      element.addEventListener(type, handler, capture || false);
    });
  }

  function off(el, type, handler, capture) {
    el.removeEventListener(type, handler, capture || false);
  }

  function indexOf(obj, el) {
    var i = obj.length;
    while (i--) { if (obj[i] === el) return i; }
    return -1;
  }

  function splice(obj, el) {
    var i = indexOf(obj, el);
    if (~i) obj.splice(i, 1);
  }

  function sanitize(text) {
    if (!text) return '';
    return (text + '').replace(/[&<>]/g, '');
  }

  // ─── ttyx ───────────────────────────────────────────────────────────────────

  var ttyx = new EventEmitter;

  ttyx.socket;
  ttyx.windows;
  ttyx.terms;
  ttyx.elements;
  // Knowing the sid is enough to resume this session's logged-in terminals,
  // so it has to be unguessable.  The server accepts 1-32 letters a-z.
  ttyx.sid = Array.from(crypto.getRandomValues(new Uint8Array(26)), function(b) {
    return String.fromCharCode(97 + b % 26);
  }).join('');

  // Keys that browsers normally reserve but emacs/terminal apps need.
  // Keyboard Lock takes bare KeyboardEvent.code values (no modifiers);
  // locking a code routes every combination of it to the page.
  var TERMINAL_KEYS = [
    'Escape', // vi/meta prefix  (browser: exit fullscreen; hold Esc to exit instead)
    'KeyF', // C-f forward-char   (browser: find)
    'KeyL',  // C-l recenter        (browser: address bar)
    'KeyN',  // C-n next-line       (browser: new window)
    'KeyR',  // C-r isearch-bwd     (browser: reload)
    'KeyS',  // C-s isearch-fwd     (browser: save/find)
    'KeyT',  // C-t transpose-chars (browser: new tab)
    'KeyW',  // C-w kill-region     (browser: close tab)
  ];

  ttyx.open = function() {
    if (document.location.pathname) {
      var parts = document.location.pathname.split('/');
      var base = parts.slice(0, parts.length - 1).join('/') + '/';
      var resource = base + 'socket.io';
      ttyx.socket = io.connect(window.location.origin, {
        path: resource,
        query: { tid: ttyx.sid }
      });
    } else {
      ttyx.socket = io.connect();
    }

    ttyx.windows = [];
    ttyx.terms = {};

    ttyx.elements = {
      root: document.documentElement,
      body: document.body,
      h1: document.getElementsByTagName('h1')[0],
      open: document.getElementById('open'),
      lights: document.getElementById('lights'),
      fullscreen: document.getElementById('fullscreen')
    };

    root = ttyx.elements.root;
    body = ttyx.elements.body;
    h1 = ttyx.elements.h1;
    open = ttyx.elements.open;
    lights = ttyx.elements.lights;

    if (open) {
      on(open, 'click', function() { new Window; });
    }
    if (lights) {
      on(lights, 'click', function() { ttyx.toggleLights(); });
    }

    var fsBtn = ttyx.elements.fullscreen;
    if (fsBtn) {
      // Grey out the button when Keyboard Lock isn't available (Firefox).
      if (!navigator.keyboard || !navigator.keyboard.lock) {
        fsBtn.title = 'Keyboard Lock not supported in this browser (Chrome/Edge only)';
        fsBtn.style.opacity = '0.5';
      }

      on(fsBtn, 'click', function() { ttyx.toggleFullscreen(); });

      on(document, 'fullscreenchange', function() {
        if (!document.fullscreenElement) {
          // Fullscreen exited (e.g. user pressed Escape).
          if (navigator.keyboard && navigator.keyboard.unlock) {
            navigator.keyboard.unlock();
          }
          fsBtn.textContent = 'Fullscreen';
        }
      });
    }

    ttyx.socket.on('connect', function() {
      console.log('socket connect', this.id, ttyx.sid);
      ttyx.emit('connect');
    });

    ttyx.socket.on('disconnect', function(reason) {
      console.log('socket disconnect', reason);
      ttyx.emit('disconnect');
    });

    ttyx.socket.on('reconnect', function(number) {
      console.log('socket reconnect', number, this.id, ttyx.sid);
      ttyx.emit('reconnect');
    });

    ttyx.socket.on('reconnect_attempt', function(num) {
      console.log('socket reconnect attempt', num);
      ttyx.emit('reconnect_connect');
    });

    ttyx.socket.on('data', function(id, data) {
      if (!ttyx.terms[id]) return;
      ttyx.terms[id].write(data);
    });

    ttyx.socket.on('kill', function(id) {
      console.log('kill', id);
      if (!ttyx.terms[id]) return;
      ttyx.terms[id]._destroy();
    });

    ttyx.socket.on('sync', function(terms) {
      console.log('sync', terms);
      // Sent on every connect, with the terms the server still has. The
      // rest are gone, e.g. the session timed out or the server restarted.
      Object.keys(ttyx.terms).forEach(function(id) {
        if (!terms[id]) ttyx.terms[id].lost();
      });
    });

    this.pollInterval = setInterval(function() {
      var i = ttyx.windows.length;
      while (i--) {
        if (!ttyx.windows[i].focused) continue;
        ttyx.windows[i].focused.pollProcessName();
      }
    }, 2000);

    on(window, 'resize', function() {
      var i = ttyx.windows.length;
      while (i--) {
        var win = ttyx.windows[i];
        if (win.minimize) {
          win.minimize();
          win.maximize();
        }
      }
    });

    ttyx.emit('load');
    ttyx.emit('open');
  };

  ttyx.reset = function() {
    var i = ttyx.windows.length;
    while (i--) ttyx.windows[i].destroy();
    ttyx.windows = [];
    ttyx.terms = {};
    ttyx.emit('reset');
  };

  ttyx.toggleLights = function() {
    root.className = !root.className ? 'dark' : '';
  };

  ttyx.toggleFullscreen = function() {
    var fsBtn = ttyx.elements && ttyx.elements.fullscreen;

    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().then(function() {
        if (navigator.keyboard && navigator.keyboard.lock) {
          navigator.keyboard.lock(TERMINAL_KEYS).catch(function(e) {
            console.warn('keyboard.lock() failed:', e);
          });
        }
        if (fsBtn) fsBtn.textContent = 'Exit Fullscreen';
      }).catch(function(e) {
        console.warn('requestFullscreen() failed:', e);
      });
    } else {
      if (navigator.keyboard && navigator.keyboard.unlock) {
        navigator.keyboard.unlock();
      }
      document.exitFullscreen();
      if (fsBtn) fsBtn.textContent = 'Fullscreen';
    }
  };

  // ─── Window ─────────────────────────────────────────────────────────────────

  function Window(socket) {
    var self = this;

    EventEmitter.call(this);

    var el, tc, grip, bar, button, title;

    el = document.createElement('div');
    el.className = 'window';

    grip = document.createElement('div');
    grip.className = 'grip';

    bar = document.createElement('div');
    bar.className = 'bar';

    button = document.createElement('div');
    button.innerHTML = '~';
    button.title = 'new/close';
    button.className = 'tab';

    title = document.createElement('div');
    title.className = 'title';
    title.innerHTML = '';

    tc = document.createElement('div');
    tc.className = 'terminal-container';

    this.socket = socket || ttyx.socket;
    this.element = el;
    this.grip = grip;
    this.bar = bar;
    this.button = button;
    this.title = title;
    this.tc = tc;
    this.tabs = [];
    this.focused = null;

    var opts = window.ttyx_opts || {};
    var geom = opts.geometry || [80, 24];
    this.cols = geom[0];
    this.rows = geom[1];

    el.appendChild(grip);
    el.appendChild(bar);
    el.appendChild(tc);
    bar.appendChild(button);
    bar.appendChild(title);
    body.appendChild(el);

    ttyx.windows.push(this);

    this.createTab();
    self.focus();
    this.bind();
    this.tabs[0].on('open', function() {
      ttyx.emit('open window', self);
      self.emit('open');
    });
  }

  Window.prototype = Object.create(EventEmitter.prototype);
  Window.prototype.constructor = Window;

  Window.prototype.bind = function() {
    var self = this
      , el = this.element
      , bar = this.bar
      , grip = this.grip
      , button = this.button
      , last = 0;

    on(button, 'click', function(ev) {
      if (ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) {
        self.destroy();
      } else {
        self.createTab();
      }
      return cancel(ev);
    });

    on(grip, 'mousedown', function(ev) {
      self.focus();
      self.resizing(ev);
      return cancel(ev);
    });

    on(el, 'mousedown', function(ev) {
      if (ev.target !== el && ev.target !== bar
          && !self.title.contains(ev.target)) return;
      self.focus();
      cancel(ev);
      if (new Date - last < 600) return self.maximize();
      last = new Date;
      self.drag(ev);
      return cancel(ev);
    });
  };

  Window.prototype.focus = function() {
    var parent = this.element.parentNode;
    if (parent) {
      parent.removeChild(this.element);
      parent.appendChild(this.element);
    }
    this.focused.focus();
    ttyx.emit('focus window', this);
    this.emit('focus');
  };

  Window.prototype.destroy = function() {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.minimize) this.minimize();

    splice(ttyx.windows, this);
    if (ttyx.windows.length) ttyx.windows[0].focus();

    this.element.parentNode.removeChild(this.element);

    this.each(function(term) { term.destroy(); });

    ttyx.emit('close window', this);
    this.emit('close');
  };

  Window.prototype.drag = function(ev) {
    var self = this
      , el = this.element;

    if (this.minimize) return;

    var drag = {
      left: el.offsetLeft,
      top: el.offsetTop,
      pageX: ev.pageX,
      pageY: ev.pageY
    };

    el.style.opacity = '0.60';
    el.style.cursor = 'move';
    root.style.cursor = 'move';

    function move(ev) {
      el.style.left = (drag.left + ev.pageX - drag.pageX) + 'px';
      el.style.top = (drag.top + ev.pageY - drag.pageY) + 'px';
    }

    function up() {
      el.style.opacity = '';
      el.style.cursor = '';
      root.style.cursor = '';
      off(document, 'mousemove', move);
      off(document, 'mouseup', up);
      var ev = {
        left: el.style.left.replace(/\w+/g, ''),
        top: el.style.top.replace(/\w+/g, '')
      };
      ttyx.emit('drag window', self, ev);
      self.emit('drag', ev);
    }

    on(document, 'mousemove', move);
    on(document, 'mouseup', up);
  };

  Window.prototype.resizing = function(ev) {
    var self = this
      , el = this.element
      , term = this.focused;

    if (this.minimize) delete this.minimize;

    var resize = { w: el.clientWidth, h: el.clientHeight };

    el.style.overflow = 'hidden';
    el.style.opacity = '0.70';
    el.style.cursor = 'se-resize';
    root.style.cursor = 'se-resize';
    term.element.style.height = '100%';

    function move(ev) {
      var x, y;
      y = el.offsetHeight - term.element.clientHeight;
      x = ev.pageX - el.offsetLeft;
      y = (ev.pageY - el.offsetTop) - y;
      el.style.width = x + 'px';
      el.style.height = y + 'px';
    }

    function up() {
      el.style.overflow = '';
      el.style.opacity = '';
      el.style.cursor = '';
      root.style.cursor = '';
      term.element.style.height = '';
      off(document, 'mousemove', move);
      off(document, 'mouseup', up);
      term.fit();
    }

    on(document, 'mousemove', move);
    on(document, 'mouseup', up);
  };

  Window.prototype.maximize = function() {
    if (this.minimize) return this.minimize();

    var self = this
      , el = this.element
      , term = this.focused;

    var m = {
      left: el.offsetLeft,
      top: el.offsetTop,
      root: root.className
    };

    this.minimize = function() {
      delete this.minimize;
      el.style.left = m.left + 'px';
      el.style.top = m.top + 'px';
      el.style.width = '';
      el.style.height = '';
      term.element.style.width = '';
      term.element.style.height = '';
      el.style.boxSizing = '';
      self.grip.style.display = '';
      root.className = m.root;
      term.fit();
      ttyx.emit('minimize window', self);
      self.emit('minimize');
    };

    window.scrollTo(0, 0);

    el.style.left = '0px';
    el.style.top = '0px';
    el.style.width = (root.clientWidth - 6) + 'px';
    el.style.height = root.clientHeight + 'px';
    term.element.style.width = '100%';
    term.element.style.height = '100%';
    el.style.boxSizing = 'border-box';
    this.grip.style.display = 'none';
    root.className = 'maximized';

    term.fit();

    ttyx.emit('maximize window', this);
    this.emit('maximize');
  };

  Window.prototype.resize = function(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.each(function(tab) { tab.fit(); });
    ttyx.emit('resize window', this, cols, rows);
    this.emit('resize', cols, rows);
  };

  Window.prototype.each = function(func) {
    var i = this.tabs.length;
    while (i--) func(this.tabs[i], i);
  };

  Window.prototype.createTab = function() {
    var tab = new Tab(this, this.socket);
    tab.focus();
    setTimeout(function() { tab.fit(); }, 0);
    return tab;
  };

  Window.prototype.highlight = function() {
    var self = this;
    this.element.style.borderColor = 'orange';
    setTimeout(function() { self.element.style.borderColor = ''; }, 200);
    this.focus();
  };

  Window.prototype.focusTab = function(next) {
    var tabs = this.tabs
      , i = indexOf(tabs, this.focused)
      , l = tabs.length;

    if (!next) {
      if (tabs[--i]) return tabs[i].focus();
      if (tabs[--l]) return tabs[l].focus();
    } else {
      if (tabs[++i]) return tabs[i].focus();
      if (tabs[0]) return tabs[0].focus();
    }

    return this.focused && this.focused.focus();
  };

  Window.prototype.nextTab = function() { return this.focusTab(true); };
  Window.prototype.previousTab = function() { return this.focusTab(false); };

  // ─── Tab (extends xterm v5 Terminal) ────────────────────────────────────────

  class Tab extends Terminal {
    constructor(win, socket) {
      var opts = window.ttyx_opts || {};
      super({
        cols: win.cols,
        rows: win.rows,
        fontSize: opts.fontSize || 12,
        fontFamily: opts.fontFamily || '"DejaVu Sans Mono", monospace',
        scrollback: opts.scrollback || 1000,
        cursorBlink: !!opts.cursorBlink,
      });

      // Initialize EventEmitter state for ttyx-level events (open, focus, close…)
      EventEmitter.call(this);

      var self = this;

      var button = document.createElement('div');
      button.className = 'tab';
      button.innerHTML = '•';
      win.bar.appendChild(button);

      on(button, 'click', function(ev) {
        if (ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) {
          self.destroy();
        } else {
          self.focus();
          // Raise the window too; self is now win.focused, so this
          // restacks without switching back to the previous tab.
          self.window.focus();
        }
        return cancel(ev);
      });

      this.id = '';
      this.socket = socket || ttyx.socket;
      this.window = win;
      this.button = button;
      this.process = '';

      this._fitAddon = new FitAddon.FitAddon();
      this.loadAddon(this._fitAddon);
      this.open(win.tc);

      // For programs that handle page up/down themselves (irssi, man, etc.),
      // translate mouse wheel to page up/down escape sequences sent to the PTY.
      this.element.addEventListener('wheel', function(ev) {
        if (!Tab.scrollable[self.process]) return;
        ev.preventDefault();
        self.input(ev.deltaY < 0 ? '\x1b[5~' : '\x1b[6~');
      });

      this.onData(function(data) {
        if (self.isLost) return;
        self.socket.emit('data', self.id, data);
      });

      this.onTitleChange(function(title) {
        self._handleTitle(title);
      });

      // Sync terminal size changes (from fitAddon) to the server.
      this.onResize(function(size) {
        if (!self.id) return;
        self.socket.emit('resize', self.id, size.cols, size.rows);
        ttyx.emit('resize tab', self, size.cols, size.rows);
        self.emit('resize', size.cols, size.rows);
      });

      // Alt-j / Alt-k: cycle between windows without sending to PTY.
      this.attachCustomKeyEventHandler(function(ev) {
        if (ev.type !== 'keydown') return true;
        if (!ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return true;
        if (ev.key !== 'j' && ev.key !== 'k') return true;

        var offset = ev.key === 'j' ? -1 : 1;
        var i = indexOf(ttyx.windows, self.window) + offset;

        if (ttyx.windows[i]) {
          ttyx.windows[i].highlight();
        } else if (offset > 0) {
          if (ttyx.windows[0]) ttyx.windows[0].highlight();
        } else {
          var last = ttyx.windows.length - 1;
          if (ttyx.windows[last]) ttyx.windows[last].highlight();
        }

        return false;
      });

      win.tabs.push(this);

      this.socket.emit('create', win.cols, win.rows, function(err, data) {
        if (err) return self._destroy();
        self.pty = data.pty;
        self.id = data.id;
        ttyx.terms[self.id] = self;
        self.setProcessName(data.process);
        ttyx.emit('open tab', self);
        self.emit('open');
      });
    }

    fit() {
      try { this._fitAddon.fit(); } catch (e) { }
    }

    _handleTitle(title) {
      if (!title) return;
      title = sanitize(title);
      this.title = title;

      if (focusedTab === this) {
        document.title = title;
      }
      if (this.window.focused === this) {
        this.window.bar.title = title;
      }
    }

    write(data) {
      if (this.window.focused !== this) this.button.style.color = 'red';
      return super.write(data);
    }

    focus() {
      var win = this.window;

      if (win.focused !== this) {
        if (win.focused) {
          var prevEl = win.focused.element;
          if (prevEl && prevEl.parentNode) prevEl.parentNode.removeChild(prevEl);
          win.focused.button.style.fontWeight = '';
        }

        win.tc.appendChild(this.element);
        win.focused = this;

        win.title.innerHTML = this.process;
        document.title = this.title || initialTitle;
        this.button.style.fontWeight = 'bold';
        this.button.style.color = '';
      }

      focusedTab = this;
      this._handleTitle(this.title);
      super.focus();

      ttyx.emit('focus tab', this);
      this.emit('focus');
    }

    _destroy() {
      if (this.destroyed) return;
      this.destroyed = true;

      var win = this.window;

      if (this.button.parentNode) this.button.parentNode.removeChild(this.button);
      if (this.element && this.element.parentNode) {
        this.element.parentNode.removeChild(this.element);
      }

      if (ttyx.terms[this.id]) delete ttyx.terms[this.id];
      splice(win.tabs, this);

      if (win.focused === this) win.previousTab();
      if (!win.tabs.length) win.destroy();

      if (focusedTab === this) focusedTab = null;

      this.dispose();
    }

    destroy() {
      if (this.destroyed) return;
      this.socket.emit('kill', this.id);
      this._destroy();
      ttyx.emit('close tab', this);
      this.emit('close');
    }

    // The server no longer has this term. Keep the tab open, so that its
    // output can still be read, but say that it's dead.
    lost() {
      delete ttyx.terms[this.id];
      this.id = '';
      this.isLost = true;
      this.write('\r\n\x1b[0;7m[Terminal closed: this session has ended on the server]\x1b[0m\r\n');
    }

    pollProcessName(func) {
      var self = this;
      if (this.isLost) return;
      this.socket.emit('process', this.id, function(err, name) {
        if (err) return func && func(err);
        self.setProcessName(name);
        return func && func(null, name);
      });
    }

    setProcessName(name) {
      name = sanitize(name);
      if (this.process !== name) this.emit('process', name);
      this.process = name;
      this.button.title = name;
      if (this.window.focused === this) {
        var display = name;
        if (this.title) display += ' (' + this.title + ')';
        this.window.title.innerHTML = display;
      }
    }
  }

  // Mix EventEmitter into Tab for ttyx-level events (on/emit/once/off).
  // Terminal v5 uses its own typed event system (onData, onKey…) with no generic on/emit.
  Object.keys(EventEmitter.prototype).forEach(function(key) {
    Tab.prototype[key] = EventEmitter.prototype[key];
  });

  Tab.scrollable = {
    irssi: true, man: true, less: true, htop: true,
    top: true, w3m: true, lynx: true, mocp: true
  };

  // ─── Load ───────────────────────────────────────────────────────────────────

  function load() {
    if (load.done) return;
    load.done = true;
    off(document, 'load', load);
    off(document, 'DOMContentLoaded', load);
    ttyx.open();
  }

  on(document, 'load', load);
  on(document, 'DOMContentLoaded', load);
  setTimeout(load, 200);

  // ─── Expose ─────────────────────────────────────────────────────────────────

  ttyx.Window = Window;
  ttyx.Tab = Tab;

  this.ttyx = ttyx;

}).call(function() {
  return this || (typeof window !== 'undefined' ? window : global);
}());
