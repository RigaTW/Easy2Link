import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { adb, listAdbDevices, run } from './adb.js';

function autoLdconsole() {
  const found = [];
  for (const drive of 'CDEFGH') {
    for (const base of [`${drive}:\\LDPlayer`, `${drive}:\\Program Files\\LDPlayer`, `${drive}:\\leidian`]) {
      if (!existsSync(base)) continue;
      let subs = [];
      try {
        subs = readdirSync(base);
      } catch {}
      for (const s of ['', ...subs]) {
        const exe = path.join(base, s, 'ldconsole.exe');
        if (existsSync(exe)) found.push(exe);
      }
    }
  }
  return found;
}

// MuMu 的管理工具放在安裝資料夾的哪裡：新版 nx_main、12 版 shell，更舊的直接在最上層
const MUMU_SUBDIRS = ['nx_main', 'shell', ''];

/** 從可能的安裝資料夾（或裡面的子資料夾）找 MuMuManager.exe。 */
export function findMumu(dirs) {
  const found = new Map(); // 小寫路徑 → 路徑（同一份只算一次）
  for (const dir of dirs) {
    for (const root of [dir, path.dirname(dir)]) {
      const exe = MUMU_SUBDIRS.map((s) => path.join(root, s, 'MuMuManager.exe')).find(existsSync);
      if (!exe) continue;
      found.set(exe.toLowerCase(), exe);
      break;
    }
  }
  return [...found.values()];
}

/** 從 Windows 的解除安裝資料取出 MuMu 裝在哪裡（reg query 的輸出 → 資料夾）。 */
export function mumuDirsFromReg(text) {
  const dirs = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s+(InstallLocation|UninstallString|DisplayIcon)\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i);
    if (!m) continue;
    const v = m[2].startsWith('"') ? m[2].slice(1).split('"')[0] : m[2].replace(/,-?\d+$/, '');
    if (!/^[a-z]:\\/i.test(v)) continue;
    const exe = v.match(/^(.+?\.(?:exe|ico))(?:\s|$)/i);
    dirs.push(exe ? path.dirname(exe[1]) : v);
  }
  return dirs;
}

// 使用者可以把 MuMu 裝在任何資料夾，所以查 Windows 的安裝紀錄
export async function mumuRegDirs() {
  const reg = (...args) => run('reg.exe', ['query', ...args], { timeout: 8000 }).catch(() => ''); // 找不到時 reg.exe 會回傳錯誤
  const bases = ['HKLM\\SOFTWARE', 'HKLM\\SOFTWARE\\WOW6432Node', 'HKCU\\SOFTWARE'].map((b) => `${b}\\Microsoft\\Windows\\CurrentVersion\\Uninstall`);
  const hits = await Promise.all(bases.map((b) => reg(b, '/s', '/f', 'MuMu')));
  const keys = [...new Set(hits.join('\n').split(/\r?\n/).map((l) => l.trim()).filter((l) => /^HKEY_/.test(l)))].slice(0, 10);
  return mumuDirsFromReg((await Promise.all(keys.map((k) => reg(k)))).join('\n'));
}

async function autoMumu() {
  if (process.platform !== 'win32') return [];
  const dirs = [];
  for (const drive of 'CDEFGH') {
    dirs.push(`${drive}:\\Program Files\\Netease\\MuMu`, `${drive}:\\Netease\\MuMu`, `${drive}:\\MuMu`);
    for (const base of [`${drive}:\\Program Files\\Netease`, `${drive}:\\Netease`]) {
      try {
        for (const s of readdirSync(base)) if (/mumu/i.test(s)) dirs.push(path.join(base, s));
      } catch {}
    }
  }
  return findMumu([...dirs, ...(await mumuRegDirs())]);
}

