import { randomUUID } from 'node:crypto';
import { createAgentProtocolSchemas, pollDelayMs, PROTOCOL_VERSION } from '@agent-studio/contracts';
import { buildInvocationBody, buildHeaders, statusUrl } from './adapters/marketplace-http-v1';
import { AgentGateway, isIdempotent } from './gateway';
import { redactValue } from './redact';
import { schemaIssues } from './schema';
import { OutboundError } from './transport/errors';
import type { SafeHttpClient } from './transport/safe-client';
import type {
  GatewayTarget,
  InvocationFailure,
  InvocationOutcome,
  InvocationSucceeded,
  InvokeParams,
  StatusOutcome,
} from './types';

export type InterfaceTestMode = 'contract' | 'sample';
/** pending：异步任务的端到端结果转入后台等待（2026-12-25 长任务支持） */
export type CheckStatus = 'passed' | 'failed' | 'skipped' | 'pending';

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
  /** 异步任务在协议测试内未到终态：交给后台继续查询的信息（不含凭据） */
  pendingE2e: PendingE2e | null;
}

export interface PendingE2e {
  invocationId: string;
  externalTaskId: string;
  pollAfterMs: number;
  /** 协议测试期间观察到的状态 */
  seen: string[];
}

/**
 * 端到端阶段保存的状态（API 写入测试记录、Worker 后台查询读取；不含凭据）：
 * 凭据由 Worker 按主机与测试记录的凭据版本重新解析，版本不一致即结束。
 */
export interface E2eState extends PendingE2e {
  target: GatewayTarget;
  host: string;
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
  /** 异步受理后在协议测试内等待终态的时间，默认 PROTOCOL_STATUS_WINDOW_MS（测试可调小） */
  statusWindowMs?: number;
}

/** 协议测试的总时限上限（用户决定：同步请求内完成，最多 120 秒）。 */
export const INTERFACE_TEST_MAX_MS = 120_000;
/** 异步受理后在协议测试内等待终态的最长时间；之后转入后台端到端（2026-12-25 长任务支持） */
export const PROTOCOL_STATUS_WINDOW_MS = 15_000;

export const E2E_ITEM = {
  terminal: 'async.terminal',
  output: 'output.schema',
} as const;
const OUTPUT_NAME = '输出符合 outputSchema 与允许的产物类型';
/** 后台端到端最后一次查询与截止时间之间至少留的余量 */
export const E2E_FINAL_MARGIN_MS = 1_000;

/**
 * 端到端下一次查询的延迟（API 首次排期与 Worker 后续排期共用，CR I-03）：
 * 按 pollDelayMs 退避，但不晚于截止前 E2E_FINAL_MARGIN_MS，保证到期前还有一次有效查询；
 * 剩余期限已不足时返回 null（应直接结束，不再排期）。
 */
export function e2eDelayMs(
  pollAfterMs: number,
  pollNo: number,
  deadlineMs: number,
  now = Date.now(),
): number | null {
  const left = deadlineMs - now;
  if (left <= 0) return null;
  return Math.max(0, Math.min(pollDelayMs(pollAfterMs, pollNo), left - E2E_FINAL_MARGIN_MS));
}
const terminalName = (timeoutSeconds: number) => `异步任务在 ${timeoutSeconds} 秒内完成`;

/** 失败结果的可读说明（不含凭据；调用方仍需脱敏）。 */
export function describeOutcome(o: InvocationOutcome | StatusOutcome): string {
  return o.kind === 'failed'
    ? `${o.code}：${o.message}${o.agentError ? `（服务方：${o.agentError.code} ${o.agentError.message}）` : ''}`
    : o.kind;
}

/** 状态查询拿到的是合法终态（任务本身的成败不影响“状态查询格式”这一项） */
const isTerminal = (s: StatusOutcome) =>
  s.kind === 'succeeded' ||
  (s.kind === 'failed' &&
    (s.code === 'AGENT_TASK_FAILED' ||
      s.code === 'AGENT_TASK_CANCELLED' ||
      s.code === 'AGENT_OUTPUT_INVALID'));

export type E2eResult =
  | { kind: 'outcome'; outcome: InvocationSucceeded | InvocationFailure; elapsedMs: number }
  | { kind: 'ended'; reason: string };

/**
 * 端到端结果写回逐项结果（协议测试内到达终态、以及 Worker 后台查询共用）：
 * 终态项与输出项按结果改写，其余项不变；返回新的逐项结果与总结论。
 */
