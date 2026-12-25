import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  AGENT_TEST_RATE_PER_MINUTE,
  type AgentTestItemView,
  type AgentTestRecordView,
  createAgentDraftSchemas,
  ErrorCode,
  normalizeHostname,
  type RunAgentTestInput,
} from '@agent-studio/contracts';
import {
  type GatewayTarget,
  INTERFACE_TEST_MAX_MS,
  runInterfaceTest,
  type E2eState,
  e2eDelayMs,
  settleE2eItems,
  SafeHttpClient,
} from '@agent-studio/agent-gateway';
import { type Prisma, runs } from '@agent-studio/database';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { assertAccessible } from '../auth/ownership.js';
import { AppException } from '../common/errors/app-exception.js';
import { RateLimiter, rateKey } from '../common/rate-limiter.js';
import { ENV, type Env } from '../config/env.js';
import { CredentialsService } from '../credentials/credentials.service.js';
import { PrismaService } from '../infra/prisma.service.js';
import { RedisService } from '../infra/redis.service.js';
import { VerificationService } from '../verification/verification.service.js';

/** 并发锁的过期时间：比测试总时限多留余量，进程崩溃时锁也会自动释放。 */
const LOCK_TTL_MS = INTERFACE_TEST_MAX_MS + 30_000;
const RECENT_LIMIT = 10;

type RecordRow = {
  id: string;
  mode: 'CONTRACT' | 'SAMPLE';
  passed: boolean;
  simulated: boolean | null;
  draftRevision: number;
  durationMs: number;
  items: unknown;
  requestSummary: unknown;
  responseSummary: unknown;
  createdAt: Date;
  e2eStatus: 'PENDING' | 'PASSED' | 'FAILED' | null;
  e2eDeadline: Date | null;
};

const toView = (r: RecordRow, currentRevision: number): AgentTestRecordView => ({
  id: r.id,
  mode: r.mode === 'CONTRACT' ? 'contract' : 'sample',
  passed: r.passed,
  simulated: r.simulated,
  draftRevision: r.draftRevision,
  outdated: r.draftRevision !== currentRevision,
  durationMs: r.durationMs,
  items: r.items as AgentTestItemView[],
  request: r.requestSummary,
  response: r.responseSummary,
  createdAt: r.createdAt.toISOString(),
  e2eStatus: r.e2eStatus,
  e2eDeadline: r.e2eDeadline?.toISOString() ?? null,
});

/**
 * 开发者接口测试（09 REQ-004）：协议测试在请求内完成（总时限 min(timeoutSeconds, 120) 秒），
 * 逐项结果与脱敏摘要写入 agent_test_records，07 提交审核读取最近一次契约测试。
 * 异步任务在协议测试内未到终态时，记录为端到端 PENDING，同事务写 Outbox 由 Worker 后台查询到终态
 * 或截止时间（测试开始 + 超时秒数；2026-12-25 长任务支持）。
 */
