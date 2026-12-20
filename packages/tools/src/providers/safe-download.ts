import { lookup as dnsLookup } from 'node:dns/promises';
import https from 'node:https';
import net, { BlockList } from 'node:net';
import { Readable } from 'node:stream';
import { ToolError, ToolErrorCode } from '../errors';

/**
 * 出站图片下载的 SSRF 防护（04 CR）：
 * - 仅 https，拒绝带用户名密码的地址；
 * - 解析出的全部地址都必须是公网地址（私有、回环、链路本地、保留、组播、NAT64、IPv4 映射等一律拒绝）；
 * - 连接固定到已校验的地址，避免 DNS 重绑定；TLS 仍按原主机名校验证书；
 * - 不跟随重定向（3xx 由调用方拒绝）。
 */
// IPv4 与 IPv6 分开建表：Node 的 BlockList 会把 IPv4 映射成 ::ffff:a.b.c.d 再匹配 IPv6 规则，
// 合在一张表里时 ::ffff:0:0/96 会误拦全部 IPv4
const blocked4 = new BlockList();
const blocked6 = new BlockList();
for (const [addr, prefix] of [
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
] as const)
  blocked4.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [
  ['::', 127], // 未指定地址与回环 ::1
  ['::ffff:0:0', 96], // IPv4 映射
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48],
  ['100::', 64], // 丢弃前缀
  ['2001::', 23], // IETF 协议分配（含 Teredo）
  ['2001:db8::', 32], // 文档
  ['2002::', 16], // 6to4
  ['fc00::', 7], // 唯一本地
  ['fe80::', 10], // 链路本地
  ['fec0::', 10], // 站点本地（已废弃）
  ['ff00::', 8], // 组播
] as const)
  blocked6.addSubnet(addr, prefix, 'ipv6');

/** 不是合法 IP 或不是公网地址时返回 true。 */
export function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return blocked4.check(address, 'ipv4');
  if (family === 6) return blocked6.check(address, 'ipv6');
  return true;
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type HostLookup = (hostname: string) => Promise<ResolvedAddress[]>;

const systemLookup: HostLookup = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

const unsafe = () => new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片地址不安全');

export interface SafeGetOptions {
  signal: AbortSignal;
  /** 测试注入 DNS 解析；默认系统解析。 */
  lookup?: HostLookup;
}

/** 校验目标地址后发起 GET，返回 Web Response（不跟随重定向）。 */
export async function safeHttpsGet(url: string, opts: SafeGetOptions): Promise<Response> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw unsafe();
  }
  if (u.protocol !== 'https:' || u.username || u.password) throw unsafe();
  const host = u.hostname.replace(/^\[|\]$/g, '');
  let addrs: ResolvedAddress[];
  if (net.isIP(host)) addrs = [{ address: host, family: net.isIP(host) }];
  else {
    try {
      addrs = await (opts.lookup ?? systemLookup)(host);
    } catch {
      if (opts.signal.aborted) throw opts.signal.reason;
      throw new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片地址解析失败', true);
    }
  }
  if (addrs.length === 0 || addrs.some((a) => isBlockedAddress(a.address))) throw unsafe();
  return requestPinned(u, addrs[0]!, { signal: opts.signal });
}

/** 把连接固定到给定地址发起 HTTPS GET。导出仅供测试；业务代码请用 safeHttpsGet。 */
export function requestPinned(
  u: URL,
  pinned: ResolvedAddress,
  opts: { signal: AbortSignal; ca?: string | Buffer },
): Promise<Response> {
  const host = u.hostname.replace(/^\[|\]$/g, '');
  return new Promise<Response>((resolve, reject) => {
    const req = https.request(
      u,
      {
        method: 'GET',
        agent: false,
        signal: opts.signal,
        ...(opts.ca ? { ca: opts.ca } : {}),
        ...(net.isIP(host) ? {} : { servername: host }),
        lookup: ((
          _hostname: string,
          options: { all?: boolean },
          cb: (...args: unknown[]) => void,
        ) => {
          if (options?.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
          else cb(null, pinned.address, pinned.family);
        }) as never,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status > 599) {
          res.destroy();
          reject(new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, '图片服务返回格式不正确'));
          return;
        }
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) for (const x of v) headers.append(k, x);
          else headers.set(k, String(v));
        }
        const nullBody = status === 204 || status === 205 || status === 304;
        if (nullBody) res.resume();
        resolve(
          new Response(nullBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
            status,
            headers,
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}