export function settleE2eItems(
  items: InterfaceTestCheck[],
  result: E2eResult,
): { items: InterfaceTestCheck[]; passed: boolean } {
  const next = items.map((item): InterfaceTestCheck => {
    if (item.id !== E2E_ITEM.terminal && item.id !== E2E_ITEM.output) return item;
    const base = { id: item.id, name: item.name };
    if (result.kind === 'ended')
      return item.id === E2E_ITEM.terminal
        ? { ...base, status: 'failed', detail: result.reason }
        : { ...base, status: 'skipped', detail: '未拿到成功结果' };
    const o = result.outcome;
    const reached = o.kind === 'succeeded' || isTerminal(o);
    if (item.id === E2E_ITEM.terminal)
      return reached && o.kind === 'succeeded'
        ? { ...base, status: 'passed', detail: `耗时 ${(result.elapsedMs / 1000).toFixed(1)} 秒` }
        : reached && o.code === 'AGENT_OUTPUT_INVALID'
          ? {
              ...base,
              status: 'passed',
              detail: `耗时 ${(result.elapsedMs / 1000).toFixed(1)} 秒（输出不合法）`,
            }
          : { ...base, status: 'failed', detail: describeOutcome(o) };
    if (o.kind === 'succeeded') return { ...base, status: 'passed' };
    if (o.code === 'AGENT_OUTPUT_INVALID') return { ...base, status: 'failed', detail: o.message };
    return { ...base, status: 'skipped', detail: '未拿到成功结果' };
  });
  return {
    items: next,
    passed: next.every((i) => i.status === 'passed' || i.status === 'skipped'),
  };
}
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
  const describe = describeOutcome;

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

  // 5. 异步：协议测试内只确认状态查询格式；短时间内未到终态的交给后台端到端（长任务支持）
  let pendingE2e: PendingE2e | null = null;
  if (target.executionMode === 'async') {
    if (got?.kind !== 'accepted') {
      notApplicable('async.status', '状态查询格式', '异步受理未通过');
      notApplicable(E2E_ITEM.terminal, terminalName(target.timeoutSeconds), '异步受理未通过');
    } else {
      const accepted = got;
      const seen: string[] = [];
      let statusOk = false;
      await check('async.status', '状态查询格式', async () => {
        // 服务方回显平台凭据作为任务标识：该标识要持久化并用于后续查询，不能脱敏替换，直接判不合格（CR I-04）
        if (accepted.externalTaskId.includes(token))
          throw new Error('服务方返回的任务标识包含平台凭据，不能保存或用于后续查询');
        const windowEnd =
          Date.now() +
          Math.min(opts.statusWindowMs ?? PROTOCOL_STATUS_WINDOW_MS, Math.max(0, remaining()));
        const toPending = (status: string) => {
          statusOk = true;
          return `当前 ${status}，平台将在后台等待终态`;
        };
        for (let i = 0; ; i += 1) {
          if (outOfTime()) throw new Error('超出测试时限');
          const left = windowEnd - Date.now();
          // 窗口用尽：已观察到合法状态即转入后台，不再发起查询（CR I-02）
          if (left <= 0 && seen.length > 0) return toPending(seen[seen.length - 1]!);
          // 每次查询受窗口约束；首次查询至少给 1 秒，避免窗口为 0 时无法观察状态
          const windowSignal = AbortSignal.timeout(Math.max(left, seen.length ? 1 : 1000));
          let s: StatusOutcome;
          try {
            s = await gateway.queryStatus({
              target,
              invocationId: first.invocationId,
              externalTaskId: accepted.externalTaskId,
              requestId: `test_poll_${i}`,
              signal: AbortSignal.any([signal, windowSignal]),
            });
          } catch (err) {
            if (windowSignal.aborted && !signal.aborted && seen.length > 0)
              return toPending(seen[seen.length - 1]!);
            throw err;
          }
          if (s.kind === 'running') {
            seen.push(s.status);
            const wait = windowEnd - Date.now();
            if (wait <= 0) return toPending(s.status);
            await new Promise((r) => setTimeout(r, Math.min(accepted.pollAfterMs, 1000, wait)));
            continue;
          }
          // 窗口截止中止的查询：已有合法状态时转入后台
          if (windowSignal.aborted && !signal.aborted && seen.length > 0)
            return toPending(seen[seen.length - 1]!);
          if (!isTerminal(s)) throw new Error(describe(s));
          final = s;
          statusOk = true;
          return `经历 ${[...seen, s.kind === 'succeeded' ? 'SUCCEEDED' : s.code].join(' → ')}`;
        }
      });
      const fin5 = final as StatusOutcome | null;
      if (fin5 && fin5.kind !== 'running')
        add(E2E_ITEM.terminal, terminalName(target.timeoutSeconds), 'pending');
      else if (statusOk) {
        add(
          E2E_ITEM.terminal,
          terminalName(target.timeoutSeconds),
          'pending',
          '后台等待终态，结果稍后更新',
        );
        pendingE2e = {
          invocationId: first.invocationId,
          externalTaskId: accepted.externalTaskId,
          pollAfterMs: accepted.pollAfterMs,
          seen,
        };
      } else
        notApplicable(E2E_ITEM.terminal, terminalName(target.timeoutSeconds), '状态查询未通过');
    }
  }

  // 6. 输出 Schema（异步在协议测试内到终态时，终态项与输出项由 settleE2eItems 统一改写）
  const fin = final as InvocationOutcome | StatusOutcome | null;
  if (pendingE2e) add(E2E_ITEM.output, OUTPUT_NAME, 'pending', '等待端到端结果');
  else if (fin?.kind === 'succeeded') add(E2E_ITEM.output, OUTPUT_NAME, 'passed');
  else if (got?.kind === 'failed' && got.code === 'AGENT_OUTPUT_INVALID')
    add(E2E_ITEM.output, OUTPUT_NAME, 'failed', got.message);
  else if (fin?.kind === 'failed' && fin.code === 'AGENT_OUTPUT_INVALID')
    add(E2E_ITEM.output, OUTPUT_NAME, 'failed', fin.message);
  else notApplicable(E2E_ITEM.output, OUTPUT_NAME, '未拿到成功结果');
  if (
    target.executionMode === 'async' &&
    fin &&
    (fin.kind === 'succeeded' || fin.kind === 'failed') &&
    items.some((i) => i.id === E2E_ITEM.terminal && i.status === 'pending')
  ) {
    const settled = settleE2eItems(items, {
      kind: 'outcome',
      outcome: fin,
      elapsedMs: Date.now() - started,
    });
    items.splice(0, items.length, ...settled.items);
  }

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
    passed: items.every((i) => i.status === 'passed' || i.status === 'skipped'),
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
    pendingE2e,
  };
}
