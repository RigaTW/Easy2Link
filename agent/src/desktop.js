// 電腦螢幕：由 e2l-screen.exe（windows/screen/Screen.cs）擷取主螢幕並用顯示卡編碼成 H.264。
// 對外介面和 ScrcpySession 一樣（frame、size、close 事件，requestKeyframe、close），
// 觀看端的 WebRTC 傳送程式不用分兩套。操作改成滑鼠和鍵盤。
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
let OpusScript = null; // 電腦聲音的 Opus 編碼器（libopus 的 JavaScript 版）；載入失敗就只傳畫面
try {
  OpusScript = require('opusscript');
} catch {}
export const SCREEN_EXE = process.env.E2L_SCREEN || path.resolve(HERE, '..', 'vendor', 'e2l-screen.exe');
export const DESKTOP_ID = 'desktop';
/** 單一視窗的裝置代碼：win:<視窗代碼> */
export const WINDOW_PREFIX = 'win:';
export const isWindowId = (id) => typeof id === 'string' && /^win:\d{1,20}$/.test(id);
/** 電腦螢幕或單一視窗（用滑鼠鍵盤操作的畫面）。 */
export const isDesktopLike = (id) => id === DESKTOP_ID || isWindowId(id);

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
  original: { maxSize: 0, bitRate: 16_000_000, max60: false },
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
  constructor(q, id = DESKTOP_ID) {
    super();
    this.q = normalizeDesktopQuality(q);
    this.hwnd = isWindowId(id) ? id.slice(WINDOW_PREFIX.length) : '';
    this.width = 0;
    this.height = 0;
    this.deviceName = this.hwnd ? '視窗' : '電腦螢幕';
    this.blocked = null; // 前景是系統管理員權限的視窗（一般模式無法操作）
    this.audio = !!OpusScript; // 一起傳這台電腦的聲音
    this.audioTs = 0;
    this.closed = false;
    this.lastReset = 0;
    this.buttons = new Set(); // 按住中的滑鼠鍵（關閉時放開，避免卡住）
    this.keys = new Set(); // 按住中的鍵盤按鍵
  }

  args() {
    const preset = DESKTOP_QUALITIES[this.q.quality];
    const bitRate = Math.round(preset.bitRate * (this.q.fps === 60 ? 1.5 : 1));
    const a = ['stream', String(preset.maxSize), String(this.q.fps), String(bitRate), 'hw'];
    if (this.hwnd) a.push(this.hwnd);
    if (this.audio) a.push('audio');
    return a;
  }

  async start() {
    let proc = null;
    if (await elevatedReady()) {
      proc = await openElevated(this.args()).catch((e) => {
        this.emit('log', `系統管理員模式沒有啟動，改用一般模式：${e.message}`);
        return null;
      });
    }
    this.elevated = !!proc;
    if (!proc) proc = spawn(SCREEN_EXE, this.args(), { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    return this._run(proc);
  }

  _run(proc) {
    proc.stdin.on('error', () => {});
    let errText = '';
    proc.stderr?.on('data', (d) => {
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
        if (buf[0] === 0x10) {
          // 聲音：20ms 的 48kHz 立體聲 PCM → Opus
          this._audio(buf.subarray(12, 12 + size));
          buf = buf.subarray(12 + size);
          continue;
        }
        if (buf[0] & 0x40) {
          // 文字通知：error／log／blocked
          const t = buf.subarray(12, 12 + size).toString('utf8');
          buf = buf.subarray(12 + size);
          if (t.startsWith('error ')) {
            errText = t.slice(6);
            this.emit('log', errText);
          } else if (t.startsWith('log ')) this.emit('log', t.slice(4));
          else if (t.startsWith('blocked ')) {
            const on = t[8] === '1';
            this.blocked = on ? t.slice(10) || '系統管理員權限的程式' : null;
            this.emit('blocked', this.blocked);
          }
          continue;
        }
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

  _audio(pcm) {
    if (!this.audio) return;
    try {
      if (!this.opus) {
        this.opus = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
        this.opus.setBitrate(128000);
        this.audioStart = performance.now();
      }
      // RTP 時間戳記：照取樣數往前走；沒有聲音一段時間（Windows 不送封包）後，跳到現在的時間
      const now = Math.round((performance.now() - this.audioStart) * 48);
      if (now - this.audioTs > 48 * 200) this.audioTs = now;
      const data = Buffer.from(this.opus.encode(pcm, 960));
      this.emit('opus', { data, ts: this.audioTs >>> 0 });
      this.audioTs += 960;
    } catch (e) {
      this.audio = false;
      this.emit('log', `聲音編碼失敗，只傳畫面：${e.message}`);
    }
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
    try {
      this.opus?.delete();
    } catch {}
    this.opus = null;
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

// ---------- 個別視窗 ----------
/** 可以觀看的視窗清單：[{ id: 'win:123', title, exe, width, height, minimized, elevated }] */
export function listWindows() {
  return new Promise((resolve, reject) => {
    if (!desktopAvailable()) return reject(new Error('這台電腦不能分享螢幕'));
    execFile(SCREEN_EXE, ['windows'], { timeout: 10000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (err, out) => {
      if (err) return reject(err);
      try {
        resolve(JSON.parse(out).map((w) => ({ ...w, id: WINDOW_PREFIX + w.id })));
      } catch (e) {
        reject(e);
      }
    });
  });
}

// ---------- 系統管理員模式 ----------
// 雷電模擬器等程式以系統管理員權限執行，Windows 不讓一般權限的程式操作它們（UIPI）。
// 開啟後建立一個「最高權限」的排程工作（需要系統管理員同意一次），之後每次觀看都經由它啟動擷取程式：
// 擷取程式到 screen-req 資料夾領請求，連回這裡的本機連接埠，用同一條連線傳畫面和操作指令。
export const ELEVATED_TASK = 'Easy2Link\\Screen';
const REQ_DIR = path.join(process.env.APPDATA || os.homedir(), 'Easy2Link', 'screen-req');
let taskCache = { at: 0, ok: false };

const run = (file, args, opts = {}) =>
  new Promise((resolve) => execFile(file, args, { windowsHide: true, timeout: 120000, ...opts }, (err, out, errOut) => resolve({ ok: !err, out: String(out || ''), err: String(errOut || err?.message || '') })));

/** 排程工作在不在（快取 1 分鐘）。 */
export async function elevatedReady(fresh = false) {
  if (process.platform !== 'win32') return false;
  if (!fresh && Date.now() - taskCache.at < 60_000) return taskCache.ok;
  const r = await run('schtasks.exe', ['/query', '/tn', ELEVATED_TASK]);
  taskCache = { at: Date.now(), ok: r.ok };
  return r.ok;
}

const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** 開啟或關閉系統管理員模式。Windows 會跳出系統管理員權限的確認視窗（要在這台電腦前按「是」）。 */
export async function setElevated(on) {
  if (!desktopAvailable()) throw new Error('這台電腦不能分享螢幕');
  const tmp = path.join(os.tmpdir(), `e2l-task-${randomBytes(4).toString('hex')}.xml`);
  let args;
  if (on) {
    const who = await run('whoami.exe', ['/user', '/fo', 'csv', '/nh']);
    const sid = (who.out.match(/"(S-1-[\d-]+)"/) || [])[1];
    if (!sid) throw new Error('讀不到目前使用者');
    const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Easy2Link：遠端操作系統管理員權限的視窗（例如雷電模擬器）時使用的螢幕擷取程式</Description></RegistrationInfo>
  <Principals><Principal id="Author"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>HighestAvailable</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>4</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xmlEsc(SCREEN_EXE)}</Command><Arguments>serve</Arguments></Exec></Actions>
</Task>`;
    writeFileSync(tmp, '\ufeff' + xml, 'utf16le');
    args = `'/create','/tn','${ELEVATED_TASK}','/xml','${tmp}','/f'`;
  } else {
    args = `'/delete','/tn','${ELEVATED_TASK}','/f'`;
  }
  // 用 PowerShell 的 -Verb RunAs 讓 Windows 詢問系統管理員權限
  const r = await run('powershell.exe', [
    '-NoProfile',
    '-Command',
    `try { $p = Start-Process schtasks.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList ${args}; exit $p.ExitCode } catch { exit 1223 }`,
  ]);
  try {
    unlinkSync(tmp);
  } catch {}
  const now = await elevatedReady(true);
  if (now !== on) throw new Error(r.ok ? '沒有完成' : '沒有取得系統管理員權限（可能按了「否」）');
  return now;
}

/** 經由排程工作啟動擷取程式；回傳和 child_process 一樣的介面（stdin、stdout、exit、kill）。 */
function openElevated(args) {
  return new Promise((resolve, reject) => {
    mkdirSync(REQ_DIR, { recursive: true });
    // 清掉沒人領的舊請求
    for (const f of readdirSync(REQ_DIR)) {
      const t = Number(f.split('-')[0]);
      if (!(t > Date.now() - 60_000)) {
        try {
          unlinkSync(path.join(REQ_DIR, f));
        } catch {}
      }
    }
    const token = randomBytes(16).toString('hex');
    const reqFile = path.join(REQ_DIR, `${Date.now()}-${token.slice(0, 8)}.req`);
    let done = false;
    const server = net.createServer({ noDelay: true });
    const fail = (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      server.close();
      try {
        unlinkSync(reqFile);
      } catch {}
      reject(e);
    };
    const timer = setTimeout(() => fail(new Error('排程工作沒有回應')), 8000);
    server.on('connection', (sock) => {
      let head = Buffer.alloc(0);
      const onData = (d) => {
        head = Buffer.concat([head, d]);
        const nl = head.indexOf(10);
        if (nl < 0) {
          if (head.length > 100) sock.destroy();
          return;
        }
        sock.off('data', onData);
        if (head.subarray(0, nl).toString() !== token || done) return sock.destroy();
        done = true;
        clearTimeout(timer);
        server.close();
        sock.pause();
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stdin = { write: (s) => sock.write(s), end: () => sock.end(), on: () => {} };
        proc.kill = () => sock.destroy();
        sock.on('data', (x) => proc.stdout.emit('data', x));
        sock.on('error', () => {});
        sock.on('close', () => proc.emit('exit', 0));
        resolve(proc);
        const rest = head.subarray(nl + 1);
        setImmediate(() => {
          if (rest.length) proc.stdout.emit('data', rest);
          sock.resume();
        });
      };
      sock.on('data', onData);
      sock.on('error', () => {});
    });
    server.on('error', fail);
    server.listen(0, '127.0.0.1', async () => {
      writeFileSync(reqFile, `${server.address().port} ${token} ${args.join(' ')}`);
      const r = await run('schtasks.exe', ['/run', '/tn', ELEVATED_TASK]);
      if (!r.ok) {
        taskCache = { at: 0, ok: false };
        fail(new Error(r.err.trim() || '無法啟動排程工作'));
      }
    });
  });
}
