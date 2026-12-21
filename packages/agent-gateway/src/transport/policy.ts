import net, { BlockList } from 'node:net';
import { isBlockedAddress } from '@agent-studio/tools';
import { OutboundError } from './errors';

/**
 * 出站策略（09 REQ-001）。生产：只允许 https、默认端口 443、公网地址。
 * 本地开发（07 的 AGENT_ALLOW_INSECURE_ENDPOINTS，非生产）：允许 http、任意端口，
 * 以及回环与私有网段；云 metadata、链路本地、未指定地址等始终拒绝。
 */
export interface OutboundPolicy {
  allowInsecure: boolean;
}

export const SECURE_POLICY: OutboundPolicy = { allowInsecure: false };

/** 开发模式额外放行的网段（只放行这些，其余禁止网段照旧拒绝）。 */
const devAllowed4 = new BlockList();
const devAllowed6 = new BlockList();
for (const [addr, prefix] of [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const)
  devAllowed4.addSubnet(addr, prefix, 'ipv4');
devAllowed6.addAddress('::1', 'ipv6');
devAllowed6.addSubnet('fc00::', 7, 'ipv6');

/** 云厂商 metadata 地址：任何模式都拒绝。 */
const METADATA = new Set(['169.254.169.254', 'fd00:ec2::254']);

/** IPv4 映射的 IPv6（::ffff:a.b.c.d / ::ffff:7f00:1）转回 IPv4 再判定。 */
function unmapIPv4(address: string): string {
  const lower = address.toLowerCase();
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted) return dotted[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return address;
}

/** 地址是否允许连接。 */
export function isAddressAllowed(address: string, policy: OutboundPolicy): boolean {
  const addr = unmapIPv4(address);
  const family = net.isIP(addr);
  if (!family) return false;
  if (METADATA.has(addr.toLowerCase())) return false;
  if (!isBlockedAddress(addr)) return true;
  if (!policy.allowInsecure) return false;
  return family === 4 ? devAllowed4.check(addr, 'ipv4') : devAllowed6.check(addr, 'ipv6');
}

/** 解析并检查地址字面量部分（协议、端口、用户信息）。返回规范化 URL。 */
export function checkUrl(raw: string, policy: OutboundPolicy): URL {
  let u: URL;
  try {
    // WHATWG URL 会把十进制、八进制、十六进制 IPv4 写法规范化为点分十进制
    u = new URL(raw);
  } catch {
    throw new OutboundError('URL_REJECTED', '地址格式不正确', false);
  }
  if (u.username || u.password)
    throw new OutboundError('URL_REJECTED', '地址不能包含用户名或密码', false);
  if (u.protocol === 'https:') {
    if (!policy.allowInsecure && u.port !== '')
      throw new OutboundError('URL_REJECTED', '只允许 443 端口', false);
  } else if (u.protocol === 'http:') {
    if (!policy.allowInsecure) throw new OutboundError('URL_REJECTED', '只允许 https 地址', false);
  } else {
    throw new OutboundError('URL_REJECTED', `不支持的协议 ${u.protocol}`, false);
  }
  if (!u.hostname) throw new OutboundError('URL_REJECTED', '地址缺少主机名', false);
  return u;
}
