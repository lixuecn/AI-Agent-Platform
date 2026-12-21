import { lookup as dnsLookup } from 'node:dns/promises';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { OutboundError } from './errors';
import { checkUrl, isAddressAllowed, type OutboundPolicy } from './policy';

export interface ResolvedAddress {
  address: string;
  family: number;
}
export type HostLookup = (hostname: string) => Promise<ResolvedAddress[]>;

const systemLookup: HostLookup = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/** 响应体上限（09 REQ-001）：执行与状态查询 1 MB，产物 20 MB。 */
export const MAX_CALL_RESPONSE_BYTES = 1024 * 1024;
export const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;

export interface OutboundRequest {
  method: 'GET' | 'POST';
  url: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** 总时长上限（连接 + 发送 + 读取完整响应） */
  timeoutMs: number;
  /** 响应体字节上限；超过立即中止读取 */
  maxBytes: number;
  signal?: AbortSignal;
}

export interface OutboundResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export interface SafeHttpClientOptions {
  policy: OutboundPolicy;
  /** 测试注入 DNS 解析 */
  lookup?: HostLookup;
  /** 测试注入受信任的 CA（自签名 https 服务器） */
  ca?: string | Buffer;
  /** 连接建立超时，默认 5 秒 */
  connectTimeoutMs?: number;
}

/**
 * 平台唯一的受控出站客户端（09 REQ-001，PRD §12.1）：接口测试、健康检查、调用、轮询、归属验证与产物下载共用。
 * - 解析全部 A/AAAA 记录，任一地址不允许即拒绝；
 * - 连接固定到已校验的地址（自定义 lookup），防 DNS 重绑定；TLS 仍按原主机名做 SNI 与证书校验；
 * - 不跟随重定向；总时长与响应大小受限，流式截断。
 */
export class SafeHttpClient {
  private readonly lookupFn: HostLookup;
  private readonly connectTimeoutMs: number;

  constructor(private readonly opts: SafeHttpClientOptions) {
    this.lookupFn = opts.lookup ?? systemLookup;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 5_000;
  }

  get policy(): OutboundPolicy {
    return this.opts.policy;
  }

  /** 只做地址检查（不发请求），供注册、展示前的预检使用。 */
  async resolveAllowed(raw: string): Promise<{ url: URL; address: ResolvedAddress }> {
    const url = checkUrl(raw, this.opts.policy);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    let addrs: ResolvedAddress[];
    if (net.isIP(host)) addrs = [{ address: host, family: net.isIP(host) }];
    else {
      try {
        addrs = await this.lookupFn(host);
      } catch {
        throw new OutboundError('DNS_FAILED', `无法解析主机 ${host}`, false);
      }
    }
    if (addrs.length === 0) throw new OutboundError('DNS_FAILED', `无法解析主机 ${host}`, false);
    if (addrs.some((a) => !isAddressAllowed(a.address, this.opts.policy)))
      throw new OutboundError('ADDRESS_REJECTED', `主机 ${host} 解析到不允许访问的地址`, false);
    return { url, address: addrs[0]! };
  }

  async request(req: OutboundRequest): Promise<OutboundResponse> {
    if (req.signal?.aborted) throw new OutboundError('ABORTED', '请求已取消', false);
    const deadline = Date.now() + req.timeoutMs;
    // DNS 解析同样受总时限与取消信号约束；超时或取消后的解析结果不会触发连接
    const { url, address } = await this.withinDeadline(this.resolveAllowed(req.url), req);
    const remaining = deadline - Date.now();
    if (req.signal?.aborted) throw new OutboundError('ABORTED', '请求已取消', false);
    if (remaining <= 0)
      throw new OutboundError('TIMEOUT', `请求超时（${req.timeoutMs} ms）`, false);
    return this.send(url, address, { ...req, timeoutMs: remaining });
  }

