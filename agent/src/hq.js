// 區網高畫質：電腦對電腦，用開源的 Sunshine（被看的電腦）＋ Moonlight（看的電腦）串流。
// 兩個都是 GPL-3.0，第一次用的時候才從官方 GitHub 下載固定版本（比對 SHA-256），不放進安裝檔。
// 配對用群組的加密連線交換隨機 PIN，使用者不用輸入；Sunshine 的網頁管理只開放本機。
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { listMonitors } from './desktop.js';

const HQ_DIR = path.join(DATA_DIR, 'hq');

const TOOLS = {
  sunshine: {
    name: 'Sunshine',
    url: 'https://github.com/LizardByte/Sunshine/releases/download/v2026.914.233613/Sunshine-Windows-AMD64-lite.zip',
    sha256: '233008e46f4c0e501a586cbfd6c4fd4a4c0d414a0b5fc7f13c070eb92ec3824b',
    dir: 'sunshine-2026.914',
    exe: path.join('Sunshine', 'sunshine.exe'),
  },
  moonlight: {
    name: 'Moonlight',
    url: 'https://github.com/moonlight-stream/moonlight-qt/releases/download/v6.2.0/MoonlightPortable-x64-6.2.0.zip',
    sha256: '6f91d268b41ed5ca8066d9d7578dc403b8db190991ff48f00b1700465f8f7ebf',
    dir: 'moonlight-6.2.0',
    exe: 'Moonlight.exe',
  },
};

export const SUNSHINE_PORT = 47989; // 47984、47989、48010（TCP），47998～48000（UDP）；網頁管理 47990 只開本機

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const downloading = new Map();

