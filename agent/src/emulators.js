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

function autoMumu() {
  const found = [];
  for (const drive of 'CDEFGH') {
    for (const base of [`${drive}:\\Program Files\\Netease\\MuMu`, `${drive}:\\Netease\\MuMu`, `${drive}:\\MuMu`]) {
      const exe = path.join(base, 'nx_main', 'MuMuManager.exe');
      if (existsSync(exe)) found.push(exe);
    }
  }
  return found;
}

let toolCache = null;
function tools(config) {
  if (!toolCache) {
    toolCache = {
      ld: [...new Set([...(config.ldconsole || []), ...autoLdconsole()])].filter(existsSync),
      mumu: [...new Set([...(config.mumuManager || []), ...autoMumu()])].filter(existsSync),
    };
    console.log('模擬器管理工具:', toolCache);
  }
  return toolCache;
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

async function mumuInstances(exe) {
  const out = await run(exe, ['info', '-v', 'all']);
  const json = JSON.parse(out);
  const list = json.index !== undefined ? [json] : Object.values(json);
  return list.map((v) => ({
    kind: 'mumu',
    exe,
    product: 'MuMu',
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
  const t = tools(config);
  const found = [];
  for (const exe of t.ld) {
    try {
      found.push(...(await ldplayerInstances(exe)));
    } catch (e) {
      console.warn('ldconsole 失敗', exe, e.message);
    }
  }
  for (const exe of t.mumu) {
    try {
      found.push(...(await mumuInstances(exe)));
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
