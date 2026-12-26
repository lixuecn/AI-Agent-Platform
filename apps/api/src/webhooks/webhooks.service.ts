import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  createAgentProtocolSchemas,
  ErrorCode,
  type RotateWebhookSecretInput,
  STREAM_DELTA_LIMITS,
  WEBHOOK_LIMITS,
  WEBHOOK_SIGNATURE_PATTERN,
  type WebhookEvent,
  webhookEventIdSchema,
  type WebhookSecretCreated,
  type WebhookSecretView,
  webhookUrlFor,
} from '@agent-studio/contracts';
import { verifyWebhookSignature, webhookTimestampValid } from '@agent-studio/agent-gateway';
import { credentials, type Prisma, runs, webhooks } from '@agent-studio/database';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { assertAccessible } from '../auth/ownership.js';
import { AppException } from '../common/errors/app-exception.js';
import { RateLimiter, rateKey } from '../common/rate-limiter.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';

/** 单个 Agent 每分钟最多接收的回调请求数（含验签失败的请求） */
export const WEBHOOK_RATE_PER_MINUTE = 600;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 状态尚未写入 externalTaskId 的调用：受理响应与回调竞争，服务方稍后重投即可（20 D-04） */
const NOT_YET_ACCEPTED = ['PREPARED', 'SENT', 'RETRY_WAIT'];

export interface WebhookHeaders {
  eventId?: string;
  timestamp?: string;
  signature?: string;
}

export interface WebhookReceipt {
  received: true;
  duplicate: boolean;
}

/**
 * 20 签名回调（REQ-001～REQ-003）。
 * 接收端只做验证与入库：验签 → 时间窗 → 事件结构 → 归属与 Invocation 对应关系 → 写 Inbox（agent_id + event_id 去重）
 * 并在同一事务写 Outbox，然后返回 2xx。状态推进由 Worker 处理（终态以查询确认，D-01）。
 * 验证失败一律返回同一条说明，不区分签名错误、密钥不存在或调用不属于该 Agent。
 */
