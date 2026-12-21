import { Inject, Injectable } from '@nestjs/common';
import {
  type CredentialView,
  ErrorCode,
  normalizeHostname,
  type PutCredentialInput,
  type RevokeCredentialQuery,
} from '@agent-studio/contracts';
import { credentials, type TransactionClient } from '@agent-studio/database';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth.types.js';
import { assertAccessible } from '../auth/ownership.js';
import { AppException } from '../common/errors/app-exception.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../infra/prisma.service.js';

const toView = (c: credentials.CredentialSummary, host: string | null): CredentialView => ({
  credentialRef: c.credentialRef,
  host,
  authType: 'bearer',
  status: c.status,
  revision: c.revision,
  maskedTail: c.maskedTail,
  hostConfigured: c.hostConfigured,
  updatedAt: c.updatedAt.toISOString(),
});

/**
 * 服务访问凭据（08 REQ-002～REQ-004）：信封加密存储，接口只返回 credentialRef 与末尾 4 位掩码，
 * 明文只在网关调用瞬间由 resolveForInvocation 解密。平台不收集服务方的模型密钥。
 */
@Injectable()
export class CredentialsService {
  private readonly wrapper: credentials.KeyWrapper | null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(ENV) env: Env,
  ) {
    // 生产缺少主密钥时 env 校验已让启动失败；开发未配置时凭据写入与解密返回 503
    this.wrapper = env.CREDENTIALS_MASTER_KEY
      ? credentials.createEnvKeyWrapper(env.CREDENTIALS_MASTER_KEY)
      : null;
  }

  private get db() {
    return this.prisma.client;
  }

  private requireWrapper(): credentials.KeyWrapper {
    if (!this.wrapper)
      throw new AppException(
        ErrorCode.SERVICE_UNAVAILABLE,
        '服务凭据功能未配置（缺少 CREDENTIALS_MASTER_KEY）',
      );
    return this.wrapper;
  }

  private async ownedAgent(user: Pick<AuthUser, 'id' | 'roles'>, agentId: string) {
    const agent = await this.db.agent.findUnique({ where: { id: agentId } });
    return assertAccessible(agent ? { ...agent, ownerId: agent.developerId } : null, user);
  }

  private hostOf(agent: { draft: unknown }): string | null {
    return normalizeHostname((agent.draft as { executeUrl?: unknown } | null)?.executeUrl);
  }

  async view(user: AuthUser, agentId: string): Promise<CredentialView | null> {
    const agent = await this.ownedAgent(user, agentId);
    const host = this.hostOf(agent);
    const c = await credentials.credentialOf(this.db, agentId, host);
    return c ? toView(c, host) : null;
  }

  async put(user: AuthUser, agentId: string, input: PutCredentialInput): Promise<CredentialView> {
    await this.ownedAgent(user, agentId);
    const wrapper = this.requireWrapper();
    const profile = await this.db.developerProfile.findUnique({ where: { userId: user.id } });
    if (profile?.status !== 'APPROVED')
      throw new AppException(ErrorCode.FORBIDDEN, '开发者身份无效，不能配置服务凭据');
    const summary = await this.db.$transaction(async (tx) => {
      // 锁定 Agent 行：与草稿保存（PATCH）串行，在锁内确认目标主机仍是页面看到的主机
      await tx.$queryRaw`SELECT id FROM agents WHERE id = ${agentId}::uuid FOR UPDATE`;
      const agent = await tx.agent.findUniqueOrThrow({ where: { id: agentId } });
      if (agent.status === 'DISABLED')
        throw new AppException(ErrorCode.CONFLICT, '服务已被禁用，不能修改凭据');
      // 凭据绑定当前执行地址的主机：换主机后旧主机的凭据不能用于新主机
      const host = this.hostOf(agent);
      if (!host)
        throw new AppException(ErrorCode.VALIDATION_FAILED, '请先在配置中填写执行地址', [
          { path: 'executeUrl', message: '请先填写执行地址' },
        ]);
      if (host !== input.expectedHost)
        throw new AppException(
          ErrorCode.CONFLICT,
          '执行地址的主机已在其他页面变更，请刷新后确认再填写凭据',
        );
      let c: credentials.CredentialSummary;
      try {
        c = await credentials.putCredential(tx, wrapper, {
          developerId: agent.developerId,
          agentId,
          host,
          secret: input.secret,
          expectedRevision: input.expectedRevision,
          authType: input.authType,
        });
      } catch (err) {
        if (err instanceof credentials.CredentialConflictError)
          throw new AppException(ErrorCode.CONFLICT, err.message);
        throw err;
      }
      await this.audit.record(
        {
          actorId: user.id,
          action: c.version === 1 ? 'agent_credential.create' : 'agent_credential.replace',
          resourceType: 'agent_credential',
          resourceId: c.credentialRef,
          metadata: { agentId, host, version: c.version },
        },
        tx,
      );
      return { c, host };
    });
    return toView(summary.c, summary.host);
  }

  async revoke(user: AuthUser, agentId: string, query: RevokeCredentialQuery): Promise<void> {
    await this.ownedAgent(user, agentId);
    await this.db.$transaction(async (tx) => {
      let result: Awaited<ReturnType<typeof credentials.revokeCredential>>;
      try {
        result = await credentials.revokeCredential(tx, agentId, {
          expectedRevision: query.expectedRevision,
        });
      } catch (err) {
        if (err instanceof credentials.CredentialConflictError)
          throw new AppException(ErrorCode.CONFLICT, err.message);
        throw err;
      }
      if (!result) throw new AppException(ErrorCode.NOT_FOUND, '尚未配置服务凭据');
      // 审计只依据行锁内实际发生的状态转换
      if (result.changed)
        await this.audit.record(
          {
            actorId: user.id,
            action: 'agent_credential.revoke',
            resourceType: 'agent_credential',
            resourceId: result.summary.credentialRef,
            metadata: { agentId, version: result.summary.version },
          },
          tx,
        );
    });
  }

  /**
   * 07 提交审核与发布：该主机上可用的凭据引用；未配置、已撤销或该主机无凭据返回 null。
   * 传入 tx（发布复核）时锁定凭据行，并发撤销须等待发布事务结束。
   */
  activeCredentialRef(
    agentId: string,
    host: string,
    tx?: TransactionClient,
  ): Promise<string | null> {
    return credentials.usableCredentialRef(tx ?? this.db, agentId, host, { lock: !!tx });
  }

  /** 接口测试（09 REQ-004）：按草稿执行地址的主机解密；返回值不得写入日志或测试记录。 */
  resolveForHost(
    agentId: string,
    host: string,
  ): Promise<{
    authType: string;
    secret: credentials.SecretValue;
    credentialId: string;
    version: number;
  }> {
    return credentials.resolveForHost(this.db, this.requireWrapper(), agentId, host);
  }

  /** 该主机当前可用的凭据版本；不解密。 */
  liveCredentialVersion(
    agentId: string,
    host: string,
    tx?: TransactionClient,
  ): Promise<{ credentialId: string; version: number } | null> {
    return credentials.liveCredentialVersion(tx ?? this.db, agentId, host);
  }

  /** 网关（09）在调用瞬间解密；返回值不得写入日志、事件、队列载荷或数据库。 */
  resolveForInvocation(
    credentialRef: string,
    agentVersionId: string,
  ): Promise<{ authType: string; secret: credentials.SecretValue }> {
    return credentials.resolveForInvocation(
      this.db,
      this.requireWrapper(),
      credentialRef,
      agentVersionId,
    );
  }
}
