// 產生並簽署自動更新清單（manifest.json）。
// 用法：node sign-manifest.mjs <放更新檔的資料夾>
// 私鑰 windows/release-key.pem 只留在打包的電腦上，不要放進安裝檔、原始碼庫或傳給別人。
// 沒有私鑰（例如從原始碼自己打包）時會自動產生一組新的，並把公鑰寫進 agent/src/release-key.js。
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const dir = path.resolve(process.argv[2]);

const version = /export const VERSION = '([^']+)'/.exec(readFileSync(path.join(ROOT, 'agent', 'src', 'server.js'), 'utf8'))[1];
const pub = /^version:\s*([0-9.]+)\+(\d+)/m.exec(readFileSync(path.join(ROOT, 'app', 'pubspec.yaml'), 'utf8').replace(/^﻿/, ''));

const FILES = {
  'payload.zip': 'win32',
  'install.ps1': 'win32',
  'Easy2Link-linux.tar.gz': 'linux',
  'Easy2Link-arm64.apk': 'android',
};
const files = {};
for (const [name, platform] of Object.entries(FILES)) {
  const file = path.join(dir, name);
  if (!existsSync(file)) continue;
  files[name] = { platform, size: statSync(file).size, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') };
}
const body = JSON.stringify({
  version,
  // flutter build apk --split-per-abi 會把 arm64 版的 versionCode 加上 2000
  app: files['Easy2Link-arm64.apk'] && pub ? { versionName: pub[1], versionCode: 2000 + Number(pub[2]) } : null,
  files,
  builtAt: new Date().toISOString(),
});
const KEY_FILE = path.join(HERE, 'release-key.pem');
const PUB_FILE = path.join(ROOT, 'agent', 'src', 'release-key.js');
const pubOf = (k) => createPublicKey(k).export({ type: 'spki', format: 'der' }).toString('base64');
if (!existsSync(KEY_FILE)) {
  const { privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(KEY_FILE, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const src = readFileSync(PUB_FILE, 'utf8').replace(/RELEASE_PUBKEY = '[^']*'/, `RELEASE_PUBKEY = '${pubOf(privateKey)}'`);
  writeFileSync(PUB_FILE, src, 'utf8');
  console.log('已產生新的更新簽章金鑰：windows/release-key.pem（請備份、不要公開）');
  console.log('公鑰已寫進 agent/src/release-key.js，你打包的版本只會接受你自己簽的更新。');
}
const key = createPrivateKey(readFileSync(KEY_FILE));
if (!readFileSync(PUB_FILE, 'utf8').includes(`'${pubOf(key)}'`)) {
  console.error('windows/release-key.pem 和 agent/src/release-key.js 的公鑰對不起來，簽出來的更新不會被接受。');
  process.exit(1);
}
if (process.argv[2] === '--ensure-key') process.exit(0); // 打包一開始先確認金鑰，讓安裝檔裡的公鑰是對的
const sig = sign(null, Buffer.from(body), key).toString('base64');
writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ body, sig }), 'utf8');
console.log(`manifest ${version}：${Object.keys(files).join(', ')}`);
