import type { Prisma, PrismaClient } from '@agent-studio/database';

export interface BulkOptions {
  /** 价格（积分）；0 为免费 */
  credits?: number;
  /** 有效凭据；false 时版本没有凭据引用，可执行判定为 CREDENTIAL_REVOKED（仍是 PUBLISHED，SQL 粗筛无法排除） */
  credential?: boolean;
  offline?: boolean;
  /** 凭据授权的主机（默认与执行地址相同）；不同时 SQL 预筛通过、可执行判定为 CREDENTIAL_REVOKED */
  credentialHost?: string;
  capabilityId?: string;
  /** 能力的输入格式（默认只有可选的 prompt） */
  inputSchema?: Record<string, unknown>;
  /** 第 i 个服务的发布时间 */
  publishedAt?: (i: number) => Date;
  name?: (i: number) => string;
  /** 20：版本快照的附加字段（如 streamingAllowed）、执行模式与状态/取消地址 */
  snapshot?: Record<string, unknown>;
  executionMode?: 'sync' | 'async';
  statusUrlTemplate?: string;
  cancelUrlTemplate?: string;
}

/** 直接写库批量生成已发布的公开服务（与 07 数据库夹具一致），用于分页与扫描上限测试。 */
export async function insertPublished(
  prisma: PrismaClient,
  developerId: string,
  n: number,
  o: BulkOptions = {},
): Promise<string[]> {
  const ids: string[] = [];
  const host = 'agent.example.com';
  const credits = o.credits ?? 0;
  for (let i = 0; i < n; i += 1) {
    const name = o.name?.(i) ?? `批量服务 ${i}`;
    const agent = await prisma.agent.create({
      data: { developerId, name, draft: {}, draftStatus: 'CLEAN' },
    });
    const credential =
      o.credential === false
        ? null
        : await prisma.agentCredential.create({
            data: {
              agentId: agent.id,
              developerId,
              maskedTail: 'test',
              versions: {
                create: {
                  version: 1,
                  host: o.credentialHost ?? host,
                  ciphertext: new Uint8Array([1]),
                  iv: new Uint8Array(12),
                  authTag: new Uint8Array(16),
                  wrappedKey: new Uint8Array(60),
                  keyVersion: 1,
                  maskedTail: 'test',
                },
              },
            },
          });
    const schema = (o.inputSchema ?? {
      type: 'object',
      properties: { prompt: { type: 'string' } },
    }) as Prisma.InputJsonValue;
    const version = await prisma.agentVersion.create({
      data: {
        agentId: agent.id,
        version: 1,
        snapshot: {
          name,
          description: name,
          category: 'writing',
          tags: [],
          ...(o.snapshot ?? {}),
        } as Prisma.InputJsonValue,
        protocolVersion: 'marketplace-http-v1',
        executionMode: o.executionMode ?? 'sync',
        visibility: 'PUBLIC',
        priceMode: credits > 0 ? 'fixed' : 'free',
        priceCredits: credits,
        limits: { maxConcurrency: 5, timeoutSeconds: 60 },
        dataPolicy: 'task-input-only',
        credentialRef: credential?.id ?? null,
        ...(o.publishedAt ? { publishedAt: o.publishedAt(i) } : {}),
        endpoint: {
          create: {
            agentId: agent.id,
            executeUrl: `https://${host}/agents/x/tasks`,
            healthUrl: `https://${host}/health`,
            ...(o.statusUrlTemplate ? { statusUrlTemplate: o.statusUrlTemplate } : {}),
            ...(o.cancelUrlTemplate ? { cancelUrlTemplate: o.cancelUrlTemplate } : {}),
            host,
          },
        },
        capabilities: {
          create: [
            {
              capabilityId: o.capabilityId ?? 'text.copywrite',
              inputSchema: schema,
              outputSchema: {},
            },
          ],
        },
      },
    });
    await prisma.agent.update({
      where: { id: agent.id },
      data: { status: 'PUBLISHED', currentVersionId: version.id, visibility: 'PUBLIC' },
    });
    if (o.offline)
      await prisma.agentHealthState.create({
        data: { agentId: agent.id, status: 'OFFLINE', agentVersionId: version.id },
      });
    ids.push(agent.id);
  }
  return ids;
}

/** 发布时间：基准时间之前 i 分钟（i 越大越旧）。 */
export const minutesAgo = (base: number) => (i: number) => new Date(base - i * 60_000);
