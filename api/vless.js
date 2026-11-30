'use strict';
/**
 * clean-vless — minimal VLESS-over-WebSocket proxy for Vercel Serverless Functions.
 *
 * Zero dependencies. No telemetry, no probe, no default credential, no logging
 * of traffic. The ONLY credential is the UUID, read from the environment:
 *
 *   UUID     (required)  the only accepted client UUID, e.g. 65c599c0-... (never commit it)
 *   WS_PATH  (optional)  websocket path, default "/api/vless"
 *   DEBUG    (optional)  "1" enables minimal error logging (never logs traffic)
 *
 * Deploy: import this repo into Vercel, set UUID env var, pick ONE function
 * region per project (dashboard: Settings -> Functions -> Function Region),
 * deploy. One project = one country; repeat for each region you want.
 *
 * Protocol notes (VLESS):
 *   client -> server, first message: [ver 1B][uuid 16B][addonLen 1B][addon]
 *     [cmd 1B][port 2B BE][addrType 1B][addr][payload...]
 *     cmd 0x01 = TCP (only TCP is supported; UDP/MUX are refused)
 *   server -> client: [ver 1B][addonLen 1B] then raw proxied bytes.
 */

const http = require('http');
const net = require('net');
const crypto = require('crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const UUID_STR = (process.env.UUID || '').trim().toLowerCase();
const UUID_HEX = UUID_STR.replace(/-/g, '');
const WS_PATH = process.env.WS_PATH || '/api/vless';
const DEBUG = process.env.DEBUG === '1';
const UUID_BYTES = /^[0-9a-f]{32}$/.test(UUID_HEX)
  ? Buffer.from(UUID_HEX, 'hex')
  : null;

function log(...a) { if (DEBUG) console.error('[clean-vless]', ...a); }

/* ---------------- WebSocket framing (RFC 6455, server side) ---------------- */

function wsAcceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

function wsFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

// Minimal frame parser: reassembles fragmented messages, answers ping,
// echoes close. Client frames are always masked; server frames are not.
class WsParser {
  constructor(socket, onMessage, onClose) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frags = [];
    this.fragOpcode = 0;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.closed = false;
    socket.on('data', (d) => this.feed(d));
    socket.on('close', () => this.close());
    socket.on('error', () => this.close());
  }

  feed(data) {
    this.buf = Buffer.concat([this.buf, data]);
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > 0x1000000n) { this.close(); return; } // refuse >16MiB frames
        len = Number(big);
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < off + maskLen + len) return;
      let payload = this.buf.subarray(off + maskLen, off + maskLen + len);
      if (masked) {
        const key = this.buf.subarray(off, off + 4);
        const out = Buffer.alloc(len);
        for (let i = 0; i < len; i++) out[i] = payload[i] ^ key[i & 3];
        payload = out;
      }
      this.buf = this.buf.subarray(off + maskLen + len);
      this.handleFrame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  handleFrame(fin, opcode, payload) {
    if (opcode === 0x9) { this.send(0x0a, payload); return; } // ping -> pong
    if (opcode === 0x0a) return; // pong: ignore
    if (opcode === 0x8) { // close
      try { this.socket.write(wsFrame(0x8, Buffer.alloc(0))); } catch (e) { /* ignore */ }
      this.close();
      return;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (!fin) { this.frags = [payload]; this.fragOpcode = opcode; return; }
      this.onMessage(opcode, payload);
      return;
    }
    if (opcode === 0x0) { // continuation
      this.frags.push(payload);
      if (fin) {
        const msg = Buffer.concat(this.frags);
        this.frags = [];
        this.onMessage(this.fragOpcode, msg);
      }
      return;
    }
    this.close(); // unknown opcode
  }

  send(opcode, payload) {
    if (this.closed) return;
    try { this.socket.write(wsFrame(opcode, payload)); } catch (e) { this.close(); }
  }
  sendBinary(buf) { this.send(0x2, buf); }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      // Send a proper WebSocket close frame (1000) so the client sees a
      // clean close instead of an abrupt 1006 teardown.
      this.socket.write(wsFrame(0x8, Buffer.from([0x03, 0xe8])));
      this.socket.end();
    } catch (e) { try { this.socket.destroy(); } catch (_) { /* ignore */ } }
    if (this.onClose) this.onClose();
  }
}

