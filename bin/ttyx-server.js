#!/usr/bin/env node

/**
 * ttyx-server.js
 * Copyright (c) 2016, Dan Risacher (MIT License)
 * Copyright (c) 2012-2014, Christopher Jeffrey (MIT License)
 */

process.title = 'ttyx';

var net = require('net');
var ttyx = require('../');

var conf = ttyx.config.readConfig()

// Peers allowed to tell us the real client address via X-Forwarded-For
// (i.e. the reverse proxy).  Override with "trustedProxies" in config.json.
var trustedProxies = conf.trustedProxies || ['127.0.0.1', '::1'];

function normalizeIP(addr) {
    addr = String(addr || '').trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
    return net.isIP(addr) ? addr : null;
}

// The real client address, as far as we can trust it.  This ends up in the
// ttyx auth log that fail2ban watches, so it must not be client-forgeable.
function clientAddress(req) {
    var peer = normalizeIP(req.address);
    if (!peer) return 'unknown';
    if (trustedProxies.indexOf(peer) === -1) return peer;
    // The proxy sets the header to the address it saw; if it ever appends
    // instead, the rightmost entry is still the one it added.
    var xff = String(req.headers['x-forwarded-for'] || '').split(',').pop();
    return normalizeIP(xff) || peer;
}

conf.shellArgs = function(session) {
    var client = clientAddress(session.req);
    console.log('session id', session.id, 'client', client);
    return [session.id, client];
};


var app = ttyx.Server(conf);

app.listen();
