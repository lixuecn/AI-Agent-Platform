import type { INestApplication } from '@nestjs/common';
import type request from 'supertest';
import { vi } from 'vitest';
import { AGENT_DRAFT_DEFAULTS, type Role } from '@agent-studio/contracts';
import { registry } from '@agent-studio/database';
import { type OwnershipState, PublishPrerequisites } from '../src/registry/publish.ports.js';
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
  /** 归属验证状态；函数形式按主机名返回。默认 VERIFIED。 */
  ownership: OwnershipState | ((host: string) => OwnershipState);
  credential: boolean;
  test: {
    passed: boolean;
    at: Date;
    draftRevision: number;
    credentialCurrent?: boolean;
    pending?: boolean;
  } | null;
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
  vi.spyOn(ports, 'ownership').mockImplementation(async (_agentId, host) => {
    const o = state.ownership ?? 'VERIFIED';
    return typeof o === 'function' ? o(host) : o;
  });
  // 返回真实存在的有效凭据行，并保证该主机有一条占位版本（不会被解密），使发布后的版本通过可执行判定
  vi.spyOn(ports, 'credentialRef').mockImplementation(async (agentId, host) => {
    if (!full.credential) return null;
    const prisma = prismaOf(app);
    const agent = await prisma.agent.findUniqueOrThrow({ where: { id: agentId } });
    const c = await prisma.agentCredential.upsert({
      where: { agentId },
      create: { agentId, developerId: agent.developerId, maskedTail: 'test' },
      update: {},
    });
    if (c.status !== 'ACTIVE') return null;
    const live = await prisma.agentCredentialVersion.findFirst({
      where: { credentialId: c.id, host, destroyedAt: null },
    });
    if (!live) {
      const count = await prisma.agentCredentialVersion.count({ where: { credentialId: c.id } });
      await prisma.agentCredentialVersion.create({
        data: {
          credentialId: c.id,
          version: count + 1,
          host,
          ciphertext: new Uint8Array([1]),
          iv: new Uint8Array(12),
          authTag: new Uint8Array(16),
          wrappedKey: new Uint8Array(60),
          keyVersion: 1,
          maskedTail: 'test',
        },
      });
    }
    return c.id;
  });
  vi.spyOn(ports, 'latestInterfaceTest').mockImplementation(async (agentId) => {
    if (full.test !== 'current')
      return full.test && { credentialCurrent: true, pending: false, ...full.test };
    const a = await prismaOf(app).agent.findUniqueOrThrow({ where: { id: agentId } });
    return {
      passed: true,
      pending: false,
      at: new Date(),
      draftRevision: a.draftRevision,
      credentialCurrent: true,
    };
  });
  return full;
}

export function createDraft(
  c: Client,
  draft: Record<string, unknown> = COMPLETE_DRAFT,
): request.Test {
  return c.post('/api/v1/developer/agents').send({ draft });
}

/**
 * 走真实接口发布一个 Agent：建草稿 → 提交（前置条件桩）→ 审核员批准。
 * 审核员按 app 复用（注册有频率限制）；调用方需在 afterEach 中 vi.restoreAllMocks()。
 */
export async function publishViaApi(
  app: INestApplication,
  dev: Client,
  draft: Record<string, unknown> = COMPLETE_DRAFT,
): Promise<string> {
  stubPrerequisites(app);
  const created = await createDraft(dev, draft);
  if (created.status !== 201) throw new Error(`建草稿失败：${JSON.stringify(created.body)}`);
  const id = created.body.id as string;
  const sub = await dev.post(`/api/v1/developer/agents/${id}/publish`).send({ draftRevision: 1 });
  if (sub.status !== 200) throw new Error(`提交失败：${JSON.stringify(sub.body)}`);
  const ok = await (await reviewerOf(app)).post(`/api/v1/admin/agents/${id}/approve`).send({
    draftRevision: sub.body.draftRevision,
    reviewRound: sub.body.reviewRound,
    note: '审核通过同意',
  });
  if (ok.status !== 200) throw new Error(`批准失败：${JSON.stringify(ok.body)}`);
  return id;
}

const reviewers = new WeakMap<INestApplication, Client>();
async function reviewerOf(app: INestApplication): Promise<Client> {
  const cached = reviewers.get(app);
  // resetState 会清空用户：缓存的审核员不存在时重新创建
  if (cached && (await prismaOf(app).user.count({ where: { id: cached.userId } }))) return cached;
  const r = await withRoles(app, `reviewer-${Date.now()}@example.com`, ['USER', 'REVIEWER']);
  reviewers.set(app, r);
  return r;
}
