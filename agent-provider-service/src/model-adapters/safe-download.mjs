import { lookup as dnsLookup } from 'node:dns/promises';
import https from 'node:https';
import net, { BlockList } from 'node:net';
import { Readable } from 'node:stream';

/**
 * 模型返回图片 URL 时的安全下载：主机白名单、仅 https、拒绝用户名密码、
 * 全部解析地址必须为公网地址、连接固定到已校验地址（防 DNS 重绑定）、不跟随重定向。
 * IPv4 与 IPv6 分表：Node 的 BlockList 会把 IPv4 映射为 ::ffff:x 匹配 IPv6 规则。
 */
const v4 = new BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
])
  v4.addSubnet(a, p, 'ipv4');
const v6 = new BlockList();
for (const [a, p] of [
  ['::', 127],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
])
  v6.addSubnet(a, p, 'ipv6');

export function isBlockedAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return v4.check(address, 'ipv4');
  if (family === 6) return v6.check(address, 'ipv6');
  return true;
}

/** 白名单：精确匹配，或以 "." 开头时匹配其子域名（不含自身）。 */
export function isAllowedHost(hostname, allow) {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return allow.some((raw) => {
    const e = raw.trim().toLowerCase();
    if (!e) return false;
    return e.startsWith('.') ? host.endsWith(e) && host.length > e.length : host === e;
  });
}

export class UnsafeUrlError extends Error {}

/**
 * 校验后发起 GET，返回 Web Response（不跟随重定向）。
 * @param {string} url
 * @param {{ allowHosts: string[], signal?: AbortSignal, lookup?: (h: string) => Promise<{address: string, family: number}[]> }} opts
 */
export async function safeGet(url, { allowHosts, signal, lookup }) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new UnsafeUrlError('图片地址不合法');
  }
  if (u.protocol !== 'https:' || u.username || u.password)
    throw new UnsafeUrlError('图片地址不安全');
  if (!isAllowedHost(u.hostname, allowHosts)) throw new UnsafeUrlError('图片地址不在下载白名单中');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host)
    ? [{ address: host, family: net.isIP(host) }]
    : await (lookup ?? ((h) => dnsLookup(h, { all: true, verbatim: true })))(host);
  if (addrs.length === 0 || addrs.some((a) => isBlockedAddress(a.address)))
    throw new UnsafeUrlError('图片地址解析到非公网地址');
  const pinned = addrs[0];
  return new Promise((resolve, reject) => {
    const req = https.request(
      u,
      {
        method: 'GET',
        agent: false,
        signal,
        ...(net.isIP(host) ? {} : { servername: host }),
        lookup: (_h, options, cb) =>
          options?.all
            ? cb(null, [{ address: pinned.address, family: pinned.family }])
            : cb(null, pinned.address, pinned.family),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status > 599) {
          res.destroy();
          return reject(new Error(`unexpected status ${status}`));
        }
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) for (const x of v) headers.append(k, x);
          else headers.set(k, String(v));
        }
        const nullBody = status === 204 || status === 205 || status === 304;
        if (nullBody) res.resume();
        resolve(new Response(nullBody ? null : Readable.toWeb(res), { status, headers }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}
