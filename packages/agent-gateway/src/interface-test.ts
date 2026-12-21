import { randomUUID } from 'node:crypto';
import { createAgentProtocolSchemas, PROTOCOL_VERSION } from '@agent-studio/contracts';
import { buildInvocationBody, buildHeaders, statusUrl } from './adapters/marketplace-http-v1';
import { AgentGateway, isIdempotent } from './gateway';
import { redactValue } from './redact';
import { schemaIssues } from './schema';
import { OutboundError } from './transport/errors';
import type { SafeHttpClient } from './transport/safe-client';
import type {
  GatewayTarget,
  InvocationOutcome,
  InvocationSucceeded,
  InvokeParams,
  StatusOutcome,
} from './types';

export type InterfaceTestMode = 'contract' | 'sample';
export type CheckStatus = 'passed' | 'failed' | 'skipped';

export interface InterfaceTestCheck {
  id: string;
  name: string;
  status: CheckStatus;
  detail?: string;
}

export interface InterfaceTestReport {
  mode: InterfaceTestMode;
  passed: boolean;
  /** 服务返回的结果是否标注为模拟（mock）；未拿到结果时为 null */
  simulated: boolean | null;
  durationMs: number;
  items: InterfaceTestCheck[];
  /** 脱敏后的执行请求与结果摘要 */
  request: unknown;
  response: unknown;
}

export interface InterfaceTestOptions {
  client: SafeHttpClient;
  target: GatewayTarget;
  healthUrl: string;
  token: string;
  /** 开发者提供的非敏感样例输入 */
  input: Record<string, unknown>;
  mode: InterfaceTestMode;
  /** 总时限，默认 min(timeoutSeconds, 120) 秒 */
  budgetMs?: number;
  /** 调用方取消（如测试锁失效） */
  signal?: AbortSignal;
}

/** 测试的总时限上限（用户决定：同步请求内完成，最多 120 秒）。 */
export const INTERFACE_TEST_MAX_MS = 120_000;
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_MAX_BYTES = 64 * 1024;

const stable = (o: InvocationSucceeded['output']) =>
  JSON.stringify({
    text: o.text,
    artifacts: o.artifacts.map((a) => [a.type, a.mimeType, a.name ?? null, a.size ?? null]),
  });

/** JSON 语义的规范化序列化（对象键排序），用于判断两份输入是否等价。 */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

/**
 * 构造“同键不同输入”：逐个字段尝试改动（字符串追加/替换末字符/换枚举值，数字 ±1，布尔取反），
 * 只返回仍符合 inputSchema 的候选；构造不出时返回 null（该项不适用，不归咎服务方）。
 */
function alteredInput(
  input: Record<string, unknown>,
  schema: unknown,
): Record<string, unknown> | null {
  const props =
    ((schema ?? {}) as { properties?: Record<string, { enum?: unknown[] }> }).properties ?? {};
  for (const [key, v] of Object.entries(input)) {
    const candidates: unknown[] = [...(props[key]?.enum ?? [])];
    if (typeof v === 'string')
      candidates.push(
        `${v}（输入已变更）`,
        `${v.slice(0, -1)}${v.endsWith('x') ? 'y' : 'x'}`,
        v.length > 1 ? v.slice(0, -1) : 'x',
      );
    else if (typeof v === 'number') candidates.push(v + 1, v - 1);
    else if (typeof v === 'boolean') candidates.push(!v);
    const original = canonical(v);
    for (const c of candidates) {
      if (canonical(c) === original) continue;
      const next = { ...input, [key]: c };
      if (schemaIssues(schema, next).length === 0) return next;
    }
  }
  return null;
}

/**
 * 开发者接口测试（09 REQ-004，FR-04）：逐项检查健康、鉴权、Schema、超时、错误结构、幂等与异步状态。
 * 执行类检查走与正式调用相同的网关路径；结果与摘要已脱敏，可直接保存。
 */
