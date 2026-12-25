import { Injectable } from '@nestjs/common';
import type { TransactionClient } from '@agent-studio/database';
import { CredentialsService } from '../credentials/credentials.service.js';
import { PrismaService } from '../infra/prisma.service.js';
import { VerificationService } from '../verification/verification.service.js';
import {
  type InterfaceTestResult,
  type OwnershipState,
  PublishPrerequisites,
} from './publish.ports.js';

/** 前置条件的平台实现：08 归属验证与凭据、09 接口测试。 */
@Injectable()
export class PlatformPublishPrerequisites extends PublishPrerequisites {
  constructor(
    private readonly prisma: PrismaService,
    private readonly verification: VerificationService,
    private readonly credentials: CredentialsService,
  ) {
    super();
  }

  override async ownership(
    agentId: string,
    host: string,
    tx?: TransactionClient,
  ): Promise<OwnershipState> {
    const db = tx ?? this.prisma.client;
    const agent = await db.agent.findUnique({
      where: { id: agentId },
      select: { developerId: true },
    });
    return agent ? this.verification.ownershipState(agent.developerId, host, { db }) : 'NONE';
  }

  override credentialRef(
    agentId: string,
    host: string,
    tx?: TransactionClient,
  ): Promise<string | null> {
    return this.credentials.activeCredentialRef(agentId, host, tx);
  }

  /** 09：最近一次契约测试（样例调用不计入发布前置条件），并核对测试所用凭据是否仍是该主机当前版本。 */
  override async latestInterfaceTest(
    agentId: string,
    host: string | null,
    tx?: TransactionClient,
  ): Promise<InterfaceTestResult | null> {
    const db = tx ?? this.prisma.client;
    const r = await db.agentTestRecord.findFirst({
      where: { agentId, mode: 'CONTRACT' },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
    });
    if (!r) return null;
    const live = host ? await this.credentials.liveCredentialVersion(agentId, host, tx) : null;
    return {
      passed: r.passed,
      pending: r.e2eStatus === 'PENDING',
      // 24 小时有效期从结论确定时算：端到端在后台完成的以完成时间为准（CR A-03）
      at: r.completedAt ?? r.createdAt,
      draftRevision: r.draftRevision,
      credentialCurrent:
        !!live && live.credentialId === r.credentialId && live.version === r.credentialVersion,
    };
  }
}