/* ---------------- VLESS ---------------- */

function parseVlessRequest(buf) {
  if (buf.length < 18) return { ok: false, error: 'short' };
  if (buf[0] !== 0x00) return { ok: false, error: 'version' };
  if (!UUID_BYTES) return { ok: false, error: 'no-uuid-configured' };
  if (!crypto.timingSafeEqual(buf.subarray(1, 17), UUID_BYTES)) {
    return { ok: false, error: 'uuid' };
  }
  const addonLen = buf[17];
  let idx = 18 + addonLen;
  if (buf.length < idx + 4) return { ok: false, error: 'short' };
  const cmd = buf[idx];
  const port = buf.readUInt16BE(idx + 1);
  const atype = buf[idx + 3];
  idx += 4;
  let host;
  if (atype === 0x01) {
    if (buf.length < idx + 4) return { ok: false, error: 'short' };
    host = Array.from(buf.subarray(idx, idx + 4)).join('.');
    idx += 4;
  } else if (atype === 0x02) {
    if (buf.length < idx + 1) return { ok: false, error: 'short' };
    const n = buf[idx];
    idx += 1;
    if (buf.length < idx + n) return { ok: false, error: 'short' };
    host = buf.subarray(idx, idx + n).toString('utf8');
    idx += n;
  } else if (atype === 0x03) {
    if (buf.length < idx + 16) return { ok: false, error: 'short' };
    const h = buf.subarray(idx, idx + 16).toString('hex');
    host = h.replace(/(.{4})(?=.)/g, '$1:');
    idx += 16;
  } else {
    return { ok: false, error: 'atype' };
  }
  return { ok: true, cmd, port, host, headerLen: idx };
}

// One proxied connection: ws <-> tcp.
function handleVlessConnection(ws, onDone) {
  let tcp = null;
  let connected = false;
  let firstDone = false;
  let parser = null;
  const pending = [];

  const closeWs = () => { if (parser) parser.close(); };
  const cleanup = () => { if (tcp) { try { tcp.destroy(); } catch (e) { /* ignore */ } } };

  const onMessage = (opcode, buf) => {
    if (!firstDone) {
      firstDone = true;
      const req = parseVlessRequest(buf);
      if (!req.ok || req.cmd !== 0x01) {
        log('reject:', req.error || ('cmd=' + (req && req.cmd)));
        closeWs();
        return;
      }
      const rest = buf.subarray(req.headerLen);
      tcp = net.connect(req.port, req.host, () => {
        connected = true;
        parser.sendBinary(Buffer.from([0x00, 0x00])); // VLESS response header
        for (const p of pending) { try { tcp.write(p); } catch (e) { /* ignore */ } }
        pending.length = 0;
      });
      tcp.setTimeout(10000, () => {
        if (!connected) { try { tcp.destroy(); } catch (e) { /* ignore */ } closeWs(); }
      });
      tcp.on('data', (d) => parser.sendBinary(d));
      tcp.on('error', () => closeWs());
      tcp.on('close', () => closeWs());
      if (rest.length) pending.push(rest);
      return;
    }
    // payload for the already-open TCP stream
    if (connected && tcp) { try { tcp.write(buf); } catch (e) { closeWs(); } }
    else pending.push(buf);
  };

  parser = new WsParser(ws.socket, onMessage, () => { cleanup(); if (onDone) onDone(); });
  ws.parser = parser;
  return parser;
}