  private withinDeadline<T>(work: Promise<T>, req: OutboundRequest): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        done();
        reject(new OutboundError('TIMEOUT', `请求超时（${req.timeoutMs} ms）`, false));
      }, req.timeoutMs);
      const onAbort = () => {
        done();
        reject(new OutboundError('ABORTED', '请求已取消', false));
      };
      const done = () => {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
      };
      req.signal?.addEventListener('abort', onAbort, { once: true });
      work.then(
        (v) => {
          done();
          resolve(v);
        },
        (e: unknown) => {
          done();
          reject(e as Error);
        },
      );
    });
  }

  private send(url: URL, pinned: ResolvedAddress, req: OutboundRequest): Promise<OutboundResponse> {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const lib = url.protocol === 'https:' ? https : http;
    return new Promise<OutboundResponse>((resolve, reject) => {
      /**
       * 连接（https 为 TLS 握手）建立后即视为请求可能已发出：此后的重置、超时、写入异常都不能证明对端未收到。
       * 只有连接建立前的失败（拒绝连接、不可达、握手前超时）才判定为未发送。
       */
      let sent = false;
      let settled = false;
      const fail = (err: OutboundError) => {
        if (settled) return;
        settled = true;
        cleanup();
        r.destroy();
        reject(err);
      };
      const timer = setTimeout(
        () => fail(new OutboundError('TIMEOUT', `请求超时（${req.timeoutMs} ms）`, sent)),
        req.timeoutMs,
      );
      const onAbort = () => fail(new OutboundError('ABORTED', '请求已取消', sent));
      req.signal?.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
      };

      const headers: Record<string, string> = { ...req.headers };
      if (req.body !== undefined) headers['content-length'] = String(Buffer.byteLength(req.body));
      const r = lib.request(url, {
        method: req.method,
        headers,
        agent: false,
        ...(lib === https
          ? {
              ...(this.opts.ca ? { ca: this.opts.ca } : {}),
              ...(net.isIP(host) ? {} : { servername: host }),
            }
          : {}),
        // 连接固定到已校验的地址：不再进行第二次解析
        lookup: ((_h: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => {
          if (options?.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
          else cb(null, pinned.address, pinned.family);
        }) as never,
      });
      r.setTimeout(this.connectTimeoutMs);
      r.on('socket', (socket) => {
        socket.once(lib === https ? 'secureConnect' : 'connect', () => {
          sent = true;
          r.setTimeout(0);
        });
      });
      r.on('timeout', () =>
        fail(new OutboundError(sent ? 'TIMEOUT' : 'CONNECT_FAILED', '连接超时', sent)),
      );
      r.on('error', () => {
        fail(
          new OutboundError(
            sent ? 'NETWORK_ERROR' : 'CONNECT_FAILED',
            sent ? '连接中断' : '无法连接到服务',
            sent,
          ),
        );
      });
      r.on('response', (res: IncomingMessage) => {
        sent = true;
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          fail(new OutboundError('REDIRECT', `服务返回重定向 ${status}，平台不跟随重定向`, true));
          return;
        }
        const declared = Number(res.headers['content-length'] ?? 0);
        if (declared > req.maxBytes) {
          fail(new OutboundError('RESPONSE_TOO_LARGE', `响应超过 ${req.maxBytes} 字节`, true));
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > req.maxBytes) {
            fail(new OutboundError('RESPONSE_TOO_LARGE', `响应超过 ${req.maxBytes} 字节`, true));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', () => fail(new OutboundError('NETWORK_ERROR', '读取响应中断', true)));
        res.on('aborted', () => fail(new OutboundError('NETWORK_ERROR', '读取响应中断', true)));
        res.on('end', () => {
          if (settled) return;
          if (!res.complete) {
            fail(new OutboundError('NETWORK_ERROR', '读取响应中断', true));
            return;
          }
          settled = true;
          cleanup();
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers))
            if (v !== undefined) out[k] = Array.isArray(v) ? v.join(', ') : String(v);
          resolve({ status, headers: out, body: Buffer.concat(chunks) });
        });
      });
      if (req.body !== undefined) r.write(req.body);
      r.end();
    });
  }
}