/** 下載、驗證、解壓縮（已經有了就直接回傳執行檔路徑）。 */
export function ensureTool(key, onStatus = () => {}) {
  if (process.platform !== 'win32') return Promise.reject(new Error('區網高畫質目前只支援 Windows'));
  const t = TOOLS[key];
  const dir = path.join(HQ_DIR, t.dir);
  const exe = path.join(dir, t.exe);
  if (existsSync(exe)) return Promise.resolve(exe);
  if (downloading.has(key)) return downloading.get(key);
  const job = (async () => {
    mkdirSync(HQ_DIR, { recursive: true });
    onStatus(`第一次使用，正在下載 ${t.name}（約 36 MB）…`);
    const res = await fetch(t.url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`下載 ${t.name} 失敗：HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const hash = createHash('sha256').update(buf).digest('hex');
    if (hash !== t.sha256) throw new Error(`${t.name} 檔案驗證失敗（下載的內容和官方版本不同）`);
    const zip = path.join(HQ_DIR, `${t.dir}.zip`);
    const tmp = `${dir}.tmp`;
    writeFileSync(zip, buf);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    onStatus(`正在解壓縮 ${t.name}…`);
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    await new Promise((resolve, reject) =>
      execFile(tar, ['-xf', zip, '-C', tmp], { windowsHide: true, timeout: 120000 }, (e) => (e ? reject(new Error(`解壓縮 ${t.name} 失敗：${e.message}`)) : resolve())),
    );
    rmSync(zip, { force: true });
    rmSync(dir, { recursive: true, force: true });
    renameSync(tmp, dir);
    if (!existsSync(exe)) throw new Error(`${t.name} 解壓縮後找不到執行檔`);
    return exe;
  })().finally(() => downloading.delete(key));
  downloading.set(key, job);
  return job;
}

// ---------- 被看的電腦：Sunshine ----------

const STATE_DIR = path.join(HQ_DIR, 'sunshine-state');
let sunshine = null; // { proc, ready: Promise }
// 給看的電腦查詢的進度：text 目前在做什麼、ready 可以連了、error 失敗原因、firewall：ok／pending（等系統管理員同意）／denied
const state = { text: '', ready: false, error: null, firewall: null };
export const sunshineState = () => ({ ...state });

function sunshineCreds() {
  const file = path.join(STATE_DIR, 'e2l-login.json');
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    const c = { user: 'easy2link', pass: randomBytes(18).toString('base64url'), fresh: true };
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(file, JSON.stringify({ user: c.user, pass: c.pass }));
    return c;
  }
}

function writeSunshineConfig(name) {
  mkdirSync(STATE_DIR, { recursive: true });
  const p = (f) => path.join(STATE_DIR, f).replace(/\\/g, '/');
  const conf = [
    `sunshine_name = ${String(name || 'Easy2Link').replace(/[\r\n]/g, ' ').slice(0, 60)}`,
    `port = ${SUNSHINE_PORT}`,
    `file_apps = ${p('apps.json')}`,
    `credentials_file = ${p('credentials.json')}`,
    `file_state = ${p('state.json')}`,
    `log_path = ${p('sunshine.log')}`,
    'origin_web_ui_allowed = pc', // 網頁管理只開放本機
    'upnp = disabled', // 不要在路由器上開對外的連接埠：只在區網用
    'nvenc_opengl_vulkan_on_dxgi = disabled', // 不要修改 NVIDIA 驅動程式的全域設定（會影響模擬器等 OpenGL 程式）
  ].join('\n');
  writeFileSync(path.join(STATE_DIR, 'sunshine.conf'), conf + '\n');
  writeFileSync(p('apps.json'), JSON.stringify({ env: {}, apps: [{ name: 'Desktop', 'image-path': 'desktop.png' }] }));
  return path.join(STATE_DIR, 'sunshine.conf');
}

function api(method, route, body, creds, csrf) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request(
      {
        host: '127.0.0.1',
        port: SUNSHINE_PORT + 1,
        path: route,
        method,
        rejectUnauthorized: false, // Sunshine 自己簽的憑證；只連本機
        timeout: 5000,
        auth: `${creds.user}:${creds.pass}`,
        headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
      },
      (res) => {
        let text = '';
        res.on('data', (d) => (text += d));
        res.on('end', () => {
          let j = null;
          try {
            j = JSON.parse(text);
          } catch {}
          if (res.statusCode >= 400) reject(new Error(j?.error || `Sunshine HTTP ${res.statusCode}`));
          else resolve(j);
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Sunshine 沒有回應')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** 啟動 Sunshine（已經在跑就沿用），等它可以接受連線。 */
let sunshineExe = null;
export function startSunshine(name, onStatus = () => {}) {
  if (sunshine && sunshine.proc.exitCode === null) {
    // 上次沒人按「是」：再問一次
    if (state.firewall === 'denied' && sunshineExe) allowFirewall(sunshineExe, TOOLS.sunshine.dir);
    return sunshine.ready;
  }
  const report = onStatus;
  onStatus = (t) => {
    state.text = t;
    report(t);
  };
  Object.assign(state, { text: '準備中…', ready: false, error: null });
  const ready = (async () => {
    const exe = await ensureTool('sunshine', onStatus);
    sunshineExe = exe;
    const cwd = path.dirname(exe);
    const conf = writeSunshineConfig(name);
    const creds = sunshineCreds();
    if (creds.fresh || !existsSync(path.join(STATE_DIR, 'credentials.json'))) {
      await new Promise((resolve) =>
        execFile(exe, [conf, '--creds', creds.user, creds.pass], { cwd, windowsHide: true, timeout: 30000 }, () => resolve()),
      );
    }
    // 上次 Easy2Link 被強制結束時留下來的 Sunshine：還在跑就直接用
    try {
      await api('GET', '/api/clients/list', null, creds);
      allowFirewall(exe, TOOLS.sunshine.dir);
      return { port: SUNSHINE_PORT };
    } catch {}
    // 防火牆在背景處理：要等這台有人按「是」，不能擋住啟動
    allowFirewall(exe, TOOLS.sunshine.dir);
    onStatus('正在啟動 Sunshine（第一次會偵測顯示卡，約 10 秒）…');
    const proc = spawn(exe, [conf], { cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
    sunshine.proc = proc;
    proc.on('exit', (code) => {
      console.log(`Sunshine 結束（${code}）`);
      if (sunshine?.proc === proc) sunshine = null;
    });
    for (let i = 0; i < 60; i++) {
      if (proc.exitCode !== null) throw new Error('Sunshine 啟動失敗（詳細內容在 hq\\sunshine-state\\sunshine.log）');
      try {
        await api('GET', '/api/clients/list', null, creds);
        console.log('Sunshine 已啟動，可以接受區網高畫質連線');
        return { port: SUNSHINE_PORT };
      } catch {}
      await sleep(1000);
    }
    proc.kill();
    throw new Error('Sunshine 啟動逾時');
  })();
  sunshine = { proc: { exitCode: null }, ready };
  ready.then(
    () => Object.assign(state, { ready: true, text: 'Sunshine 已啟動' }),
    (e) => {
      Object.assign(state, { ready: false, error: e.message });
      console.warn('區網高畫質：', e.message);
      sunshine = null;
    },
  );
  return ready;
}

const ps = (cmd, timeout = 15000) =>
  new Promise((resolve, reject) =>
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout, encoding: 'utf8' }, (e, out) =>
      e ? reject(e) : resolve(out.trim()),
    ),
  );
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * 讓區網裡的電腦連得到 Sunshine：只開放給同一個區網（LocalSubnet），需要系統管理員同意一次。
 * 沒人同意也繼續（Windows 可能會自己跳出防火牆詢問）。
 */
let firewallJob = null;
function allowFirewall(exe, tag) {
  if (process.env.E2L_HQ_NO_FIREWALL) return (state.firewall = 'ok'); // 測試用
  if (firewallJob) return firewallJob;
  const name = `Easy2Link HQ ${tag}`;
  const has = async () => (await ps(`if (Get-NetFirewallRule -DisplayName ${psq(name)} -ErrorAction SilentlyContinue) { 'yes' }`)) === 'yes';
  firewallJob = (async () => {
    try {
      if (await has()) return (state.firewall = 'ok');
      state.firewall = 'pending';
      console.log('區網高畫質：請在這台電腦上按「是」，開放防火牆給區網');
      const inner = `New-NetFirewallRule -DisplayName ${psq(name)} -Direction Inbound -Program ${psq(exe)} -RemoteAddress LocalSubnet -Action Allow -Profile Any | Out-Null`;
      await ps(`Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-Command',${psq(inner)}`, 300000).catch(() => {});
      state.firewall = (await has()) ? 'ok' : 'denied';
    } catch (e) {
      state.firewall = 'denied';
      console.warn('區網高畫質：防火牆沒有開放', e.message);
    } finally {
      firewallJob = null;
    }
  })();
  return firewallJob;
}

