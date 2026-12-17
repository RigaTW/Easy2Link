// 視窗之間傳檔案（電腦 ↔ 電腦、電腦 → 模擬器）。
//
// 複製貼上：在 A 的畫面按 Ctrl+C → A 讀自己剪貼簿裡的檔案清單，給一個隨機編號（offer）；
//           在 B 的畫面按 Ctrl+V → B 直接向 A 拿檔案（不繞過觀看的這台），收好後放進 B 的剪貼簿，再由 Windows 貼上。
// 拖進視窗：觀看的這台把檔案上傳給 B，存到「下載\Easy2Link」；模擬器存到 /sdcard/Download。
//
// 只有同群組的電腦能用。對方只拿得到「使用者按過 Ctrl+C 的那些檔案」，不能指定路徑；
// 收到的檔名一律重新檢查，不能跳出指定的資料夾。
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { lstat, mkdir, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { adbS } from './adb.js';
import { DATA_DIR } from './config.js';

const MAX_FILES = 5000;
const OFFER_TTL = 12 * 3600_000;
const STAGE_TTL = 24 * 3600_000;
const IDLE = 10 * 60_000;
const STAGE = path.join(DATA_DIR, 'clip-files'); // 貼上用的暫存，一天後清掉
const WIN = process.platform === 'win32';

const newId = () => randomBytes(12).toString('hex');
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** 對方給的相對路徑 → 安全的路徑片段；不合法就丟出錯誤。 */
export function safeRel(rel) {
  const parts = String(rel ?? '').split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.length > 40) throw new Error('檔名不正確');
  return parts.map((p) => {
    // eslint-disable-next-line no-control-regex
    let s = p.replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
    if (!s || s === '.' || s === '..') throw new Error('檔名不正確');
    if (RESERVED.test(s)) s = `_${s}`;
    return s.slice(0, 200);
  });
}

function checkList(list) {
  if (!Array.isArray(list) || !list.length) throw new Error('沒有檔案');
  if (list.length > MAX_FILES) throw new Error(`一次最多 ${MAX_FILES} 個檔案，請先壓縮成一個檔`);
  return list.map((f) => {
    const size = Number(f?.size);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('檔案大小不正確');
    return { rel: safeRel(f.rel), size };
  });
}

// ---------- Windows 剪貼簿裡的檔案 ----------
const PS_READ = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; foreach ($f in [Windows.Forms.Clipboard]::GetFileDropList()) { [Console]::Out.WriteLine($f) }`;
const PS_WRITE = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms; $c = New-Object System.Collections.Specialized.StringCollection; foreach ($l in [IO.File]::ReadAllLines($env:E2L_LIST)) { if ($l) { [void]$c.Add($l) } }; [Windows.Forms.Clipboard]::SetFileDropList($c)`;
const ps = (script, env = {}) =>
  new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], { windowsHide: true, timeout: 15000, encoding: 'utf8', maxBuffer: 8 << 20, env: { ...process.env, ...env } }, (e, out, err) =>
      e ? reject(new Error(String(err || e.message).trim().split('\n')[0])) : resolve(out),
    );
  });
// 測試時可以換掉，不會動到使用者的剪貼簿
export const clipboard = {
  read: async () => (WIN ? (await ps(PS_READ)).split(/\r?\n/).filter(Boolean) : []),
  async write(paths, listFile) {
    await writeFile(listFile, paths.join('\r\n'), 'utf8');
    await ps(PS_WRITE, { E2L_LIST: listFile });
  },
};

// ---------- 送出的那台 ----------
const offers = new Map(); // 編號 → { files: [{ rel, size, file }], at }

async function walk(file, rel, out) {
  const st = await lstat(file);
  if (st.isSymbolicLink()) return; // 捷徑式的資料夾可能繞回自己，略過
  if (st.isDirectory()) {
    for (const n of await readdir(file)) await walk(path.join(file, n), `${rel}/${n}`, out);
  } else if (st.isFile()) {
    if (out.length >= MAX_FILES) throw new Error(`一次最多 ${MAX_FILES} 個檔案，請先壓縮成一個檔`);
    out.push({ rel, size: st.size, file });
  }
}

export async function makeOffer(paths) {
  for (const [id, o] of offers) if (Date.now() - o.at > OFFER_TTL) offers.delete(id);
  while (offers.size >= 20) offers.delete(offers.keys().next().value);
  const files = [];
  for (const p of paths) await walk(p, path.basename(p) || 'disk', files);
  if (!files.length) return null;
  const id = newId();
  offers.set(id, { files, at: Date.now() });
  return { offer: id, count: files.length, size: files.reduce((a, f) => a + f.size, 0), names: paths.slice(0, 3).map((p) => path.basename(p)), items: paths.length };
}

