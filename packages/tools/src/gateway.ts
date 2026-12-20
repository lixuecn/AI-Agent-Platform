import { createHash, randomUUID } from 'node:crypto';
import {
  type ArtifactDescriptor,
  redactObject,
  ToolErrorCode,
  type UsageInput,
} from '@agent-studio/contracts';
import { ToolError } from './errors';
import type { ToolCallRecorder, ToolSettlementEvent } from './recorder';
import type { ToolRegistry } from './registry';
import type { AnyToolDefinition, ToolCheckpoint, ToolCheckpointData } from './types';

/** 文本结果上限（REQ-002.05），超过截断并标注。 */
export const TOOL_RESULT_MAX_BYTES = 32 * 1024;
const ARGS_SUMMARY_MAX = 1024;
/** 幂等占用的租约在工具超时之外多留的时间。 */
const CLAIM_LEASE_MARGIN_MS = 30_000;
/** 中止后底层仍未结束时，心跳续租的最长时间（相对开始执行），之后租约自然过期，避免键永久占用。 */
const HEARTBEAT_MAX_FACTOR = 2;

export interface ToolBudget {
  /**
   * 按 03 价格版本判断本次调用是否在冻结预算内。
   * 预算不足或未配置单价：返回 false，或抛出带 code 的错误（BUDGET_EXCEEDED / INSUFFICIENT_CREDITS / PRICE_NOT_CONFIGURED）。
   * 其他异常视为计费服务暂时不可用，网关返回可重试错误（R1-05）。
   */
  canSpend(usage: UsageInput): Promise<boolean>;
  /** 按幂等键记账：同一键重复调用只记一次（03 REQ-004.04）。 */
  recordUsage(usage: UsageInput, idempotencyKey: string): Promise<void>;
}

/** 已完成调用的结果，连同用量一起保存，重放时可补记账。 */
export interface StoredToolResult {
  output: unknown;
  artifacts: ArtifactDescriptor[];
  usage: UsageInput;
}

export type IdempotencyClaim =
  | { status: 'claimed'; token: string }
  | { status: 'completed'; result: StoredToolResult }
  | { status: 'in_progress' };

/**
 * 有副作用工具的幂等存储（REQ-002.04），持久化实现由 07 注入。
 * - claim 必须原子：同一键只有一个调用者拿到 claimed，并获得唯一所有权令牌；占用在 leaseMs 后过期。
 * - renew / complete / release 必须原子地比较令牌：过期的旧调用不能续租、释放或覆盖新调用的占用（CR）。
 * - 网关在执行前续租并确认所有权，执行期间按租约 1/3 周期心跳续租；续租返回 false 时中止执行（R1-01）。
 */
export interface ToolIdempotencyStore {
  claim(key: string, leaseMs: number): Promise<IdempotencyClaim>;
  /** 延长占用到 now + leaseMs；令牌不匹配（已被接管或已完成）时返回 false。 */
  renew(key: string, token: string, leaseMs: number): Promise<boolean>;
  /** 保存结果；令牌不匹配（占用已被他人接管）时返回 false 且不覆盖。 */
  complete(key: string, token: string, result: StoredToolResult): Promise<boolean>;
  /** 执行未产生副作用时释放占用，允许重试；令牌不匹配时不做任何事。释放不删除检查点。 */
  release(key: string, token: string): Promise<void>;
  /**
   * 保存检查点（持有占用时）：令牌不匹配时返回 false。检查点在 release 后保留，complete 时删除；
   * 持久化实现须设置过期时间（建议不超过 24 小时）与大小上限（04 CR）。
   */
  saveCheckpoint(key: string, token: string, value: ToolCheckpointData): Promise<boolean>;
  /** 读取检查点；没有时返回 null。 */
  loadCheckpoint(key: string): Promise<ToolCheckpointData | null>;
}

type Entry =
  { state: 'running'; token: string; until: number } | { state: 'done'; result: StoredToolResult };

export class InMemoryIdempotencyStore implements ToolIdempotencyStore {
  readonly entries = new Map<string, Entry>();
  readonly checkpoints = new Map<string, ToolCheckpointData>();

