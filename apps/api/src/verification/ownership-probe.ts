import { readFile } from 'node:fs/promises';
import { Resolver } from 'node:dns/promises';
import { type HostLookup, safeHttpsGet } from '@agent-studio/tools';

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
  /** 出站 GET；默认使用 04 的 SSRF 防护客户端（只允许 https、公网地址、连接绑定已校验 IP、不跟随重定向）。 */
  get?: (url: string, signal: AbortSignal) => Promise<Response>;
  /** 仅测试：替换 DNS 解析，验证私网地址被拒绝。 */
  lookup?: HostLookup;
}

async function readLimited(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > max) throw new ProbeError('挑战文件过大');
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new ProbeError('挑战文件过大');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class SystemOwnershipProbe extends OwnershipProbe {
  constructor(private readonly opts: SystemProbeOptions = {}) {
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
    const signal = AbortSignal.timeout(HTTP_TIMEOUT_MS);
    let res: Response;
    try {
      res = this.opts.get
        ? await this.opts.get(url, signal)
        : await safeHttpsGet(url, {
            signal,
            ...(this.opts.lookup ? { lookup: this.opts.lookup } : {}),
          });
    } catch (err) {
      if (err instanceof ProbeError) throw err;
      if (err instanceof Error && /不安全/.test(err.message))
        throw new ProbeError('挑战文件地址不安全（只允许解析到公网地址的 https 地址）');
      throw new ProbeError('无法获取挑战文件');
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      throw new ProbeError('挑战文件地址发生重定向，平台不跟随重定向');
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new ProbeError(`获取挑战文件返回 HTTP ${res.status}`);
    }
    return (await readLimited(res, CHALLENGE_FILE_MAX_BYTES)).trim();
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