@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);
  private readonly wrapper: credentials.KeyWrapper | null;
  private readonly schemas: ReturnType<typeof createAgentProtocolSchemas>;
  private readonly publicApiBaseUrl: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
    @Inject(ENV) env: Env,
  ) {
    this.wrapper = env.CREDENTIALS_MASTER_KEY
      ? credentials.createEnvKeyWrapper(env.CREDENTIALS_MASTER_KEY)
      : null;
    // 本地受控测试模式允许 http 产物地址（与网关一致）
    this.schemas = createAgentProtocolSchemas({
      allowInsecureUrls: env.NODE_ENV !== 'production' && env.AGENT_ALLOW_INSECURE_ENDPOINTS,
    });
    this.publicApiBaseUrl = env.PUBLIC_API_BASE_URL;
  }

  private get db() {
    return this.prisma.client;
  }

  private requireWrapper(): credentials.KeyWrapper {
    if (!this.wrapper)
      throw new AppException(
        ErrorCode.SERVICE_UNAVAILABLE,
        '回调功能未配置（缺少 CREDENTIALS_MASTER_KEY）',
      );
    return this.wrapper;
  }

  // ───────────── 回调密钥（REQ-001） ─────────────

  private async ownedAgent(user: Pick<AuthUser, 'id' | 'roles'>, agentId: string) {
    const agent = await this.db.agent.findUnique({ where: { id: agentId } });
    return assertAccessible(agent ? { ...agent, ownerId: agent.developerId } : null, user);
  }

  private toView(agentId: string, s: webhooks.WebhookSecretSummary): WebhookSecretView {
    return {
      webhookUrl: webhookUrlFor(this.publicApiBaseUrl, agentId),
      version: s.version,
      current: s.current && {
        version: s.current.version,
        maskedTail: s.current.maskedTail,
        createdAt: s.current.createdAt.toISOString(),
      },
      previous: s.previous && {
        version: s.previous.version,
        maskedTail: s.previous.maskedTail,
        validUntil: s.previous.validUntil.toISOString(),
      },
    };
  }

  async viewSecret(user: AuthUser, rawId: string): Promise<WebhookSecretView> {
    // 地址、AAD、限流键一律用数据库返回的规范 UUID（路径允许大写，CR A-02）
    const { id: agentId } = await this.ownedAgent(user, rawId);
    return this.toView(agentId, await webhooks.webhookSecretSummary(this.db, agentId));
  }

  /** 生成或轮换：明文只在本次响应中返回；审计只记版本号，不记密钥。 */
  async rotateSecret(
    user: AuthUser,
    rawId: string,
    input: RotateWebhookSecretInput,
  ): Promise<WebhookSecretCreated> {
    const agent = await this.ownedAgent(user, rawId);
    const agentId = agent.id;
    const wrapper = this.requireWrapper();
    const profile = await this.db.developerProfile.findUnique({ where: { userId: user.id } });
    if (profile?.status !== 'APPROVED')
      throw new AppException(ErrorCode.FORBIDDEN, '开发者身份无效，不能配置回调密钥');
    if (agent.status === 'DISABLED')
      throw new AppException(ErrorCode.CONFLICT, '服务已被禁用，不能修改回调密钥');
    const result = await this.db.$transaction(async (tx) => {
      let r: Awaited<ReturnType<typeof webhooks.rotateWebhookSecret>>;
      try {
        r = await webhooks.rotateWebhookSecret(tx, wrapper, {
          agentId,
          userId: user.id,
          expectedVersion: input.expectedVersion,
        });
      } catch (err) {
        if (err instanceof webhooks.WebhookSecretConflictError)
          throw new AppException(ErrorCode.CONFLICT, err.message);
        throw err;
      }
      await this.audit.record(
        {
          actorId: user.id,
          action: r.rotated ? 'agent_webhook_secret.rotate' : 'agent_webhook_secret.create',
          resourceType: 'agent',
          resourceId: agentId,
          metadata: {
            version: r.summary.version,
            ...(r.summary.previous
              ? { previousValidUntil: r.summary.previous.validUntil.toISOString() }
              : {}),
          },
        },
        tx,
      );
      return r;
    });
    return { ...this.toView(agentId, result.summary), secret: result.secret };
  }

  // ───────────── 接收（REQ-002） ─────────────

  async receive(
    rawAgentId: string,
    h: WebhookHeaders,
    raw: Buffer,
    tooLarge: boolean,
  ): Promise<WebhookReceipt> {
    const denied = () => new AppException(ErrorCode.UNAUTHENTICATED, '回调验证失败');
    const invalid = () => new AppException(ErrorCode.VALIDATION_FAILED, '回调请求无效');
    if (!UUID.test(rawAgentId)) throw denied();
    // 规范为小写：与签名密钥的 AAD、调用归属比较、限流键一致（CR A-02）
    const agentId = rawAgentId.toLowerCase();
    const { count } = await this.limiter.hit(rateKey('webhook', agentId), 60);
    if (count > WEBHOOK_RATE_PER_MINUTE)
      throw new AppException(ErrorCode.RATE_LIMITED, '回调请求过于频繁，请稍后重投');
    if (tooLarge)
      throw new AppException(ErrorCode.VALIDATION_FAILED, '回调请求体过大', undefined, 413);
    const eventId = h.eventId ?? '';
    const timestamp = h.timestamp ?? '';
    const signature = h.signature ?? '';
    if (
      !webhookEventIdSchema.safeParse(eventId).success ||
      !/^\d{1,12}$/.test(timestamp) ||
      !WEBHOOK_SIGNATURE_PATTERN.test(signature)
    )
      throw invalid();
    if (!webhookTimestampValid(timestamp)) throw denied();

    // 验签：当前密钥与宽限期内的旧密钥任一匹配即可；明文用完立即清零
    const keys = await webhooks.webhookVerificationKeys(this.db, this.requireWrapper(), agentId);
    let verified: boolean;
    try {
      verified =
        keys.length > 0 && verifyWebhookSignature(keys, timestamp, eventId, raw, signature);
    } finally {
      for (const k of keys) k.fill(0);
    }
    if (!verified) {
      this.logger.warn({ agentId, eventId }, 'webhook signature rejected');
      throw denied();
    }

    let event: WebhookEvent;
    try {
      const parsed = this.schemas.webhookEvent.safeParse(JSON.parse(raw.toString('utf8')));
      if (!parsed.success) throw invalid();
      event = parsed.data;
    } catch {
      throw invalid();
    }
    if (event.eventId !== eventId) throw invalid();

    // 归属：调用属于路径中的 Agent，且 externalTaskId 与受理结果一致
    if (!UUID.test(event.invocationId)) throw denied();
    const inv = await this.db.agentInvocation.findUnique({
      where: { id: event.invocationId },
      select: {
        id: true,
        agentId: true,
        status: true,
        externalTaskId: true,
        agentVersion: { select: { snapshot: true } },
      },
    });
    if (!inv || inv.agentId !== agentId) throw denied();
    if (inv.externalTaskId === null) {
      if (NOT_YET_ACCEPTED.includes(inv.status))
        throw new AppException(ErrorCode.CONFLICT, '调用尚未受理完成，请稍后重投');
      throw denied();
    }
    if (inv.externalTaskId !== event.externalTaskId) throw denied();

    const isDelta = event.type === 'invocation.delta';
    const streaming =
      ((inv.agentVersion.snapshot ?? {}) as { streamingAllowed?: unknown }).streamingAllowed ===
      true;
    const deltaBytes =
      event.type === 'invocation.delta' ? Buffer.byteLength(event.delta.text, 'utf8') : 0;
    const digest = createHash('sha256').update(raw).digest('hex');
    // 版本未声明流式片段：确认收到但只作观测，不写入用户可见事件
    const ignoredNote = isDelta && !streaming ? '版本未声明允许流式片段' : null;

    const inserted = await this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO webhook_events
          (id, agent_id, event_id, invocation_id, type, seq, payload_digest, payload, delta_bytes,
           status, note, processed_at)
        VALUES (gen_random_uuid(), ${agentId}::uuid, ${eventId}, ${inv.id}::uuid, ${event.type},
          ${event.sequence}, ${digest}, ${JSON.stringify(event)}::jsonb, ${deltaBytes},
          ${ignoredNote ? 'IGNORED' : 'RECEIVED'}::"WebhookEventStatus", ${ignoredNote},
          ${ignoredNote ? new Date() : null})
        ON CONFLICT (agent_id, event_id) DO NOTHING
        RETURNING id`;
      const row = rows[0];
      if (!row) return null;
      if (ignoredNote) return row.id;
      if (isDelta) await this.scheduleDeltaFlush(tx, inv.id, row.id);
      else
        await runs.enqueueOutbox(
          tx,
          'agent-webhook',
          { kind: 'webhook', webhookEventId: row.id },
          `webhook:${row.id}`,
        );
      return row.id;
    });
    this.logger.log(
      {
        agentId,
        eventId,
        invocationId: inv.id,
        type: event.type,
        sequence: event.sequence,
        duplicate: inserted === null,
      },
      'webhook received',
    );
    return { received: true, duplicate: inserted === null };
  }

  /**
   * 流式片段合并（20 D-07）：未刷写片段累计达到 2 KB 立即刷写，否则按 500 ms 时间桶合并成一次延迟刷写。
   * 刷写任务在 Run 行锁内处理，重复或并发的刷写不会重复写入。
   */
  private async scheduleDeltaFlush(
    tx: Prisma.TransactionClient,
    invocationId: string,
    rowId: string,
  ) {
    const [row] = await tx.$queryRaw<{ pending: number }[]>`
      SELECT COALESCE(SUM(delta_bytes), 0)::int AS pending FROM webhook_events
      WHERE invocation_id = ${invocationId}::uuid AND status = 'RECEIVED'
        AND type = 'invocation.delta'`;
    const payload = { kind: 'delta-flush', invocationId };
    if ((row?.pending ?? 0) >= STREAM_DELTA_LIMITS.flushBytes)
      await runs.enqueueOutbox(tx, 'agent-webhook', payload, `delta:${invocationId}:${rowId}`);
    else
      await runs.enqueueOutbox(
        tx,
        'agent-webhook',
        payload,
        `delta:${invocationId}:t${Math.floor(Date.now() / STREAM_DELTA_LIMITS.flushDelayMs)}`,
        STREAM_DELTA_LIMITS.flushDelayMs,
      );
  }
}

/** 请求体上限（与中间件共用） */
export const WEBHOOK_MAX_BODY_BYTES = WEBHOOK_LIMITS.maxBodyBytes;