  async claim(key: string, leaseMs: number): Promise<IdempotencyClaim> {
    const e = this.entries.get(key);
    if (e?.state === 'done') return { status: 'completed', result: e.result };
    if (e?.state === 'running' && e.until > Date.now()) return { status: 'in_progress' };
    const token = randomUUID();
    this.entries.set(key, { state: 'running', token, until: Date.now() + leaseMs });
    return { status: 'claimed', token };
  }
  async renew(key: string, token: string, leaseMs: number) {
    const e = this.entries.get(key);
    if (e?.state !== 'running' || e.token !== token) return false;
    e.until = Date.now() + leaseMs;
    return true;
  }
  async complete(key: string, token: string, result: StoredToolResult) {
    const e = this.entries.get(key);
    if (e?.state !== 'running' || e.token !== token) return false;
    this.entries.set(key, { state: 'done', result });
    this.checkpoints.delete(key);
    return true;
  }
  async release(key: string, token: string) {
    const e = this.entries.get(key);
    if (e?.state === 'running' && e.token === token) this.entries.delete(key);
  }
  async saveCheckpoint(key: string, token: string, value: ToolCheckpointData) {
    const e = this.entries.get(key);
    if (e?.state !== 'running' || e.token !== token) return false;
    this.checkpoints.set(key, { data: new Uint8Array(value.data), meta: { ...value.meta } });
    return true;
  }
  async loadCheckpoint(key: string) {
    return this.checkpoints.get(key) ?? null;
  }
}

/** 网关调用上下文：授权集合来自 Agent 版本快照，与模型输出无关（REQ-002.01）。 */
export interface ToolCallContext {
  runId: string;
  nodeId: string;
  userId: string;
  allowedToolIds: ReadonlySet<string>;
  signal: AbortSignal;
  /** 数据库中的启用状态（管理员可禁用）。 */
  isToolEnabled(toolId: string): Promise<boolean>;
  /** 运行用户状态正常（未停用）。 */
  isUserActive(): Promise<boolean>;
  budget: ToolBudget;
  recorder: ToolCallRecorder;
  idempotency: ToolIdempotencyStore;
}

export interface ToolCall {
  toolId: string;
  args: unknown;
  /** 运行时为本次调用分配的 ID；缺省自动生成。 */
  callId?: string;
}

type ToolFailure = {
  code: ToolErrorCode;
  message: string;
  retryable: boolean;
  details?: ToolError['details'];
};

export type ToolInvocationResult =
  | {
      ok: true;
      callId: string;
      toolId: string;
      output: unknown;
      artifacts: ArtifactDescriptor[];
      /** 给模型看的文本（JSON，超长截断）。 */
      content: string;
      truncated: boolean;
      /** 工具结果是不可信数据，运行时不得作为系统指令（REQ-002.05）。 */
      untrusted: true;
      cached: boolean;
    }
  | { ok: false; callId: string; toolId: string; error: ToolFailure };

/** 键排序的 JSON，保证同一参数得到同一哈希。 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** 幂等键 `runId:nodeId:toolId:sha256(参数)`：跨重试尝试保持稳定。 */
export function idempotencyKeyOf(
  ctx: Pick<ToolCallContext, 'runId' | 'nodeId'>,
  toolId: string,
  args: unknown,
): string {
  const hash = createHash('sha256').update(canonicalJson(args)).digest('hex');
  return `${ctx.runId}:${ctx.nodeId}:${toolId}:${hash}`;
}

/** 按 UTF-8 字节截断，不切断多字节字符。 */
export function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  return bytes.subarray(0, Math.max(0, maxBytes)).toString('utf8').replace(/�+$/, '');
}

/** 未提供摘要的工具：字符串值只保留长度（键名脱敏无法识别值里的敏感内容）。 */
function maskStrings(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return `<${value.length} 字符>`;
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => maskStrings(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [
      k,
      maskStrings(v, depth + 1),
    ]),
  );
}

/** 参数摘要：工具提供只含元数据的摘要，否则字符串只记长度；再按键名脱敏，按字节截断到 1 KB（REQ-002.06）。 */
export function summarizeArgs(
  def: Pick<AnyToolDefinition, 'summarizeArgs'>,
  args: unknown,
): string {
  const view: unknown = def.summarizeArgs ? def.summarizeArgs(args) : maskStrings(args);
  const text = JSON.stringify(redactObject(view)) ?? '';
  return Buffer.byteLength(text, 'utf8') > ARGS_SUMMARY_MAX
    ? `${truncateUtf8(text, ARGS_SUMMARY_MAX - 3)}…`
    : text;
}

