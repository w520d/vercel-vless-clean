// Local helper: generate the client link + Clash snippet for a deployed node.
// Usage: node gen-link.mjs <host> <uuid> [name]
//   host: e.g. my-vless-tokyo.vercel.app
//   uuid: the UUID you set as the UUID env var in Vercel
//   name: display name, default "Vercel-VLESS"

const host = process.argv[2];
const uuid = process.argv[3];
const name = process.argv[4] || 'Vercel-VLESS';
if (!host || !uuid) {
  console.error('Usage: node gen-link.mjs <host> <uuid> [name]');
  process.exit(1);
}

const path = encodeURIComponent('/api/vless');
const link = `vless://${uuid}@${host}:443?encryption=none&security=tls&sni=${host}&type=ws&host=${host}&path=${path}#${encodeURIComponent(name)}`;

console.log('--- vless:// link (Shadowrocket / v2rayNG / Streisand) ---');
console.log(link);
console.log('');
console.log('--- Clash snippet ---');
console.log(`proxies:
  - name: "${name}"
    type: vless
    server: ${host}
    port: 443
    uuid: ${uuid}
    tls: true
    servername: ${host}
    network: ws
    ws-opts:
      path: /api/vless
      headers:
        Host: ${host}`);
