// 電腦螢幕：由 e2l-screen.exe（windows/screen/Screen.cs）擷取主螢幕並用顯示卡編碼成 H.264。
// 對外介面和 ScrcpySession 一樣（frame、size、close 事件，requestKeyframe、close），
// 觀看端的 WebRTC 傳送程式不用分兩套。操作改成滑鼠和鍵盤。
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SCREEN_EXE = process.env.E2L_SCREEN || path.resolve(HERE, '..', 'vendor', 'e2l-screen.exe');
export const DESKTOP_ID = 'desktop';

/** 這台電腦能不能分享螢幕（只有 Windows，且有擷取程式）。 */
export const desktopAvailable = () => process.platform === 'win32' && existsSync(SCREEN_EXE);

/** 卡片上顯示的「電腦螢幕」項目，格式和模擬器一樣。 */
export const desktopDevice = () => ({
  id: DESKTOP_ID,
  name: '電腦螢幕',
  kind: 'desktop',
  product: 'desktop',
  running: true,
  online: true,
});

// 畫質：長邊上限、位元率。電腦畫面字很多，位元率比模擬器高一些。
// 擷取和編碼都在顯示卡上，60fps 沒問題；原始解析度（例如 4K）縮放顏色轉換吃 CPU，限制 30fps。
export const DESKTOP_QUALITIES = {
  original: { maxSize: 0, bitRate: 12_000_000, max60: false },
  1080: { maxSize: 1920, bitRate: 8_000_000, max60: true },
  900: { maxSize: 1600, bitRate: 6_000_000, max60: true },
  720: { maxSize: 1280, bitRate: 4_000_000, max60: true },
  540: { maxSize: 960, bitRate: 2_500_000, max60: true },
};

export function normalizeDesktopQuality(q = {}) {
  const quality = DESKTOP_QUALITIES[q.quality] ? String(q.quality) : '1080';
  const fps = Number(q.fps) === 60 && DESKTOP_QUALITIES[quality].max60 ? 60 : 30;
  return { quality, fps };
}

const num = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)).toFixed(5) : null);

export class DesktopSession extends EventEmitter {
  constructor(q) {
    super();
    this.q = normalizeDesktopQuality(q);
    this.width = 0;
    this.height = 0;
    this.deviceName = '電腦螢幕';
    this.closed = false;
    this.lastReset = 0;
    this.buttons = new Set(); // 按住中的滑鼠鍵（關閉時放開，避免卡住）
    this.keys = new Set(); // 按住中的鍵盤按鍵
  }

  start() {
    const preset = DESKTOP_QUALITIES[this.q.quality];
    const bitRate = Math.round(preset.bitRate * (this.q.fps === 60 ? 1.5 : 1));
    const proc = (this.proc = spawn(SCREEN_EXE, ['stream', String(preset.maxSize), String(this.q.fps), String(bitRate)], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }));
    proc.stdin.on('error', () => {});
    let errText = '';
    proc.stderr.on('data', (d) => {
      const t = d.toString('utf8').trim();
      if (!t) return;
      errText = t;
      this.emit('log', t);
    });

