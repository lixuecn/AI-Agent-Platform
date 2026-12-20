import { expect, test } from '@playwright/test';
import { CSRF_COOKIE, CSRF_HEADER } from '@agent-studio/contracts';
import { becomeDeveloper } from './helpers';
import { writeVerificationStub } from './verification-stub';

const SECRET = 'e2e-service-token-SHOULD-NOT-SHOW-4321';

test('生成挑战 → 使用测试桩完成验证 → 写入凭据后只显示掩码；前置条件随之更新', async ({ page }) => {
  await becomeDeveloper(page, 'agent-verify');
  const csrf = (await page.context().cookies()).find((c) => c.name === CSRF_COOKIE)!.value;
  const host = `svc-${Date.now()}.example.com`;
  const created = await page.request.post('/api/v1/developer/agents', {
    headers: { [CSRF_HEADER]: csrf },
    data: {
      draft: {
        name: `接入测试 ${Date.now()}`,
        description: '验证与凭据',
        category: 'writing',
        capabilityIds: ['text.copywrite'],
        executeUrl: `https://${host}/run`,
        healthUrl: `https://${host}/health`,
      },
    },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  writeVerificationStub({});
  await page.goto(`/developer/agents/${id}/settings`);
  await page.getByRole('tab', { name: '接入' }).click();

  // 归属验证：DNS 方式
  await expect(page.getByTestId('ownership-host')).toHaveText(host);
  await expect(page.getByTestId('ownership-status')).toHaveText('未验证');
  await page.getByRole('button', { name: '生成验证挑战' }).click();
  await expect(page.getByTestId('challenge-location')).toContainText(
    `_agent-marketplace-challenge.${host}`,
  );
  const value = (await page.getByTestId('challenge-value').innerText()).trim();
  expect(value).toMatch(/^agent-marketplace-verification=/);

  // 记录未生效：检查失败并显示原因
  await page.getByRole('button', { name: '检查' }).click();
  await expect(page.getByTestId('challenge-error')).toContainText('未在');

  // 测试桩中配置 TXT 记录后检查通过
  writeVerificationStub({ dns: { [`_agent-marketplace-challenge.${host}`]: [value] } });
  await page.getByRole('button', { name: '检查' }).click();
  await expect(page.getByText('域名归属验证通过')).toBeVisible();
  await expect(page.getByTestId('ownership-status')).toHaveText('已验证');

  // 服务凭据：保存后只显示末尾 4 位，页面任何地方都没有原文
  await page.getByLabel('服务凭据').fill(SECRET);
  await page.getByRole('button', { name: '保存凭据' }).click();
  await expect(page.getByText('凭据已保存')).toBeVisible();
  await expect(page.getByTestId('credential-mask')).toHaveText('••••4321');
  await expect(page.getByLabel('服务凭据')).toHaveValue('');
  expect(await page.content()).not.toContain(SECRET);
  await page.reload();
  await page.getByRole('tab', { name: '接入' }).click();
  await expect(page.getByTestId('credential-mask')).toHaveText('••••4321');
  expect(await page.content()).not.toContain(SECRET);

  // 发布页：归属与凭据已满足，只剩接口测试（09）
  await page.getByRole('tab', { name: /发布/ }).click();
  const blockers = page.getByTestId('publish-blockers');
  await expect(blockers).toContainText('尚未进行接口测试');
  await expect(blockers).not.toContainText('域名归属验证');
  await expect(blockers).not.toContainText('服务访问凭据');

  // 撤销凭据后再次缺少凭据
  await page.getByRole('tab', { name: '接入' }).click();
  await page.getByRole('button', { name: '撤销凭据' }).click();
  await page.getByRole('button', { name: /确\s*定|OK/ }).click();
  await expect(page.getByText('凭据已撤销')).toBeVisible();
  await page.getByRole('tab', { name: /发布/ }).click();
  await expect(page.getByTestId('publish-blockers')).toContainText('尚未配置服务访问凭据');
});
