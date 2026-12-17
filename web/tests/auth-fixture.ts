import { expect, type Page } from '@playwright/test';

export async function loginAsRoot(page: Page): Promise<void> {
  await page.getByLabel('账号', { exact: true }).fill('root');
  await page.getByLabel('密码', { exact: true }).fill('root');
  await page.getByRole('button', { name: '进入工作台', exact: true }).click();
  await expect(page.getByRole('navigation')).toBeVisible();
}