    let buf = Buffer.alloc(0);
    proc.stdout.on('data', (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (buf.length >= 12) {
        if (buf[0] & 0x80) {
          this.width = buf.readUInt32BE(4);
          this.height = buf.readUInt32BE(8);
          buf = buf.subarray(12);
          this.emit('size', this.width, this.height);
          continue;
        }
        const size = buf.readUInt32BE(8);
        if (buf.length < 12 + size) break;
        const pf = buf.readBigUInt64BE(0);
        const key = (pf & (1n << 61n)) !== 0n;
        const pts = Number(pf & ((1n << 61n) - 1n));
        const data = Buffer.from(buf.subarray(12, 12 + size));
        buf = buf.subarray(12 + size);
        this.emit('frame', { data, pts, key });
      }
    });

    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        reject(new Error('電腦螢幕擷取沒有回應'));
        this.close('timeout');
      }, 10000);
      this.once('size', () => {
        clearTimeout(t);
        resolve(this);
      });
      proc.on('error', (e) => {
        clearTimeout(t);
        reject(new Error(`無法啟動螢幕擷取：${e.message}`));
        this.close(e.message);
      });
      proc.on('exit', (code) => {
        clearTimeout(t);
        const reason = errText || `螢幕擷取結束（${code}）`;
        if (!this.width) reject(new Error(friendly(reason)));
        if (proc === this.proc) this.close(reason);
      });
    });
  }

  _cmd(line) {
    if (this.closed || !this.proc) return;
    try {
      this.proc.stdin.write(line + '\n');
    } catch {}
  }

  requestKeyframe() {
    const now = Date.now();
    if (now - this.lastReset < 500) return;
    this.lastReset = now;
    this._cmd('k');
  }

  /** a：'m' 移動、'd' 按下、'u' 放開；b：0 左、1 右、2 中。 */
  mouse(a, b, x, y) {
    const nx = num(x), ny = num(y);
    if (nx === null || ny === null) return;
    if (a === 'm') return this._cmd(`m ${nx} ${ny}`);
    const btn = [0, 1, 2].includes(b) ? b : 0;
    if (a === 'd') this.buttons.add(btn);
    else if (a === 'u') this.buttons.delete(btn);
    else return;
    this._cmd(`${a} ${btn} ${nx} ${ny}`);
  }

  /** 滾輪：dy＞0 往上；dx＞0 往右（單位：一格＝120）。 */
  wheel(dy, dx, x, y) {
    const nx = num(x), ny = num(y);
    if (nx === null || ny === null) return;
    const clamp = (v) => Math.max(-1200, Math.min(1200, Math.round(Number(v) || 0)));
    if (clamp(dy)) this._cmd(`w ${clamp(dy)} ${nx} ${ny}`);
    if (clamp(dx)) this._cmd(`h ${clamp(dx)} ${nx} ${ny}`);
  }

  /** 鍵盤：a 0 按下、1 放開；vk 是 Windows 虛擬鍵碼。 */
  vkey(a, vk) {
    if (!Number.isInteger(vk) || vk <= 0 || vk > 254) return;
    if (a === 0) this.keys.add(vk);
    else this.keys.delete(vk);
    this._cmd(`${a === 0 ? 'kd' : 'ku'} ${vk}`);
  }

  /** 直接輸入文字（手機鍵盤、中文輸入法）。 */
  text(s) {
    const t = String(s || '').replace(/[\r\n]+/g, ' ').slice(0, 500);
    if (t) this._cmd(`t ${t}`);
  }

  /** 手機觸控：一根手指當成滑鼠左鍵。 */
  touch(action, id, x, y) {
    if (id !== 0 && !(this.touchId === id)) {
      if (action !== 0 || this.touchId !== undefined) return; // 只認第一根手指
    }
    if (action === 0) {
      this.touchId = id;
      this.mouse('m', 0, x, y);
      this.mouse('d', 0, x, y);
    } else if (action === 2) this.mouse('m', 0, x, y);
    else {
      this.mouse('u', 0, x, y);
      this.touchId = undefined;
    }
  }

  key() {} // 模擬器的返回／主畫面鍵，電腦螢幕沒有
  keycode() {}

  /** 觀看的人離開時，放開還按著的鍵，避免電腦上一直按著。 */
  releaseAll() {
    for (const b of this.buttons) this._cmd(`u ${b} 0.5 0.5`);
    for (const k of this.keys) this._cmd(`ku ${k}`);
    this.buttons.clear();
    this.keys.clear();
  }

  close(reason = 'closed') {
    if (this.closed) return;
    this.releaseAll();
    this.closed = true;
    const p = this.proc;
    this.proc = null;
    try {
      p?.stdin.end();
    } catch {}
    setTimeout(() => {
      try {
        p?.kill();
      } catch {}
    }, 1500);
    this.emit('close', reason);
  }
}

function friendly(reason) {
  if (/DuplicateOutput.*0x887A0004|0x887A0022/i.test(reason)) return '這台電腦不支援螢幕擷取';
  if (/E_ACCESSDENIED|0x80070005/i.test(reason)) return '電腦在鎖定畫面或 UAC 畫面，暫時無法擷取';
  if (/找不到主螢幕/.test(reason)) return '找不到螢幕（電腦可能沒有接螢幕或在遠端桌面中）';
  return reason;
}

// ---------- 縮圖 ----------
const THUMB_TTL = 15_000;
let thumbCache = null; // { at, data, pending }

export function desktopThumb(width = 320) {
  const now = Date.now();
  if (thumbCache?.data && now - thumbCache.at < THUMB_TTL) return Promise.resolve(thumbCache.data);
  if (thumbCache?.pending) return thumbCache.pending;
  const pending = new Promise((resolve, reject) => {
    execFile(SCREEN_EXE, ['thumb', String(width)], { timeout: 10000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      if (err || !out) return reject(err || new Error('截圖失敗'));
      resolve(out.trim());
    });
  });
  thumbCache = { at: 0, data: thumbCache?.data, pending };
  pending.then(
    (data) => (thumbCache = { at: Date.now(), data }),
    () => (thumbCache = null),
  );
  return pending;
}
