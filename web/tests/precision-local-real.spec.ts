import { test, expect } from '@playwright/test';
import { PrecisionLocalService } from '../../src/application/precision-local-service.js';
import { loadOptimizationConfig, resolveOptimizationApiKey } from '../../src/config/optimization-config.js';
import { startWebFixture } from '../../tests/web-fixture.js';

test('Windows browser runs real Intel conversion through the local Runner and restores the result', async ({ page }) => {
  const driver = process.env.COREPILOT_PRECISION_REAL_DRIVER, dll = process.env.COREPILOT_PRECISION_REAL_DLLS;
  const evidence = process.env.COREPILOT_PRECISION_EVIDENCE_DIR, webRoot = process.env.COREPILOT_PRECISION_WEBROOT;
  test.skip(process.platform !== 'win32' || !driver || !dll || !evidence || !webRoot, 'real Windows Intel assets and isolated web build must be explicitly configured');
  const precision = new PrecisionLocalService(evidence!);
  const fixture = await startWebFixture({ precisionLocal: () => precision, webRoot });
  try {
    const modelConfig = process.env.COREPILOT_PRECISION_REAL_MODEL_CONFIG;
    if (modelConfig) {
      const project = fixture.projects.add({ name: '精度模型验证', repository_root: fixture.repo });
      const model = loadOptimizationConfig(modelConfig).config;
      const apiKey = resolveOptimizationApiKey(model).apiKey;
      fixture.projects.saveConfig(project.project_id, { ...fixture.projects.config(project.project_id), model: { ...model.model, api_key: apiKey } });
    }
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.getByRole('navigation').getByRole('button', { name: '精度对比', exact: true }).click();
    await expect(page.getByRole('heading', { name: '精度对比' })).toBeVisible();
    await expect(page.getByText('HMPPI_Convert_8s64f_C1R')).toBeVisible();
    await page.getByLabel('专项驱动绝对路径').fill(driver!);
    await page.getByLabel('Intel IPPI DLL 目录').fill(dll!);
    await page.getByRole('button', { name: '开始本机测试' }).click();
    await expect(page.getByRole('row', { name: /不一致数量/ })).toContainText('0', { timeout: 60_000 });
    await expect(page.getByText('ARM 两库尚未接入', { exact: false })).toBeVisible();
    await expect(page.getByRole('row', { name: /对比元素/ })).toContainText('256');
    await expect(page.getByText('最少保证小数位', { exact: true })).toBeVisible();
    await expect(page.getByText('有效样本覆盖', { exact: true })).toBeVisible();
    await expect(page.getByText('256/256', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('精确', { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('columnheader', { name: '平台' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: '实际函数' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: '小数位' })).toBeVisible();
    if (modelConfig) {
      await expect(page.getByText('可能原因（推测）：', { exact: false })).toBeVisible({ timeout: 90_000 });
      await expect(page.getByText('以下内容是模型解释和假设，需人工审阅。', { exact: false })).toBeVisible();
    }
    await page.reload();
    await expect(page.getByRole('row', { name: /不一致数量/ })).toContainText('0', { timeout: 60_000 });
    const binding = await page.evaluate(() => JSON.parse(localStorage.getItem('corepilot-precision-local-run') ?? 'null'));
    expect(binding.version).toBe(2);
    const unguarded = await page.request.get(`${fixture.url}/v1/precision/local/${binding.id}`);
    expect(unguarded.status()).toBe(409);
    const wrongDatabase = '00000000-0000-4000-8000-000000000000';
    const wrong = await page.request.get(`${fixture.url}/v1/control-identities/${wrongDatabase}/${binding.identity.data_root_id}/precision/local/${binding.id}`,
      { headers: { 'x-corepilot-control-guard': '1' } });
    expect(wrong.status()).toBe(409);
    expect((await wrong.json()).error.code).toBe('CONTROL_DATABASE_MISMATCH');
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: '下载本机测试记录' }).click();
    expect((await download).suggestedFilename()).toMatch(/^precision-.*\.md$/);
  } finally { await precision.close(); await fixture.close(); }
});
