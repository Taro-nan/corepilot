import { test, expect } from '@playwright/test';
import { startWebFixture } from '../../tests/web-fixture.js';

test('preflight milestones and timing stay visible, and a hidden tab refreshes on return', async ({ page }) => {
  const fixture = await startWebFixture({ webRoot: process.env.COREPILOT_TEST_WEB_ROOT });
  try {
    const id = 'd'.repeat(64), started = new Date(Date.now() - 12_000).toISOString();
    const work: any = { schema_version: 1, work_id: id, request_id: 'fixture', input_digest: 'fixture',
      control_identity: fixture.controlIdentity.current(), project_id: 'project', machine_id: 'machine', branch: 'main',
      source_commit: null, configuration_digest: 'fixture', inventory_id: 'inventory', inventory_digest: 'fixture',
      asset_ids: ['candidate'], asset_digests: { candidate: 'digest' }, baseline_asset_ids: ['candidate'], model: 'fixture',
      phase: 'PLANNING', message: '正在准备目标机器上的库包文件（1/1）。', created_at: started, updated_at: started,
      library_load_preflight: { state: 'IN_FLIGHT', experiment_id: 'probe', started_at: started, message: '正在准备目标机器上的库包文件（1/1）。' },
      events: [{ at: started, message: '正在准备目标机器上的库包文件（1/1）。' }], items: [{ mapping_id: 'kernel', function_name: 'kernel',
        phase: 'PENDING', message: '', task_ids: {}, repair_ids: {}, analysis: {}, results: {} }] };
    let requests = 0;
    await page.route(`**/precision-agent/work/${id}`, route => { requests++; return route.fulfill({ json: { work } }); });
    await page.route(`**/precision-agent/work/${id}/usage`, route => route.fulfill({ json: { usage: { rows: [], missing_records: 0, limitations: [] } } }));
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.goto(`${fixture.url}/#/testing/new?precision_work=${id}`);
    await expect(page.getByRole('heading', { name: '正在准备精度对比' })).toBeVisible();
    const probe = page.getByRole('region', { name: '库包加载预检' });
    await expect(probe).toContainText('正在准备目标机器上的库包文件（1/1）');
    await expect(probe).toContainText('已等待');
    await expect(probe).toContainText('含排队和恢复等待');
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const hiddenRequests = requests;
    await page.waitForTimeout(3000);
    expect(requests).toBe(hiddenRequests);
    // Another tab has a plan, but the original probe is still being reconciled.
    work.phase = 'AWAITING_APPROVAL';
    work.groups = [{ title: 'group', rationale: 'fixture', mapping_ids: ['kernel'] }];
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(page.getByRole('button', { name: '确认方案并开始测试' })).toBeDisabled();
    await expect(page.getByText('正在核对库包加载预检，通过后才能确认方案。')).toBeVisible();
    expect(requests).toBeGreaterThan(hiddenRequests);
    // A later update from the other tab becomes actionable on the next focus.
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    work.library_load_preflight = { ...work.library_load_preflight, state: 'PASSED', message: '库包已通过加载预检。', confirmed_at: new Date().toISOString() };
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(page.getByRole('button', { name: '确认方案并开始测试' })).toBeEnabled();
    await expect(probe).toContainText('开始至确认');
  } finally { await fixture.close(); }
});