// 每分鐘重找一次：剛安裝的模擬器不用重新啟動 Easy2Link 就會出現
const TOOLS_TTL = 60_000;
let toolCache = null; // { at, list }（list 是 Promise）
let toolsLogged = '';
function tools(config) {
  if (!toolCache || Date.now() - toolCache.at > TOOLS_TTL) {
    const uniq = (list) => [...new Map(list.map((f) => [f.toLowerCase(), f])).values()].filter(existsSync);
    const list = (async () => {
      const t = {
        ld: uniq([...(config.ldconsole || []), ...autoLdconsole()]),
        mumu: uniq([...(config.mumuManager || []), ...(await autoMumu())]),
      };
      if (JSON.stringify(t) !== toolsLogged) console.log('模擬器管理工具:', t);
      toolsLogged = JSON.stringify(t);
      return t;
    })();
    toolCache = { at: Date.now(), list };
  }
  return toolCache.list;
}

/**
 * 雷電每個實例的設定檔：<雷電資料夾>/vms/config/leidian<編號>.config
 * "basicSettings.adbDebug": 1 就是「ADB 偵錯 → 開啟本地連接」。
 * 沒開的話自動改成 1（第一次修改前留一份備份）。實例要在下次啟動時才會生效。
 * 回傳 true＝這次有改。
 */
