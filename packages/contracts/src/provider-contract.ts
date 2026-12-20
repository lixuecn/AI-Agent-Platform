import type { z } from 'zod';
import {
  agentProtocolSchemas,
  createAgentProtocolSchemas,
  invocationRequestSchema,
  PROTOCOL_VERSION,
  TERMINAL_INVOCATION_STATUSES,
} from './agent-protocol';

/**
 * 服务方协议一致性检查（05 REQ-006）：对显式给定的服务地址依次检查健康、认证、同步、异步、
 * 幂等与错误结构。只访问给定地址，不扫描网络，也不下载产物。09 的接口测试复用本模块。
 */
export interface ProviderContractOptions {
  baseUrl: string;
  token: string;
  /** 同步能力名（路径 /agents/:capability/tasks），默认 copywriter。 */
  syncCapability?: string;
  syncInput?: Record<string, unknown>;
  /** 异步能力名，默认 image；为 null 时跳过异步检查。 */
  asyncCapability?: string | null;
  asyncInput?: Record<string, unknown>;
  /** 应被服务方拒绝的输入，默认 `{ prompt: '' }`。 */
  invalidInput?: Record<string, unknown>;
  /**
   * 本地受控测试模式：允许 http 的 baseUrl 与产物地址，且 http 只允许回环、私有网段或单标签主机名
   * （如 Docker 网络中的 provider）。默认只允许 https，避免凭据经明文发送。
   */
  allowInsecureUrls?: boolean;
  /** 轮询异步任务到终态的总时限，默认 60 秒。 */
  pollTimeoutMs?: number;
  /** 单个请求超时，默认 30 秒。 */
  requestTimeoutMs?: number;
  /** 单个响应体的字节上限，默认 8 MiB；超限立即中止读取并判为失败。 */
  maxResponseBytes?: number;
  fetchImpl?: typeof fetch;
}

export interface ContractCheck {
  id: string;
  name: string;
  ok: boolean;
  skipped?: boolean;
  detail?: string;
}

interface HttpResult {
  status: number;
  body: unknown;
}

/** http 只允许发往受控开发地址：回环、私有网段、.localhost 与单标签主机名。 */
export function isLocalDevelopmentHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1') return true;
  if (!h.includes('.') && !h.includes(':')) return true; // 单标签：Docker 服务名等
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** 结果说明会打印到终端与 CI 日志：去掉传入的 Token、Bearer 值与常见密钥格式，并截断。 */
function redactDetail(detail: string, token: string): string {
  let s = detail;
  if (token) s = s.split(token).join('[REDACTED]');
  return s
    .replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .slice(0, 500);
}

