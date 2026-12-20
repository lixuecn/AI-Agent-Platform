import { Injectable } from '@nestjs/common';
import type { TransactionClient } from '@agent-studio/database';
import { CredentialsService } from '../credentials/credentials.service.js';
import { PrismaService } from '../infra/prisma.service.js';
import { VerificationService } from '../verification/verification.service.js';
import { type OwnershipState, PublishPrerequisites } from './publish.ports.js';

/** 前置条件的平台实现：08 归属验证与凭据已接入；09 接口测试接入前沿用默认（未测试）。 */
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
}
