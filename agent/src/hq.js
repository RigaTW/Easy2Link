// 區網高畫質：電腦對電腦，用開源的 Sunshine（被看的電腦）＋ Moonlight（看的電腦）串流。
// 兩個都是 GPL-3.0，第一次用的時候才從官方 GitHub 下載固定版本（比對 SHA-256），不放進安裝檔。
// 配對用群組的加密連線交換隨機 PIN，使用者不用輸入；Sunshine 的網頁管理只開放本機。
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from './config.js';
import { listMonitors, SCREEN_EXE } from './desktop.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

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

function sunshineConfig(name, dir) {
  const p = (f) => path.join(dir, f).replace(/\\/g, '/');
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
  ].join('\n') + '\n';
  const apps = JSON.stringify({ env: {}, apps: [{ name: 'Desktop', 'image-path': 'desktop.png' }] });
  return { conf, apps };
}

function writeSunshineConfig(name) {
  mkdirSync(STATE_DIR, { recursive: true });
  const { conf, apps } = sunshineConfig(name, STATE_DIR);
  writeFileSync(path.join(STATE_DIR, 'sunshine.conf'), conf);
  writeFileSync(path.join(STATE_DIR, 'apps.json'), apps);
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
        timeout: 15000, // 第一次配對時 Sunshine 可能忙著產生憑證，回得比較慢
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
let elevDeclined = false; // 這次執行期間有人按了「否」：不再一直問，改用一般權限
export function startSunshine(name, onStatus = () => {}) {
  if (sunshine) {
    if (!state.ready) {
      // 上次沒人按「是」：再問一次
      if (state.firewall === 'denied' && sunshineExe && sunshine.mode === 'user') allowFirewall(sunshineExe, TOOLS.sunshine.dir);
      return sunshine.ready;
    }
    // 已經啟動過：確認還活著（系統管理員權限的 Sunshine 看不到結束事件）
    const cur = sunshine;
    return api('GET', '/api/clients/list', null, sunshineCreds()).then(
      () => cur.ready,
      () => {
        if (sunshine === cur) sunshine = null;
        return startSunshine(name, onStatus);
      },
    );
  }
  const report = onStatus;
  onStatus = (t) => {
    state.text = t;
    report(t);
  };
  Object.assign(state, { text: '準備中…', ready: false, error: null });
  const me = { mode: null, proc: null, ready: null };
  me.ready = (async () => {
    const exe = await ensureTool('sunshine', onStatus);
    sunshineExe = exe;
    const conf = writeSunshineConfig(name);
    const creds = sunshineCreds();
    if (creds.fresh || !existsSync(path.join(STATE_DIR, 'credentials.json'))) {
      await new Promise((resolve) =>
        execFile(exe, [conf, '--creds', creds.user, creds.pass], { cwd: path.dirname(exe), windowsHide: true, timeout: 30000 }, () => resolve()),
      );
    }
    // 系統管理員權限：遊戲啟動器、雷電模擬器這類視窗在最前面時才點得動（Windows 不讓一般權限的程式操作它們）
    let elevated = await hqElevatedReady(exe);
    if (!elevated && !elevDeclined && !process.env.E2L_HQ_NO_ELEVATE) {
      state.firewall = 'pending';
      onStatus('請在這台電腦上按「是」（讓區網高畫質能操作系統管理員權限的視窗，並開放防火牆給區網；只要一次）…');
      elevated = await setupElevated(exe, name, creds).catch((e) => {
        console.warn('區網高畫質：系統管理員權限設定失敗', e.message);
        return false;
      });
      if (!elevated) elevDeclined = true;
    }
    const userRunning = await sunshinePids(exe);
    if (elevated) {
      me.mode = 'task';
      state.firewall = 'ok';
      // 換掉之前用一般權限執行的 Sunshine
      if (userRunning.length) {
        await ps(`Stop-Process -Id ${userRunning.join(',')} -Force -ErrorAction SilentlyContinue`).catch(() => {});
        await sleep(1000);
      }
      try {
        await api('GET', '/api/clients/list', null, creds);
        return { port: SUNSHINE_PORT }; // 系統管理員權限的 Sunshine 已經在跑
      } catch {}
      onStatus('正在啟動 Sunshine（系統管理員權限）…');
      await runFile('schtasks.exe', ['/run', '/tn', HQ_TASK]);
      for (let i = 0; i < 60; i++) {
        try {
          await api('GET', '/api/clients/list', null, creds);
          console.log('Sunshine 已啟動（系統管理員權限），可以接受區網高畫質連線');
          return { port: SUNSHINE_PORT };
        } catch {}
        await sleep(1000);
      }
      await runFile('schtasks.exe', ['/end', '/tn', HQ_TASK]);
      throw new Error(`Sunshine 啟動逾時（詳細內容在 ${path.join(PROT_STATE, 'sunshine.log')}）`);
    }
    me.mode = 'user';
    // 上次 Easy2Link 被強制結束時留下來的 Sunshine：還在跑就直接用
    try {
      await api('GET', '/api/clients/list', null, creds);
      allowFirewall(exe, TOOLS.sunshine.dir);
      return { port: SUNSHINE_PORT };
    } catch {}
    // 防火牆在背景處理：要等這台有人按「是」，不能擋住啟動
    allowFirewall(exe, TOOLS.sunshine.dir);
    onStatus('正在啟動 Sunshine（第一次會偵測顯示卡，約 10 秒）…');
    const proc = spawn(exe, [conf], { cwd: path.dirname(exe), windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
    me.proc = proc;
    proc.on('exit', (code) => {
      console.log(`Sunshine 結束（${code}）`);
      if (sunshine === me) sunshine = null;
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
  sunshine = me;
  me.ready.then(
    () => Object.assign(state, { ready: true, text: me.mode === 'task' ? 'Sunshine 已啟動（系統管理員權限）' : 'Sunshine 已啟動' }),
    (e) => {
      Object.assign(state, { ready: false, error: e.message });
      console.warn('區網高畫質：', e.message);
      if (sunshine === me) sunshine = null;
    },
  );
  return me.ready;
}

// ---------- 系統管理員權限的 Sunshine ----------
// 和電腦螢幕的「系統管理員模式」一樣：排程工作執行的是 Program Files 裡的副本（一般權限的程式改不了），
// 設定檔和程式清單設成唯讀，Sunshine 的網頁管理也不能把它們改成執行別的程式。
const HQ_TASK = 'Easy2Link\\HQ';
const PROT_DIR = path.join(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files', 'Easy2Link HQ');
const PROT_SUN = path.join(PROT_DIR, 'Sunshine', 'sunshine.exe');
const PROT_LAUNCHER = path.join(PROT_DIR, 'e2l-screen.exe');
const PROT_STATE = path.join(PROT_DIR, 'state');
const PROT_CONF = path.join(PROT_STATE, 'sunshine.conf');

const runFile = (file, args, timeout = 120000) =>
  new Promise((resolve) => execFile(file, args, { windowsHide: true, timeout }, (err, out) => resolve({ ok: !err, out: String(out || '') })));
const fileHash = (f) => {
  try {
    return createHash('sha256').update(readFileSync(f)).digest('hex');
  } catch {
    return null;
  }
};
const noName = (conf) => conf.replace(/^sunshine_name = .*$/m, '').replace(/\r/g, '');
const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function sunshinePids(exe) {
  try {
    const out = await ps(`Get-Process sunshine -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq ${psq(exe)} } | ForEach-Object { $_.Id }`);
    return out.split(/\s+/).filter((x) => /^\d+$/.test(x));
  } catch {
    return [];
  }
}

async function hqElevatedReady(exe) {
  if (process.platform !== 'win32') return false;
  if (!(await runFile('schtasks.exe', ['/query', '/tn', HQ_TASK])).ok) return false;
  if (fileHash(PROT_SUN) !== fileHash(exe) || fileHash(PROT_LAUNCHER) !== fileHash(SCREEN_EXE)) return false;
  try {
    return noName(readFileSync(PROT_CONF, 'utf8')) === noName(sunshineConfig('', PROT_STATE).conf);
  } catch {
    return false;
  }
}

/** 建立系統管理員權限的排程工作（Windows 會跳出確認視窗，要在這台電腦前按「是」），順便開放防火牆給區網。 */
async function setupElevated(exe, name, creds) {
  const who = await runFile('whoami.exe', ['/user', '/fo', 'csv', '/nh']);
  const sid = (who.out.match(/"(S-1-[\d-]+)"/) || [])[1];
  if (!sid) throw new Error('讀不到目前使用者');
  const { conf, apps } = sunshineConfig(name, PROT_STATE);
  const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<RegistrationInfo><Description>Easy2Link 區網高畫質：被看的電腦執行 Sunshine（系統管理員權限才能操作遊戲、模擬器等視窗）</Description></RegistrationInfo>
<Principals><Principal id="Author"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>HighestAvailable</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowHardTerminate>true</AllowHardTerminate><AllowStartOnDemand>true</AllowStartOnDemand><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Priority>4</Priority></Settings>
<Actions Context="Author"><Exec><Command>${xmlEsc(PROT_LAUNCHER)}</Command><Arguments>hqhost "${xmlEsc(PROT_SUN)}" "${xmlEsc(PROT_CONF)}"</Arguments><WorkingDirectory>${xmlEsc(PROT_DIR)}</WorkingDirectory></Exec></Actions>
</Task>`;
  const xmlFile = path.join(PROT_DIR, 'hq-task.xml');
  const ro = (f) => `& icacls.exe ${psq(f)} /inheritance:r /grant:r '*S-1-5-32-544:(R)' '*S-1-5-18:(R)' '*S-1-5-32-545:(R)' | Out-Null`;
  const fw = 'Easy2Link HQ（系統管理員）';
  const userState = path.join(STATE_DIR, 'state.json');
  const protState = path.join(PROT_STATE, 'state.json');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$d = ${psq(PROT_DIR)}`,
    `try { & schtasks.exe /end /tn ${psq(HQ_TASK)} 2>&1 | Out-Null } catch {}`,
    'if (Test-Path $d) { & icacls.exe $d /setowner *S-1-5-32-544 /T /C /Q | Out-Null; & icacls.exe $d /reset /T /C /Q | Out-Null }',
    `New-Item -ItemType Directory -Force -Path ${psq(PROT_STATE)} | Out-Null`,
    `& robocopy.exe ${psq(path.dirname(exe))} ${psq(path.dirname(PROT_SUN))} /MIR /NFL /NDL /NJH /NJS /NP | Out-Null`,
    'if ($LASTEXITCODE -ge 8) { exit 2 }',
    `Copy-Item -LiteralPath ${psq(SCREEN_EXE)} -Destination ${psq(PROT_LAUNCHER)} -Force`,
    '$u = New-Object Text.UTF8Encoding $false',
    `[IO.File]::WriteAllText(${psq(PROT_CONF)}, ${psq(conf)}, $u)`,
    `[IO.File]::WriteAllText(${psq(path.join(PROT_STATE, 'apps.json'))}, ${psq(apps)}, $u)`,
    // 之前用一般權限配對過的電腦：沿用，不用重新配對
    `if (-not (Test-Path ${psq(protState)}) -and (Test-Path ${psq(userState)})) { Copy-Item -LiteralPath ${psq(userState)} -Destination ${psq(protState)} }`,
    `& ${psq(PROT_SUN)} ${psq(PROT_CONF)} --creds ${psq(creds.user)} ${psq(creds.pass)} | Out-Null`,
    ro(PROT_CONF),
    ro(path.join(PROT_STATE, 'apps.json')),
    `[IO.File]::WriteAllText(${psq(xmlFile)}, ${psq(xml)}, [Text.Encoding]::Unicode)`,
    `& schtasks.exe /create /tn ${psq(HQ_TASK)} /xml ${psq(xmlFile)} /f | Out-Null`,
    '$code = $LASTEXITCODE',
    `Remove-Item -LiteralPath ${psq(xmlFile)} -Force -ErrorAction SilentlyContinue`,
    `if (-not (Get-NetFirewallRule -DisplayName ${psq(fw)} -ErrorAction SilentlyContinue)) { New-NetFirewallRule -DisplayName ${psq(fw)} -Direction Inbound -Program ${psq(PROT_SUN)} -RemoteAddress LocalSubnet -Action Allow -Profile Any | Out-Null }`,
    'exit $code',
  ].join('\n');
  const enc = Buffer.from(script, 'utf16le').toString('base64');
  await ps(
    `try { $p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-WindowStyle','Hidden','-EncodedCommand','${enc}'; exit $p.ExitCode } catch { exit 1223 }`,
    300000,
  ).catch(() => {});
  return hqElevatedReady(exe);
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
    const r = await api('GET', '/api/pin', null, creds).catch(() => null);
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
    if (sunshine?.mode === 'task') execFileSync('schtasks.exe', ['/end', '/tn', HQ_TASK], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    else sunshine?.proc?.kill?.();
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
// 視窗換成 Easy2Link 的標題和圖示（e2l-screen brand 會一直盯到 Moonlight 結束）
const ICON = [path.resolve(HERE, '..', '..', 'Easy2Link.ico'), path.resolve(HERE, '..', '..', 'windows', 'tray', 'Easy2Link.ico')].find((p) => existsSync(p));
function brandWindow(pid, title) {
  if (!pid || !existsSync(SCREEN_EXE)) return;
  try {
    const p = spawn(SCREEN_EXE, ['brand', String(pid), title, ...(ICON ? [ICON] : [])], { stdio: 'ignore', detached: true, windowsHide: true });
    p.on('error', () => {});
    p.unref();
  } catch {}
}

export async function moonlightStream(address, onStatus = () => {}, name = '') {
  const exe = await ensureTool('moonlight', onStatus);
  const r = (await bestResolution()) || { w: 1920, h: 1080 };
  const px = r.w * r.h;
  const kbps = px >= 3840 * 2160 ? 80000 : px >= 2560 * 1440 ? 40000 : 20000;
  // absolute-mouse：遠端桌面模式，看得到自己的滑鼠、指到哪點到哪（預設的遊戲模式會鎖住、隱藏滑鼠）
  // yuv444：文字比較清楚（兩邊顯示卡都支援才會用）；keep-awake：串流時這台不要關螢幕
  const args = ['stream', address, 'Desktop', '--resolution', `${r.w}x${r.h}`, '--fps', '60', '--bitrate', String(kbps), '--display-mode', 'borderless',
    '--absolute-mouse', '--yuv444', '--keep-awake', '--capture-system-keys', 'fullscreen'];
  const proc = spawn(exe, args, { cwd: path.dirname(exe), stdio: 'ignore', detached: true });
  proc.unref();
  brandWindow(proc.pid, name ? `Easy2Link 高畫質 — ${name}` : 'Easy2Link 高畫質');
  return { resolution: `${r.w}x${r.h}`, mbps: kbps / 1000 };
}
