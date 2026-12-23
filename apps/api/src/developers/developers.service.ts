import { Injectable } from '@nestjs/common';
import {
  type DeveloperApplicationPage,
  type DeveloperMe,
  type DeveloperProfileView,
  type DeveloperStatus,
  developerNameKey,
  ErrorCode,
  type Role,
} from '@agent-studio/contracts';
import type { Prisma } from '@agent-studio/database';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { assertAccessible } from '../auth/ownership.js';
import { AppException } from '../common/errors/app-exception.js';
import { PrismaService } from '../infra/prisma.service.js';

type ProfileRow = Prisma.DeveloperProfileGetPayload<object>;

export interface ApplyInput {
  expectedUserId: string;
  expectedRevision?: number;
  displayName: string;
  bio: string;
  contactEmail?: string;
  serviceIntro: string;
}

export interface UpdateInput {
  profileId: string;
  displayName?: string;
  bio?: string;
  contactEmail?: string;
}

/** 可以查看任意开发者资料的角色（审核用）。 */
export const DEVELOPER_REVIEW_ROLES: readonly Role[] = ['REVIEWER', 'ADMIN'];

/** 不能（再次）提交申请的状态：审核中、已通过、已被撤销（撤销后需联系管理员）。 */
const BLOCKING_STATUSES: readonly DeveloperStatus[] = ['PENDING', 'APPROVED', 'REVOKED'];

const nameKey = developerNameKey;

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

const nameTaken = () =>
  new AppException(ErrorCode.CONFLICT, '显示名已被使用', [
    { path: 'displayName', message: '显示名已被使用' },
  ]);

