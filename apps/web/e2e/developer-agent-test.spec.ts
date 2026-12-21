import { expect, type Page, test } from '@playwright/test';
import { CSRF_COOKIE, CSRF_HEADER } from '@agent-studio/contracts';
import { INSECURE_WEB_PORT, PROVIDER_PORT, PROVIDER_TOKEN } from '../playwright.config';
import { becomeDeveloper } from './helpers';
import { writeVerificationStub } from './verification-stub';

// 本用例调用本地 http 示例服务：使用允许本地地址的那组 API/web
test.use({ baseURL: `http://localhost:${INSECURE_WEB_PORT}` });

const PROVIDER = `http://127.0.0.1:${PROVIDER_PORT}`;
const HOST = '127.0.0.1';

async function csrfOf(page: Page) {
  return (await page.context().cookies()).find((c) => c.name === CSRF_COOKIE)!.value;
}

/** 通过接口完成：创建同步服务草稿 → 归属验证（测试桩）→ 保存凭据。 */
async function readyAgent(page: Page, token: string) {
  const csrf = await csrfOf(page);
  const headers = { [CSRF_HEADER]: csrf };
  const created = await page.request.post('/api/v1/developer/agents', {
    headers,
    data: {
      draft: {
        name: `接口测试 ${Date.now()}`,
        description: '调用 05 示例服务',
        category: 'writing',
        capabilityIds: ['text.copywrite'],
        executeUrl: `${PROVIDER}/agents/copywriter/tasks`,
        healthUrl: `${PROVIDER}/health`,
      },
    },
  });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const challenge = await page.request.post(`/api/v1/developer/agents/${id}/verify`, {
    headers,
    data: { method: 'dns' },
  });
  const value = ((await challenge.json()) as { challenge: { value: string } }).challenge.value;
  writeVerificationStub({ dns: { [`_agent-marketplace-challenge.${HOST}`]: [value] } });
  const checked = await page.request.post(`/api/v1/developer/agents/${id}/verify`, {
    headers,
    data: { action: 'check' },
  });
  expect(checked.status()).toBe(200);
  const cred = await page.request.post(`/api/v1/developer/agents/${id}/credentials`, {
    headers,
    data: { authType: 'bearer', secret: token, expectedRevision: 0, expectedHost: HOST },
  });
  expect(cred.status()).toBe(201);
  return id;
}

test('契约测试对 05 示例服务逐项通过，发布前置条件不再缺少接口测试；页面不出现凭据', async ({
  page,
}) => {
  await becomeDeveloper(page, 'agent-test');
  const id = await readyAgent(page, PROVIDER_TOKEN);
  await page.goto(`/developer/agents/${id}/settings`);
  await page.getByRole('tab', { name: '测试' }).click();
  await expect(page.getByLabel('样例输入')).toHaveValue(/"prompt": "接口测试样例"/);
  await page.getByRole('button', { name: '开始测试' }).click();
  await expect(page.getByTestId('test-passed')).toHaveText('通过', { timeout: 60_000 });
  for (const item of [
    'health',
    'auth.missing',
    'auth.invalid',
    'execute',
    'output.schema',
    'idempotency.replay',
    'error.structure',
  ])
    await expect(page.getByTestId(`test-item-${item}`)).toHaveAttribute('data-status', 'passed');
  await expect(page.getByText('模拟结果（mock）')).toBeVisible();
  expect(await page.content()).not.toContain(PROVIDER_TOKEN);

  await page.getByRole('tab', { name: /发布/ }).click();
  await expect(page.getByTestId('publish-blockers')).toHaveCount(0);
});

test('保存的凭据错误（AT-06）：测试未通过，发布页提示最近一次接口测试未通过', async ({ page }) => {
  await becomeDeveloper(page, 'agent-test-bad');
  const wrong = 'e2e-wrong-token-SHOULD-NOT-SHOW-9876';
  const id = await readyAgent(page, wrong);
  await page.goto(`/developer/agents/${id}/settings`);
  await page.getByRole('tab', { name: '测试' }).click();
  await page.getByRole('button', { name: '开始测试' }).click();
  await expect(page.getByTestId('test-passed')).toHaveText('未通过', { timeout: 60_000 });
  await expect(page.getByTestId('test-item-execute')).toHaveAttribute('data-status', 'failed');
  await expect(page.getByTestId('test-item-execute')).toContainText('AGENT_AUTH_FAILED');
  expect(await page.content()).not.toContain(wrong);
  await page.getByRole('tab', { name: /发布/ }).click();
  await expect(page.getByTestId('publish-blockers')).toContainText('最近一次接口测试未通过');
});
