import { expect, type Page } from '@playwright/test';

export const PASSWORD = 'Passw0rd123';

export function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

/** 通过接口注册（共享页面的 Cookie），返回邮箱。 */
export async function registerViaApi(
  page: Page,
  prefix: string,
  nickname?: string,
): Promise<string> {
  const email = uniqueEmail(prefix);
  const res = await page.request.post('/api/v1/auth/register', {
    data: { email, password: PASSWORD, nickname },
  });
  expect(res.status(), await res.text()).toBe(201);
  return email;
}

export async function loginViaUi(page: Page, email: string, password = PASSWORD): Promise<void> {
  await page.getByLabel('邮箱').fill(email);
  await page.getByLabel('密码').fill(password);
  await page.getByRole('main').getByRole('button', { name: '登录', exact: true }).click();
}
