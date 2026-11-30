'use strict';
/**
 * Subscription endpoint: /api/sub
 *
 *   default        -> Clash YAML (full minimal config, import as a Clash subscription)
 *   ?format=base64 -> base64-encoded vless:// link list (Shadowrocket / v2rayNG subscribe)
 *
 * The UUID is read from the env var at request time, so it never lands in the repo.
 * Vercel routes each /api/*.js file to its own path, so this lives in its own
 * file instead of inside api/vless.js.
 */

const UUID_STR = (process.env.UUID || '').trim().toLowerCase();

module.exports = (req, res) => {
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
};
