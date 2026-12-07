import { test, expect } from '@playwright/test';
import { startWebFixture } from '../../tests/web-fixture.js';

test('baseline package selection stays local on forward and backward navigation', async ({ page }) => {
  test.setTimeout(30_000);
  const fixture = await startWebFixture({ webRoot: process.env.COREPILOT_PRECISION_WEBROOT });
  try {
    const project = fixture.projects.add({ name: 'Scratch source', category: 'IPPI', repository_root: fixture.repo, config_path: fixture.configPath });
    const created = fixture.testing.assets.create({ name: 'Scratch library', category: 'IPPI' });
    await fixture.testing.assets.upload(created.asset_id, 'entry.so', (async function* () { yield Buffer.from('fixture'); })());
    const asset = await fixture.testing.assets.finalize(created.asset_id, { entry_path: 'entry.so' });
    await page.route('**/v1/projects/*/config', async route => {
      const response = await route.fetch(), body = await response.json();
      body.config.runner = { mode: 'rpc', machine_id: 'scratch-machine' };
      await route.fulfill({ response, json: body });
    });
    await page.route('**/v1/machines', route => route.fulfill({ json: { machines: [{ machine_id: 'scratch-machine', name: 'Scratch Runner', status: 'ONLINE' }] } }));
    await page.route('**/v1/precision-agent/projects/**/inventory', route => route.fulfill({ json: { inventory: { inventory_id: 'scratch', entries: [] }, mappings: [] } }));
    const calls: string[] = [];
    await page.route('**/precision-agent/library-prewarm', async route => {
      calls.push(route.request().url()); await route.abort();
    });
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.getByLabel('当前项目').selectOption(project.project_id);
    await page.getByRole('navigation').getByRole('button', { name: '精度对比', exact: true }).click();
    await page.getByRole('checkbox', { name: /Scratch library/ }).check();
    await expect(page.getByText('Scratch Runner')).toBeVisible();
    expect(calls).toHaveLength(0);
    const next = page.getByRole('button', { name: /下一步：选择接口/ });
    await expect(next).toBeEnabled(); await next.click();
    await expect(page.getByRole('heading', { name: '选择要比较的接口' })).toBeVisible();
    await page.getByRole('button', { name: '← 上一步' }).click();
    await expect(next).toBeEnabled(); await next.click();
    await expect(page.getByRole('heading', { name: '选择要比较的接口' })).toBeVisible();
    expect(calls).toEqual([]); expect(fixture.modelRequests.inference).toBe(0);
  } finally { await fixture.close(); }
});