// Try to read a VLESS request from the Sec-WebSocket-Protocol header
// (v2ray "early data": base64url of the request). Returns a Buffer or null.
function tryEarlyData(req) {
  const hdr = req.headers['sec-websocket-protocol'];
  if (!hdr) return null;
  for (const part of String(hdr).split(',')) {
    const token = part.trim();
    if (!token) continue;
    try {
      const buf = Buffer.from(token.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      if (buf.length >= 18 && buf[0] === 0x00) return buf;
    } catch (e) { /* not base64: ignore */ }
  }
  return null;
}

// Perform the WS handshake on a raw socket, then hand over to VLESS.
// onDone is called exactly once when the connection ends (or immediately if
// the upgrade is refused). The Vercel handler returns a promise tied to it,
// so the function is not frozen the moment the handler returns.
function upgradeWs(req, socket, head, onDone) {
  const key = req.headers['sec-websocket-key'];
  const proto = req.headers['sec-websocket-protocol'];
  if (!key || (req.url || '').split('?')[0] !== WS_PATH) {
    try { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); } catch (e) { /* ignore */ }
    if (onDone) onDone();
    return;
  }
  const early = tryEarlyData(req);
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Accept: ' + wsAcceptKey(key),
  ];
  if (proto) headers.push('Sec-WebSocket-Protocol: ' + String(proto).split(',')[0].trim());
  try {
    socket.write(headers.join('\r\n') + '\r\n\r\n');
  } catch (e) { if (onDone) onDone(); return; }

  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (onDone) onDone();
  };
  const ws = { socket };
  const parser = handleVlessConnection(ws, finish);
  // Safety: never hold one invocation past Vercel's max duration.
  const timer = setTimeout(() => { try { parser.close(); } catch (e) { /* ignore */ } finish(); }, 280000);
  if (head && head.length) parser.feed(head);
  if (early) {
    // Feed the early-data request as if it were the first message.
    // (Delivered directly to the VLESS handler, bypassing frame parsing.)
    parser.onMessage(0x2, early);
  }
}

/* ---------------- HTTP ---------------- */

// Subscription endpoint: /api/sub
//   default        -> Clash YAML (full minimal config, import as a Clash subscription)
//   ?format=base64 -> base64-encoded vless:// link list (Shadowrocket / v2rayNG subscribe)
// The UUID is read from the env var at request time, so it never lands in the repo.
function serveSubscription(req, res) {
  const host = (req.headers.host || '').split(':')[0];
  if (!host || !UUID_STR) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('UUID not configured');
    return;
  }
  const link = 'vless://' + UUID_STR + '@' + host + ':443'
    + '?encryption=none&security=tls&sni=' + host
    + '&type=ws&host=' + host + '&path=%2Fapi%2Fvless#Vercel-Tokyo';
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.searchParams.get('format') === 'base64') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(Buffer.from(link + '\n', 'utf8').toString('base64') + '\n');
    return;
  }
  const yaml = [
    'port: 7890',
    'socks-port: 7891',
    'allow-lan: false',
    'mode: rule',
    'log-level: info',
    'proxies:',
    '  - name: "Vercel-Tokyo"',
    '    type: vless',
    '    server: ' + host,
    '    port: 443',
    '    uuid: ' + UUID_STR,
    '    tls: true',
    '    servername: ' + host,
    '    network: ws',
    '    ws-opts:',
    '      path: /api/vless',
    '      headers:',
    '        Host: ' + host,
    'proxy-groups:',
    '  - name: "PROXY"',
    '    type: select',
    '    proxies:',
    '      - "Vercel-Tokyo"',
    'rules:',
    '  - MATCH,PROXY',
    '',
  ].join('\n');
  res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(yaml);
}

function handleHttp(req, res) {
  const path = (req.url || '/').split('?')[0];
  if (path === '/api/sub') {
    serveSubscription(req, res);
    return;
  }
  if (path === WS_PATH) {
    res.writeHead(426, { 'Content-Type': 'text/plain' });
    res.end('Upgrade Required');
    return;
  }
  if (path === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset=utf-8><title>OK</title><h1>Service is running</h1>');
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
}

/* ---------------- entry points ---------------- */

// Vercel Serverless Function
module.exports = (req, res) => {
  if (!UUID_BYTES) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('UUID not configured');
    return;
  }
  if ((req.headers.upgrade || '').toLowerCase() === 'websocket') {
    // Keep the invocation alive for the lifetime of the socket. A Vercel
    // function may be frozen as soon as its handler returns, which kills a
    // raw-socket WebSocket after the 101 handshake; returning a promise that
    // settles only when the connection closes prevents that.
    return new Promise((resolve) => {
      upgradeWs(req, req.socket, Buffer.alloc(0), resolve);
    });
  }
  handleHttp(req, res);
};

// Standalone mode: `node api/vless.js` (local testing)
if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const server = http.createServer(handleHttp);
  server.on('upgrade', (req, socket, head) => upgradeWs(req, socket, head));
  server.listen(port, () => console.log('clean-vless listening on :' + port));
}
