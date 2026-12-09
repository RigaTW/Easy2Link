// USB 橋接：把同群組另一台電腦插著的 USB 裝置（隨身碟、讀卡機、加密狗、印表機…）接到這台用。
// 用開源的 USB/IP（GPL-3.0）：
//   分享的那台：usbipd-win（https://github.com/dorssel/usbipd-win）
//   使用的那台：usbip-win2（https://github.com/vadimgrn/usbip-win2，驅動有微軟簽章）
// 第一次用才從 GitHub 下載固定版本（比對 SHA-256）並安裝，要在那台按一次「是」。
//
// USB/IP 本身沒有密碼也沒有加密，所以分享端的 3240 埠用防火牆封住，不讓別的電腦直接連；
// 使用端的驅動連到這台本機的一個埠，Easy2Link 再用群組密鑰驗證過的連線轉送到分享端本機的 3240。
//
// 要系統管理員權限的動作（bind／attach／detach）交給系統排程工作 Easy2Link\USB 執行：
// 程式放在只有系統管理員能改的 Program Files\Easy2Link USB，這個使用者只能啟動它，
// 參數寫在 ProgramData\Easy2Link\usb\request.json，排程工作執行前會逐一檢查格式。
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createWebSocketStream } from 'ws';
import { DATA_DIR } from './config.js';
import { openPeer } from './peers.js';

export const USBIP_PORT = 3240;
const TOOLS = {
  server: {
    name: 'usbipd-win',
    url: 'https://github.com/dorssel/usbipd-win/releases/download/v5.3.0/usbipd-win_5.3.0_x64.msi',
    sha256: '1c984914aec944de19b64eff232421439629699f8138e3ddc29301175bc6d938',
    file: 'usbipd-win_5.3.0_x64.msi',
    mb: 4,
  },
  client: {
    name: 'usbip-win2',
    url: 'https://github.com/vadimgrn/usbip-win2/releases/download/v.0.9.8.1/USBip-0.9.8.1-x64.exe',
    sha256: '38cad6d4432b52d5bb9409d9ad03b72fdffc4ada4cd3a48fbeca1a2752a8518a',
    file: 'USBip-0.9.8.1-x64.exe',
    mb: 25,
  },
};

const PF = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files';
const USBIPD = path.join(PF, 'usbipd-win', 'usbipd.exe');
const USBIP = path.join(PF, 'USBip', 'usbip.exe');
const PROT_DIR = path.join(PF, 'Easy2Link USB');
const TASK_PS1 = path.join(PROT_DIR, 'usb-task.ps1');
const TASK = 'Easy2Link\\USB';
const SETUP_VERSION = '1';
const XCHG = path.join(process.env.ProgramData || 'C:\\ProgramData', 'Easy2Link', 'usb');
const DL_DIR = path.join(DATA_DIR, 'usb');
const BOUND_FILE = path.join(DATA_DIR, 'usb-bound.json'); // 這台幫別人 bind 的裝置（重新啟動後要還原）
const FW_BLOCK = 'Easy2Link USB（只允許經由 Easy2Link）';

const BUSID = /^\d{1,3}-[\d.]{1,20}$/;
// 鍵盤、滑鼠、藍牙、集線器不能分享：分享出去那台就不能用了（可能連操作都沒辦法）
const BLOCKED = /鍵盤|滑鼠|輸入裝置|藍牙|集線器|keyboard|mouse|input device|bluetooth|\bhub\b|touch ?pad|觸控板/i;

const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;
const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const run = (file, args, timeout = 30000) =>
  new Promise((resolve) =>
    execFile(file, args, { windowsHide: true, timeout, encoding: 'utf8' }, (e, out, err) =>
      resolve({ ok: !e, code: e ? (typeof e.code === 'number' ? e.code : -1) : 0, out: String(out || ''), err: String(err || '') }),
    ),
  );
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 安裝狀態 ----------

export function installed() {
  return {
    server: existsSync(USBIPD),
    client: existsSync(USBIP),
    task: existsSync(path.join(PROT_DIR, 'setup-version')) && readFileSync(path.join(PROT_DIR, 'setup-version'), 'utf8').trim() === SETUP_VERSION,
  };
}

