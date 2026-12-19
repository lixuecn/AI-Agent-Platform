import { Injectable } from '@nestjs/common';
import type { Prisma } from '@agent-studio/database';
import { currentRequestId } from '../common/request-context.js';
import { redactObject } from '../common/redact.js';
import { PrismaService } from '../infra/prisma.service.js';

export interface AuditEntry {
  actorId: string | null;
  /** `<领域>.<动作>`，如 user.disable、user.password_reset。 */
  action: string;
  resourceType: string;
  resourceId?: string | null;
  metadata?: Record<string, unknown>;
}

/** 可传入事务客户端，保证审计与业务写入同一事务。 */
type AuditClient = Pick<Prisma.TransactionClient, 'auditLog'>;

/** 审计日志（02 DES-006）：只追加；metadata 写入前脱敏；自动带当前 requestId。 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(entry: AuditEntry, tx?: AuditClient): Promise<void> {
    const client = tx ?? this.prisma.client;
    await client.auditLog.create({
      data: {
        actorId: entry.actorId,
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId ?? null,
        metadata: (redactObject(entry.metadata ?? {}) ?? {}) as Prisma.InputJsonValue,
        requestId: currentRequestId() ?? null,
      },
    });
  }
}
