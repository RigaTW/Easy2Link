// 自動更新：同一群組的電腦互相傳新版。
//  - 每台電腦安裝時，把整包更新檔（Windows 安裝檔內容、Linux 版、手機 App）留在 <安裝資料夾>/update
//  - 定期問同群組的其他電腦有沒有比較新的版本；有的話下載、比對雜湊、安裝
//  - 更新清單（manifest）由發行者的私鑰簽章，群組成員只能轉送正式版本，不能塞自己做的程式
//  - 手機 App 也從這裡下載新版 APK
import { spawn, execFile } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from './config.js';
import { RELEASE_PUBKEY } from './release-key.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..'); // 安裝資料夾（agent 的上一層）
export const UPDATE_DIR = path.join(ROOT, 'update');
const MANIFEST = path.join(UPDATE_DIR, 'manifest.json');
const RELEASE_KEY = createPublicKey({
  key: Buffer.from(RELEASE_PUBKEY, 'base64'),
  format: 'der',
  type: 'spki',
});
const PLATFORM = process.platform === 'win32' ? 'win32' : 'linux';
/** 是不是正式安裝的版本（開發時直接跑原始碼就不自動更新）。 */
export const INSTALLED = existsSync(path.join(ROOT, 'Easy2Link.exe')) || existsSync(path.join(ROOT, 'linux', 'install.sh'));

const ATTEMPTS = path.join(DATA_DIR, 'update-attempts.json');
function readAttempts() {
  try {
    return JSON.parse(readFileSync(ATTEMPTS, 'utf8'));
  } catch {
    return {};
  }
}
function writeAttempts(x) {
  try {
    writeFileSync(ATTEMPTS, JSON.stringify(x), 'utf8');
  } catch {}
}

export function cmpVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** 驗證簽章，回傳清單內容；不合法回傳 null。 */
export function parseManifest(m) {
  try {
    if (!m || typeof m.body !== 'string' || typeof m.sig !== 'string') return null;
    if (!verify(null, Buffer.from(m.body), RELEASE_KEY, Buffer.from(m.sig, 'base64'))) return null;
    const body = JSON.parse(m.body);
    if (!body.version || !body.files || typeof body.files !== 'object') return null;
    for (const name of Object.keys(body.files)) if (!/^[A-Za-z0-9._-]+$/.test(name)) return null;
    return body;
  } catch {
    return null;
  }
}

function readManifest(dir = UPDATE_DIR) {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const body = parseManifest(raw);
    return body ? { raw, body } : null;
  } catch {
    return null;
  }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

function download(url, token, dest, timeout = 10 * 60_000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { 'x-easy2link-token': token }, timeout: 15000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const out = createWriteStream(dest);
      const t = setTimeout(() => req.destroy(new Error('下載逾時')), timeout);
      res.pipe(out);
      out.on('finish', () => {
        clearTimeout(t);
        resolve();
      });
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('連線逾時')));
    req.on('error', reject);
  });
}

export class Updater {
  /**
   * peers()：同群組的其他電腦；request(peer, msg, expect)：問其他電腦；
   * secret()：群組密鑰；isBusy()：有人正在觀看就先不要更新（更新會重新啟動）
   */
  constructor({ version, peers, request, secret, isBusy, log = console.log }) {
    this.version = version;
    this.peers = peers;
    this.request = request;
    this.secret = secret;
    this.isBusy = isBusy;
    this.log = log;
    this.status = { state: 'idle', message: '', checkedAt: null, available: null };
  }

  /** 這台電腦的更新檔清單（給其他電腦、手機看）。 */
  info() {
    const m = readManifest();
    if (!m) return { version: this.version, manifest: null, have: [] };
    const have = Object.keys(m.body.files).filter((f) => existsSync(path.join(UPDATE_DIR, f)));
    return { version: this.version, manifest: m.raw, have };
  }

  /** 手機 App 的版本（有 APK 才有）。 */
  appInfo() {
    const m = readManifest();
    const apk = m && Object.entries(m.body.files).find(([, f]) => f.platform === 'android');
    if (!apk || !existsSync(path.join(UPDATE_DIR, apk[0])) || !m.body.app) return null;
    return { versionCode: m.body.app.versionCode, versionName: m.body.app.versionName, file: apk[0], size: apk[1].size };
  }

