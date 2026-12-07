import { test, expect } from '@playwright/test';
import { startWebFixture } from '../../tests/web-fixture.js';
import { TestingStore } from '../../src/storage/testing-store.js';

test('a stopped mixed batch retries only Sub and reuses its request identity after a lost response', async ({ page }) => {
  const fixture = await startWebFixture({ webRoot: process.env.COREPILOT_TEST_WEB_ROOT });
  try {
    const id = 'd'.repeat(64), now = '2026-01-01T00:00:00.000Z';
    const add = { mapping_id: 'add', function_name: 'Add', phase: 'CODE', message: '重复读取后已暂停',
      plan_generation_id: 'add-plan', code_generation_id: 'add-code', task_ids: {}, repair_ids: {}, analysis: {}, results: {} };
    let work = { schema_version: 1, work_id: id, request_id: 'fixture', input_digest: 'fixture', control_identity: fixture.controlIdentity.current(),
      project_id: 'project', machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'fixture', inventory_id: 'inventory',
      inventory_digest: 'fixture', asset_ids: [], asset_digests: {}, baseline_asset_ids: [], model: 'fixture', phase: 'STOPPED',
      stop_requested: true, stopped_from: 'RUNNING', active_mapping_ids: [] as string[], message: '任务已暂停', created_at: now, updated_at: now, events: [],
      groups: [{ title: 'fixture', rationale: '', mapping_ids: ['sub', 'add', 'done', 'unknown'] }],
      items: [{ mapping_id: 'sub', function_name: 'Sub', phase: 'FAILED', message: 'provider timeout', task_ids: {}, repair_ids: {}, analysis: {}, results: {} },
        add, { mapping_id: 'done', function_name: 'Done', phase: 'COMPLETED', message: '', task_ids: {}, repair_ids: {}, analysis: {}, results: {} },
        { mapping_id: 'unknown', function_name: 'Unknown', phase: 'UNKNOWN', message: '', task_ids: {}, repair_ids: {}, analysis: {}, results: {} }] };
    const requests: Array<{ body: unknown; key: string | undefined; guard: string | undefined }> = [];
    await page.route(`**/precision-agent/work/${id}`, route => route.fulfill({ json: { work } }));
    await page.route(`**/precision-agent/work/${id}/usage`, route => route.fulfill({ json: { usage: { rows: [], missing_records: 0, limitations: [] } } }));
    await page.route(`**/precision-agent/work/${id}/retry`, async route => {
      requests.push({ body: route.request().postDataJSON(), key: route.request().headers()['idempotency-key'],
        guard: route.request().headers()['x-corepilot-control-guard'] });
      if (requests.length === 1) return route.abort('failed');
      work = { ...work, phase: 'RUNNING', stop_requested: false, active_mapping_ids: ['sub'], message: '仅继续 Sub',
        items: [{ ...work.items[0], phase: 'PLAN', message: '等待继续' }, ...work.items.slice(1)] };
      return route.fulfill({ json: { work } });
    });
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.goto(`${fixture.url}/#/testing/new?precision_work=${id}`);
    const section = page.locator('section.precision-card').filter({ has: page.getByRole('heading', { name: '接口进度' }) });
    const sub = section.getByRole('row').filter({ hasText: 'Sub' });
    const addRow = section.getByRole('row').filter({ hasText: 'Add' });
    await expect(sub.getByRole('button', { name: '仅继续此接口' })).toBeVisible();
    await expect(addRow.getByRole('button', { name: '仅继续此接口' })).toBeVisible();
    await expect(section.getByRole('row').filter({ hasText: 'Done' }).getByRole('button', { name: '仅继续此接口' })).toHaveCount(0);
    await expect(section.getByRole('row').filter({ hasText: 'Unknown' }).getByRole('button', { name: '仅继续此接口' })).toHaveCount(0);
    await sub.getByRole('button', { name: '仅继续此接口' }).click();
    await expect.poll(() => requests.length).toBe(1);
    await expect(sub.getByRole('button', { name: '仅继续此接口' })).toBeEnabled();
    await sub.getByRole('button', { name: '仅继续此接口' }).click();
    await expect.poll(() => requests.length).toBe(2);
    expect(requests[0].body).toEqual({ mapping_ids: ['sub'] });
    expect(requests[1].body).toEqual({ mapping_ids: ['sub'] });
    expect(requests[0].key).toBeTruthy();
    expect(requests[1].key).toBe(requests[0].key);
    expect(requests[1].guard).toBe('1');
    await expect(sub).toContainText('生成方案');
    await expect(page.getByText('当前仅继续 Sub；其他接口保持原状态。')).toBeVisible();
    await expect(addRow).toContainText('编写测试');
    await expect(addRow).toContainText('重复读取后已暂停');
    expect(work.items[1]).toEqual(add);
  } finally { await fixture.close(); }
});

