// 透過公共 Nostr 中繼站交換「連線資訊」（不經過任何自架伺服器）。
// 中繼站只看得到加密過的內容；畫面與操作仍然是 WebRTC 直接點對點傳送。
//
// 事件格式（kind 25871，暫時性事件，中繼站不會保存）：
//   tags: [['p', 收件者公鑰], ['k', 金鑰編號], ['s', 工作階段編號]]
//   content: seal(群組密鑰或分享代碼, JSON {s, n, to, from, t, m})
// 收件者解不開時，回一個不加密的 {err:4001} 讓對方知道綁定失效。
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { deriveKeys, open, publicKey, seal, signEvent, verifyEvent } from './p2pcrypto.js';

export const KIND = 25871;
export const DEFAULT_RELAYS = [
  'wss://nos.lol',
  'wss://relay.primal.net',
  'wss://nostr.mom',
  'wss://relay.snort.social',
  'wss://offchain.pub',
  'wss://relay.nostr.net',
  'wss://relay.damus.io',
];

/** 同時連到多個中繼站，收發標記給自己的事件。 */
export class RelayPool extends EventEmitter {
  constructor(urls, privHex) {
    super();
    this.priv = privHex;
    this.pub = publicKey(privHex);
    this.relays = urls.map((url) => ({ url, ws: null, ok: false, error: null, backoff: 2000, timer: null }));
    this.seen = new Map(); // 事件 id → 時間，去除重複（同一事件會從多個中繼站收到）
    this.closed = false;
  }

  start() {
    for (const r of this.relays) this._connect(r);
    this.pingTimer = setInterval(() => {
      for (const r of this.relays) if (r.ok) r.ws.ping();
      const cutoff = Date.now() - 10 * 60_000;
      for (const [id, t] of this.seen) if (t < cutoff) this.seen.delete(id);
    }, 30_000);
  }

  _connect(r) {
    if (this.closed) return;
    const ws = new WebSocket(r.url, { handshakeTimeout: 8000 });
    r.ws = ws;
    ws.on('open', () => {
      r.ok = true;
      r.error = null;
      r.backoff = 2000;
      ws.send(JSON.stringify(['REQ', 'emu', { kinds: [KIND], '#p': [this.pub], since: Math.floor(Date.now() / 1000) - 60 }]));
      this.emit('status');
    });
    ws.on('message', (data) => {
      let m;
      try {
        m = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (m[0] === 'EVENT' && m[2] && typeof m[2] === 'object') this._incoming(m[2]);
      else if (m[0] === 'OK' && m[2] === false) r.error = `拒絕事件：${m[3]}`;
      else if (m[0] === 'CLOSED') r.error = `訂閱被關閉：${m[2]}`;
    });
    ws.on('error', (e) => {
      r.error = e.message;
    });
    ws.on('close', () => {
      const was = r.ok;
      r.ok = false;
      if (was) this.emit('status');
      if (this.closed) return;
      r.timer = setTimeout(() => this._connect(r), r.backoff);
      r.backoff = Math.min(r.backoff * 2, 60_000);
    });
  }

  _incoming(ev) {
    if (!ev.id || this.seen.has(ev.id)) return;
    this.seen.set(ev.id, Date.now());
    if (ev.kind !== KIND || !ev.tags?.some((t) => t[0] === 'p' && t[1] === this.pub)) return;
    if (!verifyEvent(ev)) return;
    this.emit('event', ev);
  }

  publish(ev) {
    const msg = JSON.stringify(['EVENT', ev]);
    let n = 0;
    for (const r of this.relays) {
      if (r.ok) {
        r.ws.send(msg);
        n++;
      }
    }
    return n;
  }

  status() {
    return this.relays.map((r) => ({ url: r.url, ok: r.ok, error: r.ok ? null : r.error }));
  }

  close() {
    this.closed = true;
    clearInterval(this.pingTimer);
    for (const r of this.relays) {
      clearTimeout(r.timer);
      r.ws?.close();
    }
  }
}

const tag = (ev, name) => ev.tags?.find((t) => t[0] === name)?.[1];

/** 經由 Nostr 的一條虛擬連線，介面和 ws 的 WebSocket 一樣，讓原本的處理程式直接沿用。 */
class NostrSocket extends EventEmitter {
  constructor(bridge, peer, sid, keys) {
    super();
    this.OPEN = 1;
    this.readyState = 1;
    this.bridge = bridge;
    this.peer = peer;
    this.sid = sid;
    this.keys = keys;
    this.outSeq = 0;
    this.inSeq = 0;
    this.pending = new Map();
    this.lastSeen = Date.now();
    this.remote = 'nostr';
  }

  send(str) {
    if (this.readyState !== 1) return;
    this.bridge._sendSealed(this, JSON.parse(str));
  }

  /** 依序號交付，避免從不同中繼站收到時順序錯亂。 */
  _deliver(n, m) {
    this.lastSeen = Date.now();
    if (typeof n !== 'number' || n < this.inSeq) {
      if (typeof n !== 'number') this.emit('message', Buffer.from(JSON.stringify(m)));
      return;
    }
    this.pending.set(n, m);
    this._flush();
    if (this.pending.size && !this.gapTimer) {
      this.gapTimer = setTimeout(() => {
        this.gapTimer = null;
        this.inSeq = Math.min(...this.pending.keys());
        this._flush();
      }, 1500);
    }
  }

  _flush() {
    while (this.pending.has(this.inSeq)) {
      const m = this.pending.get(this.inSeq);
      this.pending.delete(this.inSeq);
      this.inSeq++;
      this.emit('message', Buffer.from(JSON.stringify(m)));
    }
    if (!this.pending.size && this.gapTimer) {
      clearTimeout(this.gapTimer);
      this.gapTimer = null;
    }
  }

