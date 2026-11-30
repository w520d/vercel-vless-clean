// Local verification client for clean-vless (NOT deployed).
// Usage: UUID=<uuid> node test/test-client.mjs [ws://127.0.0.1:3000/api/vless]
// Test 1: correct UUID -> fetch http://example.com/ through the proxy, expect "Example Domain".
// Test 2: wrong UUID -> server must close without answering.

const UUID = process.env.UUID || '';
const url = process.argv[2] || 'ws://127.0.0.1:3000/api/vless';

function uuidBytes(hex) {
  return Buffer.from(hex.replace(/-/g, ''), 'hex');
}

function buildVlessRequest(uuidHex, host, port, payload) {
  const hostBuf = Buffer.from(host, 'utf8');
  const head = Buffer.alloc(18 + 1 + 2 + 1 + 1 + hostBuf.length);
  let o = 0;
  head[o++] = 0x00; // version
  uuidBytes(uuidHex).copy(head, o); o += 16;
  head[o++] = 0x00; // addon length
  head[o++] = 0x01; // cmd: TCP
  head.writeUInt16BE(port, o); o += 2;
  head[o++] = 0x02; // address type: domain
  head[o++] = hostBuf.length;
  hostBuf.copy(head, o); o += hostBuf.length;
  return payload ? Buffer.concat([head, payload]) : head;
}

function testOnce(uuidHex, label) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const chunks = [];
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      try { ws.close(); } catch { /* ignore */ }
      resolve(result);
    };
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      const httpReq = Buffer.from(
        'GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n', 'utf8');
      ws.send(buildVlessRequest(uuidHex, 'example.com', 80, httpReq));
    };
    ws.onmessage = (ev) => {
      chunks.push(Buffer.from(ev.data));
      const all = Buffer.concat(chunks);
      if (all.includes(Buffer.from('Example Domain'))) {
        finish({ label, pass: true, detail: 'got Example Domain, ' + all.length + ' bytes' });
      }
    };
    ws.onclose = () => {
      const all = Buffer.concat(chunks);
      if (all.length >= 2 && all[0] === 0x00 && all[1] === 0x00) {
        finish({ label, pass: false, detail: 'closed after VLESS header but no content (' + all.length + ' bytes)' });
      } else {
        finish({ label, pass: false, detail: 'closed without valid response (' + all.length + ' bytes)' });
      }
    };
    ws.onerror = () => finish({ label, pass: false, detail: 'websocket error' });
    setTimeout(() => finish({ label, pass: false, detail: 'timeout (15s)' }), 15000);
  });
}

const good = await testOnce(UUID, 'correct UUID');
console.log(JSON.stringify(good));
const bad = await testOnce('00000000-0000-4000-8000-000000000000', 'wrong UUID');
console.log(JSON.stringify(bad));

// Expected: good.pass === true, bad.pass === false (rejected).
process.exit(good.pass && !bad.pass ? 0 : 1);