/** 這台看的電腦是不是已經配對過（用名稱比對 Sunshine 的已配對清單）。 */
export async function isPaired(client) {
  const r = await api('GET', '/api/clients/list', null, sunshineCreds());
  return (r?.named_certs || []).some((c) => c.name === client);
}

/** 收到看的電腦傳來的 PIN：等 Moonlight 送出配對要求，再把 PIN 交給 Sunshine。 */
export async function acceptPin(pin, client) {
  if (!/^\d{4}$/.test(String(pin))) throw new Error('PIN 格式錯誤');
  const creds = sunshineCreds();
  for (let i = 0; i < 30; i++) {
    const r = await api('GET', '/api/pin', null, creds);
    const p = (r?.pairings || []).at(-1);
    if (p?.id) {
      const { csrf_token: csrf } = await api('GET', '/api/csrf-token', null, creds);
      const ok = await api('POST', '/api/pin', { pin: String(pin), name: String(client).slice(0, 60), pairing_id: p.id }, creds, csrf);
      if (!ok?.status) throw new Error('Sunshine 拒絕配對');
      return true;
    }
    await sleep(500);
  }
  throw new Error('等不到配對要求（看的電腦連不到這台的 Sunshine，可能被防火牆擋住）');
}

export function stopSunshine() {
  try {
    sunshine?.proc?.kill?.();
  } catch {}
  sunshine = null;
}

// ---------- 看的電腦：Moonlight ----------

export const newPin = () => String(randomInt(1000, 10000));

/** 連得到對方的 Sunshine 嗎（TCP 47989）。 */
export function reachable(address, timeout = 2000) {
  return new Promise((resolve) => {
    const s = net.connect({ host: address, port: SUNSHINE_PORT, timeout });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

/** 用 PIN 配對；Moonlight 配對成功後會自己結束。 */
export async function moonlightPair(address, pin, onStatus = () => {}) {
  const exe = await ensureTool('moonlight', onStatus);
  const proc = spawn(exe, ['pair', address, '--pin', pin], { cwd: path.dirname(exe), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  const keep = (d) => (log = (log + d.toString()).slice(-4000));
  proc.stdout.on('data', keep);
  proc.stderr.on('data', keep);
  const done = new Promise((resolve) => proc.on('exit', (code) => resolve(code)));
  return { proc, done, log: () => log };
}

function bestResolution() {
  return listMonitors()
    .then((list) => {
      const arr = typeof list === 'string' ? JSON.parse(list) : list;
      const m = (arr || []).find((x) => x.primary) || (arr || [])[0];
      return m?.width && m?.height ? { w: m.width, h: m.height } : null;
    })
    .catch(() => null);
}

/** 開始串流（全螢幕，無邊框）：解析度跟這台的主螢幕一樣，位元率照 Moonlight 的建議值。 */
export async function moonlightStream(address, onStatus = () => {}) {
  const exe = await ensureTool('moonlight', onStatus);
  const r = (await bestResolution()) || { w: 1920, h: 1080 };
  const px = r.w * r.h;
  const kbps = px >= 3840 * 2160 ? 80000 : px >= 2560 * 1440 ? 40000 : 20000;
  const args = ['stream', address, 'Desktop', '--resolution', `${r.w}x${r.h}`, '--fps', '60', '--bitrate', String(kbps), '--display-mode', 'borderless'];
  const proc = spawn(exe, args, { cwd: path.dirname(exe), stdio: 'ignore', detached: true });
  proc.unref();
  return { resolution: `${r.w}x${r.h}`, mbps: kbps / 1000 };
}