  close(code) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    clearTimeout(this.gapTimer);
    if (code === 4001 || code === 4003) this.bridge._sendError(this.peer, this.sid, code);
    this.bridge.sessions.delete(`${this.peer}|${this.sid}`);
    this.emit('close', code);
  }
}

/**
 * 電腦端：接收手機／朋友經由 Nostr 傳來的請求。
 * resolveKey(kid) 回傳 { keys, role, guest } 或 null。
 * onSession(sock, { role, guest }) 交給原本的訊息處理程式。
 */
export class NostrBridge {
  constructor(pool, { resolveKey, onSession }) {
    this.pool = pool;
    this.resolveKey = resolveKey;
    this.onSession = onSession;
    this.sessions = new Map();
    pool.on('event', (ev) => this._onEvent(ev));
    this.sweep = setInterval(() => {
      const cutoff = Date.now() - 90_000;
      for (const s of this.sessions.values()) if (s.lastSeen < cutoff) s.close(1000);
    }, 15_000);
  }

  _onEvent(ev) {
    const sid = tag(ev, 's');
    const kid = tag(ev, 'k');
    if (!sid || !kid || sid.length > 64) return;
    // r＝這是回覆（電腦送給用戶端的），電腦端只處理請求；也絕不回應錯誤訊息，避免兩台電腦互相回錯誤無限循環
    if (tag(ev, 'r') || kid === '-') return;
    // f＝對方群組的身分公鑰（好友之間的連線用，金鑰由雙方身分 ECDH 推導）
    const key = this.resolveKey(kid, tag(ev, 'f'));
    if (!key) {
      this._sendError(ev.pubkey, sid, 4001);
      return;
    }
    const text = open(key.keys, ev.content);
    if (!text) return;
    let env;
    try {
      env = JSON.parse(text);
    } catch {
      return;
    }
    if (env.to !== this.pool.pub || env.from !== ev.pubkey || env.s !== sid) return;
    if (Math.abs(Date.now() - Number(env.t)) > 120_000) return; // 防止重送舊訊息
    const id = `${ev.pubkey}|${sid}`;
    let sock = this.sessions.get(id);
    if (!sock) {
      sock = new NostrSocket(this, ev.pubkey, sid, key.keys);
      sock.kid = kid;
      this.sessions.set(id, sock);
      this.onSession(sock, key);
    } else if (sock.kid !== kid) {
      return;
    }
    sock._deliver(env.n, env.m);
  }

  _sendSealed(sock, m) {
    const env = { s: sock.sid, n: sock.outSeq++, to: sock.peer, from: this.pool.pub, t: Date.now(), m };
    const ev = signEvent(
      { kind: KIND, tags: [['p', sock.peer], ['k', sock.kid], ['s', sock.sid], ['r', '1']], content: seal(sock.keys, JSON.stringify(env)) },
      this.pool.priv,
    );
    this.pool.publish(ev);
  }

  _sendError(peer, sid, code) {
    const ev = signEvent(
      { kind: KIND, tags: [['p', peer], ['k', '-'], ['s', sid], ['r', '1']], content: JSON.stringify({ err: code }) },
      this.pool.priv,
    );
    this.pool.publish(ev);
  }

  close() {
    clearInterval(this.sweep);
    for (const s of this.sessions.values()) s.close(1001);
  }
}

/** 用戶端（測試、電腦連朋友的電腦）：經由 Nostr 連到某台電腦。介面與 ws 相同。 */
export class NostrClient extends EventEmitter {
  constructor(pool, targetPub, secret, { tags = [], keepalive = false } = {}) {
    super();
    this.extraTags = tags;
    if (keepalive) this.pinger = setInterval(() => this.send(JSON.stringify({ type: 'ping' })), 25_000);
    this.OPEN = 1;
    this.readyState = 1;
    this.pool = pool;
    this.target = targetPub;
    this.keys = deriveKeys(secret);
    this.sid = Math.random().toString(36).slice(2) + Date.now().toString(36);
    this.outSeq = 0;
    this.sock = new NostrSocket(this, targetPub, this.sid, this.keys);
    this.sock.kid = this.keys.kid;
    this.sock.on('message', (d) => this.emit('message', d));
    this.listener = (ev) => {
      if (ev.pubkey !== this.target || tag(ev, 's') !== this.sid) return;
      if (tag(ev, 'k') === '-') {
        let e = {};
        try {
          e = JSON.parse(ev.content);
        } catch {}
        this.close(e.err || 4001);
        return;
      }
      const text = open(this.keys, ev.content);
      if (!text) return;
      const env = JSON.parse(text);
      if (env.to !== this.pool.pub || env.from !== this.target) return;
      this.sock._deliver(env.n, env.m);
    };
    pool.on('event', this.listener);
  }

  send(str) {
    if (this.readyState !== 1) return;
    const env = { s: this.sid, n: this.outSeq++, to: this.target, from: this.pool.pub, t: Date.now(), m: JSON.parse(str) };
    const ev = signEvent(
      {
        kind: KIND,
        tags: [['p', this.target], ['k', this.keys.kid], ['s', this.sid], ...this.extraTags],
        content: seal(this.keys, JSON.stringify(env)),
      },
      this.pool.priv,
    );
    this.pool.publish(ev);
  }

  close(code = 1000) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    clearInterval(this.pinger);
    this.pool.off('event', this.listener);
    this.emit('close', code);
  }
}