  /** HTTP：/update/<檔名>，要帶群組密鑰。 */
  serve(req, res, name) {
    const m = readManifest();
    const token = req.headers['x-easy2link-token'] || new URL(req.url, 'http://x').searchParams.get('token');
    if (!this.secret() || token !== this.secret()) {
      res.writeHead(401);
      return res.end();
    }
    const f = m?.body.files[name];
    const file = path.join(UPDATE_DIR, name);
    if (!f || !existsSync(file)) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, {
      'content-type': name.endsWith('.apk') ? 'application/vnd.android.package-archive' : 'application/octet-stream',
      'content-length': f.size,
    });
    createReadStream(file).pipe(res);
  }

  start() {
    setTimeout(() => this.check().catch(() => {}), 60_000);
    this.timer = setInterval(() => this.check().catch(() => {}), 10 * 60_000);
  }

  /** 問其他電腦有沒有新版；有就下載並安裝。 */
  async check({ manual = false } = {}) {
    if (this.running) return this.status;
    this.running = true;
    try {
      this.status.checkedAt = Date.now();
      const mine = readManifest();
      let best = null;
      for (const p of this.peers()) {
        try {
          const r = await this.request(p, { type: 'updateInfo' }, 'update-info');
          const body = parseManifest(r.manifest);
          // 只接受對方「正在執行」的版本（對方自己裝失敗的話不會被當成新版一直傳）
          if (!body || body.version !== r.version) continue;
          const have = new Set(Array.isArray(r.have) ? r.have : []);
          const newer = cmpVersion(body.version, best?.body.version || this.version) > 0;
          const sameAsMine = mine && body.version === mine.body.version;
          if (newer) best = { peer: p, raw: r.manifest, body, have };
          else if (!best && sameAsMine) await this._fillMissing(p, mine, have); // 同版本：補齊自己缺的檔案（例如手機 App）
        } catch {}
      }
      if (!best) {
        this.status = { ...this.status, state: 'idle', message: manual ? '已經是最新版' : this.status.message, available: null };
        return this.status;
      }
      this.status.available = best.body.version;
      const need = Object.entries(best.body.files).filter(([, f]) => f.platform === PLATFORM).map(([n]) => n);
      if (!need.length || need.some((n) => !best.have.has(n))) {
        this.status = { ...this.status, state: 'idle', message: `其他電腦有新版 ${best.body.version}，但沒有這台電腦用的檔案` };
        return this.status;
      }
      if (!INSTALLED) {
        this.status = { ...this.status, state: 'idle', message: `有新版 ${best.body.version}（開發模式，不自動安裝）` };
        return this.status;
      }
      const tries = readAttempts();
      if (tries.version === best.body.version && tries.count >= 3 && Date.now() - tries.at < 24 * 3600_000 && !manual) {
        this.status = { ...this.status, state: 'error', message: `新版 ${best.body.version} 安裝了 3 次都沒有成功，明天再試（可以手動執行安裝檔）` };
        return this.status;
      }
      if (this.isBusy() && !manual) {
        this.status = { ...this.status, state: 'waiting', message: `有新版 ${best.body.version}，等沒有人在觀看時更新` };
        return this.status;
      }
      await this._install(best);
      return this.status;
    } finally {
      this.running = false;
    }
  }

  async _fetch(peer, name, f, dir) {
    const dest = path.join(dir, name);
    if (existsSync(dest) && (await sha256File(dest)) === f.sha256) return dest;
    let lastErr;
    for (const host of peer.addresses) {
      try {
        const tmp = dest + '.part';
        await download(`http://${host}:${peer.port}/update/${encodeURIComponent(name)}`, this.secret(), tmp);
        if ((await sha256File(tmp)) !== f.sha256) throw new Error(`${name} 檔案驗證失敗`);
        renameSync(tmp, dest);
        return dest;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('下載失敗');
  }

  async _fillMissing(peer, mine, have) {
    for (const [name, f] of Object.entries(mine.body.files)) {
      if (existsSync(path.join(UPDATE_DIR, name)) || !have.has(name)) continue;
      try {
        await this._fetch(peer, name, f, UPDATE_DIR);
        this.log(`已從 ${peer.name || peer.addresses[0]} 補齊更新檔 ${name}`);
      } catch (e) {
        this.log(`補齊更新檔 ${name} 失敗：${e.message}`);
      }
    }
  }

  async _install({ peer, raw, body, have }) {
    const dir = path.join(os.tmpdir(), `easy2link-update-${body.version}`);
    mkdirSync(dir, { recursive: true });
    this.status = { ...this.status, state: 'downloading', message: `下載新版 ${body.version}…` };
    this.log(`從 ${peer.name || peer.addresses[0]} 下載新版 ${body.version}`);
    // 全部下載（其他平台的檔案也帶著，之後可以再傳給別台電腦或手機）；自己要用的檔案一定要成功
    for (const [name, f] of Object.entries(body.files)) {
      if (!have.has(name)) continue;
      try {
        await this._fetch(peer, name, f, dir);
      } catch (e) {
        if (f.platform === PLATFORM) {
          this.status = { ...this.status, state: 'error', message: `下載失敗：${e.message}` };
          throw e;
        }
      }
    }
    writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(raw), 'utf8');
    const tries = readAttempts();
    writeAttempts({ version: body.version, at: Date.now(), count: tries.version === body.version ? tries.count + 1 : 1 });
    this.status = { ...this.status, state: 'installing', message: `安裝新版 ${body.version}，Easy2Link 會重新啟動` };
    this.log(`安裝新版 ${body.version}`);
    if (PLATFORM === 'win32') {
      // 安裝程式會結束 Easy2Link，所以要讓它在 Easy2Link 之外執行。
      // 直接用 detached 啟動 PowerShell 會立刻結束（沒有主控台），改由 cmd 的 start 啟動。
      const ps = ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(dir, 'install.ps1'), '-Quiet'];
      const p = spawn('cmd.exe', ['/d', '/c', 'start', '""', '/min', ...ps], { cwd: dir, detached: true, stdio: 'ignore', windowsHide: true });
      p.on('error', (e) => this.log(`無法啟動安裝程式：${e.message}`));
      p.unref();
    } else {
      const tar = Object.keys(body.files).find((n) => body.files[n].platform === 'linux');
      const x = path.join(dir, 'x');
      rmSync(x, { recursive: true, force: true });
      mkdirSync(x, { recursive: true });
      await new Promise((resolve, reject) => execFile('tar', ['-xzf', path.join(dir, tar), '-C', x], (e) => (e ? reject(e) : resolve())));
      const script = path.join(x, 'easy2link', 'linux', 'install.sh');
      // 在服務以外執行（服務重新啟動時不會把安裝程式一起停掉）
      const hasSystemdRun = await new Promise((r) => execFile('systemd-run', ['--version'], (e) => r(!e)));
      const cmd = hasSystemdRun
        ? ['systemd-run', ['--user', '--collect', '--quiet', 'bash', script, '--update', '--bundle', dir]]
        : ['setsid', ['bash', script, '--update', '--bundle', dir]];
      const p = spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' });
      p.unref();
    }
  }
}
