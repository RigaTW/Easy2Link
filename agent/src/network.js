// 讓外面直接連進來：UPnP 自動開埠，以及「外面能不能直連」的檢查。
import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import os from 'node:os';
import { randomBytes } from 'node:crypto';

export const STUN_SERVERS = ['stun.l.google.com:19302', 'stun.cloudflare.com:3478'];

const isPrivateV4 = (ip) =>
  /^(10\.|192\.168\.|127\.|169\.254\.)/.test(ip) ||
  /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip); // 100.64/10 = 電信 CGNAT

/** 這台電腦的公開 IPv6 位址（2000::/3），不含區域位址。 */
export function globalIpv6() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((a) => a && a.family === 'IPv6' && !a.internal && /^[23]/.test(a.address))
    .map((a) => a.address);
}

// ---------- UPnP ----------
function ssdpSearch(timeout = 2500) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    const found = new Set();
    s.on('message', (m) => {
      const loc = /LOCATION:\s*(\S+)/i.exec(m.toString())?.[1];
      if (loc) found.add(loc);
    });
    s.on('error', () => {});
    s.bind(() => {
      const msg =
        'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\n' +
        'ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n';
      for (let i = 0; i < 3; i++) s.send(msg, 1900, '239.255.255.250', () => {});
    });
    setTimeout(() => {
      s.close();
      resolve([...found]);
    }, timeout);
  });
}

async function findGateway() {
  for (const loc of await ssdpSearch()) {
    try {
      const xml = await (await fetch(loc, { signal: AbortSignal.timeout(3000) })).text();
      const m = /<serviceType>(urn:schemas-upnp-org:service:WAN(?:IP|PPP)Connection:\d)<\/serviceType>[\s\S]*?<controlURL>([^<]+)<\/controlURL>/.exec(xml);
      if (!m) continue;
      return {
        service: m[1],
        control: new URL(m[2], loc).href,
        name: /<friendlyName>([^<]*)/.exec(xml)?.[1] || /<modelName>([^<]*)/.exec(xml)?.[1] || '路由器',
        localIp: new URL(loc).hostname,
      };
    } catch {}
  }
  return null;
}

