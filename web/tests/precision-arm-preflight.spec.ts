import { test, expect } from '@playwright/test';
import { startWebFixture } from '../../tests/web-fixture.js';

test('precision comparison asks for a project function and uploaded package, not an ARM manifest', async ({ page }) => {
  const fixture = await startWebFixture({ webRoot: process.env.COREPILOT_PRECISION_WEBROOT });
  try {
    fixture.projects.add({ name: 'Precision fixture', repository_root: fixture.repo, config_path: fixture.configPath });
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.getByRole('navigation').getByRole('button', { name: '精度对比', exact: true }).click();
    await expect(page.getByRole('heading', { name: '选择待比较的算法库包' })).toBeVisible();
    await expect(page.locator('select[aria-label="当前项目"]')).toBeVisible();
    await expect(page.locator('select[aria-label="项目函数"]')).toBeVisible();
    await expect(page.getByRole('button', { name: '上传新的库包' })).toBeVisible();
    await expect(page.getByLabel('ARM 资产清单 JSON')).toHaveCount(0);
    await expect(page.getByText('Model configuration', { exact: true })).toBeVisible();
    await expect(page.getByText(/fixture-model/)).toBeVisible();
    await page.getByRole('button', { name: '上传新的库包' }).click();
    const upload = page.getByRole('dialog', { name: '上传测试库包' });
    await upload.getByLabel('选择库包文件', { exact: true }).setInputFiles({ name: 'libprecision.so', mimeType: 'application/octet-stream', buffer: Buffer.from('precision fixture') });
    await upload.getByLabel('库包名称').fill('客户精度库');
    await expect(upload.getByLabel('动态库入口')).toHaveValue('libprecision.so');
    await upload.getByRole('button', { name: '上传并固定版本' }).click();
    await expect(upload).toHaveCount(0);
    await expect(page.locator('select[aria-label="待比较库包"]')).not.toHaveValue('');
  } finally { await fixture.close(); }
});
