import { test, expect } from '@playwright/test';
import { startWebFixture } from '../../tests/web-fixture.js';

test('precision progress separates completed, failed and unknown interfaces', async ({ page }) => {
  const fixture = await startWebFixture({ webRoot: process.env.COREPILOT_TEST_WEB_ROOT });
  try {
    const id = 'a'.repeat(64), now = '2026-01-01T00:00:00.000Z';
    const row = (mapping_id: string, phase: string, message = '') => ({ mapping_id, function_name: mapping_id,
      phase, message, task_ids: {}, repair_ids: {}, analysis: {}, results: {} });
    const work = { schema_version: 1, work_id: id, request_id: 'fixture', input_digest: 'fixture',
      control_identity: fixture.controlIdentity.current(), project_id: 'project', machine_id: 'machine', branch: 'main',
      source_commit: null, configuration_digest: 'fixture', inventory_id: 'inventory', inventory_digest: 'fixture',
      asset_ids: [], asset_digests: {}, baseline_asset_ids: [], model: 'fixture', phase: 'RUNNING', message: '正在核对 Runner',
      created_at: now, updated_at: now, events: [], items: [row('done', 'COMPLETED'), row('failed', 'FAILED'),
        row('unknown', 'UNKNOWN'), row('queued', 'RUNNING', 'Runner 队列当前位置 2。')] };
    await page.route(`**/precision-agent/work/${id}`, route => route.fulfill({ json: { work } }));
    await page.route(`**/precision-agent/work/${id}/usage`, route => route.fulfill({ json: { usage: { rows: [], missing_records: 0, limitations: [] } } }));
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.goto(`${fixture.url}/#/testing/new?precision_work=${id}`);
    const section = page.locator('section.precision-card').filter({ has: page.getByRole('heading', { name: '接口进度' }) });
    await expect(section).toContainText('已处理 3 / 4 · 流程完成 1 · 未完成 1 · 待核对 1');
    await expect(section.getByRole('progressbar', { name: '接口处理进度' })).toHaveAttribute('value', '3');
    await expect(section.getByRole('row').filter({ hasText: 'queued' })).toContainText('Runner 队列当前位置 2');
  } finally { await fixture.close(); }
});

test('a status-only difference remains a case difference when numerical output is bitwise equal', async ({ page }) => {
  const fixture = await startWebFixture({ webRoot: process.env.COREPILOT_TEST_WEB_ROOT });
  try {
    const id = 'b'.repeat(64), now = '2026-01-01T00:00:00.000Z';
    const correctness = { status: 'PASSED', planned: 1, passed: 1, failed: 0, missing: [], invalid: [] };
    const work = { schema_version: 1, work_id: id, request_id: 'fixture', input_digest: 'fixture',
      control_identity: fixture.controlIdentity.current(), project_id: 'project', machine_id: 'machine', branch: 'main',
      source_commit: null, configuration_digest: 'fixture', inventory_id: 'inventory', inventory_digest: 'fixture',
      asset_ids: [], asset_digests: {}, baseline_asset_ids: ['baseline'], model: 'fixture', phase: 'PARTIAL', message: '',
      created_at: now, updated_at: now, events: [], items: [{ mapping_id: 'kernel', function_name: 'kernel', phase: 'FAILED',
        message: '', task_ids: { baseline: 'task' }, repair_ids: {}, analysis: {}, results: { baseline: { task_id: 'task',
          repair_status: 'FAILED', execution_status: 'SUCCEEDED', summary: { correctness, baseline_correctness: correctness,
            cross_library_correctness: { status: 'DIFFERENT', reason: '存在差异', cases: [{ case_id: 'status-case',
              status: 'DIFFERENT', reason: '两侧状态返回值不同。', bitwise_equal: true, max_abs_error: 0, max_rel_error: 0, mismatched_elements: 0 },
              { case_id: 'unknown-case', status: 'UNVERIFIED', reason: '部分数值无法核验。', max_abs_error: 1 }] } } } } }] };
    await page.route(`**/precision-agent/work/${id}`, route => route.fulfill({ json: { work } }));
    await page.route(`**/precision-agent/work/${id}/usage`, route => route.fulfill({ json: { usage: { rows: [], missing_records: 0, limitations: [] } } }));
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.goto(`${fixture.url}/#/testing/new?precision_work=${id}`);
    const row = page.getByRole('row').filter({ hasText: 'kernel' });
    await expect(row.locator('summary')).toContainText('存在差异');
    await row.locator('summary').click();
    await expect(row).toContainText('status-case · 存在差异 · 比较范围内输出逐位一致');
    await expect(row).toContainText('超容限元素 0');
    await expect(row).toContainText('两侧状态返回值不同');
    await expect(row).toContainText('仅覆盖比较范围内可计算的有限数值对');
    await expect(row).toContainText('未记录区域时不能推断 ROI');
    await expect(row).not.toContainText('按记录的全部输出计算');
    await expect(row).not.toContainText('超出容限');
  } finally { await fixture.close(); }
});

test('an equal output keeps its bitwise label while reference failures remain visible', async ({ page }) => {
  const fixture = await startWebFixture({ webRoot: process.env.COREPILOT_TEST_WEB_ROOT });
  try {
    const id = 'c'.repeat(64), now = '2026-01-01T00:00:00.000Z';
    const correctness = { status: 'FAILED', planned: 1, passed: 0, failed: 1, missing: [], invalid: [] };
    const work = { schema_version: 1, work_id: id, request_id: 'fixture', input_digest: 'fixture',
      control_identity: fixture.controlIdentity.current(), project_id: 'project', machine_id: 'machine', branch: 'main',
      source_commit: null, configuration_digest: 'fixture', inventory_id: 'inventory', inventory_digest: 'fixture',
      asset_ids: [], asset_digests: {}, baseline_asset_ids: ['baseline'], model: 'fixture', phase: 'PARTIAL', message: '',
      created_at: now, updated_at: now, events: [], items: [{ mapping_id: 'kernel', function_name: 'kernel', phase: 'FAILED',
        message: '', task_ids: { baseline: 'task' }, repair_ids: {}, analysis: {}, results: { baseline: { task_id: 'task',
          repair_status: 'FAILED', execution_status: 'FAILED', summary: { correctness, baseline_correctness: correctness,
            cross_library_correctness: { status: 'MATCH', reason: 'equal', cases: [{ case_id: 'equal-case',
              status: 'MATCH', reason: 'equal', bitwise_equal: true, max_abs_error: 0 }] } } } } }] };
    await page.route(`**/precision-agent/work/${id}`, route => route.fulfill({ json: { work } }));
    await page.route(`**/precision-agent/work/${id}/usage`, route => route.fulfill({ json: { usage: { rows: [], missing_records: 0, limitations: [] } } }));
    await page.route('**/v1/testing-assets?include_archived=true', route => route.fulfill({ json: { assets: [{ asset_id: 'baseline', name: '对照库' }] } }));
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.goto(`${fixture.url}/#/testing/new?precision_work=${id}`);
    const row = page.getByRole('row').filter({ hasText: 'kernel' });
    await expect(row.locator('summary')).toContainText('对照库 · 执行失败 · 逐位一致');
    await row.locator('summary').click();
    await expect(row).toContainText('待测库参考判定 · 未通过');
    await expect(row).toContainText('比较库参考判定 · 未通过');
    await expect(row).toContainText('equal-case · 满足容限 · 比较范围内输出逐位一致');
  } finally { await fixture.close(); }
});