/** 這台剪貼簿裡如果是檔案，給一個編號；不是檔案回傳 null。 */
export async function clipOffer() {
  const paths = await clipboard.read();
  return paths.length ? makeOffer(paths) : null;
}

export function offerList(id) {
  const o = offers.get(String(id));
  if (!o) throw new Error('那台電腦上複製的檔案已經失效，請再複製一次');
  return o.files.map(({ rel, size }) => ({ rel, size }));
}

/** GET /files/offer/<編號>/<第幾個>（呼叫前已經驗證過群組密鑰） */
export function serveOffer(res, id, index) {
  const f = offers.get(id)?.files[Number(index)];
  if (!f) {
    res.writeHead(404);
    return res.end();
  }
  const s = createReadStream(f.file);
  s.once('open', () => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    s.pipe(res);
  });
  s.once('error', () => {
    if (!res.headersSent) res.writeHead(410);
    res.destroy();
  });
  res.once('close', () => s.destroy());
}

// ---------- 收的那台 ----------
const jobs = new Map();
export const filesBusy = () => [...jobs.values()].some((j) => j.state === 'receiving' || j.state === 'finishing');

async function downloadsDir() {
  let dir = path.join(os.homedir(), 'Downloads');
  if (WIN) {
    // 「下載」可能被移到別的磁碟
    const out = await new Promise((r) => execFile('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders', '/v', '{374DE290-123F-4565-9164-39C4925E467B}'], { windowsHide: true, timeout: 5000 }, (e, o) => r(e ? '' : o)));
    const m = /REG_SZ\s+([A-Za-z]:\\[^\r\n]*)/.exec(out);
    if (m && !m[1].includes('�') && existsSync(m[1].trim())) dir = m[1].trim();
  }
  return path.join(dir, 'Easy2Link');
}

async function sweepStage() {
  for (const n of await readdir(STAGE).catch(() => [])) {
    const p = path.join(STAGE, n);
    const st = await stat(p).catch(() => null);
    if (st && !jobs.has(n) && Date.now() - st.mtimeMs > STAGE_TTL) await rm(p, { recursive: true, force: true }).catch(() => {});
  }
}

const freeName = (dir, name) => {
  if (!existsSync(path.join(dir, name))) return name;
  const { name: base, ext } = path.parse(name);
  for (let i = 2; ; i++) if (!existsSync(path.join(dir, `${base} (${i})${ext}`))) return `${base} (${i})${ext}`;
};

/** 準備收檔案。to：'paste'（放進剪貼簿）、'downloads'、'emu'（serial＝哪個模擬器）。 */
export async function createJob({ files, to, serial = null }) {
  const list = checkList(files);
  if (!['paste', 'downloads', 'emu'].includes(to)) throw new Error('不支援的目的地');
  if (to === 'paste' && !WIN) to = 'downloads';
  if ([...jobs.values()].filter((j) => j.state === 'receiving').length >= 6) throw new Error('同時在傳的太多，請等前面的傳完');
  await sweepStage();
  const id = newId();
  const dir = to === 'downloads' ? await downloadsDir() : path.join(STAGE, id);
  await mkdir(dir, { recursive: true });
  const total = list.reduce((a, f) => a + f.size, 0);
  const disk = await statfs(dir).catch(() => null);
  if (disk && total + 300 * 1024 * 1024 > disk.bavail * disk.bsize) throw new Error('那台電腦的磁碟空間不夠');
  // 同名的不覆蓋：最上層的檔案或資料夾改名成「名稱 (2)」
  const tops = new Map();
  for (const f of list) {
    const key = f.rel[0].toLowerCase();
    if (!tops.has(key)) tops.set(key, freeName(dir, f.rel[0]));
    f.rel = [tops.get(key), ...f.rel.slice(1)];
    f.dest = path.join(dir, ...f.rel);
    if (!f.dest.startsWith(dir + path.sep)) throw new Error('檔名不正確');
  }
  if (new Set(list.map((f) => f.dest.toLowerCase())).size !== list.length) throw new Error('有重複的檔名');
  const job = { id, to, serial, dir, files: list, tops: [...tops.values()], total, done: 0, left: list.length, state: 'receiving', error: null, at: Date.now(), abort: new AbortController() };
  jobs.set(id, job);
  return job;
}

