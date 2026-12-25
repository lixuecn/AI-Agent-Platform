import { Inject, Injectable } from '@nestjs/common';
import {
  AGENT_DRAFT_DEFAULTS,
  AGENT_LIMITS,
  type AgentDetailView,
  type AgentLimitsView,
  type AdminAgentDetail,
  type AgentDraft,
  type AgentDraftInput,
  type AgentSummaryView,
  type AgentVersionView,
  type CapabilityView,
  createAgentDraftSchemas,
  ErrorCode,
  PUBLISH_BLOCKER_LABELS,
  type PublishBlocker,
  type PublishCheckItem,
} from '@agent-studio/contracts';
import { pricing as pricingRepo, type Prisma } from '@agent-studio/database';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { assertAccessible } from '../auth/ownership.js';
import { AppException } from '../common/errors/app-exception.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { hostnameOf } from '../verification/verification.service.js';
import { PublishPrerequisites } from './publish.ports.js';
import { schemaCompileIssues } from './schema-compile.js';
import {
  EDITABLE_DRAFT,
  STATUS_TRANSITIONS,
  SUBMITTABLE_DRAFT,
  UNPUBLISHED_STATUSES,
  unpublishedStatusFor,
} from './transitions.js';

type Tx = Prisma.TransactionClient;
const HEALTH_SELECT = { select: { status: true, agentVersionId: true } } as const;
type AgentRow = Prisma.AgentGetPayload<{
  include: { versions: true; currentVersion: true; healthState: typeof HEALTH_SELECT };
}>;

/** 审核者看到的草稿版本与提交轮次。 */
export interface ReviewSeen {
  draftRevision: number;
  reviewRound: number;
}

const INTERFACE_TEST_TTL_MS = 24 * 60 * 60 * 1000;

/** 审核 Agent 的角色。 */
export const AGENT_REVIEW_ROLES = ['REVIEWER', 'ADMIN'] as const;

const conflict = (message: string) => new AppException(ErrorCode.CONFLICT, message);
const notFound = () => new AppException(ErrorCode.NOT_FOUND, '资源不存在');

function toVisibility(v: unknown): 'PUBLIC' | 'PRIVATE' {
  return v === 'private' ? 'PRIVATE' : 'PUBLIC';
}

/** 去掉值为 null 的键（PATCH 中 null 表示清空可选字段）。 */
function withoutNulls(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null));
}