async function download(key, onStatus) {
  const t = TOOLS[key];
  const file = path.join(DL_DIR, t.file);
  const hash = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
  if (existsSync(file) && hash(file) === t.sha256) return file;
  mkdirSync(DL_DIR, { recursive: true });
  onStatus(`正在下載 ${t.name}（約 ${t.mb} MB）…`);
  const res = await fetch(t.url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`下載 ${t.name} 失敗：HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (createHash('sha256').update(buf).digest('hex') !== t.sha256) throw new Error(`${t.name} 檔案驗證失敗（下載的內容和官方版本不同）`);
  writeFileSync(file, buf);
  return file;
}

// 系統排程工作執行的腳本：只接受固定幾種動作，參數逐一檢查
const TASK_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$x = Join-Path $env:ProgramData 'Easy2Link\usb'
$res = @{ id = ''; ok = $false; out = '' }
try {
  $r = Get-Content -LiteralPath (Join-Path $x 'request.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $res.id = [string]$r.id
  if ($res.id -notmatch '^[0-9a-f]{16}$') { throw 'id' }
  $pf = $env:ProgramW6432; if (-not $pf) { $pf = $env:ProgramFiles }
  $usbipd = Join-Path $pf 'usbipd-win\usbipd.exe'
  $usbip = Join-Path $pf 'USBip\usbip.exe'
  $busid = [string]$r.busid
  $okBus = $busid -match '^\d{1,3}-[\d.]{1,20}$'
  $n = 0; [void][int]::TryParse([string]$r.port, [ref]$n)
  switch ([string]$r.op) {
    'state' { $o = & $usbipd state 2>&1 | Out-String }
    'bind' { if (-not $okBus) { throw 'busid' }; $o = & $usbipd bind --busid $busid 2>&1 | Out-String }
    'unbind' { if (-not $okBus) { throw 'busid' }; $o = & $usbipd unbind --busid $busid 2>&1 | Out-String }
    'attach' {
      if (-not $okBus -or $n -lt 1024 -or $n -gt 65535) { throw 'args' }
      $o = & $usbip --tcp-port $n attach -r 127.0.0.1 -b $busid -t --once 2>&1 | Out-String
    }
    'detach' { if ($n -lt 1 -or $n -gt 255) { throw 'port' }; $o = & $usbip detach -p $n 2>&1 | Out-String }
    'detachall' { $o = & $usbip detach --all 2>&1 | Out-String }
    'port' { $o = & $usbip port 2>&1 | Out-String }
    default { throw 'op' }
  }
  $res.ok = ($LASTEXITCODE -eq 0)
  $res.out = $o
} catch { $res.out = [string]$_ }
$u = New-Object Text.UTF8Encoding $false
[IO.File]::WriteAllText((Join-Path $x 'result.tmp'), ($res | ConvertTo-Json -Compress), $u)
Move-Item -LiteralPath (Join-Path $x 'result.tmp') -Destination (Join-Path $x 'result.json') -Force
`;

/** 安裝（要在這台按一次「是」）。parts：'server'（分享這台的 USB）、'client'（使用其他電腦的 USB）。 */
let installing = null;
export function install(parts, onStatus = () => {}) {
  // 同時只跑一個安裝（重複按開關時接著等同一個，不會再叫一次 Windows 安裝程式）
  if (!installing) installing = doInstall(parts, onStatus).finally(() => (installing = null));
  else onStatus('USB 橋接元件正在安裝中，請稍候…');
  return installing;
}

/** 這台有沒有 VirtualBox 的 USB 監控服務（Oracle VirtualBox；雷電、MuMu 等模擬器也是 VirtualBox 核心）。 */
async function vboxUsbMonitor() {
  const r = await run('sc.exe', ['query', 'VBoxUSBMon']);
  if (!r.ok) return null;
  const m = r.out.match(/STATE\s*:\s*\d+\s+(\w+)/);
  return m ? m[1] : 'UNKNOWN';
}

async function doInstall(parts, onStatus) {
  if (process.platform !== 'win32') throw new Error('USB 橋接目前只支援 Windows 電腦');
  const have = installed();
  // usbipd-win 安裝時會停掉並換掉 VirtualBox 的 USB 監控驅動：模擬器開著會停不下來、安裝卡住，
  // 而且會影響 VirtualBox 本身的 USB 功能，所以這種電腦不裝分享端（連接其他電腦的 USB 不受影響）
  if (parts.includes('server') && !have.server) {
    const vbox = await vboxUsbMonitor();
    if (vbox) {
      const e = new Error(
        '這台裝了 Oracle VirtualBox，分享 USB 用的 usbipd-win 會跟它的 USB 驅動衝突，所以這台不能分享自己的 USB。這台仍然可以連接其他電腦的 USB。',
      );
      e.code = 'vbox';
      throw e;
    }
  }
  const files = {};
  if (parts.includes('server') && !have.server) files.server = await download('server', onStatus);
  if (parts.includes('client') && !have.client) files.client = await download('client', onStatus);
  const who = await run('whoami.exe', ['/user', '/fo', 'csv', '/nh']);
  const sid = (who.out.match(/"(S-1-[\d-]+)"/) || [])[1];
  if (!sid) throw new Error('讀不到目前使用者');
  const script = installScript(files, sid);
  onStatus('請在這台電腦按「是」，允許安裝 USB 橋接元件…');
  const enc = Buffer.from(script, 'utf16le').toString('base64');
  const r = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `try { $p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-WindowStyle','Hidden','-EncodedCommand','${enc}'; exit $p.ExitCode } catch { exit 1223 }`],
    600000,
  );
  const now = installed();
  const missing = parts.filter((p) => !now[p]);
  if (!now.task && r.code === 1223) throw new Error('沒有按「是」，USB 橋接元件沒有安裝');
  if (r.code === 11 || r.code === 12) {
    const name = TOOLS[r.code === 11 ? 'server' : 'client'].name;
    throw new Error(`${name} 安裝失敗（可能有其他程式正在安裝，或 Windows 擋下了驅動程式）。稍後再試一次`);
  }
  if (!now.task || missing.length) {
    throw new Error(`USB 橋接元件安裝失敗${missing.length ? `（${missing.map((k) => TOOLS[k].name).join('、')}）` : ''}`);
  }
  return now;
}