const fail = async (job, e) => {
  if (job.state === 'error' || job.state === 'cancelled' || job.state === 'done') return;
  job.state = job.abort.signal.aborted ? 'cancelled' : 'error';
  job.error = String(e?.message || e);
  job.abort.abort();
  job.at = Date.now();
  if (job.to !== 'downloads') await rm(job.dir, { recursive: true, force: true }).catch(() => {});
};

/** 收一個檔案（資料流），全部收完就做最後一步。 */
export async function receive(job, index, stream) {
  const f = job.files[index];
  if (!f || f.got || job.state !== 'receiving') throw new Error('這個檔案不用傳');
  f.got = true;
  const part = `${f.dest}.${job.id.slice(0, 6)}.part`;
  try {
    await mkdir(path.dirname(f.dest), { recursive: true });
    let n = 0;
    const count = new Transform({
      transform(chunk, _e, cb) {
        n += chunk.length;
        job.done += chunk.length;
        job.at = Date.now();
        if (n > f.size) return cb(new Error('檔案在傳送途中被改過，請再試一次'));
        cb(null, chunk);
      },
    });
    await pipeline(stream, count, createWriteStream(part), { signal: job.abort.signal });
    if (n !== f.size) throw new Error('檔案沒有傳完整，請再試一次');
    await rename(part, f.dest);
    if (--job.left === 0) await finish(job);
  } catch (e) {
    await rm(part, { force: true }).catch(() => {});
    await fail(job, e);
    throw e;
  }
}

const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
async function finish(job) {
  job.state = 'finishing';
  const paths = job.tops.map((t) => path.join(job.dir, t));
  if (job.to === 'paste') await clipboard.write(paths, path.join(job.dir, '..', `${job.id}.txt`)).finally(() => rm(path.join(STAGE, `${job.id}.txt`), { force: true }).catch(() => {}));
  if (job.to === 'emu') {
    for (const p of paths) await adbS(job.serial, ['push', p, '/sdcard/Download/'], { timeout: 30 * 60_000 });
    // 讓相簿和檔案管理員馬上看得到
    for (const f of job.files.slice(0, 200)) {
      const uri = 'file:///sdcard/Download/' + f.rel.map(encodeURIComponent).join('/');
      await adbS(job.serial, ['shell', `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d ${shq(uri)}`], { timeout: 8000 }).catch(() => {});
    }
    await rm(job.dir, { recursive: true, force: true }).catch(() => {});
  }
  job.state = 'done';
  job.at = Date.now();
}

const get = (url, token, signal) =>
  new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { 'x-easy2link-token': token }, timeout: 20000, signal }, (res) => {
      if (res.statusCode === 200) return resolve(res);
      res.resume();
      reject(new Error(res.statusCode === 410 || res.statusCode === 404 ? '來源檔案已經被移走或刪除' : `HTTP ${res.statusCode}`));
    });
    req.on('timeout', () => req.destroy(new Error('連線逾時')));
    req.on('error', reject);
  });

/** 向 peer 拿 offer 的所有檔案；peer＝null 是這台自己的（同一台電腦的檔案放進模擬器）。 */
export async function pull(job, offer, peer, token) {
  let base = null;
  try {
    for (let i = 0; i < job.files.length && job.state === 'receiving'; i++) {
      if (!peer) {
        const src = offers.get(offer)?.files[i];
        if (!src) throw new Error('複製的檔案已經失效，請再複製一次');
        await receive(job, i, createReadStream(src.file));
        continue;
      }
      let res, last;
      for (const host of base ? [base] : peer.addresses) {
        try {
          res = await get(`http://${host}:${peer.port}/files/offer/${offer}/${i}`, token, job.abort.signal);
          base = host;
          break;
        } catch (e) {
          last = e;
        }
      }
      if (!res) throw last || new Error('連不到來源電腦');
      await receive(job, i, res);
    }
  } catch (e) {
    await fail(job, e);
  }
}

export const getJob = (id) => {
  const job = jobs.get(String(id));
  if (!job) throw new Error('找不到這個傳送');
  return job;
};
export function jobInfo(job) {
  return { id: job.id, state: job.state, to: job.to, done: job.done, total: job.total, count: job.files.length, error: job.error, dir: job.to === 'downloads' ? job.dir : null };
}
export function cancel(job) {
  if (job.state === 'receiving') {
    job.abort.abort();
    fail(job, '已取消');
  }
}

// 傳到一半就沒消息的（觀看的視窗被關掉、斷線）：收掉
setInterval(() => {
  for (const [id, j] of jobs) {
    if (Date.now() - j.at < IDLE) continue;
    if (j.state === 'receiving') fail(j, '太久沒有收到資料');
    else if (j.state !== 'finishing') jobs.delete(id);
  }
}, 60_000).unref();
