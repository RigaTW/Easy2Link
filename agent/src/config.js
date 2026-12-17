import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_RELAYS } from './nostr.js';
import { newPrivateKey } from './p2pcrypto.js';

// Windows：%APPDATA%；Linux：~/.config
const APPDATA = process.env.APPDATA || process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
const DEFAULT_DIR = path.join(APPDATA, 'Easy2Link');
const OLD_DIR = path.join(APPDATA, 'EmuRemote'); // 改名前的設定資料夾
export const DATA_DIR = process.env.EMU_REMOTE_DATA || DEFAULT_DIR;
const IS_DEFAULT_DIR = path.resolve(DATA_DIR).toLowerCase() === path.resolve(DEFAULT_DIR).toLowerCase();
const FILE = path.join(DATA_DIR, 'config.json');
const BAK = FILE + '.bak';
const OLD_FILE = path.join(OLD_DIR, 'config.json');

// 服務用的埠。Windows（Hyper-V）開機時可能把 8780 附近整段保留走，這時依序改用後面的，並記在設定檔裡
export const PORTS = [8780, 18780, 28780];

const DEFAULTS = {
  port: PORTS[0],
  discoveryPort: 8781,
  name: os.hostname(),
  group: null, // { id, name, secret }
  guests: [], // { id, token, device, deviceName, mode, label, expires, createdAt }
  peers: [],
  ldconsole: [],
  mumuManager: [],
  relays: DEFAULT_RELAYS, // 公共 Nostr 中繼站，只用來交換加密過的連線資訊
  stun: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'],
  icePorts: [47810, 47829], // WebRTC 用的 UDP 埠，UPnP 會對這段開埠
  upnp: true,
};

let current = null;

export const newSecret = () => randomBytes(24).toString('base64url');
export const newGroupId = () => randomBytes(5).toString('hex');

/** 讀 JSON 檔；不存在回傳 undefined，壞掉回傳 null（記事本存檔可能多一個 BOM，先拿掉）。 */
function readJson(file) {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (e) {
    console.warn('設定檔讀取失敗:', file, e.message);
    return null;
  }
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

export function loadConfig() {
  if (current) return current;
  mkdirSync(DATA_DIR, { recursive: true });
  let saved = readJson(FILE);
  if (saved === null) {
    // 壞掉的設定檔留一份，改用上一次存的備份；絕不直接用預設值蓋掉（群組會不見）
    try {
      copyFileSync(FILE, `${FILE}.broken-${stamp()}`);
    } catch {}
    saved = readJson(BAK);
    console.warn(saved ? '已改用備份 config.json.bak' : '備份也讀不到，使用預設值');
  }
  saved = saved || {};

  // 改名前（EmuRemote）的設定裡有群組、新的卻沒有：把群組、好友、分享拿回來（只做一次）
  if (IS_DEFAULT_DIR && !saved.group) {
    const old = readJson(OLD_FILE);
    if (old?.group) {
      const keep = (k) => (Array.isArray(saved[k]) && saved[k].length ? saved[k] : old[k]);
      saved = {
        ...old,
        ...saved,
        group: old.group,
        friends: keep('friends'),
        friendShares: keep('friendShares'),
        guests: keep('guests'),
        // 沒有新好友時沿用原本的網路身分（舊好友認得的是它）
        nostrKey: saved.friends?.length ? saved.nostrKey : old.nostrKey || saved.nostrKey,
        id: old.id || saved.id,
      };
      try {
        renameSync(OLD_FILE, `${OLD_FILE}.migrated-${stamp()}`);
      } catch {}
      console.log(`已從改名前的設定找回群組「${old.group.name}」`);
    }
  } else if (IS_DEFAULT_DIR && existsSync(OLD_FILE)) {
    // 新設定已經有群組：舊檔用不到了，標記起來，以免之後「離開群組」後又被找回來
    try {
      renameSync(OLD_FILE, `${OLD_FILE}.migrated-${stamp()}`);
    } catch {}
  }

  current = { ...DEFAULTS, ...saved };
  delete current.password; // 舊版的單一密碼，改用群組密鑰
  if (!current.id) current.id = randomUUID();
  if (!current.nostrKey) current.nostrKey = newPrivateKey(); // 這台電腦在網路上的身分
  saveConfig();
  return current;
}

export function saveConfig(patch = {}) {
  current = Object.assign(current || { ...DEFAULTS }, patch);
  mkdirSync(DATA_DIR, { recursive: true });
  // 存檔前把目前（讀得到的）設定留一份備份
  if (readJson(FILE)) {
    try {
      copyFileSync(FILE, BAK);
    } catch {}
  }
  const tmp = FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(current, null, 2), 'utf8');
  renameSync(tmp, FILE);
  return current;
}