export function toProfileView(row: ProfileRow): DeveloperProfileView {
  return {
    id: row.id,
    userId: row.userId,
    displayName: row.displayName,
    bio: row.bio,
    contactEmail: row.contactEmail,
    serviceIntro: row.serviceIntro,
    status: row.status,
    revision: row.revision,
    reviewNote: row.reviewNote,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    submittedAt: row.submittedAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** 开发者申请、资料与审核（06 DES-002）。审核界面在 18，本模块提供接口与服务方法。 */
@Injectable()
export class DevelopersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async me(user: AuthUser): Promise<DeveloperMe> {
    const row = await this.prisma.client.developerProfile.findUnique({
      where: { userId: user.id },
    });
    return {
      userId: user.id,
      profile: row ? toProfileView(row) : null,
      roles: user.roles,
      canApply: user.status === 'ACTIVE' && (!row || !BLOCKING_STATUSES.includes(row.status)),
    };
  }

  /** REQ-002：提交或在驳回后重新提交申请。 */
  async apply(user: AuthUser, input: ApplyInput): Promise<DeveloperProfileView> {
    if (user.status !== 'ACTIVE') throw new AppException(ErrorCode.FORBIDDEN, '账号已停用');
    // 表单属于另一个账号（例如在其他标签页切换了账号），拒绝写入当前账号
    if (input.expectedUserId !== user.id)
      throw new AppException(ErrorCode.CONFLICT, '页面数据已过期，请刷新后重试');
    const data = {
      displayName: input.displayName,
      displayNameKey: nameKey(input.displayName),
      bio: input.bio,
      contactEmail: input.contactEmail ?? user.email,
      serviceIntro: input.serviceIntro,
    };
    try {
      return await this.prisma.client.$transaction(async (tx) => {
        // 锁住本人的申请行，防止并发重复提交
        const [existing] = await tx.$queryRaw<
          { id: string; status: DeveloperStatus; revision: number }[]
        >`
          SELECT id, status, revision FROM developer_profiles
          WHERE user_id = ${user.id}::uuid FOR UPDATE`;
        if (existing && BLOCKING_STATUSES.includes(existing.status)) {
          const msg =
            existing.status === 'PENDING'
              ? '申请正在审核中，请勿重复提交'
              : existing.status === 'APPROVED'
                ? '你已经是开发者'
                : '开发者身份已被撤销，请联系管理员';
          throw new AppException(ErrorCode.CONFLICT, msg);
        }
        // 版本校验：重新申请必须基于当前被驳回的版本；首次申请不能带版本（防止旧表单覆盖新提交）
        const expected = input.expectedRevision;
        if (existing ? expected !== existing.revision : expected !== undefined)
          throw new AppException(ErrorCode.CONFLICT, '申请已更新，请刷新后重试');
        const clash = await tx.developerProfile.findUnique({
          where: { displayNameKey: data.displayNameKey },
          select: { userId: true },
        });
        if (clash && clash.userId !== user.id) throw nameTaken();
        const row = existing
          ? await tx.developerProfile.update({
              where: { id: existing.id },
              data: {
                ...data,
                status: 'PENDING',
                revision: { increment: 1 },
                reviewNote: null,
                reviewedById: null,
                reviewedAt: null,
                submittedAt: new Date(),
              },
            })
          : await tx.developerProfile.create({ data: { ...data, userId: user.id } });
        await this.audit.record(
          {
            actorId: user.id,
            action: existing ? 'developer.reapply' : 'developer.apply',
            resourceType: 'developer_profile',
            resourceId: row.id,
            metadata: { displayName: row.displayName },
          },
          tx,
        );
        return toProfileView(row);
      });
    } catch (err) {
      // 并发场景：同名或同一用户同时插入
      if (isUniqueViolation(err))
        throw new AppException(ErrorCode.CONFLICT, '显示名已被使用或申请已存在');
      throw err;
    }
  }

  /** REQ-003：已通过的开发者修改资料。 */
  async update(user: AuthUser, input: UpdateInput): Promise<DeveloperProfileView> {
    if (!user.roles.includes('DEVELOPER'))
      throw new AppException(ErrorCode.FORBIDDEN, '只有已通过审核的开发者可以修改资料');
    const data: Prisma.DeveloperProfileUpdateManyMutationInput = {};
    if (input.displayName !== undefined) {
      data.displayName = input.displayName;
      data.displayNameKey = nameKey(input.displayName);
    }
    if (input.bio !== undefined) data.bio = input.bio;
    if (input.contactEmail !== undefined) data.contactEmail = input.contactEmail;
    try {
      const updated = await this.prisma.client.$transaction(async (tx) => {
        const current = await tx.developerProfile.findUnique({
          where: { userId: user.id },
          select: { id: true },
        });
        // 页面加载的是另一份资料（例如在其他标签页切换了账号），拒绝写入当前账号
        if (current && current.id !== input.profileId)
          throw new AppException(ErrorCode.CONFLICT, '页面数据已过期，请刷新后重试');
        // 条件更新：状态必须仍是 APPROVED。与撤销并发时，撤销先提交则这里影响 0 行
        const changed = await tx.developerProfile.updateMany({
          where: { id: input.profileId, userId: user.id, status: 'APPROVED' },
          data,
        });
        if (changed.count === 0)
          throw new AppException(ErrorCode.FORBIDDEN, '只有已通过审核的开发者可以修改资料');
        await this.audit.record(
          {
            actorId: user.id,
            action: 'developer.update',
            resourceType: 'developer_profile',
            resourceId: input.profileId,
            metadata: {
              fields: Object.keys(data).filter((k) => k !== 'displayNameKey'),
            },
          },
          tx,
        );
        return tx.developerProfile.findUniqueOrThrow({ where: { id: input.profileId } });
      });
      return toProfileView(updated);
    } catch (err) {
      if (isUniqueViolation(err)) throw nameTaken();
      throw err;
    }
  }

  /** 按 ID 读取：本人或审核角色可见，其他人 404（REQ-001.02）。 */
  async findAccessible(id: string, user: AuthUser): Promise<DeveloperProfileView> {
    const row = await this.prisma.client.developerProfile.findUnique({ where: { id } });
    const found = assertAccessible(
      row ? { ...row, ownerId: row.userId } : null,
      user,
      DEVELOPER_REVIEW_ROLES,
    );
    return toProfileView(found);
  }

  async list(query: {
    status?: DeveloperStatus;
    page: number;
    pageSize: number;
  }): Promise<DeveloperApplicationPage> {
    const where = query.status ? { status: query.status } : {};
    const [items, total] = await this.prisma.client.$transaction([
      this.prisma.client.developerProfile.findMany({
        where,
        orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.prisma.client.developerProfile.count({ where }),
    ]);
    return { items: items.map(toProfileView), total, page: query.page, pageSize: query.pageSize };
  }

  /** 审核（REQ-002）：通过时在同一事务内授予 DEVELOPER 角色并写审计。 */
  async review(
    id: string,
    revision: number,
    decision: 'APPROVE' | 'REJECT',
    note: string,
    reviewer: Pick<AuthUser, 'id'>,
  ): Promise<DeveloperProfileView> {
    return this.prisma.client.$transaction(async (tx) => {
      const row = await tx.developerProfile.findUnique({ where: { id } });
      if (!row) throw new AppException(ErrorCode.NOT_FOUND, '申请不存在');
      if (row.userId === reviewer.id)
        throw new AppException(ErrorCode.FORBIDDEN, '不能审核自己的申请');
      const status = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
      // 条件更新：只有仍在审核中、且版本与审核者所见一致的申请可以被审核；
      // 并发审核只有一个成功，驳回后重新提交的新版本不会被旧审核请求批准
      const changed = await tx.developerProfile.updateMany({
        where: { id, status: 'PENDING', revision },
        data: {
          status,
          reviewNote: note || null,
          reviewedById: reviewer.id,
          reviewedAt: new Date(),
        },
      });
      if (changed.count === 0)
        throw new AppException(ErrorCode.CONFLICT, '该申请已更新或不在审核中，请刷新后重试');
      if (decision === 'APPROVE') await this.grantRole(tx, row.userId, 'DEVELOPER');
      await this.audit.record(
        {
          actorId: reviewer.id,
          action: decision === 'APPROVE' ? 'developer.approve' : 'developer.reject',
          resourceType: 'developer_profile',
          resourceId: id,
          metadata: { userId: row.userId, revision, note },
        },
        tx,
      );
      return toProfileView(await tx.developerProfile.findUniqueOrThrow({ where: { id } }));
    });
  }

  /** 撤销开发者身份：移除 DEVELOPER 角色（07 据此禁止创建、发布服务）。 */
  async revoke(
    id: string,
    reason: string,
    actor: Pick<AuthUser, 'id'>,
  ): Promise<DeveloperProfileView> {
    return this.prisma.client.$transaction(async (tx) => {
      const row = await tx.developerProfile.findUnique({ where: { id } });
      if (!row) throw new AppException(ErrorCode.NOT_FOUND, '申请不存在');
      const changed = await tx.developerProfile.updateMany({
        where: { id, status: 'APPROVED' },
        data: {
          status: 'REVOKED',
          reviewNote: reason,
          reviewedById: actor.id,
          reviewedAt: new Date(),
        },
      });
      if (changed.count === 0) throw new AppException(ErrorCode.CONFLICT, '该开发者不是已通过状态');
      await tx.$executeRaw`
        UPDATE users SET roles = array_remove(roles, 'DEVELOPER'::"Role"), updated_at = now()
        WHERE id = ${row.userId}::uuid`;
      // 18 REQ-002.02：撤销后其已发布的 Agent 自动暂停（可执行判定本就因开发者身份失效而拒绝；
      // 重新通过后由开发者自行恢复）。草稿并发控制基于 draftRevision，不受影响
      const paused = await tx.agent.updateMany({
        where: { developerId: row.userId, status: 'PUBLISHED' },
        data: { status: 'PAUSED', pausedAt: new Date() },
      });
      // 已禁用的已发布服务：解除禁用后应回到暂停而不是发布（CR I-05）
      const pausedDisabled = await tx.agent.updateMany({
        where: { developerId: row.userId, status: 'DISABLED', disabledFromStatus: 'PUBLISHED' },
        data: { disabledFromStatus: 'PAUSED', pausedAt: new Date() },
      });
      await this.audit.record(
        {
          actorId: actor.id,
          action: 'developer.revoke',
          resourceType: 'developer_profile',
          resourceId: id,
          metadata: {
            userId: row.userId,
            reason,
            pausedAgents: paused.count + pausedDisabled.count,
          },
        },
        tx,
      );
      return toProfileView(await tx.developerProfile.findUniqueOrThrow({ where: { id } }));
    });
  }

  /** 原子追加角色（已有则不变），避免读改写覆盖并发修改的其他角色。 */
  private async grantRole(tx: Prisma.TransactionClient, userId: string, role: Role): Promise<void> {
    await tx.$executeRaw`
      UPDATE users SET roles = array_append(roles, ${role}::"Role"), updated_at = now()
      WHERE id = ${userId}::uuid AND NOT (${role}::"Role" = ANY(roles))`;
  }
}
