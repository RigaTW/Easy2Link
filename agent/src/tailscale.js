// Tailscale：兩台電腦都裝好、登入同一個 Tailscale 帳號時，不在同一個區網也能直接連線。
// Easy2Link 不安裝、不登入 Tailscale，只讀它的狀態：把 Tailscale 上的其他電腦當成「區網」一樣廣播、連線。
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const CANDIDATES =
  process.platform === 'win32'
    ? [path.join(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe')]
    : ['/usr/bin/tailscale', '/usr/local/bin/tailscale', '/usr/sbin/tailscale'];

// 100.64.0.0/10：Tailscale 給每台電腦的位址
export const TAILSCALE_RANGE = '100.64.0.0/10';
export function isTailscaleAddress(ip) {
  const m = /^100\.(\d+)\./.exec(String(ip));
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127;
}

let cache = { at: 0, value: null };
let pending = null;

/** { installed, running, self: [IPv4], peers: [{ name, ip, online }] }；30 秒內重複呼叫用快取。 */
export function tailscaleStatus() {
  if (Date.now() - cache.at < 30000 && cache.value) return Promise.resolve(cache.value);
  if (pending) return pending;
  const exe = CANDIDATES.find((p) => existsSync(p));
  if (!exe) {
    cache = { at: Date.now(), value: { installed: false, running: false, self: [], peers: [] } };
    return Promise.resolve(cache.value);
  }
  pending = new Promise((resolve) => {
    execFile(exe, ['status', '--json'], { windowsHide: true, timeout: 8000, maxBuffer: 4 << 20 }, (e, out) => {
      let value = { installed: true, running: false, self: [], peers: [] };
      try {
        const j = JSON.parse(out);
        const v4 = (list) => (list || []).filter((ip) => isTailscaleAddress(ip));
        value = {
          installed: true,
          running: j.BackendState === 'Running',
          self: v4(j.Self?.TailscaleIPs),
          peers: Object.values(j.Peer || {})
            .map((p) => ({ name: p.HostName || '', ip: v4(p.TailscaleIPs)[0], online: !!p.Online }))
            .filter((p) => p.ip),
        };
      } catch {}
      cache = { at: Date.now(), value };
      pending = null;
      resolve(value);
    });
  });
  return pending;
}