export function ensureLdAdb(exe, index) {
  const file = path.join(path.dirname(exe), 'vms', 'config', `leidian${index}.config`);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  const m = text.match(/"basicSettings\.adbDebug"\s*:\s*(\d+)/);
  if (m && m[1] === '1') return false;
  const next = m
    ? text.replace(m[0], '"basicSettings.adbDebug": 1')
    : text.replace(/^\s*\{/, (x) => `${x}
    "basicSettings.adbDebug": 1,`);
  if (next === text) return false;
  try {
    if (!existsSync(file + '.easy2link.bak')) copyFileSync(file, file + '.easy2link.bak');
    writeFileSync(file, next, 'utf8');
    console.log(`已開啟雷電實例 ${index} 的 ADB 本地連接：${file}`);
    return true;
  } catch (e) {
    console.warn('無法修改雷電設定', file, e.message);
    return false;
  }
}

async function ldplayerInstances(exe) {
  const out = await run(exe, ['list2']);
  const product = path.basename(path.dirname(exe));
  return out
    .split(/\r?\n/)
    .map((l) => l.trim().split(','))
    .filter((p) => p.length >= 5 && /^\d+$/.test(p[0]))
    .map((p) => {
      const index = Number(p[0]);
      return {
        kind: 'ldplayer',
        exe,
        product,
        index,
        name: p[1],
        running: p[4] === '1',
        adbHost: '127.0.0.1',
        adbPort: 5555 + index * 2,
      };
    });
}

async function mumuInstances(exe, product) {
  const out = await run(exe, ['info', '-v', 'all']);
  const json = JSON.parse(out);
  const list = json.index !== undefined ? [json] : Object.values(json);
  return list.map((v) => ({
    kind: 'mumu',
    exe,
    product,
    index: Number(v.index),
    name: v.name,
    running: !!v.is_android_started,
    starting: !!v.is_process_started && !v.is_android_started,
    adbHost: v.adb_host_ip || '127.0.0.1',
    adbPort: v.adb_port ? Number(v.adb_port) : null,
  }));
}

let lastFound = new Map();
const adbChecked = new Set(); // 已檢查過 ADB 設定的雷電實例（每次啟動 Easy2Link 檢查一次）
const offlineSince = new Map(); // 執行中但 adb 連不上，從什麼時候開始

export async function discover(config) {
  const t = await tools(config);
  const found = [];
  for (const exe of t.ld) {
    try {
      found.push(...(await ldplayerInstances(exe)));
    } catch (e) {
      console.warn('ldconsole 失敗', exe, e.message);
    }
  }
  for (const [i, exe] of t.mumu.entries()) {
    try {
      // 同時裝了兩套 MuMu：第二套用資料夾名稱區分，編號才不會撞在一起
      const root = path.dirname(exe);
      const dir = path.basename(/^(nx_main|shell)$/i.test(path.basename(root)) ? path.dirname(root) : root);
      found.push(...(await mumuInstances(exe, i ? `MuMu-${dir}` : 'MuMu')));
    } catch (e) {
      console.warn('MuMuManager 失敗', exe, e.message);
    }
  }

  // 雷電：自動打開「ADB 偵錯 → 開啟本地連接」
  if (config.autoLdAdb !== false) {
    for (const inst of found) {
      if (inst.kind !== 'ldplayer') continue;
      const key = `${inst.exe}|${inst.index}`;
      if (adbChecked.has(key)) continue;
      adbChecked.add(key);
      if (ensureLdAdb(inst.exe, inst.index)) inst.adbJustEnabled = true;
    }
  }

  const online = new Map((await listAdbDevices().catch(() => [])).map((d) => [d.serial, d.state]));
  let connected = false;
  for (const inst of found) {
    if (!inst.running || !inst.adbPort) continue;
    inst.serial = `${inst.adbHost}:${inst.adbPort}`;
    if (online.get(inst.serial) !== 'device') {
      await adb(['connect', inst.serial], { timeout: 5000 }).catch(() => {});
      connected = true;
    }
  }
  const after = connected
    ? new Map((await listAdbDevices().catch(() => [])).map((d) => [d.serial, d.state]))
    : online;

  lastFound = new Map();
  const result = found.map((inst) => {
    const id = `${inst.kind}:${inst.product}:${inst.index}`;
    lastFound.set(id, inst);
    const isOnline = !!inst.serial && after.get(inst.serial) === 'device';
    // 雷電執行中卻一直連不上 adb（超過 60 秒，排除剛開機），通常是 ADB 設定要重新啟動才會生效
    if (inst.running && !isOnline) {
      if (!offlineSince.has(id)) offlineSince.set(id, inst.adbJustEnabled ? 0 : Date.now());
    } else offlineSince.delete(id);
    const since = offlineSince.get(id);
    return {
      id,
      name: inst.name,
      product: inst.product,
      running: inst.running,
      starting: !!inst.starting,
      online: isOnline,
      needRestart: inst.kind === 'ldplayer' && since !== undefined && Date.now() - since > 60_000,
    };
  });
  return result;
}

/** 用 adb 序號找回模擬器資料（按鍵映射要知道是哪個雷電資料夾）。 */
export function instanceBySerial(serial) {
  for (const inst of lastFound.values()) if (inst.serial === serial) return inst;
  return null;
}

export async function resolveSerial(config, id) {
  let inst = lastFound.get(id);
  if (!inst || !inst.serial) {
    await discover(config);
    inst = lastFound.get(id);
  }
  if (!inst) throw new Error('找不到這個模擬器');
  if (!inst.running || !inst.serial) throw new Error('模擬器沒有在執行');
  return inst.serial;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** on：true 開、false 關、'restart' 關掉再開（讓 ADB 設定生效）。 */
export async function setPower(config, id, on) {
  let inst = lastFound.get(id);
  if (!inst) {
    await discover(config);
    inst = lastFound.get(id);
  }
  if (!inst) throw new Error('找不到這個模擬器');
  if (on === 'restart') {
    if (inst.kind === 'ldplayer') ensureLdAdb(inst.exe, inst.index);
    await setPower(config, id, false);
    for (let i = 0; i < 20; i++) {
      await sleep(1500);
      const now = (await discover(config)).find((d) => d.id === id);
      if (!now?.running && !now?.starting) break;
    }
    offlineSince.delete(id);
    return setPower(config, id, true);
  }
  if (inst.kind === 'ldplayer') {
    await run(inst.exe, [on ? 'launch' : 'quit', '--index', String(inst.index)], { timeout: 60000 });
  } else {
    await run(inst.exe, ['control', '-v', String(inst.index), on ? 'launch' : 'shutdown'], { timeout: 60000 });
  }
}