/** 结果序列化为 JSON 文本；超过 32 KB 按字节截断，截断标记计入上限。 */
export function renderContent(output: unknown): { content: string; truncated: boolean } {
  const text = typeof output === 'string' ? output : (JSON.stringify(output) ?? '');
  const total = Buffer.byteLength(text, 'utf8');
  if (total <= TOOL_RESULT_MAX_BYTES) return { content: text, truncated: false };
  const marker = `\n…[结果已截断：原始 ${total} 字节，上限 ${TOOL_RESULT_MAX_BYTES} 字节]`;
  const head = truncateUtf8(text, TOOL_RESULT_MAX_BYTES - Buffer.byteLength(marker, 'utf8'));
  return { content: head + marker, truncated: true };
}

function abortError(ctxSignal: AbortSignal, lost?: AbortSignal): ToolError {
  if (ctxSignal.aborted) return new ToolError(ToolErrorCode.RUN_CANCELLED, '运行已取消');
  if (lost?.aborted) return ownershipLost();
  return new ToolError(ToolErrorCode.TOOL_TIMEOUT, '工具执行超时', true);
}

/** 已付费且结果不可复用时，把可重试错误改为不可自动重试。 */
function notRetryableIf(cond: boolean, e: ToolError): ToolError {
  return cond && e.retryable ? new ToolError(e.code, e.message, false, e.details) : e;
}

function ownershipLost(): ToolError {
  return new ToolError(
    ToolErrorCode.TOOL_EXECUTION_FAILED,
    '调用占用已失效，结果以另一次执行为准，请重试',
    true,
  );
}

function unavailable(): ToolError {
  return new ToolError(ToolErrorCode.TOOL_EXECUTION_FAILED, '依赖服务暂时不可用，请重试', true);
}

/** 业务上的“不可执行”（预算不足、未配置单价）与基础设施故障区分开（R1-05）。 */
function isBudgetRefusal(err: unknown): boolean {
  if (err instanceof ToolError) return err.code === ToolErrorCode.BUDGET_EXCEEDED;
  const code = (err as { code?: unknown } | null)?.code;
  return (
    code === 'BUDGET_EXCEEDED' || code === 'INSUFFICIENT_CREDITS' || code === 'PRICE_NOT_CONFIGURED'
  );
}

function whenAborted(signal: AbortSignal): { promise: Promise<void>; dispose: () => void } {
  let dispose = () => undefined as void;
  const promise = new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = () => resolve();
    signal.addEventListener('abort', onAbort, { once: true });
    dispose = () => signal.removeEventListener('abort', onAbort);
  });
  return { promise, dispose };
}

function toToolError(err: unknown): ToolError {
  if (err instanceof ToolError) return err;
  return new ToolError(ToolErrorCode.TOOL_EXECUTION_FAILED, '工具执行失败');
}

function failureOf(e: ToolError): ToolFailure {
  return {
    code: e.code,
    message: e.message,
    retryable: e.retryable,
    ...(e.details ? { details: e.details } : {}),
  };
}

/** 释放占用：同步抛错与异步失败都不覆盖已有结果；返回是否释放成功（失败时等待租约自然过期）。 */
async function releaseQuietly(ctx: ToolCallContext, key: string, token: string): Promise<boolean> {
  try {
    await ctx.idempotency.release(key, token);
    return true;
  } catch {
    return false;
  }
}

/** 调用记录失败不应改变已发生的执行结果（开始记录失败除外，见 invoke）。 */
async function quietly(fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
  } catch {
    /* 记录器故障由其实现自行告警 */
  }
}

/**
 * 工具网关（04 DES-002）：
 * 取消 → 启用/授权/用户 → 参数 → [有副作用：原子占用幂等键（带所有权令牌），已完成则补记账后重放]
 * → 预算 → 开始记录 → [续租确认所有权] → 再次检查取消 → 执行（超时/取消/失去所有权竞速，期间心跳续租）
 * → 输出校验 → 保存结果与用量 → 记账 → 截断返回。
 * 依赖（启用状态、用户状态、幂等存储、预算）抛出的基础设施异常统一返回可重试的 TOOL_EXECUTION_FAILED。
 */
export class ToolGateway {
  constructor(private readonly registry: ToolRegistry) {}

