import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { registerViaApi } from './helpers';
import {
  createJobViaApi,
  PNG,
  publishStubAgent,
  startStubAgent,
  type StubAgent,
} from './stub-agent';

let stub: StubAgent;
test.beforeAll(async () => {
  stub = await startStubAgent();
});
test.afterAll(() => stub.close());

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

test('14 AT-23：产物入库后预览图片与 Markdown（不执行脚本）并下载，内容一致；其他用户无权下载', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const tag = randomUUID().slice(0, 8);
  stub.set({
    text: '已生成图片与报告',
    artifacts: [
      { type: 'image', mimeType: 'image/png', url: `${stub.base}/files/cat.png`, name: '猫.png' },
      {
        type: 'text',
        mimeType: 'text/markdown',
        url: `${stub.base}/files/report.md`,
        name: '报告.md',
      },
    ],
  });
  const agentId = await publishStubAgent(stub, tag);
  await registerViaApi(page, 'art');
  const { jobId, runId } = await createJobViaApi(page, agentId);
  await page.goto(`/jobs/${jobId}`);
  await expect(page.getByTestId('job-status')).toHaveText('待验收', { timeout: 30_000 });

  const list = page.getByTestId('artifact-list');
  await expect(list.getByText('猫.png')).toBeVisible();
  await expect(list.getByText('报告.md')).toBeVisible();
  // 图片经平台授权接口预览（不是服务方地址）
  const img = list.locator('img').first();
  await expect(img).toHaveAttribute(
    'src',
    /\/api\/v1\/artifacts\/[0-9a-f-]{36}\/download\?inline=1$/,
  );
  await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(1);

  // Markdown 预览：安全渲染，脚本不执行
  await list
    .locator('.ant-card', { hasText: '报告.md' })
    .getByRole('button', { name: /预览/ })
    .click();
  const md = page.getByTestId('artifact-markdown');
  await expect(md.getByRole('heading', { name: '产物报告' })).toBeVisible();
  await expect(md.locator('script')).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as unknown as { __artifactXss?: number }).__artifactXss),
  ).toBeUndefined();
  await page.keyboard.press('Escape');

  // 下载：内容与服务方产物一致
  const downloading = page.waitForEvent('download');
  await list
    .locator('.ant-card', { hasText: '猫.png' })
    .getByRole('link', { name: /下载/ })
    .click();
  const file = await downloading;
  expect(file.suggestedFilename()).toBe('猫.png');
  expect(sha(readFileSync((await file.path())!))).toBe(sha(PNG));

  // 其他用户：列表与下载都 404
  const ids = (
    (await (await page.request.get(`/api/v1/runs/${runId}/artifacts`)).json()) as {
      items: { id: string }[];
    }
  ).items.map((a) => a.id);
  expect(ids).toHaveLength(2);
  const ctx = await browser.newContext();
  const other = await ctx.newPage();
  await registerViaApi(other, 'art-other');
  expect((await other.request.get(`/api/v1/artifacts/${ids[0]}/download`)).status()).toBe(404);
  expect((await other.request.get(`/api/v1/runs/${runId}/artifacts`)).status()).toBe(404);
  await ctx.close();
});

test('14 AT-23：声明 PNG 实为 HTML 的产物被拒绝：任务失败、不计费、页面没有可用产物', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const tag = randomUUID().slice(0, 8);
  stub.set({
    text: '图片已生成',
    artifacts: [{ type: 'image', mimeType: 'image/png', url: `${stub.base}/files/fake.png` }],
  });
  const agentId = await publishStubAgent(stub, tag);
  await registerViaApi(page, 'art-bad');
  const { jobId } = await createJobViaApi(page, agentId);
  await page.goto(`/jobs/${jobId}`);
  await expect(page.getByTestId('job-status')).toHaveText('失败', { timeout: 30_000 });
  await expect(page.getByText('ARTIFACT_REJECTED').first()).toBeVisible();
  await expect(page.getByText('暂无可用产物')).toBeVisible();
  const account = (await (await page.request.get('/api/v1/credits/account')).json()) as {
    held: number;
  };
  expect(account.held).toBe(0);
});