/** 提權執行的安裝腳本（files：下載好的安裝檔；sid：可以啟動排程工作的使用者）。 */
export function installScript(files, sid) {
  const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<RegistrationInfo><Description>Easy2Link USB 橋接：分享或連接 USB 裝置（usbipd-win／usbip-win2）</Description><SecurityDescriptor>D:(A;;FA;;;BA)(A;;FA;;;SY)(A;;GRGX;;;${sid})</SecurityDescriptor></RegistrationInfo>
<Principals><Principal id="Author"><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>Queue</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowStartOnDemand>true</AllowStartOnDemand><ExecutionTimeLimit>PT2M</ExecutionTimeLimit></Settings>
<Actions Context="Author"><Exec><Command>powershell.exe</Command><Arguments>-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${xmlEsc(TASK_PS1)}"</Arguments></Exec></Actions>
</Task>`;
  const xmlFile = path.join(PROT_DIR, 'usb-task.xml');
  return [
    "$ErrorActionPreference = 'Stop'",
    '$u = New-Object Text.UTF8Encoding $false',
    files.server ? `$p = Start-Process msiexec.exe -ArgumentList '/i',${psq(`"${files.server}"`)},'/qn','/norestart' -Wait -PassThru; if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { exit 11 }` : '',
    // usbip-win2：只裝主程式和用戶端驅動（不裝圖形介面）；安裝時 USB 3.0 集線器會重新啟動一下
    files.client ? `$p = Start-Process ${psq(files.client)} -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/COMPONENTS=main,client','/TASKS=vcredist' -Wait -PassThru; if ($p.ExitCode -ne 0) { exit 12 }` : '',
    `$d = ${psq(PROT_DIR)}`,
    'New-Item -ItemType Directory -Force -Path $d | Out-Null',
    '& icacls.exe $d /setowner *S-1-5-32-544 /T /C /Q | Out-Null',
    "& icacls.exe $d /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' /T /C /Q | Out-Null",
    `[IO.File]::WriteAllText(${psq(TASK_PS1)}, ${psq(TASK_SCRIPT)}, $u)`,
    // 交換參數和結果的資料夾：系統帳戶寫結果，這個使用者寫要求
    `$x = ${psq(XCHG)}`,
    'New-Item -ItemType Directory -Force -Path $x | Out-Null',
    `& icacls.exe $x /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*${sid}:(OI)(CI)M' /T /C /Q | Out-Null`,
    `[IO.File]::WriteAllText(${psq(xmlFile)}, ${psq(xml)}, [Text.Encoding]::Unicode)`,
    `& schtasks.exe /create /tn ${psq(TASK)} /xml ${psq(xmlFile)} /f | Out-Null`,
    '$code = $LASTEXITCODE',
    `Remove-Item -LiteralPath ${psq(xmlFile)} -Force -ErrorAction SilentlyContinue`,
    // 不讓其他電腦直接連 USB/IP（沒有密碼）：只能經由 Easy2Link 的加密驗證連線（本機連線不受防火牆影響）
    `if (-not (Get-NetFirewallRule -DisplayName ${psq(FW_BLOCK)} -ErrorAction SilentlyContinue)) { New-NetFirewallRule -DisplayName ${psq(FW_BLOCK)} -Direction Inbound -Protocol TCP -LocalPort ${USBIP_PORT} -Action Block -Profile Any | Out-Null }`,
    `[IO.File]::WriteAllText((Join-Path $d 'setup-version'), ${psq(SETUP_VERSION)}, $u)`,
    'exit $code',
  ]
    .filter(Boolean)
    .join('\n');
}

