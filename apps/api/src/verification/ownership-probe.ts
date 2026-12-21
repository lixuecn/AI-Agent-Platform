import { readFile } from 'node:fs/promises';
import { Resolver } from 'node:dns/promises';
import { OutboundError, type SafeHttpClient } from '@agent-studio/agent-gateway';

/** 探测失败（找不到记录、文件不可取、地址不安全等）；message 可直接展示给开发者。 */
export class ProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProbeError';
  }
}

/**
 * 归属验证的外部探测端口（08 DES-001）：读取 DNS TXT 记录、获取挑战文件。
 * 测试与 E2E 替换为桩，生产使用 SystemOwnershipProbe。
 */
export abstract class OwnershipProbe {
  /** 返回记录名下的全部 TXT 值（每条记录的分段已拼接）；没有记录返回空数组。 */
  abstract txtRecords(name: string): Promise<string[]>;
  /** 获取挑战文件内容（已去掉首尾空白）。 */
  abstract challengeFile(url: string): Promise<string>;
}

const DNS_TIMEOUT_MS = 3000;
const HTTP_TIMEOUT_MS = 5000;
/** 挑战文件最大字节数 */
export const CHALLENGE_FILE_MAX_BYTES = 4096;

const NO_RECORD = new Set(['ENOTFOUND', 'ENODATA', 'ENOTIMP', 'NXDOMAIN']);

export interface SystemProbeOptions {
  resolveTxt?: (name: string) => Promise<string[][]>;
  /** 09 受控出站客户端（与网关共用）：公网地址、连接绑定已校验 IP、不跟随重定向、响应限额。 */
  client: SafeHttpClient;
}

export class SystemOwnershipProbe extends OwnershipProbe {
  constructor(private readonly opts: SystemProbeOptions) {
    super();
  }

  async txtRecords(name: string): Promise<string[]> {
    const resolve =
      this.opts.resolveTxt ??
      ((n: string) => new Resolver({ timeout: DNS_TIMEOUT_MS, tries: 2 }).resolveTxt(n));
    try {
      return (await resolve(name)).map((chunks) => chunks.join(''));
    } catch (err) {
      const code = (err as { code?: string }).code ?? '';
      if (NO_RECORD.has(code)) return [];
      throw new ProbeError('DNS 查询失败，请稍后重试');
    }
  }

  async challengeFile(url: string): Promise<string> {
    let res;
    try {
      res = await this.opts.client.request({
        method: 'GET',
        url,
        timeoutMs: HTTP_TIMEOUT_MS,
        maxBytes: CHALLENGE_FILE_MAX_BYTES,
      });
    } catch (err) {
      if (err instanceof OutboundError) {
        if (err.code === 'URL_REJECTED' || err.code === 'ADDRESS_REJECTED')
          throw new ProbeError('挑战文件地址不安全（只允许解析到公网地址的 https 地址）');
        if (err.code === 'REDIRECT')
          throw new ProbeError('挑战文件地址发生重定向，平台不跟随重定向');
        if (err.code === 'RESPONSE_TOO_LARGE') throw new ProbeError('挑战文件过大');
      }
      throw new ProbeError('无法获取挑战文件');
    }
    if (res.status !== 200) throw new ProbeError(`获取挑战文件返回 HTTP ${res.status}`);
    return res.body.toString('utf8').trim();
  }
}

/**
 * 非生产环境的桩：每次读取 JSON 文件 `{"dns": {记录名: [值]}, "http": {地址: 内容}}`。
 * E2E 先把页面展示的挑战值写入文件，再触发检查，真实走一遍内容比对。
 */
export class FileStubOwnershipProbe extends OwnershipProbe {
  constructor(private readonly file: string) {
    super();
  }

  private async load(): Promise<{ dns?: Record<string, string[]>; http?: Record<string, string> }> {
    try {
      return JSON.parse(await readFile(this.file, 'utf8'));
    } catch {
      return {};
    }
  }

  async txtRecords(name: string): Promise<string[]> {
    return (await this.load()).dns?.[name] ?? [];
  }

  async challengeFile(url: string): Promise<string> {
    const body = (await this.load()).http?.[url];
    if (body === undefined) throw new ProbeError('获取挑战文件返回 HTTP 404');
    return body.trim();
  }
}