@Injectable()
export class AgentTestsService {
  private readonly schemas: ReturnType<typeof createAgentDraftSchemas>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
    private readonly client: SafeHttpClient,
    private readonly verification: VerificationService,
    private readonly credentials: CredentialsService,
    @Inject(ENV) env: Env,
  ) {
    this.schemas = createAgentDraftSchemas({
      allowInsecureEndpoints: env.NODE_ENV !== 'production' && env.AGENT_ALLOW_INSECURE_ENDPOINTS,
      asyncTimeoutMaxSeconds: env.AGENT_ASYNC_TIMEOUT_MAX_SECONDS,
    });
  }

  private get db() {
    return this.prisma.client;
  }

  private async ownedAgent(user: Pick<AuthUser, 'id' | 'roles'>, agentId: string) {
    const agent = await this.db.agent.findUnique({
      where: { id: agentId },
      include: { versions: { orderBy: { version: 'desc' }, take: 1, select: { version: true } } },
    });
    return assertAccessible(agent ? { ...agent, ownerId: agent.developerId } : null, user);
  }

  async recent(user: AuthUser, agentId: string): Promise<AgentTestRecordView[]> {
    const agent = await this.ownedAgent(user, agentId);
    const rows = await this.db.agentTestRecord.findMany({
      where: { agentId: agent.id },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      take: RECENT_LIMIT,
    });
    return rows.map((r) => toView(r, agent.draftRevision));
  }

  async run(
    user: AuthUser,
    agentId: string,
    input: RunAgentTestInput,
  ): Promise<AgentTestRecordView> {
    const owned = await this.ownedAgent(user, agentId);
    // 统一使用数据库返回的规范 ID：路径中的 UUID 大小写变体不能绕过限流与并发锁
    agentId = owned.id;
    const agent = owned;
    if (agent.status === 'DISABLED') throw new AppException(ErrorCode.CONFLICT, '服务已被禁用');
    const parsed = this.schemas.complete.safeParse(agent.draft);
    if (!parsed.success)
      throw new AppException(
        ErrorCode.CONFLICT,
        '配置不完整，请先补全执行地址、健康地址、Schema 等配置再测试',
        parsed.error.issues
          .slice(0, 5)
          .map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    const d = parsed.data;
    const host = normalizeHostname(d.executeUrl);
    if (!host) throw new AppException(ErrorCode.CONFLICT, '执行地址无法解析主机');
    // 先完成归属验证：防止把平台当作代理访问不属于开发者的地址（PRD §12.1）
    if ((await this.verification.ownershipState(agent.developerId, host)) !== 'VERIFIED')
      throw new AppException(ErrorCode.CONFLICT, `请先完成主机 ${host} 的归属验证`);
    let token: string;
    let credentialRef: { credentialId: string; version: number };
    try {
      const resolved = await this.credentials.resolveForHost(agentId, host);
      token = resolved.secret.reveal();
      credentialRef = { credentialId: resolved.credentialId, version: resolved.version };
    } catch (err) {
      if (err instanceof AppException) throw err;
      throw new AppException(ErrorCode.CONFLICT, `请先为主机 ${host} 配置服务凭据`);
    }

    const { count, ttlSeconds } = await this.limiter.hit(rateKey('agent-test', agentId), 60);
    if (count > AGENT_TEST_RATE_PER_MINUTE)
      throw new AppException(ErrorCode.RATE_LIMITED, `测试过于频繁，请 ${ttlSeconds} 秒后再试`);
    const lockKey = `agent-test:lock:${agentId}`;
    const lockValue = randomUUID();
    const locked = await this.redis.client.set(lockKey, lockValue, 'PX', LOCK_TTL_MS, 'NX');
    if (locked !== 'OK')
      throw new AppException(ErrorCode.CONFLICT, '该服务已有测试在进行，请等待完成');
    const startedAt = new Date();
    // 锁失效（超时、被清理）后中止测试且不写记录，防止与新一轮测试重叠或覆盖其结论
    const lockLost = new AbortController();
    const watch = setInterval(() => {
      void this.redis.client.get(lockKey).then(
        (v) => {
          if (v !== lockValue) lockLost.abort();
        },
        () => undefined,
      );
    }, 5_000);
    try {
      const target: GatewayTarget = {
        agentId,
        agentVersionId: null,
        version: (agent.versions[0]?.version ?? 0) + 1,
        protocolVersion: d.protocolVersion,
        executionMode: d.executionMode,
        executeUrl: d.executeUrl,
        statusUrlTemplate: d.statusUrlTemplate ?? null,
        inputSchema: d.inputSchema,
        outputSchema: d.outputSchema,
        allowedArtifactTypes: d.allowedArtifactTypes,
        timeoutSeconds: d.timeoutSeconds,
        idempotencySupported: d.idempotencySupported,
      };
      const report = await runInterfaceTest({
        client: this.client,
        target,
        healthUrl: d.healthUrl,
        token,
        input: input.input,
        mode: input.mode,
        signal: lockLost.signal,
      });
      if (lockLost.signal.aborted || (await this.redis.client.get(lockKey)) !== lockValue)
        throw new AppException(ErrorCode.CONFLICT, '测试超时或已被新的测试取代，结果未保存');
      const row = await this.db.$transaction(async (tx) => {
        // 与同一 Agent 的其他保存串行；若之后开始的测试已经落库（本测试的锁曾失效），拒绝写入过期结论
        await tx.$queryRaw`SELECT id FROM agents WHERE id = ${agentId}::uuid FOR UPDATE`;
        const newer = await tx.agentTestRecord.count({
          where: { agentId, startedAt: { gt: startedAt } },
        });
        if (newer > 0)
          throw new AppException(ErrorCode.CONFLICT, '已有更新的测试结果，本次结果未保存');
        const e2eDeadline = new Date(startedAt.getTime() + target.timeoutSeconds * 1000);
        // 首次后台查询与 Worker 后续排期同一规则：不晚于截止前的余量（CR I-03）
        const firstDelay = report.pendingE2e
          ? e2eDelayMs(report.pendingE2e.pollAfterMs, 1, e2eDeadline.getTime())
          : null;
        // 协议测试结束时期限已耗尽：直接判端到端超时，不再排期
        const expired = !!report.pendingE2e && firstDelay === null;
        const settled = expired
          ? settleE2eItems(report.items, {
              kind: 'ended',
              reason: `未在 ${target.timeoutSeconds} 秒内到达终态`,
            })
          : { items: report.items, passed: report.passed };
        const pending = expired ? null : report.pendingE2e;
        const e2eState: E2eState | null = pending ? { ...pending, target, host } : null;
        const created = await tx.agentTestRecord.create({
          data: {
            ...(pending
              ? {
                  e2eStatus: 'PENDING' as const,
                  e2eDeadline,
                  e2eNextPollAt: new Date(Date.now() + (firstDelay ?? 0)),
                  e2eState: e2eState as unknown as Prisma.InputJsonValue,
                }
              : {
                  completedAt: new Date(),
                  ...(expired ? { e2eStatus: 'FAILED' as const, e2eDeadline } : {}),
                }),
            agentId,
            draftRevision: agent.draftRevision,
            mode: input.mode === 'contract' ? 'CONTRACT' : 'SAMPLE',
            passed: settled.passed,
            simulated: report.simulated,
            durationMs: report.durationMs,
            items: settled.items as unknown as Prisma.InputJsonValue,
            requestSummary: report.request as Prisma.InputJsonValue,
            responseSummary: (report.response ?? undefined) as Prisma.InputJsonValue | undefined,
            startedAt,
            credentialId: credentialRef.credentialId,
            credentialVersion: credentialRef.version,
            createdById: user.id,
          },
        });
        if (pending)
          await runs.enqueueOutbox(
            tx,
            'agent-test-status',
            { kind: 'agent-test', recordId: created.id, pollNo: 1 },
            `agent-test:${created.id}:1`,
            firstDelay ?? 0,
          );
        await this.audit.record(
          {
            actorId: user.id,
            action: 'agent_test.run',
            resourceType: 'agent',
            resourceId: agentId,
            metadata: {
              testId: created.id,
              mode: input.mode,
              passed: settled.passed,
              e2ePending: !!pending,
              draftRevision: agent.draftRevision,
            },
          },
          tx,
        );
        return created;
      });
      return toView(row, agent.draftRevision);
    } finally {
      clearInterval(watch);
      // 只释放自己持有的锁
      await this.redis.client.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0",
        1,
        lockKey,
        lockValue,
      );
    }
  }
}