// ---------- 系統排程工作 ----------

let taskChain = Promise.resolve();
function task(op, args = {}, timeout = 60000) {
  const job = taskChain.then(async () => {
    if (!installed().task) throw new Error('這台的 USB 橋接還沒安裝');
    const id = randomBytes(8).toString('hex');
    const result = path.join(XCHG, 'result.json');
    rmSync(result, { force: true });
    writeFileSync(path.join(XCHG, 'request.json'), JSON.stringify({ id, op, ...args }));
    const r = await run('schtasks.exe', ['/run', '/tn', TASK]);
    if (!r.ok) throw new Error('啟動 USB 橋接的系統工作失敗');
    for (const end = Date.now() + timeout; Date.now() < end; ) {
      await sleep(250);
      try {
        const res = JSON.parse(readFileSync(result, 'utf8').replace(/^\uFEFF/, ''));
        if (res.id === id) return res;
      } catch {}
    }
    throw new Error('USB 橋接的系統工作沒有回應');
  });
  taskChain = job.catch(() => {});
  return job;
}

// ---------- 分享的那台（usbipd-win） ----------

function readBound() {
  try {
    return JSON.parse(readFileSync(BOUND_FILE, 'utf8'));
  } catch {
    return {};
  }
}
const bound = readBound(); // busid → { client, at }
const saveBound = () => {
  try {
    writeFileSync(BOUND_FILE, JSON.stringify(bound));
  } catch {}
};

async function usbipdState() {
  let out = null;
  const r = await run(USBIPD, ['state']);
  if (r.ok) out = r.out;
  else {
    const t = await task('state');
    if (t.ok) out = t.out;
  }
  if (!out) throw new Error('讀不到這台的 USB 裝置清單');
  return JSON.parse(out.slice(out.indexOf('{'))).Devices || [];
}

/** 這台的 USB 裝置（給同群組的電腦看）。 */
export async function listDevices() {
  if (!installed().server) return [];
  const devs = await usbipdState();
  return devs
    .filter((d) => d.BusId && BUSID.test(d.BusId))
    .map((d) => {
      const name = String(d.Description || '').trim() || 'USB 裝置';
      const mine = bound[d.BusId];
      return {
        busid: d.BusId,
        name,
        blocked: BLOCKED.test(name),
        // 只有 Easy2Link bind 的才算分享中（使用者自己用 usbipd bind 給 WSL 的不動）
        shared: !!(d.PersistedGuid && mine),
        inUse: !!d.ClientIPAddress,
        client: mine?.client || null,
        otherUse: !!(d.PersistedGuid && !mine), // 被其他程式（例如 WSL）用了
      };
    });
}

/** 有人要用這台的裝置：bind（分享出去之後這台暫時不能用它）。 */
export async function bindDevice(busid, client) {
  if (!BUSID.test(String(busid))) throw new Error('裝置代碼不正確');
  const dev = (await listDevices()).find((d) => d.busid === busid);
  if (!dev) throw new Error('那台電腦上找不到這個 USB 裝置（可能已經拔掉）');
  if (dev.blocked) throw new Error(`「${dev.name}」不能分享（鍵盤、滑鼠、藍牙等分享出去，那台電腦就不能用了）`);
  if (dev.otherUse) throw new Error(`「${dev.name}」正被其他程式使用（例如 WSL）`);
  if (dev.shared && dev.inUse && dev.client && dev.client !== client) throw new Error(`「${dev.name}」正被 ${dev.client} 使用`);
  if (!dev.shared) {
    const r = await task('bind', { busid });
    if (!r.ok && !/already/i.test(r.out)) throw new Error(`分享「${dev.name}」失敗：${r.out.trim().split('\n').pop()}`);
  }
  bound[busid] = { client, at: Date.now() };
  saveBound();
  return dev;
}