/** Agent 注册、草稿、提交审核、版本冻结与状态管理（07 DES-003）。审核界面在 18。 */
@Injectable()
export class RegistryService {
  private readonly schemas: ReturnType<typeof createAgentDraftSchemas>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly prerequisites: PublishPrerequisites,
    @Inject(ENV) env: Env,
  ) {
    this.schemas = createAgentDraftSchemas({
      allowInsecureEndpoints: env.NODE_ENV !== 'production' && env.AGENT_ALLOW_INSECURE_ENDPOINTS,
      asyncTimeoutMaxSeconds: env.AGENT_ASYNC_TIMEOUT_MAX_SECONDS,
    });
    this.limitsView = {
      syncTimeoutMaxSeconds: AGENT_LIMITS.syncTimeoutSeconds,
      asyncTimeoutMaxSeconds: env.AGENT_ASYNC_TIMEOUT_MAX_SECONDS,
    };
  }

  private readonly limitsView: AgentLimitsView;

  private get db() {
    return this.prisma.client;
  }

  /** 07 长任务支持：部署允许的超时上限（注册表单显示与校验）。 */
  limits(): AgentLimitsView {
    return this.limitsView;
  }

  async capabilities(): Promise<CapabilityView[]> {
    const rows = await this.db.capability.findMany({
      where: { enabled: true },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });
    return rows.map(({ id, name, category, description }) => ({ id, name, category, description }));
  }

  // ───────────── 校验 ─────────────

  /** 草稿保存校验（部分字段）：字段规则 + 能力必须存在且启用。返回规范化后的草稿。 */
  private async validatePartial(draft: Record<string, unknown>): Promise<AgentDraftInput> {
    const parsed = this.schemas.partial.safeParse(draft);
    if (!parsed.success) {
      throw new AppException(
        ErrorCode.VALIDATION_FAILED,
        '草稿字段不合法',
        parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }
    const compile = schemaCompileIssues(parsed.data);
    if (compile.length > 0)
      throw new AppException(ErrorCode.VALIDATION_FAILED, '草稿字段不合法', compile);
    const unknown = await this.unknownCapabilities(parsed.data.capabilityIds ?? []);
    if (unknown.length > 0)
      throw new AppException(ErrorCode.VALIDATION_FAILED, '草稿字段不合法', [
        { path: 'capabilityIds', message: `能力不存在或已停用：${unknown.join('、')}` },
      ]);
    return parsed.data as AgentDraftInput;
  }

  private async unknownCapabilities(ids: readonly string[], db: Tx | undefined = undefined) {
    if (ids.length === 0) return [];
    const found = await (db ?? this.db).capability.findMany({
      where: { id: { in: [...ids] }, enabled: true },
      select: { id: true },
    });
    const ok = new Set(found.map((c) => c.id));
    return ids.filter((id) => !ok.has(id));
  }

  private async assertActiveDeveloper(userId: string, db: Tx | undefined = undefined) {
    const profile = await (db ?? this.db).developerProfile.findUnique({ where: { userId } });
    if (profile?.status !== 'APPROVED')
      throw new AppException(ErrorCode.FORBIDDEN, '开发者身份无效，不能创建或修改服务');
  }

  // ───────────── 草稿 CRUD（REQ-002.04） ─────────────

  async create(user: AuthUser, input: Record<string, unknown>): Promise<AgentDetailView> {
    await this.assertActiveDeveloper(user.id);
    const draft = await this.validatePartial({ ...AGENT_DRAFT_DEFAULTS, ...withoutNulls(input) });
    if (!draft.name)
      throw new AppException(ErrorCode.VALIDATION_FAILED, '草稿字段不合法', [
        { path: 'name', message: '名称不能为空' },
      ]);
    const agent = await this.db.$transaction(async (tx) => {
      const row = await tx.agent.create({
        data: {
          developerId: user.id,
          name: draft.name!,
          draft: draft as Prisma.InputJsonValue,
        },
      });
      await this.audit.record(
        { actorId: user.id, action: 'agent.create', resourceType: 'agent', resourceId: row.id },
        tx,
      );
      return row;
    });
    return this.detail(user, agent.id);
  }

  async list(user: AuthUser): Promise<AgentSummaryView[]> {
    const rows = await this.db.agent.findMany({
      where: { developerId: user.id },
      include: {
        currentVersion: true,
        healthState: HEALTH_SELECT,
      },
      orderBy: { updatedAt: 'desc' },
    });
    return rows.map((r) => this.summary(r));
  }

  private summary(r: {
    id: string;
    name: string;
    status: AgentSummaryView['status'];
    draftStatus: AgentSummaryView['draftStatus'];
    visibility: 'PUBLIC' | 'PRIVATE' | null;
    updatedAt: Date;
    currentVersionId: string | null;
    currentVersion: { version: number } | null;
    healthState?: { status: AgentSummaryView['health']; agentVersionId: string | null } | null;
  }): AgentSummaryView {
    return {
      id: r.id,
      name: r.name,
      status: r.status,
      draftStatus: r.draftStatus,
      visibility: r.visibility === null ? null : r.visibility === 'PUBLIC' ? 'public' : 'private',
      currentVersion: r.currentVersion?.version ?? null,
      // 10：健康状态只对当前版本有效（刚发布的新版本在探测前为 UNKNOWN）
      health:
        r.healthState && r.healthState.agentVersionId === r.currentVersionId
          ? r.healthState.status
          : 'UNKNOWN',
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  private async loadOwned(user: Pick<AuthUser, 'id' | 'roles'>, id: string) {
    const row = await this.db.agent.findUnique({
      where: { id },
      include: {
        versions: { orderBy: { version: 'desc' } },
        currentVersion: true,
        healthState: HEALTH_SELECT,
      },
    });
    return assertAccessible(row ? Object.assign(row, { ownerId: row.developerId }) : null, user);
  }

  /** 开发者本人详情。附带当前未满足的提交前置条件。 */
  async detail(user: Pick<AuthUser, 'id' | 'roles'>, id: string): Promise<AgentDetailView> {
    const row = await this.loadOwned(user, id);
    const blockers = SUBMITTABLE_DRAFT.includes(row.draftStatus)
      ? await this.publishBlockers(row)
      : [];
    return this.toDetail(row, blockers);
  }

  /**
   * 审核附加信息（18 DES-002）：草稿（按发布时同一 schema 补齐默认值）与当前发布版本快照逐字段比较，
   * 键序无关；最近一次契约测试沿用发布前置条件的端口（含凭据是否仍为当前版本）。
   */
  async reviewDetail(
    user: AuthUser,
    id: string,
  ): Promise<Omit<AdminAgentDetail, 'otherOwnershipClaims'>> {
    const row = await this.db.agent.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        status: true,
        draftStatus: true,
        draft: true,
        draftRevision: true,
        reviewRound: true,
        reviewNote: true,
        disabledReason: true,
        currentVersionId: true,
        healthState: HEALTH_SELECT,
        developerId: true,
        developer: {
          select: { developerProfile: { select: { displayName: true, status: true } } },
        },
        currentVersion: { select: { version: true, snapshot: true } },
      },
    });
    if (!row) throw notFound();
    assertAccessible({ ownerId: row.developerId }, user, AGENT_REVIEW_ROLES);
    const parsed = this.schemas.complete.safeParse(row.draft);
    const draft = (parsed.success ? parsed.data : row.draft) as Record<string, unknown>;
    const base = row.currentVersion;
    const before = (base?.snapshot ?? {}) as Record<string, unknown>;
    const changedFields = base
      ? [...new Set([...Object.keys(before), ...Object.keys(draft)])]
          .filter((k) => stableJson(before[k]) !== stableJson(draft[k]))
          .sort()
      : null;
    const host = hostnameOf(draft.executeUrl);
    const test = await this.prerequisites.latestInterfaceTest(id, host);
    const profile = row.developer.developerProfile;
    const blockers = SUBMITTABLE_DRAFT.includes(row.draftStatus)
      ? await this.publishBlockers(row)
      : [];
    const {
      description,
      category,
      capabilityIds,
      protocolVersion,
      executionMode,
      priceMode,
      priceCredits,
      dataPolicy,
      dataPolicyNote,
      inputSchema,
      outputSchema,
      healthUrl,
    } = row.draft as AgentDraftInput;
    return {
      id,
      name: row.name,
      status: row.status,
      draftStatus: row.draftStatus,
      health:
        row.healthState && row.healthState.agentVersionId === row.currentVersionId
          ? row.healthState.status
          : 'UNKNOWN',
      currentVersion: base?.version ?? null,
      draftRevision: row.draftRevision,
      reviewRound: row.reviewRound,
      reviewNote: row.reviewNote,
      disabledReason: row.disabledReason,
      healthHost: hostnameOf(healthUrl),
      materials: {
        description,
        category,
        capabilityIds,
        protocolVersion,
        executionMode,
        priceMode,
        priceCredits,
        dataPolicy,
        dataPolicyNote,
        inputSchema,
        outputSchema,
      },
      publishBlockers: blockers.map(({ code, message }) => ({ code, message })),
      developer: {
        id: row.developerId,
        displayName: profile?.displayName ?? null,
        status: profile?.status ?? null,
      },
      ownership: { host, state: host ? await this.prerequisites.ownership(id, host) : 'NONE' },
      reviewDiff: { baseVersion: base?.version ?? null, changedFields },
      latestTest: test
        ? {
            passed: test.passed,
            at: test.at.toISOString(),
            draftRevision: test.draftRevision,
            current: test.draftRevision === row.draftRevision && test.credentialCurrent,
          }
        : null,
    };
  }

  private toDetail(row: AgentRow, publishBlockers: PublishCheckItem[]): AgentDetailView {
    return {
      ...this.summary(row),
      draft: row.draft as AgentDraftInput,
      draftRevision: row.draftRevision,
      reviewRound: row.reviewRound,
      reviewNote: row.reviewNote,
      disabledReason: row.disabledReason,
      versions: row.versions.map((v): AgentVersionView => ({
        id: v.id,
        version: v.version,
        status: v.status,
        protocolVersion: v.protocolVersion as AgentVersionView['protocolVersion'],
        executionMode: v.executionMode as AgentVersionView['executionMode'],
        snapshot: v.snapshot as AgentDraft,
        publishedAt: v.publishedAt.toISOString(),
      })),
      publishBlockers,
    };
  }

  /** 修改草稿：按读取时的 draftRevision 条件更新；已发布 Agent 的修改进入新版本草稿，不影响当前版本。 */
  async update(
    user: AuthUser,
    id: string,
    expectedRevision: number,
    patch: Record<string, unknown>,
  ): Promise<AgentDetailView> {
    await this.assertActiveDeveloper(user.id);
    const row = await this.loadOwned(user, id);
    // 合并基于实际读取的草稿：客户端版本号与读取到的不一致时直接冲突，不能把旧草稿写回
    if (row.draftRevision !== expectedRevision)
      throw await this.explainConflict(this.db, id, expectedRevision, row.currentVersionId);
    const before = row.draft as Record<string, unknown>;
    // 固定字段不允许通过 PATCH 修改为其他值（由 Schema 的 literal 规则拒绝）
    const merged = withoutNulls({ ...before, ...patch });
    const draft = await this.validatePartial(merged);
    if (!draft.name)
      throw new AppException(ErrorCode.VALIDATION_FAILED, '草稿字段不合法', [
        { path: 'name', message: '名称不能为空' },
      ]);
    const hostChanged =
      hostnameOf(before.executeUrl) !== hostnameOf((draft as { executeUrl?: unknown }).executeUrl);
    const unpublished = row.currentVersionId === null;
    await this.db.$transaction(async (tx) => {
      const changed = await tx.agent.updateMany({
        where: {
          id,
          draftRevision: row.draftRevision,
          draftStatus: { in: [...EDITABLE_DRAFT] },
          status: { not: 'DISABLED' },
          // 读取后若首次审核已通过（当前版本变化），不能再按“未发布”把状态写回 DRAFT
          currentVersionId: row.currentVersionId,
        },
        data: {
          name: draft.name!,
          draft: draft as Prisma.InputJsonValue,
          draftRevision: { increment: 1 },
          draftStatus: 'EDITING',
          // 未发布过的 Agent：被驳回后修改回到草稿
          ...(unpublished ? { status: 'DRAFT' } : {}),
        },
      });
      if (changed.count === 0)
        throw await this.explainConflict(tx, id, expectedRevision, row.currentVersionId);
      await this.audit.record(
        {
          actorId: user.id,
          action: 'agent.update',
          resourceType: 'agent',
          resourceId: id,
          metadata: { fields: Object.keys(patch), hostChanged },
        },
        tx,
      );
    });
    return this.detail(user, id);
  }

  /** 条件更新影响 0 行时给出具体原因。 */
  private async explainConflict(
    tx: Tx | PrismaService['client'],
    id: string,
    expectedRevision: number,
    expectedVersionId: string | null,
  ) {
    const now = await tx.agent.findUnique({ where: { id } });
    if (!now) return notFound();
    if (now.status === 'DISABLED') return conflict('服务已被禁用，不能修改');
    if (!EDITABLE_DRAFT.includes(now.draftStatus))
      return conflict('草稿正在审核或验证中，不能修改');
    if (now.draftRevision !== expectedRevision) return conflict('草稿已被修改，请刷新后重试');
    if (now.currentVersionId !== expectedVersionId)
      return conflict('服务已发布新版本，请刷新后重试');
    return conflict('当前状态不允许此操作');
  }

  // ───────────── 提交审核（REQ-003.02） ─────────────

  private async publishBlockers(
    row: Pick<AgentRow, 'id' | 'developerId' | 'draft' | 'draftRevision'>,
    db: Tx | undefined = undefined,
  ): Promise<PublishCheckItem[]> {
    const items: PublishCheckItem[] = [];
    const add = (code: PublishBlocker, fields?: PublishCheckItem['fields']) =>
      items.push({ code, message: PUBLISH_BLOCKER_LABELS[code], ...(fields ? { fields } : {}) });

    const profile = await (db ?? this.db).developerProfile.findUnique({
      where: { userId: row.developerId },
    });
    const developer = await (db ?? this.db).user.findUnique({ where: { id: row.developerId } });
    if (
      profile?.status !== 'APPROVED' ||
      developer?.status !== 'ACTIVE' ||
      !developer.roles.includes('DEVELOPER')
    )
      add('DEVELOPER_INACTIVE');

    const parsed = this.schemas.complete.safeParse(row.draft);
    const fields = parsed.success
      ? schemaCompileIssues(parsed.data)
      : parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    const caps = (row.draft as { capabilityIds?: unknown }).capabilityIds;
    if (Array.isArray(caps)) {
      const unknown = await this.unknownCapabilities(caps as string[], db);
      if (unknown.length > 0)
        fields.push({
          path: 'capabilityIds',
          message: `能力不存在或已停用：${unknown.join('、')}`,
        });
    }
    if (fields.length > 0) add('DRAFT_INCOMPLETE', fields);

    // 按主机判定（08）：开发者对执行地址主机名的验证在有效期内即可，路径与协议变化不要求重新验证
    const host = hostnameOf((row.draft as { executeUrl?: unknown }).executeUrl);
    const ownership = host ? await this.prerequisites.ownership(row.id, host) : 'NONE';
    if (ownership === 'NONE') add('OWNERSHIP_NOT_VERIFIED');
    else if (ownership === 'EXPIRED') add('OWNERSHIP_EXPIRED');

    if (!host || !(await this.prerequisites.credentialRef(row.id, host))) add('CREDENTIAL_MISSING');

    const test = await this.prerequisites.latestInterfaceTest(row.id, host, db);
    if (!test) add('INTERFACE_TEST_MISSING');
    else if (test.pending) add('INTERFACE_TEST_PENDING');
    else if (!test.passed) add('INTERFACE_TEST_FAILED');
    else if (Date.now() - test.at.getTime() > INTERFACE_TEST_TTL_MS) add('INTERFACE_TEST_EXPIRED');
    else if (test.draftRevision !== row.draftRevision) add('INTERFACE_TEST_OUTDATED');
    else if (!test.credentialCurrent) add('INTERFACE_TEST_CREDENTIAL_CHANGED');
    return items;
  }

  /** 锁定 Agent 行后读取（同一 Agent 的状态变更串行执行）。 */
  private async lockAgent(tx: Tx, id: string): Promise<AgentRow | null> {
    await tx.$queryRaw`SELECT id FROM agents WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.agent.findUnique({
      where: { id },
      include: {
        versions: { orderBy: { version: 'desc' } },
        currentVersion: true,
        healthState: HEALTH_SELECT,
      },
    });
  }

  async submit(user: AuthUser, id: string, expectedRevision: number): Promise<AgentDetailView> {
    await this.db.$transaction(async (tx) => {
      const row = await this.lockAgent(tx, id);
      assertAccessible(row ? { ...row, ownerId: row.developerId } : null, user);
      if (row!.status === 'DISABLED') throw conflict('服务已被禁用，不能提交审核');
      if (!SUBMITTABLE_DRAFT.includes(row!.draftStatus))
        throw conflict(row!.draftStatus === 'CLEAN' ? '没有待发布的修改' : '草稿正在审核或验证中');
      if (row!.draftRevision !== expectedRevision) throw conflict('草稿已被修改，请刷新后重试');
      const blockers = await this.publishBlockers(row!, tx);
      if (blockers.length > 0)
        throw new AppException(
          ErrorCode.PUBLISH_PREREQUISITES_UNMET,
          '提交审核的前置条件未满足',
          blockers.flatMap((b) => [
            { path: b.code, message: b.message },
            ...(b.fields ?? []).map((f) => ({ path: `draft.${f.path}`, message: f.message })),
          ]),
        );
      await tx.agent.update({
        where: { id },
        data: {
          draftStatus: 'IN_REVIEW',
          reviewRound: { increment: 1 },
          submittedAt: new Date(),
          reviewNote: null,
          ...(row!.currentVersionId === null ? { status: 'IN_REVIEW' } : {}),
        },
      });
      await this.audit.record(
        {
          actorId: user.id,
          action: 'agent.submit',
          resourceType: 'agent',
          resourceId: id,
          metadata: { draftRevision: expectedRevision, reviewRound: row!.reviewRound + 1 },
        },
        tx,
      );
    });
    return this.detail(user, id);
  }

  // ───────────── 审核（REQ-003.03、REQ-004） ─────────────

  /**
   * 审核队列：按提交时间排序，排除已禁用的服务（禁用期间不能审核，解除后自动回到队列）。
   * 游标分页：`cursor` 为上一页最后一项的 Agent ID。
   */
  async reviewQueue(
    cursor?: string,
    limit = 50,
  ): Promise<{
    items: (AgentSummaryView & {
      developerId: string;
      submittedAt: string;
      draftRevision: number;
      reviewRound: number;
    })[];
    nextCursor: string | null;
  }> {
    const where: Prisma.AgentWhereInput = { draftStatus: 'IN_REVIEW', status: { not: 'DISABLED' } };
    if (cursor) {
      const after = await this.db.agent.findUnique({
        where: { id: cursor },
        select: { submittedAt: true },
      });
      if (!after?.submittedAt) throw new AppException(ErrorCode.VALIDATION_FAILED, '游标无效');
      where.OR = [
        { submittedAt: { gt: after.submittedAt } },
        { submittedAt: after.submittedAt, id: { gt: cursor } },
      ];
    }
    const rows = await this.db.agent.findMany({
      where,
      include: { currentVersion: true },
      orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      items: page.map((r) => ({
        ...this.summary(r),
        developerId: r.developerId,
        submittedAt: r.submittedAt!.toISOString(),
        draftRevision: r.draftRevision,
        reviewRound: r.reviewRound,
      })),
      nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
    };
  }

  /**
   * 锁住 Agent 所属开发者的申请行（FOR SHARE）并返回身份是否有效（第 2 轮 R2-I01）。
   * 必须在锁 Agent 行之前调用：撤销开发者的事务先更新申请行、再暂停其 Agent，
   * 审核发布与解除禁用按同一顺序（开发者 → Agent）加锁，两者串行——
   * 撤销先提交则这里读到已撤销；这里先提交则撤销随后看到已发布的 Agent 并暂停。
   */
  private async lockDeveloperOf(tx: Tx, agentId: string): Promise<boolean> {
    const agent = await tx.agent.findUnique({
      where: { id: agentId },
      select: { developerId: true },
    });
    if (!agent) return false;
    await tx.$queryRaw`
      SELECT id FROM developer_profiles WHERE user_id = ${agent.developerId}::uuid FOR SHARE`;
    return this.developerActive(tx, agent.developerId);
  }

  /** 开发者身份有效：账号启用、持有 DEVELOPER 角色、开发者申请已通过（与可执行判定同一口径）。 */
  private async developerActive(tx: Tx, userId: string): Promise<boolean> {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { status: true, roles: true, developerProfile: { select: { status: true } } },
    });
    return (
      user?.status === 'ACTIVE' &&
      user.roles.includes('DEVELOPER') &&
      user.developerProfile?.status === 'APPROVED'
    );
  }

  /** 锁定并检查可审核：草稿审核中、草稿版本与提交轮次与审核者所见一致、审核者不是所有者。 */
  private async lockForReview(tx: Tx, id: string, seen: ReviewSeen, reviewerId: string) {
    const row = await this.lockAgent(tx, id);
    if (!row) throw notFound();
    if (row.developerId === reviewerId)
      throw new AppException(ErrorCode.FORBIDDEN, '不能审核自己的服务');
    if (
      row.draftStatus !== 'IN_REVIEW' ||
      row.draftRevision !== seen.draftRevision ||
      row.reviewRound !== seen.reviewRound
    )
      throw conflict('该服务已更新或不在审核中，请刷新后重试');
    if (row.status === 'DISABLED') throw conflict('服务已被禁用');
    return row;
  }

  /** 通过：冻结为新的不可变版本并成为当前版本。 */
  async approve(id: string, seen: ReviewSeen, note: string, reviewer: Pick<AuthUser, 'id'>) {
    return this.db.$transaction(async (tx) => {
      // 18 CR I-05 / R2-I01：先锁开发者再锁 Agent（与撤销同序），身份在提交后被撤销或停用时不能通过发布
      const active = await this.lockDeveloperOf(tx, id);
      const row = await this.lockForReview(tx, id, seen, reviewer.id);
      if (!active) throw conflict('开发者身份已失效，不能发布');
      const parsed = this.schemas.complete.safeParse(row.draft);
      if (!parsed.success || schemaCompileIssues(parsed.data).length > 0)
        throw conflict('草稿不完整，不能发布');
      // 提交后到审核之间归属验证可能过期、凭据可能被撤销：发布时再确认一次
      const host = hostnameOf(parsed.data.executeUrl);
      if (!host || (await this.prerequisites.ownership(id, host, tx)) !== 'VERIFIED')
        throw conflict('域名归属验证无效或已过期，不能发布');
      // 凭据引用由 08 端口给出（已验证归属于此 Agent 且绑定该主机），开发者不能在草稿中指定；
      // 在发布事务内锁定凭据行，并发撤销会等待发布完成后再销毁，随后版本的可执行判定即失效
      const credentialRef = await this.prerequisites.credentialRef(id, host, tx);
      if (!credentialRef) throw conflict('服务访问凭据未配置或已失效，不能发布');
      // 09：审核期间凭据可能被替换，发布前复核最近一次契约测试（不重新计算 24 小时时效，避免审核排队导致失效）
      const test = await this.prerequisites.latestInterfaceTest(id, host, tx);
      // 端到端仍在等待的测试不能作为发布依据（CR A-01：不依赖 PENDING 时 passed 为 false）
      if (
        !test?.passed ||
        test.pending ||
        test.draftRevision !== row.draftRevision ||
        !test.credentialCurrent
      )
        throw conflict('服务凭据或草稿在接口测试后已变更，请开发者重新测试后再提交');
      const unknown = await this.unknownCapabilities(parsed.data.capabilityIds, tx);
      if (unknown.length > 0) throw conflict(`能力不存在或已停用：${unknown.join('、')}`);
      const d = parsed.data;
      const nextVersion = (row.versions[0]?.version ?? 0) + 1;
      // 先把旧版本标为 SUPERSEDED（每个 Agent 只允许一个 ACTIVE 版本）
      await tx.agentVersion.updateMany({
        where: { agentId: id, status: 'ACTIVE' },
        data: { status: 'SUPERSEDED' },
      });
      // 11：价格版本随 Agent 版本冻结（触发器校验与版本报价一致）
      const pricing = await pricingRepo.createPriceVersion(tx, {
        agentId: id,
        version: nextVersion,
        mode: pricingRepo.priceModeOf(d.priceMode),
        credits: d.priceMode === 'fixed' ? d.priceCredits! : 0,
      });
      const version = await tx.agentVersion.create({
        data: {
          agentId: id,
          version: nextVersion,
          snapshot: d as Prisma.InputJsonValue,
          protocolVersion: d.protocolVersion,
          executionMode: d.executionMode,
          visibility: toVisibility(d.visibility),
          priceMode: d.priceMode,
          priceCredits: d.priceMode === 'fixed' ? d.priceCredits! : 0,
          priceVersionId: pricing.id,
          limits: { maxConcurrency: d.maxConcurrency, timeoutSeconds: d.timeoutSeconds },
          dataPolicy: d.dataPolicy,
          credentialRef,
          publishedById: reviewer.id,
          endpoint: {
            create: {
              agentId: id,
              executeUrl: d.executeUrl,
              healthUrl: d.healthUrl,
              statusUrlTemplate: d.statusUrlTemplate ?? null,
              cancelUrlTemplate: d.cancelUrlTemplate ?? null,
              host: new URL(d.executeUrl).host.toLowerCase(),
            },
          },
          capabilities: {
            create: d.capabilityIds.map((capabilityId) => ({
              capabilityId,
              inputSchema: d.inputSchema as Prisma.InputJsonValue,
              outputSchema: d.outputSchema as Prisma.InputJsonValue,
            })),
          },
        },
      });
      const firstPublish = UNPUBLISHED_STATUSES.includes(row.status);
      await tx.agent.update({
        where: { id },
        data: {
          currentVersionId: version.id,
          draftStatus: 'CLEAN',
          visibility: toVisibility(d.visibility),
          name: d.name,
          reviewNote: note || null,
          // 首次发布 → PUBLISHED；已发布或暂停中的 Agent 保持原状态，切换到新版本
          ...(firstPublish ? { status: 'PUBLISHED' } : {}),
        },
      });
      await this.audit.record(
        {
          actorId: reviewer.id,
          action: 'agent.approve',
          resourceType: 'agent',
          resourceId: id,
          metadata: { version: nextVersion, ...seen, note },
        },
        tx,
      );
      return { version: nextVersion };
    });
  }

  async reject(id: string, seen: ReviewSeen, note: string, reviewer: Pick<AuthUser, 'id'>) {
    await this.db.$transaction(async (tx) => {
      const row = await this.lockForReview(tx, id, seen, reviewer.id);
      await tx.agent.update({
        where: { id },
        data: {
          draftStatus: 'REJECTED',
          reviewNote: note,
          ...(row.currentVersionId === null ? { status: unpublishedStatusFor('REJECTED') } : {}),
        },
      });
      await this.audit.record(
        {
          actorId: reviewer.id,
          action: 'agent.reject',
          resourceType: 'agent',
          resourceId: id,
          metadata: { ...seen, note },
        },
        tx,
      );
    });
  }

  // ───────────── 暂停、恢复、禁用（REQ-005） ─────────────

  private async transition(
    tx: Tx,
    id: string,
    kind: keyof typeof STATUS_TRANSITIONS,
    extra: Prisma.AgentUpdateManyMutationInput = {},
    where: Prisma.AgentWhereInput = {},
  ) {
    const t = STATUS_TRANSITIONS[kind];
    const changed = await tx.agent.updateMany({
      where: { id, status: { in: [...t.from] }, ...where },
      data: { status: t.to, ...extra },
    });
    if (changed.count === 0) throw conflict('当前状态不允许此操作');
  }

  async pause(user: AuthUser, id: string): Promise<AgentDetailView> {
    await this.loadOwned(user, id);
    await this.db.$transaction(async (tx) => {
      await this.transition(tx, id, 'pause', { pausedAt: new Date() });
      await this.audit.record(
        { actorId: user.id, action: 'agent.pause', resourceType: 'agent', resourceId: id },
        tx,
      );
    });
    return this.detail(user, id);
  }

  async resume(user: AuthUser, id: string): Promise<AgentDetailView> {
    await this.loadOwned(user, id);
    await this.db.$transaction(async (tx) => {
      // 与撤销同序：先锁开发者申请，再由条件更新锁住本人 Agent。
      if (!(await this.lockDeveloperOf(tx, id))) throw conflict('开发者身份已失效，不能恢复服务');
      await this.transition(tx, id, 'resume', { pausedAt: null }, { developerId: user.id });
      await this.audit.record(
        { actorId: user.id, action: 'agent.resume', resourceType: 'agent', resourceId: id },
        tx,
      );
    });
    return this.detail(user, id);
  }

  /** 管理员风险禁用：立即阻止新调用（可执行判定返回 DISABLED），记录禁用前状态。 */
  async disable(id: string, reason: string, admin: Pick<AuthUser, 'id'>) {
    await this.db.$transaction(async (tx) => {
      const row = await this.lockAgent(tx, id);
      if (!row) throw notFound();
      if (row.status === 'DISABLED') throw conflict('服务已被禁用');
      await this.transition(tx, id, 'disable', {
        disabledAt: new Date(),
        disabledReason: reason,
        disabledFromStatus: row.status,
      });
      await this.audit.record(
        {
          actorId: admin.id,
          action: 'agent.disable',
          resourceType: 'agent',
          resourceId: id,
          metadata: { reason, from: row.status },
        },
        tx,
      );
    });
  }

  /** 解除禁用：恢复到禁用前的状态。 */
  async enable(id: string, admin: Pick<AuthUser, 'id'>, reason = '') {
    await this.db.$transaction(async (tx) => {
      // 先锁开发者再锁 Agent（与撤销同序，R2-I01）
      const active = await this.lockDeveloperOf(tx, id);
      const row = await this.lockAgent(tx, id);
      if (!row) throw notFound();
      if (row.status !== 'DISABLED' || !row.disabledFromStatus) throw conflict('服务未被禁用');
      // 18 CR I-05：开发者身份已失效时，原本已发布的服务恢复为暂停（与撤销时自动暂停一致），由开发者重新获批后自行恢复
      const restored =
        row.disabledFromStatus === 'PUBLISHED' && !active ? 'PAUSED' : row.disabledFromStatus;
      await tx.agent.update({
        where: { id },
        data: {
          status: restored,
          ...(restored === 'PAUSED' && row.disabledFromStatus === 'PUBLISHED'
            ? { pausedAt: new Date() }
            : {}),
          disabledFromStatus: null,
          disabledAt: null,
          disabledReason: null,
        },
      });
      await this.audit.record(
        {
          actorId: admin.id,
          action: 'agent.enable',
          resourceType: 'agent',
          resourceId: id,
          metadata: { restored, reason },
        },
        tx,
      );
    });
  }
}

/** 键序无关的 JSON（jsonb 不保留键序）；undefined 与缺失等同 */
function stableJson(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
    .join(',')}}`;
}