test('the browser sends selective retry to the real work API without advancing paused Add', async ({ page }) => {
  const fixture = await startWebFixture({ webRoot: process.env.COREPILOT_TEST_WEB_ROOT });
  fixture.precisionAgent.stopBackground();
  try {
    const project = fixture.projects.add({ name: 'browser selective retry', repository_root: fixture.repo, config_path: fixture.configPath });
    const control = fixture.controlIdentity.current(), id = 'e'.repeat(64), now = new Date().toISOString();
    const ref = { package_id: 'p', package_version: '1', target_id: 't' };
    const add = { mapping_id: 'add', function_name: 'Add', phase: 'CODE', message: '重复读取后已暂停', plan: ref,
      plan_generation_id: 'add-plan', code_generation_id: 'add-code', task_ids: {}, repair_ids: {}, analysis: {}, results: {} };
    const store = new TestingStore(fixture.dataDir);
    store.createPrecisionWork({ schema_version: 1, work_id: id, request_id: 'fixture', input_digest: 'fixture', control_identity: control,
      project_id: project.project_id, machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: 'fixture',
      inventory_id: 'inventory', inventory_digest: 'fixture', asset_ids: [], asset_digests: {}, baseline_asset_ids: [], model: 'fixture',
      phase: 'STOPPED', stop_requested: true, stopped_from: 'RUNNING', paused_generation_ids: ['add-code'], message: '已暂停',
      groups: [{ title: 'fixture', rationale: '', mapping_ids: ['sub', 'add'] }],
      items: [{ mapping_id: 'sub', function_name: 'Sub', phase: 'FAILED', message: 'provider timeout', plan: ref,
        plan_generation_id: 'sub-plan', code_generation_id: 'sub-failed', task_ids: {}, repair_ids: {}, analysis: {}, results: {} }, add],
      events: [], created_at: now, updated_at: now } as never);
    (fixture.precisionAgent as any).checkWorkIdentity = async () => {};
    (fixture.projects.validationAssets.generations as any).get = (_project: string, generationId: string) =>
      ({ generation_id: generationId, status: generationId === 'sub-failed' ? 'FAILED' : 'CANCELLED' });
    await page.route(`**/precision-agent/work/${id}/usage`, route => route.fulfill({ json: { usage: { rows: [], missing_records: 0, limitations: [] } } }));
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.goto(`${fixture.url}/#/testing/new?precision_work=${id}`);
    const section = page.locator('section.precision-card').filter({ has: page.getByRole('heading', { name: '接口进度' }) });
    const response = page.waitForResponse(value => value.url().endsWith(`/precision-agent/work/${id}/retry`) && value.request().method() === 'POST');
    await section.getByRole('row').filter({ hasText: 'Sub' }).getByRole('button', { name: '仅继续此接口' }).click();
    const accepted = await response;
    expect(accepted.status()).toBe(202);
    expect(accepted.request().postDataJSON()).toEqual({ mapping_ids: ['sub'] });
    expect(accepted.request().headers()['idempotency-key']).toBeTruthy();
    const saved = store.precisionWork(id);
    expect(saved.phase).toBe('RUNNING');
    expect(saved.active_mapping_ids).toEqual(['sub']);
    expect(saved.items[0].phase).toBe('PLAN');
    expect(saved.items[1]).toEqual(add);
    expect(fixture.modelRequests.inference).toBe(0);
  } finally { await fixture.close(); }
});
