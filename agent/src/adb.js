import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function findAdb() {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const candidates = [
    process.env.ADB,
    path.resolve(HERE, '..', '..', 'runtime', 'adb', exe),
    path.resolve(HERE, '..', 'vendor', 'adb', exe),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
  ];
  return candidates.find((p) => p && existsSync(p)) || 'adb';
}

export const ADB = findAdb();

// 用獨立的 adb server 連接埠，避免和雷電、MuMu 自帶的 adb 互相踢掉。
const ADB_ENV = { ...process.env, ANDROID_ADB_SERVER_PORT: process.env.EMU_REMOTE_ADB_PORT || '5038' };

export function decodeConsole(buf) {
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('�')) return utf8;
  for (const enc of ['big5', 'gbk']) {
    try {
      const s = new TextDecoder(enc).decode(buf);
      if (!s.includes('�')) return s;
    } catch {}
  }
  return utf8;
}

export function run(file, args, { timeout = 20000, env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'buffer', timeout, windowsHide: true, env }, (err, stdout, stderr) => {
      const out = decodeConsole(stdout || Buffer.alloc(0));
      if (err) {
        err.stdout = out;
        err.stderr = decodeConsole(stderr || Buffer.alloc(0));
        return reject(err);
      }
      resolve(out);
    });
  });
}

export const adb = (args, opts = {}) => run(ADB, args, { ...opts, env: ADB_ENV });
export const adbS = (serial, args, opts) => adb(['-s', serial, ...args], opts);

export function adbSpawn(serial, args) {
  return spawn(ADB, ['-s', serial, ...args], { windowsHide: true, env: ADB_ENV });
}

export async function listAdbDevices() {
  const out = await adb(['devices'], { timeout: 30000 });
  return out
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length >= 2 && p[0])
    .map(([serial, state]) => ({ serial, state }));
}
