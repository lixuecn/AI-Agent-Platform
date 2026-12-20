import type { INestApplication } from '@nestjs/common';
import type request from 'supertest';
import { vi } from 'vitest';
import { AGENT_DRAFT_DEFAULTS, type Role } from '@agent-studio/contracts';
import { registry } from '@agent-studio/database';
import { PublishPrerequisites } from '../src/registry/publish.ports.js';
import { type Client, loginUser, prismaOf, registerUser } from './helpers.js';

export const COMPLETE_DRAFT = {
  ...AGENT_DRAFT_DEFAULTS,
  name: '图片 Agent',
  description: '根据描述生成图片',
  category: 'design',
  capabilityIds: ['image.generate'],
  executionMode: 'async',
  executeUrl: 'https://agent.example.com/agents/image/tasks',
  healthUrl: 'https://agent.example.com/health',
  statusUrlTemplate: 'https://agent.example.com/agents/image/tasks/{externalTaskId}',
  priceMode: 'fixed',
  priceCredits: 100,
  timeoutSeconds: 300,
};

export const seedCapabilities = (app: INestApplication) => registry.seedCapabilities(prismaOf(app));

/** 已获批的开发者：注册后直接写入 APPROVED 资料与 DEVELOPER 角色，再重新登录。 */
export async function developer(app: INestApplication, email: string): Promise<Client> {
  const c = await registerUser(app, email);
  const prisma = prismaOf(app);
  await prisma.developerProfile.create({
    data: {
      userId: c.userId,
      displayName: email,
      displayNameKey: email,
      contactEmail: email,
      serviceIntro: '测试开发者服务说明',
      status: 'APPROVED',
    },
  });
  await prisma.user.update({ where: { id: c.userId }, data: { roles: ['USER', 'DEVELOPER'] } });
  return loginUser(app, email);
}

export async function withRoles(app: INestApplication, email: string, roles: Role[]) {
  const c = await registerUser(app, email);
  await prismaOf(app).user.update({ where: { id: c.userId }, data: { roles } });
  return loginUser(app, email);
}

export interface PortState {
  verifiedAt: Date | null;
  credential: boolean;
  test: { passed: boolean; at: Date; draftRevision: number } | null;
}

/**
 * 替换 08/09 的前置条件端口。`state.test.draftRevision` 设为 'current' 时自动取 Agent 当前草稿版本，
 * 模拟“刚刚针对当前草稿完成了接口测试”。
 */
export function stubPrerequisites(
  app: INestApplication,
  state: Partial<Omit<PortState, 'test'>> & {
    test?: PortState['test'] | 'current';
  } = {},
) {
  const ports = app.get(PublishPrerequisites);
  const full = { credential: true, test: 'current' as const, ...state };
  // 未指定验证时间时，视为“刚刚完成验证”（每次查询返回当前时间）
  vi.spyOn(ports, 'ownershipVerifiedAt').mockImplementation(async () =>
    'verifiedAt' in state ? (state.verifiedAt ?? null) : new Date(),
  );
  vi.spyOn(ports, 'credentialRef').mockImplementation(async (agentId) =>
    full.credential ? `cred_${agentId}` : null,
  );
  vi.spyOn(ports, 'latestInterfaceTest').mockImplementation(async (agentId) => {
    if (full.test !== 'current') return full.test;
    const a = await prismaOf(app).agent.findUniqueOrThrow({ where: { id: agentId } });
    return { passed: true, at: new Date(), draftRevision: a.draftRevision };
  });
  return full;
}

export function createDraft(
  c: Client,
  draft: Record<string, unknown> = COMPLETE_DRAFT,
): request.Test {
  return c.post('/api/v1/developer/agents').send({ draft });
}