async function soap(gw, action, args = {}) {
  const body =
    '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
    `<u:${action} xmlns:u="${gw.service}">` +
    Object.entries(args).map(([k, v]) => `<${k}>${v}</${k}>`).join('') +
    `</u:${action}></s:Body></s:Envelope>`;
  const r = await fetch(gw.control, {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${gw.service}#${action}"` },
    signal: AbortSignal.timeout(4000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(/<errorDescription>([^<]*)/.exec(text)?.[1] || `HTTP ${r.status}`);
  return text;
}

/** 找出這台電腦連到路由器所用的區網 IP。 */
function lanIpFor(gatewayIp) {
  const g = gatewayIp.split('.').map(Number);
  for (const a of Object.values(os.networkInterfaces()).flat()) {
    if (!a || a.family !== 'IPv4' || a.internal) continue;
    const ip = a.address.split('.').map(Number);
    const mask = a.netmask.split('.').map(Number);
    if (ip.every((v, i) => (v & mask[i]) === (g[i] & mask[i]))) return a.address;
  }
  return null;
}

export class Upnp {
  constructor(ports) {
    this.ports = ports; // [起, 迄]
    this.status = { state: 'idle' };
  }

  async start() {
    await this.refresh();
    this.timer = setInterval(() => this.refresh().catch(() => {}), 30 * 60_000);
  }

  async refresh() {
    const gw = await findGateway();
    if (!gw) {
      this.status = { state: 'none', message: '找不到支援 UPnP 的路由器（可能沒開啟）' };
      return this.status;
    }
    const lan = lanIpFor(gw.localIp);
    let externalIp = null;
    try {
      externalIp = /<NewExternalIPAddress>([^<]*)/.exec(await soap(gw, 'GetExternalIPAddress'))?.[1] || null;
    } catch {}
    let mapped = 0;
    let error = null;
    for (let p = this.ports[0]; p <= this.ports[1]; p++) {
      const args = (lease) => ({
        NewRemoteHost: '',
        NewExternalPort: p,
        NewProtocol: 'UDP',
        NewInternalPort: p,
        NewInternalClient: lan,
        NewEnabled: 1,
        NewPortMappingDescription: 'Easy2Link',
        NewLeaseDuration: lease,
      });
      try {
        await soap(gw, 'AddPortMapping', args(3600));
        mapped++;
      } catch (e) {
        try {
          await soap(gw, 'AddPortMapping', args(0)); // 有些路由器只接受永久對應
          mapped++;
        } catch (e2) {
          error = e2.message;
        }
      }
    }
    this.status = {
      state: mapped ? 'ok' : 'failed',
      router: gw.name,
      externalIp,
      cgnat: externalIp ? isPrivateV4(externalIp) : null,
      mapped,
      total: this.ports[1] - this.ports[0] + 1,
      message: mapped ? null : `路由器拒絕開埠：${error}`,
    };
    return this.status;
  }
}

// ---------- STUN ----------
function stunRequest(sock, host, port) {
  return new Promise((resolve, reject) => {
    const tid = randomBytes(12);
    const req = Buffer.concat([Buffer.from([0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42]), tid]);
    const timer = setTimeout(() => {
      sock.off('message', onMsg);
      reject(new Error('逾時'));
    }, 2500);
    function onMsg(m) {
      if (m.length < 20 || !m.subarray(8, 20).equals(tid)) return;
      clearTimeout(timer);
      sock.off('message', onMsg);
      let off = 20;
      while (off + 4 <= m.length) {
        const type = m.readUInt16BE(off);
        const len = m.readUInt16BE(off + 2);
        const v = m.subarray(off + 4, off + 4 + len);
        if (type === 0x0020 && v[1] === 1) {
          // XOR-MAPPED-ADDRESS（IPv4）
          const p = v.readUInt16BE(2) ^ 0x2112;
          const ip = [...v.subarray(4, 8)].map((b, i) => b ^ [0x21, 0x12, 0xa4, 0x42][i]).join('.');
          return resolve({ ip, port: p });
        }
        off += 4 + len + ((4 - (len % 4)) % 4);
      }
      reject(new Error('回應格式錯誤'));
    }
    sock.on('message', onMsg);
    sock.send(req, port, host);
  });
}

/** 用同一個 UDP 埠問兩台 STUN 伺服器：看出對外 IP，以及 NAT 是否每個目的地都換埠（對稱型）。 */
export async function stunCheck() {
  const sock = dgram.createSocket('udp4');
  await new Promise((r) => sock.bind(0, r));
  const results = [];
  try {
    for (const s of STUN_SERVERS) {
      const [host, port] = s.split(':');
      try {
        const { address } = await dns.lookup(host, { family: 4 });
        results.push(await stunRequest(sock, address, Number(port)));
      } catch {}
    }
  } finally {
    sock.close();
  }
  if (!results.length) return { ok: false, message: '無法連到 STUN 伺服器' };
  const ports = new Set(results.map((r) => r.port));
  return {
    ok: true,
    publicIp: results[0].ip,
    cgnat: isPrivateV4(results[0].ip),
    natType: results.length < 2 ? 'unknown' : ports.size === 1 ? 'cone' : 'symmetric',
  };
}

const ps = (cmd, timeout = 15000) =>
  new Promise((resolve, reject) =>
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { timeout, windowsHide: true }, (e, out) =>
      e ? reject(e) : resolve(String(out).trim()),
    ),
  );
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * Windows 防火牆有沒有允許這個 node.exe 連入。
 * 回傳 true／false；防火牆整個關閉或無法判斷時回傳 null。
 */
export async function firewallStatus() {
  if (process.platform !== 'win32') return null;
  try {
    const out = await ps(
      `if (-not (Get-NetFirewallProfile | Where-Object Enabled)) { 'off'; exit }
       @(Get-NetFirewallApplicationFilter -Program ${psq(process.execPath)} -ErrorAction SilentlyContinue | Get-NetFirewallRule |
         Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' }).Count`,
    );
    if (out === 'off') return null;
    return Number(out) > 0;
  } catch {
    return null;
  }
}

/** 跳出 Windows 的系統管理員確認，新增防火牆規則（順便移除改名前的 EmuRemote 規則）。 */
export async function fixFirewall() {
  if (process.platform !== 'win32') throw new Error('只有 Windows 需要');
  const inner =
    `Remove-NetFirewallRule -DisplayName 'EmuRemote' -ErrorAction SilentlyContinue; ` +
    `Remove-NetFirewallRule -DisplayName 'Easy2Link' -ErrorAction SilentlyContinue; ` +
    `New-NetFirewallRule -DisplayName 'Easy2Link' -Direction Inbound -Program ${psq(process.execPath)} -Action Allow -Profile Any | Out-Null`;
  try {
    await ps(`Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-Command',${psq(inner)}`, 120000);
  } catch {
    throw new Error('沒有取得系統管理員同意，防火牆沒有變更');
  }
  return firewallStatus();
}

/** 綜合判斷「在外面能不能直連到這台電腦」。 */
export async function netCheck({ upnp, relays }) {
  const ipv6 = globalIpv6();
  const stun = await stunCheck().catch((e) => ({ ok: false, message: e.message }));
  const up = upnp ? await upnp.refresh().catch((e) => ({ state: 'failed', message: e.message })) : { state: 'off' };
  const relayOk = relays.filter((r) => r.ok).length;
  const firewall = await firewallStatus();

  const items = [];
  if (firewall === false) {
    items.push({ ok: false, text: 'Windows 防火牆還沒開放 Easy2Link：手機和家裡其他電腦可能連不進來（按「開放防火牆」修正）' });
  }
  items.push(
    relayOk
      ? { ok: true, text: `公共中繼站：${relayOk}/${relays.length} 個連線中（用來交換連線資訊）` }
      : { ok: false, text: '連不到任何公共中繼站，手機在外面找不到這台電腦（請確認電腦有網路）' },
  );
  items.push(
    ipv6.length
      ? { ok: true, text: `有公開 IPv6 位址：手機有 IPv6 時（中華電信等）可以直接連線` }
      : { ok: null, text: '沒有公開 IPv6：可以到路由器設定開啟 IPv6，直連成功率會更高' },
  );
  if (up.state === 'ok') {
    items.push(
      up.cgnat
        ? { ok: false, text: `UPnP 已開埠，但路由器對外是電信內部位址（CGNAT），外面還是連不進來` }
        : { ok: true, text: `UPnP 已自動開埠（${up.router}，${up.mapped} 個埠）：IPv4 也能穩定直連` },
    );
  } else {
    items.push({ ok: null, text: `UPnP：${up.message || '未使用'}。到路由器設定開啟 UPnP 可提高 IPv4 直連成功率` });
  }
  if (stun.ok) {
    if (stun.cgnat) items.push({ ok: false, text: 'IPv4 在電信的 CGNAT 後面，IPv4 很難直連，主要要靠 IPv6' });
    else if (stun.natType === 'symmetric') items.push({ ok: false, text: '路由器是「對稱型 NAT」，IPv4 打洞容易失敗' });
    else items.push({ ok: true, text: '路由器 NAT 類型適合打洞，多數手機網路可以用 IPv4 直連' });
  } else {
    items.push({ ok: false, text: `無法檢查 IPv4：${stun.message}` });
  }

  const directV4 = stun.ok && !stun.cgnat && (stun.natType !== 'symmetric' || (up.state === 'ok' && !up.cgnat));
  const summary = !relayOk
    ? { level: 'bad', text: '目前在外面無法連到這台電腦' }
    : ipv6.length && directV4
      ? { level: 'good', text: '在外面可以直接連線（IPv6 與 IPv4 都可以）' }
      : ipv6.length || directV4
        ? { level: 'ok', text: `在外面大多可以直接連線（${ipv6.length ? '靠 IPv6' : '靠 IPv4'}）` }
        : { level: 'bad', text: '在外面可能連不上：沒有 IPv6，IPv4 也不容易打洞' };
  return { summary, items, ipv6: ipv6.length, stun, upnp: up, relays, firewall };
}