export async function runInterfaceTest(opts: InterfaceTestOptions): Promise<InterfaceTestReport> {
  const started = Date.now();
  const { client, target, token, mode } = opts;
  const budget = Math.min(
    opts.budgetMs ?? Math.min(target.timeoutSeconds * 1000, INTERFACE_TEST_MAX_MS),
    INTERFACE_TEST_MAX_MS,
  );
  const deadline = started + budget;
  const remaining = () => deadline - Date.now();
  // 绝对截止：贯穿健康检查、执行、轮询、重放等全部请求，到点即中止实际连接
  const signal = opts.signal
    ? AbortSignal.any([AbortSignal.timeout(budget), opts.signal])
    : AbortSignal.timeout(budget);
  const isHttpV1 = target.protocolVersion === PROTOCOL_VERSION;
  const schemas = createAgentProtocolSchemas({ allowInsecureUrls: client.policy.allowInsecure });
  const gateway = new AgentGateway({
    client,
    credentials: { resolve: async () => ({ authType: 'bearer', secret: { reveal: () => token } }) },
  });
  const items: InterfaceTestCheck[] = [];
  const add = (id: string, name: string, status: CheckStatus, detail?: string) =>
    items.push({
      id,
      name,
      status,
      ...(detail ? { detail: redactValue(detail, [token]) as string } : {}),
    });
  const outOfTime = () => remaining() <= 0 || signal.aborted;

  const params = (
    input: Record<string, unknown>,
    invocationId = `test_${randomUUID()}`,
  ): InvokeParams => ({
    target,
    invocationId,
    idempotencyKey: invocationId,
    requestId: `test_req_${randomUUID()}`,
    input,
    jobId: 'interface-test',
    runId: `test_run_${randomUUID()}`,
    nodeId: 'interface-test',
    outboundConsent: true,
    signal,
  });
  const describe = (o: InvocationOutcome | StatusOutcome) =>
    o.kind === 'failed'
      ? `${o.code}：${o.message}${o.agentError ? `（服务方：${o.agentError.code} ${o.agentError.message}）` : ''}`
      : o.kind;

  /** 原始请求（鉴权、错误结构、不存在的任务）：同样经过受控出站。 */
  const raw = async (
    method: 'GET' | 'POST',
    url: string,
    headers: Record<string, string>,
    body?: unknown,
  ) => {
    try {
      const res = await client.request({
        method,
        url,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        timeoutMs: Math.max(1, Math.min(PROBE_TIMEOUT_MS, remaining())),
        maxBytes: PROBE_MAX_BYTES,
        signal,
      });
      let json: unknown;
      try {
        json = res.body.length ? JSON.parse(res.body.toString('utf8')) : undefined;
      } catch {
        json = undefined;
      }
      return { status: res.status, json };
    } catch (err) {
      throw new Error(err instanceof OutboundError ? err.message : '请求失败', { cause: err });
    }
  };
  const check = async (id: string, name: string, fn: () => Promise<string | void>) => {
    if (outOfTime()) return add(id, name, 'failed', '超出测试时限');
    try {
      add(id, name, 'passed', (await fn()) ?? undefined);
    } catch (err) {
      add(id, name, 'failed', err instanceof Error ? err.message : String(err));
    }
  };
  const notApplicable = (id: string, name: string, why: string) => add(id, name, 'skipped', why);

  // 1. 健康检查（不带凭据）
  if (mode === 'contract')
    await check('health', '健康检查', async () => {
      const r = await raw('GET', opts.healthUrl, { accept: 'application/json' });
      if (r.status !== 200) throw new Error(`健康检查应返回 200，实际 ${r.status}`);
      if (isHttpV1 && !schemas.health.safeParse(r.json).success)
        throw new Error('健康响应应为 {"status":"ok","protocolVersion":"marketplace-http-v1"}');
    });

  // 2. 鉴权：缺少与错误凭据都必须被拒绝（AT-06）
  const authBody = () =>
    isHttpV1
      ? buildInvocationBody(params(opts.input))
      : { messages: [{ role: 'user', content: 'interface-test' }] };
  if (mode === 'contract') {
    const expectRejected = async (headers: Record<string, string>) => {
      const r = await raw('POST', target.executeUrl, headers, authBody());
      if (r.status !== 401 && r.status !== 403) throw new Error(`应返回 401/403，实际 ${r.status}`);
    };
    await check('auth.missing', '缺少凭据被拒绝', () =>
      expectRejected({
        'content-type': 'application/json',
        'x-request-id': `test_${randomUUID()}`,
      }),
    );
    await check('auth.invalid', '错误凭据被拒绝', () =>
      expectRejected({
        ...buildHeaders(`invalid-${randomUUID()}`, `test_${randomUUID()}`, `test_${randomUUID()}`),
      }),
    );
  }

  // 3. 输入 Schema（平台侧）
  const inputIssues = schemaIssues(target.inputSchema, opts.input);
  add(
    'input.schema',
    '样例输入符合 inputSchema',
    inputIssues.length ? 'failed' : 'passed',
    inputIssues.join('；') || undefined,
  );

  // 4. 执行（同步结果或异步受理），并检查时限与输出
  const first = params(opts.input);
  let outcome: InvocationOutcome | null = null;
  let final: InvocationOutcome | StatusOutcome | null = null;
  let executeMs = 0;
  if (inputIssues.length) notApplicable('execute', '调用服务', '样例输入不合法');
  else
    await check(
      'execute',
      target.executionMode === 'async' ? '异步受理（202）' : '同步调用（200）',
      async () => {
        const t0 = Date.now();
        outcome = await gateway.invoke(first);
        executeMs = Date.now() - t0;
        const expected = target.executionMode === 'async' ? 'accepted' : 'succeeded';
        if (outcome.kind !== expected) throw new Error(describe(outcome));
        return `耗时 ${executeMs} ms`;
      },
    );
  const got = outcome as InvocationOutcome | null;
  if (got?.kind === 'succeeded') final = got;

  if (target.executionMode === 'sync')
    add(
      'timeout',
      `在 ${target.timeoutSeconds} 秒时限内完成`,
      !got
        ? 'skipped'
        : got.kind === 'failed' &&
            (got.code === 'AGENT_TIMEOUT' || got.code === 'INVOCATION_ABORTED')
          ? 'failed'
          : 'passed',
      got ? `耗时 ${executeMs} ms` : '未执行',
    );

  // 5. 异步：按注册模板轮询到终态
  if (target.executionMode === 'async') {
    if (got?.kind !== 'accepted')
      notApplicable('async.status', '状态查询直至终态', '异步受理未通过');
    else {
      const accepted = got;
      await check('async.status', '状态查询直至终态', async () => {
        const seen: string[] = [];
        for (let i = 0; ; i += 1) {
          if (outOfTime())
            throw new Error(`未在测试时限内到达终态（经历 ${seen.join(' → ') || '无'}）`);
          const s = await gateway.queryStatus({
            target,
            invocationId: first.invocationId,
            externalTaskId: accepted.externalTaskId,
            requestId: `test_poll_${i}`,
            signal,
          });
          if (s.kind === 'running') {
            seen.push(s.status);
            await new Promise((r) =>
              setTimeout(r, Math.min(accepted.pollAfterMs, 1000, Math.max(0, remaining()))),
            );
            continue;
          }
          final = s;
          if (s.kind !== 'succeeded') throw new Error(describe(s));
          return `经历 ${[...seen, 'SUCCEEDED'].join(' → ')}`;
        }
      });
    }
  }

  // 6. 输出 Schema
  const fin = final as InvocationOutcome | StatusOutcome | null;
  if (fin?.kind === 'succeeded')
    add('output.schema', '输出符合 outputSchema 与允许的产物类型', 'passed');
  else if (got?.kind === 'failed' && got.code === 'AGENT_OUTPUT_INVALID')
    add('output.schema', '输出符合 outputSchema 与允许的产物类型', 'failed', got.message);
  else if (fin?.kind === 'failed' && fin.code === 'AGENT_OUTPUT_INVALID')
    add('output.schema', '输出符合 outputSchema 与允许的产物类型', 'failed', fin.message);
  else notApplicable('output.schema', '输出符合 outputSchema 与允许的产物类型', '未拿到成功结果');

  // 7. 幂等、错误结构、不存在的任务（仅 contract 模式、marketplace-http-v1）
  if (mode === 'contract') {
    if (!isHttpV1) {
      for (const [id, name] of [
        ['idempotency.replay', '同键同输入重放'],
        ['idempotency.conflict', '同键不同输入返回 409'],
        ['error.structure', '非法请求返回协议错误结构'],
      ])
        notApplicable(id!, name!, 'legacy-messages 协议不要求');
    } else {
      if (!isIdempotent(target)) {
        notApplicable('idempotency.replay', '同键同输入重放', '服务声明不支持幂等');
        notApplicable('idempotency.conflict', '同键不同输入返回 409', '服务声明不支持幂等');
      } else if (!got || got.kind === 'failed') {
        notApplicable('idempotency.replay', '同键同输入重放', '首次调用未通过');
        notApplicable('idempotency.conflict', '同键不同输入返回 409', '首次调用未通过');
      } else {
        const firstOutcome = got;
        await check('idempotency.replay', '同键同输入重放', async () => {
          const again = await gateway.invoke({ ...first, requestId: `test_req_${randomUUID()}` });
          if (firstOutcome.kind === 'accepted') {
            if (again.kind !== 'accepted') throw new Error(describe(again));
            if (again.externalTaskId !== firstOutcome.externalTaskId)
              throw new Error('重复受理返回了不同的 externalTaskId（疑似重复创建任务）');
          } else if (firstOutcome.kind === 'succeeded') {
            if (again.kind !== 'succeeded') throw new Error(describe(again));
            if (stable(again.output) !== stable(firstOutcome.output))
              throw new Error('重放返回了不同的输出（疑似重复执行）');
          }
        });
        const changed = alteredInput(opts.input, target.inputSchema);
        if (!changed)
          notApplicable(
            'idempotency.conflict',
            '同键不同输入返回 409',
            '无法构造另一份符合 inputSchema 的输入',
          );
        else
          await check('idempotency.conflict', '同键不同输入返回 409', async () => {
            const r = await gateway.invoke({
              ...first,
              input: changed,
              requestId: `test_req_${randomUUID()}`,
            });
            if (!(r.kind === 'failed' && r.class === 'CONFLICT'))
              throw new Error(`应返回 409，实际 ${describe(r)}`);
            // 与 05 契约测试一致：409 必须带协议错误结构
            if (!r.agentError) throw new Error('409 响应不符合协议错误结构');
          });
      }
      await check('error.structure', '非法请求返回 4xx 与协议错误结构', async () => {
        const id = `test_${randomUUID()}`;
        const r = await raw(
          'POST',
          target.executeUrl,
          buildHeaders(token, `test_${randomUUID()}`, id),
          {
            ...buildInvocationBody(params(opts.input, id)),
            input: 'invalid',
          },
        );
        if (r.status !== 400 && r.status !== 422)
          throw new Error(`应返回 400/422，实际 ${r.status}`);
        const f = schemas.failure.safeParse(r.json);
        if (!f.success) throw new Error('错误响应不符合协议错误结构');
        if (f.data.error.retryable) throw new Error('输入错误不应标记为可重试');
      });
      if (target.executionMode === 'async' && target.statusUrlTemplate)
        await check('async.not_found', '查询不存在的任务返回 404', async () => {
          const r = await raw(
            'GET',
            statusUrl(target.statusUrlTemplate!, `missing_${randomUUID()}`),
            {
              authorization: `Bearer ${token}`,
              'x-request-id': `test_${randomUUID()}`,
            },
          );
          if (r.status !== 404) throw new Error(`应返回 404，实际 ${r.status}`);
        });
    }
  }

  const resultOutcome = fin ?? got;
  return {
    mode,
    passed: items.every((i) => i.status !== 'failed'),
    simulated: resultOutcome?.kind === 'succeeded' ? resultOutcome.simulated : null,
    durationMs: Date.now() - started,
    items,
    request: redactValue(
      {
        method: 'POST',
        url: target.executeUrl,
        headers: { authorization: 'Bearer [REDACTED]', 'idempotency-key': first.idempotencyKey },
        body: isHttpV1
          ? buildInvocationBody(first)
          : { messages: [{ role: 'user', content: '…' }] },
      },
      [token],
    ),
    response: resultOutcome ? redactValue(resultOutcome, [token]) : null,
  };
}
