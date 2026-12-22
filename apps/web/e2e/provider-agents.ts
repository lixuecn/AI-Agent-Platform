import { createPrismaClient, credentials, pricing, registry } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
import { PROVIDER_PORT, PROVIDER_TOKEN } from '../playwright.config';

/**
 * 直接写库发布一个指向 05 示例服务（mock 模式）文案接口的服务：
 * 凭据用 E2E 主密钥加密并授权给 127.0.0.1，Worker 调用时解密。
 */
export async function publishCopywriter(tag: string, maxConcurrency = 3): Promise<string> {
  const prisma = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  try {
    await registry.seedCapabilities(prisma);
    await pricing.ensureDefaultFeeRule(prisma);
    const dev = await prisma.user.create({
      data: {
        email: `jobs-dev-${tag}@example.com`,
        passwordHash: 'x',
        nickname: 'dev',
        roles: ['USER', 'DEVELOPER'],
        developerProfile: {
          create: {
            displayName: `文案工作室 ${tag}`,
            displayNameKey: `文案工作室 ${tag}`,
            contactEmail: 'dev@example.com',
            serviceIntro: 'E2E',
            status: 'APPROVED',
          },
        },
      },
    });
    const agent = await prisma.agent.create({
      data: { developerId: dev.id, name: `文案助手 ${tag}`, draft: {}, draftStatus: 'CLEAN' },
    });
    const cred = await credentials.putCredential(
      prisma,
      credentials.createEnvKeyWrapper(process.env.E2E_CREDENTIALS_MASTER_KEY!),
      {
        developerId: dev.id,
        agentId: agent.id,
        host: '127.0.0.1',
        secret: PROVIDER_TOKEN,
        expectedRevision: 0,
      },
    );
    const inputSchema = {
      type: 'object',
      required: ['prompt'],
      additionalProperties: false,
      properties: {
        prompt: { type: 'string', title: '文案主题', minLength: 1, maxLength: 4000 },
        tone: { type: 'string', title: '语气', maxLength: 100 },
      },
    };
    const base = `http://127.0.0.1:${PROVIDER_PORT}`;
    const version = await prisma.agentVersion.create({
      data: {
        agentId: agent.id,
        version: 1,
        snapshot: {
          name: `文案助手 ${tag}`,
          description: `为电商写种草文案 ${tag}`,
          category: 'writing',
          tags: [tag],
          inputSchema,
          outputSchema: { type: 'object' },
          idempotencySupported: true,
          allowedArtifactTypes: ['text'],
          timeoutSeconds: 60,
        },
        protocolVersion: 'marketplace-http-v1',
        executionMode: 'sync',
        visibility: 'PUBLIC',
        priceMode: 'fixed',
        priceCredits: 30,
        limits: { maxConcurrency, timeoutSeconds: 60 },
        dataPolicy: 'task-input-only',
        credentialRef: cred.credentialRef,
        endpoint: {
          create: {
            agentId: agent.id,
            executeUrl: `${base}/agents/copywriter/tasks`,
            healthUrl: `${base}/health`,
            host: `127.0.0.1:${PROVIDER_PORT}`,
          },
        },
        capabilities: {
          create: [{ capabilityId: 'text.copywrite', inputSchema, outputSchema: {} }],
        },
      },
    });
    await prisma.agent.update({
      where: { id: agent.id },
      data: { status: 'PUBLISHED', currentVersionId: version.id, visibility: 'PUBLIC' },
    });
    return agent.id;
  } finally {
    await prisma.$disconnect();
  }
}