  async invoke(ctx: ToolCallContext, call: ToolCall): Promise<ToolInvocationResult> {
    const callId = call.callId ?? randomUUID();
    const { toolId } = call;
    const fail = (e: ToolError) => ({ ok: false as const, callId, toolId, error: failureOf(e) });
    const rejectWith = async (e: ToolError) => {
      await quietly(() =>
        ctx.recorder.rejected({ callId, toolId, code: e.code, reason: e.message }),
      );
      return fail(e);
    };
    const reject = (code: ToolErrorCode, reason: string, details?: ToolError['details']) =>
      rejectWith(new ToolError(code, reason, false, details));

    if (ctx.signal.aborted) return reject(ToolErrorCode.RUN_CANCELLED, '运行已取消');

    // 授权只由网关判断：工具存在且启用、在本次运行的授权集合中、用户状态正常
    const def: AnyToolDefinition | undefined = this.registry.get(toolId);
    if (!def || !ctx.allowedToolIds.has(toolId))
      return reject(ToolErrorCode.TOOL_NOT_AUTHORIZED, `无权调用工具：${toolId}`);
    let enabled: boolean;
    let active = false;
    try {
      enabled = await ctx.isToolEnabled(toolId);
      if (enabled) active = await ctx.isUserActive();
    } catch {
      return rejectWith(unavailable());
    }
    if (!enabled) return reject(ToolErrorCode.TOOL_NOT_AUTHORIZED, `无权调用工具：${toolId}`);
    if (!active) return reject(ToolErrorCode.TOOL_NOT_AUTHORIZED, '用户状态异常，拒绝调用工具');

    const parsed = def.input.safeParse(call.args);
    if (!parsed.success) {
      const details = parsed.error.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      }));
      return reject(ToolErrorCode.TOOL_INVALID_ARGS, '工具参数不合法', details);
    }
    const args: unknown = parsed.data;
    const idemKey = def.hasSideEffects ? idempotencyKeyOf(ctx, toolId, args) : null;
    const usageKey = `tool:${idemKey ?? callId}`;
    const lease = def.timeoutMs + CLAIM_LEASE_MARGIN_MS;
    const started = Date.now();
    const argsSummary = summarizeArgs(def, args);
    const startedEvent = {
      callId,
      toolId,
      toolVersion: def.version,
      argsSummary,
      idempotencyKey: idemKey,
    };

    // 有副作用：先原子占用幂等键。已完成的调用直接重放（不再检查预算，已付费），并以同一键补记账
    let token: string | null = null;
    if (idemKey) {
      let claim: IdempotencyClaim;
      try {
        claim = await ctx.idempotency.claim(idemKey, lease);
      } catch {
        return rejectWith(unavailable());
      }
      if (claim.status === 'completed') {
        await quietly(() => ctx.recorder.started(startedEvent));
        return this.settle(ctx, callId, toolId, claim.result, usageKey, started, true);
      }
      if (claim.status === 'in_progress')
        return rejectWith(
          new ToolError(ToolErrorCode.TOOL_EXECUTION_FAILED, '相同调用正在执行，请稍后重试', true),
        );
      token = claim.token;
    }
    // 只在确定没有产生副作用时释放占用；释放失败不覆盖已有结果，租约到期后自然失效
    const release = () =>
      idemKey && token ? releaseQuietly(ctx, idemKey, token) : Promise.resolve(true);

    const estimate = def.usage(args);
    let affordable: boolean;
    try {
      affordable = await ctx.budget.canSpend(estimate);
    } catch (err) {
      if (!isBudgetRefusal(err)) {
        await release();
        return rejectWith(unavailable());
      }
      affordable = false;
    }
    if (!affordable) {
      await release();
      return reject(ToolErrorCode.BUDGET_EXCEEDED, '预算不足或工具未配置单价');
    }

    // 开始记录失败时不执行工具：没有开始记录的调用无法审计（CR）
    try {
      await ctx.recorder.started(startedEvent);
    } catch {
      await release();
      return fail(new ToolError(ToolErrorCode.TOOL_EXECUTION_FAILED, '调用记录失败，请重试', true));
    }

    const recordFailure = (e: ToolError) =>
      quietly(() =>
        ctx.recorder.failed({
          callId,
          toolId,
          durationMs: Date.now() - started,
          code: e.code,
          message: e.message,
          retryable: e.retryable,
        }),
      );
    const failAfterStart = async (e: ToolError) => {
      await recordFailure(e);
      return fail(e);
    };

    // 前置检查耗时可能超过租约：执行前续租并确认所有权，丢失则不执行（R1-01）
    if (idemKey && token) {
      let owned: boolean;
      try {
        owned = await ctx.idempotency.renew(idemKey, token, lease);
      } catch {
        await release();
        return failAfterStart(unavailable());
      }
      if (!owned) return failAfterStart(ownershipLost());
    }
    // 前置检查期间可能已取消：执行前再检查一次，取消后不再发起新调用（R1-02）
    if (ctx.signal.aborted) {
      await release();
      return failAfterStart(abortError(ctx.signal));
    }

    const lost = new AbortController();
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(def.timeoutMs), lost.signal]);
    // 付费状态：工具报告已付费、检查点读到或保存成功（结果可复用）。失败路径据此决定可否自动重试与成本上报
    let paidUsage: UsageInput | null = null;
    let reusable = false;
    const unrecoverableCost = () => (paidUsage !== null && !reusable ? paidUsage : null);
    const checkpoint: ToolCheckpoint | undefined =
      idemKey && token
        ? {
            load: async () => {
              try {
                const value = await ctx.idempotency.loadCheckpoint(idemKey);
                if (value) reusable = true;
                return value;
              } catch {
                throw new ToolError(
                  ToolErrorCode.TOOL_EXECUTION_FAILED,
                  '执行检查点暂时不可读，请稍后重试',
                  true,
                );
              }
            },
            save: async (value) => {
              try {
                const saved = await ctx.idempotency.saveCheckpoint(idemKey, token, value);
                if (saved) reusable = true;
                return saved;
              } catch {
                return false;
              }
            },
          }
        : undefined;
    const exec: Promise<StoredToolResult> = (async () => {
      const result = await def.execute(args, {
        userId: ctx.userId,
        runId: ctx.runId,
        nodeId: ctx.nodeId,
        signal,
        ...(checkpoint ? { checkpoint } : {}),
        markPaid: (usage) => {
          paidUsage ??= usage;
        },
      });
      const out = def.output.safeParse(result.output);
      if (!out.success)
        throw new ToolError(ToolErrorCode.TOOL_EXECUTION_FAILED, '工具返回结果不符合输出定义');
      return {
        output: out.data,
        artifacts: result.artifacts ?? [],
        usage: result.usage ?? estimate,
      };
    })();

    // 执行期间（含中止后底层仍在运行）心跳续租；续租被拒说明占用已被接管，中止执行
    if (idemKey && token) {
      const key = idemKey;
      const own = token;
      const deadline = Date.now() + def.timeoutMs * HEARTBEAT_MAX_FACTOR;
      const timer = setInterval(
        () => {
          if (Date.now() > deadline) return clearInterval(timer);
          // 同步抛错与异步失败都在这里吞掉，不能让定时器回调抛出导致进程退出（R3 P2-01）
          void (async () => {
            try {
              if (!(await ctx.idempotency.renew(key, own, lease))) lost.abort();
            } catch {
              /* 暂时性故障：下一次心跳重试，租约到期前仍有效 */
            }
          })();
        },
        Math.max(1000, Math.floor(lease / 3)),
      );
      timer.unref?.();
      const stop = () => clearInterval(timer);
      exec.then(stop, stop);
    }

    const aborted = whenAborted(signal);
    const outcome = await Promise.race([
      exec.then(
        (v) => ({ kind: 'done' as const, v }),
        (e: unknown) => ({ kind: 'error' as const, e }),
      ),
      aborted.promise.then(() => ({ kind: 'aborted' as const })),
    ]);
    aborted.dispose();

    if (outcome.kind === 'aborted') {
      // 已付费且结果不可复用：超时也不可自动重试，否则会重复付费（04 重开 R2）
      const e = notRetryableIf(unrecoverableCost() !== null, abortError(ctx.signal, lost.signal));
      // 网关先返回，但底层可能仍在执行：保留占用直到底层真正结束，避免重试时重复产生副作用（CR）
      if (idemKey && token)
        this.settleInBackground(ctx, exec, {
          callId,
          toolId,
          idemKey,
          token,
          usageKey,
          unrecoverableCost,
        });
      return failAfterStart(e);
    }
    if (outcome.kind === 'error') {
      // 底层已结束且失败：未完成的副作用可以重试
      const cost = unrecoverableCost();
      const e = notRetryableIf(
        cost !== null,
        signal.aborted && !(outcome.e instanceof ToolError)
          ? abortError(ctx.signal, lost.signal)
          : toToolError(outcome.e),
      );
      await release();
      // 外部付费操作已发生且无法复用：不可自动重试，上报成本供对账，不向用户计费（04 重开）
      if (cost)
        await this.report(ctx, {
          callId,
          toolId,
          idempotencyKey: idemKey ?? '',
          usageKey,
          outcome: 'side_effect_failed',
          usage: cost,
        });
      return failAfterStart(e);
    }

    // 先保存结果与用量，再记账：记账失败时重试会重放结果并以同一键补记，既不重复执行也不漏扣
    if (idemKey && token) {
      let saved: boolean;
      try {
        saved = await ctx.idempotency.complete(idemKey, token, outcome.v);
      } catch {
        // 副作用已发生但结果未能保存：照常记账；记账结束后按实际结果上报（R1-04 / R2 P2-02）
        const key = idemKey;
        return this.settle(ctx, callId, toolId, outcome.v, usageKey, started, false, (billed) =>
          this.report(ctx, {
            callId,
            toolId,
            idempotencyKey: key,
            usageKey,
            outcome: billed ? 'store_failed' : 'store_and_billing_failed',
            usage: outcome.v.usage,
          }),
        );
      }
      // 占用已被另一调用接管：结果以接管者为准，本次不结算（R1-01）
      if (!saved) {
        await this.report(ctx, {
          callId,
          toolId,
          idempotencyKey: idemKey,
          usageKey,
          outcome: 'ownership_lost',
          usage: outcome.v.usage,
        });
        return failAfterStart(ownershipLost());
      }
    }
    return this.settle(ctx, callId, toolId, outcome.v, usageKey, started, false);
  }

  private report(ctx: ToolCallContext, e: ToolSettlementEvent): Promise<void> {
    return quietly(() => ctx.recorder.settlement?.(e));
  }

  /**
   * 中止后底层仍在执行：结束时保存结果并记账（成功）或释放占用（失败）。
   * 每种结局都通过 recorder.settlement 上报；billing_failed / store_failed 携带用量与 usageKey，
   * 由 07 持久化并以同一幂等键重试记账（R1-04）。
   */
  private settleInBackground(
    ctx: ToolCallContext,
    exec: Promise<StoredToolResult>,
    k: {
      callId: string;
      toolId: string;
      idemKey: string;
      token: string;
      usageKey: string;
      unrecoverableCost: () => UsageInput | null;
    },
  ): void {
    const base = {
      callId: k.callId,
      toolId: k.toolId,
      idempotencyKey: k.idemKey,
      usageKey: k.usageKey,
    };
    exec.then(
      async (stored) => {
        let saved: boolean | 'error';
        try {
          saved = await ctx.idempotency.complete(k.idemKey, k.token, stored);
        } catch {
          saved = 'error';
        }
        if (saved === false)
          return this.report(ctx, { ...base, outcome: 'ownership_lost', usage: stored.usage });
        try {
          await ctx.budget.recordUsage(stored.usage, k.usageKey);
        } catch {
          return this.report(ctx, {
            ...base,
            outcome: saved === true ? 'billing_failed' : 'store_and_billing_failed',
            usage: stored.usage,
          });
        }
        return this.report(ctx, {
          ...base,
          outcome: saved === true ? 'completed' : 'store_failed',
          usage: stored.usage,
        });
      },
      async () => {
        const released = await releaseQuietly(ctx, k.idemKey, k.token);
        // 中止后底层失败但外部付费操作已发生且无法复用：同样上报成本（04 重开）
        const cost = k.unrecoverableCost();
        if (cost) await this.report(ctx, { ...base, outcome: 'side_effect_failed', usage: cost });
        await this.report(ctx, {
          ...base,
          outcome: released ? 'released' : 'release_failed',
          usage: null,
        });
      },
    );
  }

  private async settle(
    ctx: ToolCallContext,
    callId: string,
    toolId: string,
    stored: StoredToolResult,
    usageKey: string,
    started: number,
    cached: boolean,
    onBilling?: (billed: boolean) => Promise<void>,
  ): Promise<ToolInvocationResult> {
    try {
      await ctx.budget.recordUsage(stored.usage, usageKey);
      await onBilling?.(true);
    } catch {
      await onBilling?.(false);
      const e = new ToolError(ToolErrorCode.TOOL_EXECUTION_FAILED, '用量记账失败，请重试', true);
      await quietly(() =>
        ctx.recorder.failed({
          callId,
          toolId,
          durationMs: Date.now() - started,
          code: e.code,
          message: e.message,
          retryable: true,
        }),
      );
      return { ok: false, callId, toolId, error: failureOf(e) };
    }
    const { content, truncated } = renderContent(stored.output);
    await quietly(() =>
      ctx.recorder.succeeded({
        callId,
        toolId,
        durationMs: Date.now() - started,
        usage: cached ? null : stored.usage,
        cached,
        truncated,
      }),
    );
    return {
      ok: true,
      callId,
      toolId,
      output: stored.output,
      artifacts: stored.artifacts,
      content,
      truncated,
      untrusted: true,
      cached,
    };
  }
}
