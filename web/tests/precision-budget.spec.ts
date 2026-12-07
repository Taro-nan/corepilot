import { test, expect } from '@playwright/test';
import { startWebFixture } from '../../tests/web-fixture.js';

test('precision workbench does not require users to configure a project model budget', async ({ page }) => {
  const fixture = await startWebFixture();
  try {
    fixture.projects.add({ name: 'Precision UI fixture', repository_root: fixture.repo, config_path: fixture.configPath });
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.getByRole('navigation').getByRole('button', { name: '精度对比', exact: true }).click();
    await expect(page.getByRole('heading', { name: '选择精度对比对象' })).toBeVisible();
    await expect(page.getByText('项目模型预算')).toHaveCount(0);
    await expect(page.getByLabel('请求次数上限（留空不限）')).toHaveCount(0);
  } finally { await fixture.close(); }
});
