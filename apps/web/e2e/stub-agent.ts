import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, type Page } from '@playwright/test';
import { CSRF_COOKIE, CSRF_HEADER, IDEMPOTENCY_HEADER } from '@agent-studio/contracts';
import { createPrismaClient, credentials, pricing, registry } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';

/** 合法的 1×1 PNG */
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
export const REPORT_MD = '# 产物报告\n\n- 第一条\n\n<script>window.__artifactXss = 1</script>';
const TOKEN = 'e2e-stub-agent-token-0123456789';

/** 下一次执行的应答；`fail` 时按协议返回不可重试的 FAILED（17 E2E 构造失败任务） */
export interface Reply {
  delayMs?: number;
  text: string;
  artifacts: Record<string, unknown>[];
  fail?: { code: string; message: string };
  /** 收到请求后直接断开连接（请求已发出、没有响应：平台判为结果不明，18 E2E） */
  drop?: boolean;
  /** 21：直接返回该 HTTP 状态（如 401：服务拒绝平台凭据，确定未执行） */
  httpStatus?: number;
}

export interface StubAgent {
  base: string;
  /** 每个路径被请求的次数 */
  hits: Map<string, number>;
  /** 下一次执行的应答 */
  set(reply: Reply): void;
  close(): Promise<void>;
}

/**
 * 14 E2E 桩服务（在测试进程内运行，Worker 经受控出站调用）：执行接口按设置返回文本与产物描述，
 * 产物文件与“外部追踪图片”由同一服务提供，并记录请求次数（用于断言浏览器没有直接请求外部地址）。
 */
export async function startStubAgent(): Promise<StubAgent> {
  const hits = new Map<string, number>();
  let reply: Reply = {
    text: '完成',
    artifacts: [],
  };
  const server = http.createServer((req, res) => {
    const p = (req.url ?? '').split('?')[0]!;
    hits.set(p, (hits.get(p) ?? 0) + 1);
    if (req.method === 'POST' && p === '/agents/x/tasks') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw) as { invocationId: string };
        const r = reply;
        if (r.drop) {
          req.socket.destroy();
          return;
        }
        if (r.httpStatus) {
          res.writeHead(r.httpStatus, { 'content-type': 'application/json' });
          res.end('{}');
          return;
        }
        setTimeout(() => {
          // 同步失败按协议用 4xx 返回失败结构（PRD §8.7）
          res.writeHead(r.fail ? 422 : 200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify(
              r.fail
                ? {
                    protocolVersion: 'marketplace-http-v1',
                    invocationId: body.invocationId,
                    status: 'FAILED',
                    error: { ...r.fail, retryable: false },
                  }
                : {
                    protocolVersion: 'marketplace-http-v1',
                    invocationId: body.invocationId,
                    status: 'SUCCEEDED',
                    output: { text: r.text, artifacts: r.artifacts },
                  },
            ),
          );
        }, r.delayMs ?? 0);
      });
      return;
    }
    const send = (status: number, type: string, data: Buffer | string) => {
      res.writeHead(status, { 'content-type': type });
      res.end(data);
    };
    if (p === '/health') return send(200, 'application/json', '{"status":"ok"}');
    if (p === '/files/cat.png' || p === '/tracker.png') return send(200, 'image/png', PNG);
    if (p === '/files/report.md') return send(200, 'text/markdown', REPORT_MD);
    if (p === '/files/fake.png')
      return send(200, 'image/png', '<!DOCTYPE html><html><script>alert(1)</script></html>');
    send(404, 'text/plain', 'not found');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    hits,
    set: (r) => {
      reply = r;
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** 直接写库发布指向桩服务的服务（凭据用 E2E 主密钥加密，授权给 127.0.0.1）。 */
export async function publishStubAgent(
  stub: StubAgent,
  tag: string,
  capabilities: string[] = ['text.copywrite'],
  priceCredits = 20,
): Promise<string> {
  const prisma = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  try {
    await registry.seedCapabilities(prisma);
    await pricing.ensureDefaultFeeRule(prisma);
    const dev = await prisma.user.create({
      data: {
        email: `rt-dev-${tag}@example.com`,
        passwordHash: 'x',
        nickname: 'dev',
        roles: ['USER', 'DEVELOPER'],
        developerProfile: {
          create: {
            displayName: `实时工作室 ${tag}`,
            displayNameKey: `实时工作室 ${tag}`,
            contactEmail: 'dev@example.com',
            serviceIntro: 'E2E',
            status: 'APPROVED',
          },
        },
      },
    });
    const agent = await prisma.agent.create({
      data: { developerId: dev.id, name: `产物服务 ${tag}`, draft: {}, draftStatus: 'CLEAN' },
    });
    const cred = await credentials.putCredential(
      prisma,
      credentials.createEnvKeyWrapper(process.env.E2E_CREDENTIALS_MASTER_KEY!),
      {
        developerId: dev.id,
        agentId: agent.id,
        host: '127.0.0.1',
        secret: TOKEN,
        expectedRevision: 0,
      },
    );
    const inputSchema = {
      type: 'object',
      required: ['prompt'],
      additionalProperties: false,
      properties: { prompt: { type: 'string', title: '主题', minLength: 1, maxLength: 200 } },
    };
    const version = await prisma.agentVersion.create({
      data: {
        agentId: agent.id,
        version: 1,
        snapshot: {
          name: `产物服务 ${tag}`,
          description: `生成图片与报告 ${tag}`,
          category: 'writing',
          tags: [tag],
          inputSchema,
          outputSchema: { type: 'object' },
          idempotencySupported: true,
          allowedArtifactTypes: ['text', 'image'],
          timeoutSeconds: 60,
        },
        protocolVersion: 'marketplace-http-v1',
        executionMode: 'sync',
        visibility: 'PUBLIC',
        priceMode: 'fixed',
        priceCredits,
        limits: { maxConcurrency: 3, timeoutSeconds: 60 },
        dataPolicy: 'task-input-only',
        credentialRef: cred.credentialRef,
        endpoint: {
          create: {
            agentId: agent.id,
            executeUrl: `${stub.base}/agents/x/tasks`,
            healthUrl: `${stub.base}/health`,
            host: new URL(stub.base).host,
          },
        },
        capabilities: {
          create: capabilities.map((capabilityId) => ({
            capabilityId,
            inputSchema,
            outputSchema: {},
          })),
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

/** 经接口报价并确认受理（当前页面的会话），返回任务与 Run。 */
export async function createJobViaApi(page: Page, agentId: string) {
  const csrf = (await page.context().cookies()).find((c) => c.name === CSRF_COOKIE)!.value;
  const q = await page.request.post('/api/v1/jobs/quote', {
    headers: { [CSRF_HEADER]: csrf },
    data: {
      title: '生成图片与报告',
      description: 'E2E',
      mode: 'agent',
      agentId,
      input: { prompt: '秋季新品' },
      budgetCredits: 100,
    },
  });
  expect(q.status(), await q.text()).toBe(200);
  const quote = (await q.json()) as { quoteId: string };
  const r = await page.request.post('/api/v1/jobs', {
    headers: { [CSRF_HEADER]: csrf, [IDEMPOTENCY_HEADER]: randomUUID() },
    data: { quoteId: quote.quoteId, budgetCredits: 100, confirmedDataRecipients: [agentId] },
  });
  expect(r.status(), await r.text()).toBe(202);
  return (await r.json()) as { jobId: string; runId: string };
}
