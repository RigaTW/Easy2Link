import dgram from 'node:dgram';
import os from 'node:os';
import WebSocket from 'ws';
import { PORTS } from './config.js';
import { isTailscaleAddress, tailscaleStatus } from './tailscale.js';

const MAGIC = 'emu-remote/1';

const VIRTUAL = /vEthernet|VMware|VirtualBox|Hyper-V|WSL|Docker|Loopback|Npcap|VPN Client/i;
// VirtualBox、VMware、Hyper-V、Parallels 虛擬網卡的 MAC 前綴（Windows 網卡名稱會被翻成中文，不能只看名稱）
const VIRTUAL_MAC = /^(0a:00:27|08:00:27|00:50:56|00:0c:29|00:05:69|00:1c:14|00:15:5d|00:1c:42)/i;

export function localAddresses({ includeVirtual = true } = {}) {
  return Object.entries(os.networkInterfaces())
    .filter(([name]) => includeVirtual || !VIRTUAL.test(name))
    .flatMap(([name, list]) => (list || []).map((a) => ({ ...a, name })))
    .filter((a) => a.family === 'IPv4' && !a.internal)
    .filter((a) => includeVirtual || !VIRTUAL_MAC.test(a.mac || ''))
    .map((a) => ({ address: a.address, netmask: a.netmask, name: a.name }));
}

function broadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  for (const { address, netmask } of localAddresses()) {
    const a = address.split('.').map(Number);
    const m = netmask.split('.').map(Number);
    out.add(a.map((v, i) => (v & m[i]) | (~m[i] & 255)).join('.'));
  }
  return [...out];
}

// 手動輸入、沒寫埠號的位址：上次連得到的埠
const manualPorts = new Map();
/** 手動輸入的位址（可以加 :埠號）；沒寫埠號就每個可能的埠都試。 */
export function manualPeer(addr, id = `manual:${addr}`) {
  const [host, port] = String(addr).trim().split(':');
  const fixed = Number(port) || 0;
  return { id, name: addr, port: fixed || manualPorts.get(host) || PORTS[0], anyPort: !fixed, addresses: [host], manual: true };
}

/** 在區域網路上互相廣播，找出其他裝了 Easy2Link 的電腦。 */
export class PeerDirectory {
  constructor(config) {
    this.config = config;
    this.peers = new Map();
  }

  start() {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.sock = sock;
    sock.on('error', (e) => console.warn('探索服務錯誤:', e.message));
    sock.on('message', (buf, rinfo) => {
      let m;
      try {
        m = JSON.parse(buf.toString());
      } catch {
        return;
      }
      if (m.magic !== MAGIC || m.id === this.config.id) return;
      const prev = this.peers.get(m.id);
      const addresses = new Set(prev?.addresses || []);
      addresses.add(rinfo.address);
      // 區網位址排前面，Tailscale 位址排後面（同時連得到時走區網）
      const rank = (a) => (isTailscaleAddress(a) ? 1 : 0);
      this.peers.set(m.id, {
        id: m.id,
        name: m.name,
        gid: m.gid || null,
        npub: typeof m.npub === 'string' && /^[0-9a-f]{64}$/.test(m.npub) ? m.npub : null,
        port: m.port,
        addresses: [rinfo.address, ...[...addresses].filter((a) => a !== rinfo.address)].sort((a, b) => rank(a) - rank(b)),
        lastSeen: Date.now(),
      });
    });
    sock.bind(this.config.discoveryPort, () => {
      sock.setBroadcast(true);
      this.announce();
      this.timer = setInterval(() => this.announce(), 5000);
    });
  }

  announce() {
    const msg = Buffer.from(
      JSON.stringify({
        magic: MAGIC,
        id: this.config.id,
        // 只有同群組的電腦看得到名稱
        name: this.config.group ? this.config.name : '',
        gid: this.config.group?.id || null,
        npub: this.config.group ? this.npub : undefined,
        port: this.config.port,
      }),
    );
    for (const b of broadcastAddresses()) {
      this.sock.send(msg, this.config.discoveryPort, b, () => {});
    }
    // 廣播過不了 Tailscale：直接送給 Tailscale 上每一台在線的電腦（只有同群組的會回應、顯示）
    if (this.config.group) {
      tailscaleStatus()
        .then((ts) => {
          if (!ts.running) return;
          for (const p of ts.peers) if (p.online) this.sock.send(msg, this.config.discoveryPort, p.ip, () => {});
        })
        .catch(() => {});
    }
  }

  /** 同群組的電腦，加上手動輸入的位址。 */
  list() {
    const gid = this.config.group?.id;
    if (!gid) return [];
    const now = Date.now();
    const out = [];
    for (const p of this.peers.values()) if (now - p.lastSeen < 20000 && p.gid === gid) out.push(p);
    for (const addr of this.config.peers || []) {
      const [host] = String(addr).split(':');
      if (!host) continue;
      if (out.some((p) => p.addresses.includes(host))) continue;
      out.push(manualPeer(addr));
    }
    return out;
  }

  /** 配對時可以詢問的電腦：區網上所有已經有群組的電腦。 */
  pairCandidates() {
    const now = Date.now();
    return [...this.peers.values()].filter((p) => now - p.lastSeen < 20000 && p.gid);
  }

  find(id) {
    return this.list().find((p) => p.id === id);
  }
}

/** 連到另一台電腦的 WebSocket（用群組密鑰）。 */
export async function openPeer(peer, secret, { query = 'relay=0' } = {}) {
  let lastErr;
  const ports = peer.anyPort ? [...new Set([peer.port, ...PORTS])] : [peer.port];
  for (const [host, port] of peer.addresses.flatMap((h) => ports.map((p) => [h, p]))) {
    try {
      const ws = await new Promise((resolve, reject) => {
        const auth = secret ? `token=${encodeURIComponent(secret)}&` : '';
        const url = `ws://${host}:${port}/ws?${auth}${query}`;
        const ws = new WebSocket(url, { handshakeTimeout: 3000 });
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
        ws.once('close', (code) => reject(Object.assign(new Error(code === 4001 ? '群組密鑰不一致，請重新加入群組' : `連線關閉 ${code}`), { answered: true })));
      });
      if (peer.anyPort) {
        peer.port = port;
        manualPorts.set(host, port);
      }
      return ws;
    } catch (e) {
      if (!lastErr?.answered) lastErr = e; // 有回應的那個埠的錯誤比「連不到」有用
    }
  }
  throw lastErr || new Error('連不到這台電腦');
}

export function peerRequest(peer, secret, msg, expectType, timeout = 8000) {
  return openPeer(peer, secret).then(
    (ws) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          ws.close();
          reject(new Error('逾時'));
        }, timeout);
        ws.on('message', (raw) => {
          let m;
          try {
            m = JSON.parse(raw.toString());
          } catch {
            return;
          }
          if (m.type === expectType || m.type === 'error') {
            clearTimeout(t);
            ws.close();
            if (m.type === 'error') reject(new Error(m.message));
            else resolve(m);
          }
        });
        ws.send(JSON.stringify(msg));
      }),
  );
}
