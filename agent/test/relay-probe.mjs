// 測試公共中繼站：A 訂閱，B 發送一個暫時性事件，看 A 是否收到、延遲多少
import WebSocket from 'ws';
import { newPrivateKey, publicKey, signEvent } from '../src/p2pcrypto.js';
const RELAYS = process.argv.slice(2).length ? process.argv.slice(2) : [
  'wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net', 'wss://nostr.mom',
  'wss://relay.snort.social', 'wss://offchain.pub', 'wss://relay.nostr.net', 'wss://nostr.oxtr.dev',
  'wss://nostr.bitcoiner.social', 'wss://relay.nostr.bg', 'wss://nostr-pub.wellorder.net', 'wss://relay.mostr.pub',
];
const KIND = 25871;
const open = (url) => new Promise((res, rej) => {
  const ws = new WebSocket(url, { handshakeTimeout: 6000 });
  ws.once('open', () => res(ws)); ws.once('error', rej);
});
async function probe(url) {
  const t0 = Date.now();
  let a, b;
  try {
    [a, b] = await Promise.all([open(url), open(url)]);
  } catch (e) { return `${url}  連不上 (${e.message.slice(0, 40)})`; }
  const conn = Date.now() - t0;
  const ska = newPrivateKey(), skb = newPrivateKey(), pa = publicKey(ska);
  try {
    return await new Promise((res) => {
      const timer = setTimeout(() => res(`${url}  連線 ${conn}ms，沒收到事件 ${okMsg}`), 8000);
      let okMsg = '';
      let sent = 0;
      a.on('message', (d) => {
        const m = JSON.parse(d);
        if (m[0] === 'EOSE') {
          const ev = signEvent({ kind: KIND, tags: [['p', pa]], content: 'ping' }, skb);
          sent = Date.now(); b.send(JSON.stringify(['EVENT', ev]));
        }
        if (m[0] === 'EVENT') { clearTimeout(timer); res(`${url}  ✅ 連線 ${conn}ms，轉送 ${Date.now() - sent}ms`); }
        if (m[0] === 'NOTICE' || m[0] === 'CLOSED') okMsg += ` ${m[0]}:${m.slice(-1)[0]}`;
      });
      b.on('message', (d) => { const m = JSON.parse(d); if (m[0] === 'OK' && !m[2]) okMsg += ` 拒絕:${m[3]}`; });
      a.send(JSON.stringify(['REQ', 's1', { kinds: [KIND], '#p': [pa] }]));
    });
  } finally { a.close(); b.close(); }
}
const results = await Promise.all(RELAYS.map(probe));
console.log(results.join('\n'));
process.exit(0);