/** 有上限地读取响应体（不信任 Content-Length，按实际读取量累计）。 */
async function readBounded(res: Response, max: number, what: string): Promise<string> {
  if (Number(res.headers.get('content-length') ?? 0) > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`响应体超过 ${max} 字节（${what}）`);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`响应体超过 ${max} 字节（${what}）`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    all.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

function describeIssues(err: z.ZodError): string {
  return err.issues
    .slice(0, 3)
    .map((i) => `${i.path.join('.') || '(根)'}：${i.message}`)
    .join('；');
}

const stableOutput = (o: z.infer<typeof agentProtocolSchemas.output>) => ({
  text: o.text,
  simulated: o.simulated ?? false,
  artifacts: o.artifacts.map((a) => [a.type, a.mimeType, a.name ?? null, a.size ?? null]),
});

const randomId = (prefix: string) => `${prefix}_${globalThis.crypto.randomUUID()}`;

export async function runProviderContract(opts: ProviderContractOptions): Promise<ContractCheck[]> {
  const base = new URL(opts.baseUrl);
  if (base.protocol !== 'https:' && base.protocol !== 'http:')
    throw new Error('baseUrl 必须是 http(s) 地址');
  if (base.username || base.password) throw new Error('baseUrl 不能包含用户名或密码');
  // 在发出任何请求之前拒绝明文地址（PRD §8：生产必须 HTTPS，本地例外需显式开启）
  if (base.protocol === 'http:') {
    if (!opts.allowInsecureUrls)
      throw new Error('baseUrl 必须是 https；本地测试请显式开启 allowInsecureUrls（--allow-http）');
    if (!isLocalDevelopmentHost(base.hostname))
      throw new Error('http 只允许用于本地开发地址（回环、私有网段或单标签主机名）');
  }
  const root = base.href.replace(/\/$/, '');
  const schemas = createAgentProtocolSchemas({ allowInsecureUrls: opts.allowInsecureUrls });
  const fetchImpl = opts.fetchImpl ?? fetch;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
  const maxResponseBytes = opts.maxResponseBytes ?? 8 * 1024 * 1024;
  const syncCap = opts.syncCapability ?? 'copywriter';
  const asyncCap = opts.asyncCapability === undefined ? 'image' : opts.asyncCapability;
  const syncInput = opts.syncInput ?? { prompt: '契约测试：为咖啡店写一句标语' };
  const asyncInput = opts.asyncInput ?? { prompt: '契约测试：一只暖色调的卡通小猫' };
  const invalidInput = opts.invalidInput ?? { prompt: '' };
  const results: ContractCheck[] = [];

  const record = (id: string, name: string, fn: () => Promise<string | void>) =>
    fn().then(
      (detail) => {
        results.push({
          id,
          name,
          ok: true,
          ...(detail ? { detail: redactDetail(detail, opts.token) } : {}),
        });
        return true;
      },
      (err: unknown) => {
        results.push({
          id,
          name,
          ok: false,
          detail: redactDetail(err instanceof Error ? err.message : String(err), opts.token),
        });
        return false;
      },
    );
  const skip = (id: string, name: string, reason: string) =>
    results.push({ id, name, ok: false, skipped: true, detail: `未执行：${reason}` });

  async function http(
    method: 'GET' | 'POST',
    path: string,
    {
      body,
      token = opts.token,
      timeoutMs = requestTimeoutMs,
    }: { body?: unknown; token?: string | null; timeoutMs?: number } = {},
  ): Promise<HttpResult> {
    const headers: Record<string, string> = { 'x-request-id': randomId('contract_req') };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      const inv = (body as { invocationId?: string }).invocationId;
      if (inv) headers['idempotency-key'] = inv;
    }
    let res: Response;
    try {
      res = await fetchImpl(`${root}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
      });
    } catch (err) {
      throw new Error(
        `请求失败（${method} ${path}）：${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    const text = await readBounded(res, maxResponseBytes, `${method} ${path}`);
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
    return { status: res.status, body: parsed };
  }

  function expectStatus(r: HttpResult, expected: number[], what: string) {
    if (!expected.includes(r.status))
      throw new Error(`${what}应返回 HTTP ${expected.join('/')}，实际 ${r.status}`);
  }
  function expectSchema<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new Error(`${what}结构不符合协议：${describeIssues(parsed.error)}`);
    return parsed.data;
  }

  const request = (input: Record<string, unknown>, invocationId = randomId('contract_inv')) => {
    const body = {
      protocolVersion: PROTOCOL_VERSION,
      jobId: randomId('contract_job'),
      runId: randomId('contract_run'),
      nodeId: 'contract',
      invocationId,
      agentVersion: 1,
      input,
      attachments: [],
      limits: { timeoutSeconds: Math.ceil((opts.pollTimeoutMs ?? 60_000) / 1000) },
      callback: null,
    };
    invocationRequestSchema.parse(body);
    return body;
  };
  const tasksPath = (cap: string) => `/agents/${encodeURIComponent(cap)}/tasks`;

  // 1. 健康检查
  await record('health', '健康检查 GET /health', async () => {
    const r = await http('GET', '/health', { token: null });
    expectStatus(r, [200], '健康检查');
    expectSchema(schemas.health, r.body, '健康响应');
  });

  // 2. 认证失败
  const unauthorized = async (token: string | null, what: string) => {
    const r = await http('POST', tasksPath(syncCap), { body: request(syncInput), token });
    expectStatus(r, [401], what);
    if (r.body !== undefined) expectSchema(schemas.failure, r.body, `${what}的错误`);
  };
  await record('auth.missing', '缺少访问凭据返回 401', () => unauthorized(null, '缺少凭据时'));
  await record('auth.invalid', '错误访问凭据返回 401', () =>
    unauthorized(`invalid-${globalThis.crypto.randomUUID()}`, '错误凭据时'),
  );

  // 3. 同步任务、重放与冲突
  const syncReq = request(syncInput);
  let firstSync: z.infer<typeof agentProtocolSchemas.syncResult> | undefined;
  const syncOk = await record('sync.success', `同步任务 POST ${tasksPath(syncCap)}`, async () => {
    const r = await http('POST', tasksPath(syncCap), { body: syncReq });
    expectStatus(r, [200], '同步任务');
    const v = expectSchema(schemas.syncResult, r.body, '同步结果');
    if (v.invocationId !== syncReq.invocationId)
      throw new Error('同步结果的 invocationId 与请求不一致');
    firstSync = v;
    return v.output.simulated ? '结果标注为模拟（simulated）' : undefined;
  });
  if (syncOk) {
    await record('sync.replay', '同键同输入重放同一结果', async () => {
      const r = await http('POST', tasksPath(syncCap), { body: syncReq });
      expectStatus(r, [200], '重放请求');
      const v = expectSchema(schemas.syncResult, r.body, '重放结果');
      if (v.invocationId !== syncReq.invocationId)
        throw new Error('重放结果的 invocationId 与请求不一致');
      // 比较稳定字段：产物地址可能是重新签发的短期链接，只比较类型、MIME、名称与大小
      if (
        JSON.stringify(stableOutput(v.output)) !== JSON.stringify(stableOutput(firstSync!.output))
      )
        throw new Error('重放返回了不同的输出（疑似重复执行）');
    });
    await record('idempotency.conflict', '同键不同输入返回 409', async () => {
      const changed = {
        ...syncReq,
        input: { ...syncInput, prompt: `${String(syncInput.prompt ?? '')}（输入已变更）` },
      };
      const r = await http('POST', tasksPath(syncCap), { body: changed });
      expectStatus(r, [409], '幂等冲突');
      expectSchema(schemas.failure, r.body, '冲突错误');
    });
  } else {
    skip('sync.replay', '同键同输入重放同一结果', '同步任务未通过');
    skip('idempotency.conflict', '同键不同输入返回 409', '同步任务未通过');
  }

  // 4. 异步受理、重放与轮询至终态
  if (asyncCap) {
    const asyncReq = request(asyncInput);
    let taskId: string | undefined;
    const accepted = await record(
      'async.accepted',
      `异步受理 POST ${tasksPath(asyncCap)}`,
      async () => {
        const r = await http('POST', tasksPath(asyncCap), { body: asyncReq });
        expectStatus(r, [202], '异步受理');
        const v = expectSchema(schemas.asyncAccepted, r.body, '受理结果');
        if (v.invocationId !== asyncReq.invocationId)
          throw new Error('受理结果的 invocationId 与请求不一致');
        taskId = v.externalTaskId;
      },
    );
    if (accepted && taskId) {
      const id = taskId;
      await record('async.replay', '同键重复受理返回同一 externalTaskId', async () => {
        const r = await http('POST', tasksPath(asyncCap), { body: asyncReq });
        // PRD §8.1：同键重复请求应可靠返回同一受理结果
        expectStatus(r, [202], '重复受理');
        const v = expectSchema(schemas.asyncAccepted, r.body, '重复受理结果');
        if (v.invocationId !== asyncReq.invocationId)
          throw new Error('重复受理结果的 invocationId 与请求不一致');
        if (v.externalTaskId !== id)
          throw new Error('重复受理返回了不同的 externalTaskId（疑似重复创建任务）');
      });
      await record('async.status', '状态查询直至终态', async () => {
        const deadline = Date.now() + (opts.pollTimeoutMs ?? 60_000);
        const seen = new Set<string>();
        for (;;) {
          // 每轮请求都受剩余预算约束：超过总时限的终态也不算通过
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new Error('轮询超时，未在时限内到达终态');
          const r = await http('GET', `${tasksPath(asyncCap)}/${encodeURIComponent(id)}`, {
            timeoutMs: Math.min(requestTimeoutMs, remaining),
          });
          if (Date.now() > deadline) throw new Error('轮询超时，状态响应晚于时限');
          expectStatus(r, [200], '状态查询');
          const v = expectSchema(schemas.taskStatus, r.body, '状态');
          if (v.externalTaskId !== id || v.invocationId !== asyncReq.invocationId)
            throw new Error('状态中的 externalTaskId / invocationId 与受理结果不一致');
          seen.add(v.status);
          if (TERMINAL_INVOCATION_STATUSES.includes(v.status)) {
            if (v.status !== 'SUCCEEDED')
              throw new Error(
                `任务以 ${v.status} 结束${'error' in v && v.error ? `：${v.error.code} ${v.error.message}` : ''}`,
              );
            return `经历状态 ${[...seen].join(' → ')}，产物 ${v.output.artifacts.length} 个`;
          }
          const left = deadline - Date.now();
          if (left <= 0) throw new Error(`轮询超时，最后状态 ${v.status}`);
          await new Promise((res) => setTimeout(res, Math.min(300, left)));
        }
      });
    } else {
      skip('async.replay', '同键重复受理返回同一 externalTaskId', '异步受理未通过');
      skip('async.status', '状态查询直至终态', '异步受理未通过');
    }
    await record('async.not_found', '查询不存在的任务返回 404', async () => {
      const r = await http('GET', `${tasksPath(asyncCap)}/${randomId('contract_missing')}`);
      expectStatus(r, [404], '查询不存在的任务');
    });
  }

  // 5. 错误结构
  await record('error.structure', '非法输入返回 4xx 与协议错误结构', async () => {
    const req = request(invalidInput);
    const r = await http('POST', tasksPath(syncCap), { body: req });
    expectStatus(r, [400, 422], '非法输入');
    const v = expectSchema(schemas.failure, r.body, '错误');
    if (v.error.retryable) throw new Error('输入错误不应标记为可重试');
  });

  return results;
}