export async function unbindDevice(busid) {
  if (!BUSID.test(String(busid))) throw new Error('裝置代碼不正確');
  if (!bound[busid]) return;
  const r = await task('unbind', { busid });
  delete bound[busid];
  saveBound();
  if (!r.ok && !/not (shared|bound)/i.test(r.out)) throw new Error(`停止分享失敗：${r.out.trim().split('\n').pop()}`);
}

/** 經由 Easy2Link 連線轉送到本機的 usbipd（ws 已經通過群組密鑰驗證）。 */
export function serveTunnel(ws) {
  const sock = net.connect(USBIP_PORT, '127.0.0.1');
  const stream = createWebSocketStream(ws);
  const close = () => {
    sock.destroy();
    stream.destroy();
  };
  sock.on('error', close);
  stream.on('error', close);
  sock.pipe(stream).pipe(sock);
}

/** 分享出去但已經沒人在用（使用的那台關機、當機）超過 1 分鐘：還給這台。 */
let idleSince = {};
export async function sweepIdle() {
  const ids = Object.keys(bound);
  if (!ids.length || !installed().server) return;
  let devs;
  try {
    devs = await usbipdState();
  } catch {
    return;
  }
  for (const busid of ids) {
    const d = devs.find((x) => x.BusId === busid);
    if (d?.ClientIPAddress) {
      delete idleSince[busid];
      continue;
    }
    idleSince[busid] ??= Date.now();
    if (Date.now() - idleSince[busid] > 60_000) {
      delete idleSince[busid];
      await unbindDevice(busid).catch(() => {});
    }
  }
}

// ---------- 使用的那台（usbip-win2） ----------

const attached = new Map(); // `${host}/${busid}` → { host, hostName, busid, name, port, listener }

export const attachments = () => [...attached.values()].map(({ listener, ...a }) => a);

/** 把 peer 上的 busid 接到這台。 */
export async function attach(peer, secret, { host, hostName, busid, name }) {
  const key = `${host}/${busid}`;
  if (attached.has(key)) return attachments().find((a) => a.host === host && a.busid === busid);
  if (!installed().client) throw Object.assign(new Error('這台還沒安裝使用 USB 的元件'), { code: 'needClient' });
  // 本機的轉送埠：usbip-win2 的驅動連到這裡，再經由 Easy2Link 連線轉到那台
  const listener = net.createServer((sock) => {
    sock.pause();
    openPeer(peer, secret, { query: 'relay=0&usb=1' })
      .then((ws) => {
        const stream = createWebSocketStream(ws);
        const close = () => {
          sock.destroy();
          stream.destroy();
        };
        sock.on('error', close);
        stream.on('error', close);
        sock.pipe(stream).pipe(sock);
        sock.resume();
      })
      .catch(() => sock.destroy());
  });
  await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', resolve).once('error', reject));
  const tcpPort = listener.address().port;
  try {
    const r = await task('attach', { busid, port: tcpPort }, 90000);
    const port = Number((r.out.match(/(\d+)\s*$/m) || [])[1]);
    if (!r.ok || !port) throw new Error(`連接失敗：${r.out.trim().split('\n').pop() || '沒有回應'}`);
    const a = { host, hostName, busid, name, port, listener };
    attached.set(key, a);
    return attachments().find((x) => x.host === host && x.busid === busid);
  } catch (e) {
    listener.close();
    throw e;
  }
}

export async function detach(host, busid) {
  const key = `${host}/${busid}`;
  const a = attached.get(key);
  if (!a) return null;
  attached.delete(key);
  const r = await task('detach', { port: a.port }).catch((e) => ({ ok: false, out: e.message }));
  a.listener.close();
  return { ...a, ok: r.ok };
}

/** Easy2Link 啟動時：上次接著的遠端裝置已經斷了（轉送埠不在了），全部拔掉。 */
export async function resetClient() {
  if (process.platform !== 'win32' || !installed().client || !installed().task) return;
  await task('detachall').catch(() => {});
}

/** 這台分享出去的裝置全部收回（關掉 USB 橋接、或 Easy2Link 啟動時清掉上次留下的）。 */
export async function unbindAll() {
  for (const busid of Object.keys(bound)) await unbindDevice(busid).catch(() => {});
}
