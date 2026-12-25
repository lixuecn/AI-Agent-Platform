import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { CSRF_COOKIE, CSRF_HEADER, DEFAULT_INPUT_SCHEMA } from '@agent-studio/contracts';
import { createPrismaClient, pricing, workflows } from '@agent-studio/database';
import { rootEnv } from '../../../vitest.env.mjs';
import { INSECURE_WEB_PORT, PROVIDER_PORT, PROVIDER_TOKEN } from '../playwright.config';
import { becomeDeveloper, registerViaApi } from './helpers';
import { writeVerificationStub } from './verification-stub';
import { createJobViaApi } from './stub-agent';

const baseURL = 'http://localhost:' + INSECURE_WEB_PORT;
test.use({ baseURL });
async function post(page: Page, path: string, data: Record<string, unknown>) {
  const csrf = (await page.context().cookies()).find((c) => c.name === CSRF_COOKIE)!.value;
  const res = await page.request.post('/api/v1/' + path, {
    headers: { [CSRF_HEADER]: csrf },
    data,
    timeout: 65000,
  });
  expect(res.ok(), path + ' ' + (await res.text()).slice(0, 400)).toBeTruthy();
  return res.json();
}

test('19 演示：三种服务验证和审核、异步图片交付、结算与审计', async ({ browser, page }) => {
  test.setTimeout(180000);
  const tag = randomUUID().slice(0, 8);
  const db = createPrismaClient(rootEnv().DATABASE_URL_TEST!);
  const dev = await browser.newPage({ baseURL });
  const admin = await browser.newPage({ baseURL });
  const provider = 'http://127.0.0.1:' + PROVIDER_PORT;
  try {
    await becomeDeveloper(dev, 'demo-dev');
    const email = await registerViaApi(admin, 'demo-admin');
    await db.user.update({ where: { email }, data: { roles: ['USER', 'ADMIN'] } });
    await pricing.ensureDefaultFeeRule(db);
    await workflows.seedWorkflowTemplates(db);
    const ids = new Map<string, string>();
    for (const [kind, ability, category] of [
      ['copywriter', 'text.copywrite', 'writing'],
      ['image', 'image.generate', 'design'],
      ['code', 'code.generate', 'development'],
    ] as const) {
      const url = provider + '/agents/' + kind + '/tasks';
      const draft = {
        name: kind + ' ' + tag,
        description: '演示示例服务 ' + kind,
        category,
        capabilityIds: [ability],
        priceMode: 'fixed',
        priceCredits: 30,
        healthUrl: provider + '/health',
        executeUrl: url,
        ...(kind === 'image'
          ? {
              executionMode: 'async',
              statusUrlTemplate: url + '/{externalTaskId}',
              allowedArtifactTypes: ['text', 'image'],
            }
          : {}),
        ...(kind === 'code'
          ? {
              inputSchema: {
                ...DEFAULT_INPUT_SCHEMA,
                required: ['prompt', 'language'],
                properties: { ...DEFAULT_INPUT_SCHEMA.properties, language: { type: 'string' } },
              },
            }
          : {}),
      };
      const { id } = await post(dev, 'developer/agents', { draft });
      ids.set(kind, id);
      const path = 'developer/agents/' + id;
      if (kind === 'copywriter') {
        const { challenge } = await post(dev, path + '/verify', { method: 'dns' });
        writeVerificationStub({
          dns: { '_agent-marketplace-challenge.127.0.0.1': [challenge.value] },
        });
        await post(dev, path + '/verify', { action: 'check' });
      }
      await post(dev, path + '/credentials', {
        authType: 'bearer',
        secret: PROVIDER_TOKEN,
        expectedRevision: 0,
        expectedHost: '127.0.0.1',
      });
      const input = { prompt: '秋季新品', ...(kind === 'code' ? { language: 'JavaScript' } : {}) };
      const report = await post(dev, path + '/test', { mode: 'contract', input });
      expect(report.passed, JSON.stringify(report.items)).toBe(true);
      const detail = await (await dev.request.get('/api/v1/' + path)).json();
      const pending = await post(dev, path + '/publish', { draftRevision: detail.draftRevision });
      await post(admin, 'admin/agents/' + id + '/approve', {
        draftRevision: pending.draftRevision,
        reviewRound: pending.reviewRound,
        note: '演示契约验证通过',
      });
    }
    await registerViaApi(page, 'demo-user');
    const agent = ids.get('image')!;
    await page.goto('/agents/' + agent);
    await expect(page.getByText('image ' + tag).first()).toBeVisible();
    const { jobId, runId } = await createJobViaApi(page, agent);
    const sse = page.waitForResponse(
      (r) => r.url().includes('/runs/' + runId + '/events') && r.status() === 200,
    );
    await page.goto('/jobs/' + jobId);
    await sse;
    await expect(page.getByTestId('job-status')).toHaveText('待验收', { timeout: 45000 });
    await expect(page.getByTestId('artifact-list').locator('img').first()).toBeVisible();
    const run = await (await page.request.get('/api/v1/runs/' + runId)).json();
    expect(run.cost.held).toBe(100);
    expect(run.nodes[0].invocation.pollCount).toBeGreaterThan(0);
    expect(run.events.map((e: { type: string }) => e.type)).toContain('invocation.accepted');
    await page.getByTestId('acceptance-panel').getByTestId('accept').click();
    await page.getByRole('button', { name: '确认通过' }).click();
    await expect(page.getByTestId('job-status')).toHaveText('已完成');
    expect(await (await page.request.get('/api/v1/credits/account')).json()).toMatchObject({
      available: 967,
      held: 0,
    });
    expect(
      await db.developerRewardLedger.count({ where: { jobId, type: 'GRANT', rewardPoints: 30 } }),
    ).toBe(1);
    for (const path of ['health', 'audit-logs'])
      expect((await admin.request.get('/api/v1/admin/' + path)).status()).toBe(200);
  } finally {
    await db.$disconnect();
    await dev.close();
    await admin.close();
  }
});
