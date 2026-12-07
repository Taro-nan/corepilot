import { test, expect } from '@playwright/test';
import { startWebFixture } from '../../tests/web-fixture.js';
import fs from 'node:fs';
import { TestingStore } from '../../src/storage/testing-store.js';

test('precision mapping counts selected participants and shows entry export evidence without assuming comparability', async ({ page }) => {
  const fixture = await startWebFixture({ webRoot: process.env.COREPILOT_PRECISION_WEBROOT });
  try {
    fixture.projects.add({ name: 'Mapping evidence fixture', repository_root: fixture.repo, config_path: fixture.configPath });
    const createAsset = async (name: string) => {
      const asset = fixture.testing.assets.create({ name, version: '1' });
      await fixture.testing.assets.upload(asset.asset_id, `lib/${name}.so`, (async function* () { yield Buffer.from('fixture'); })());
      return fixture.testing.assets.finalize(asset.asset_id, { entry_path: `lib/${name}.so` });
    };
    const baseline = await createAsset('baseline'), other = await createAsset('other');
    const entry = (id: string, name: string, assetId?: string, extra: Record<string, unknown> = {}) => ({ entry_id: id, function_name: name, asset_id: assetId, source_kind: assetId ? 'LIBRARY_ASSET' : 'PROJECT_SOURCE', evidence: [], ...extra });
    const inventoryEntries = [
      entry('source-header', 'kernel', undefined, { header: 'include/source.h', signature: 'int kernel(int x);', evidence: [{ source: 'HEADER', path: 'include/source.h', line: 4, detail: 'int kernel(int x);' }] }),
      entry('source-duplicate', 'kernel'),
      entry('base-header', 'kernel', baseline.asset_id, { header: 'include/base.h', signature: 'int kernel(int x);' }),
      entry('base-export', 'kernel', baseline.asset_id, { binary_path: 'lib/baseline.so', evidence: [{ source: 'SYMBOL', path: 'lib/baseline.so', detail: 'T kernel' }] }),
      entry('other-export', 'kernel', other.asset_id, { binary_path: 'lib/other.so', evidence: [{ source: 'SYMBOL', path: 'lib/other.so', detail: 'T kernel' }] }),
      entry('ambiguous-one', 'kernel_a', baseline.asset_id), entry('ambiguous-two', 'kernel_b', baseline.asset_id),
      entry('no-export', 'absent', baseline.asset_id, { header: 'include/absent.h', signature: 'int absent(void);' }),
    ];
    const member = (entryId: string, name: string, assetId?: string) => ({ entry_id: entryId, function_name: name, ...(assetId ? { asset_id: assetId } : {}) });
    const mappings = [
      { label: 'duplicate', members: [member('source-header', 'kernel'), member('source-duplicate', 'kernel'), member('base-header', 'kernel', baseline.asset_id), member('base-export', 'kernel', baseline.asset_id), member('other-export', 'kernel', other.asset_id)] },
      { label: 'missing', members: [member('source-header', 'kernel'), member('source-duplicate', 'kernel'), member('other-export', 'kernel', other.asset_id)] },
      { label: 'ambiguous', members: [member('source-header', 'kernel'), member('ambiguous-one', 'kernel_a', baseline.asset_id), member('ambiguous-two', 'kernel_b', baseline.asset_id)] },
      { label: 'no-export', members: [member('source-header', 'kernel'), member('no-export', 'absent', baseline.asset_id)] },
      { label: 'legacy', members: [{ function_name: 'legacy' }, { asset_id: baseline.asset_id, function_name: 'legacy' }] },
    ].map((mapping, index) => ({ ...mapping, mapping_id: `map-${index}`, state: 'NEEDS_REVIEW', semantic: { input_types: ['int'], output_types: [], boundary_rules: [], computation_mode: [], status: 'NEEDS_REVIEW' }, blockers: [] }));
    let scanStatus: 'AVAILABLE' | 'UNAVAILABLE' | 'TRUNCATED' = 'AVAILABLE';
    await page.route('**/v1/precision-agent/projects/**/inventory', route => route.fulfill({ json: { inventory: { inventory_id: 'fixture-inventory', entries: inventoryEntries, asset_export_scans: [{ asset_id: baseline.asset_id, entry_path: 'lib/baseline.so', status: scanStatus, reason: scanStatus === 'AVAILABLE' ? undefined : '扫描不完整' }] } } }));
    await page.route('**/v1/precision-agent/projects/**/mappings', route => route.fulfill({ json: { mappings } }));
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.getByRole('navigation').getByRole('button', { name: '精度对比', exact: true }).click();
    await page.getByRole('checkbox', { name: /baseline/ }).check();
    await page.getByRole('button', { name: '下一步：选择接口' }).click();
    await expect(page.getByRole('checkbox', { name: 'duplicate 已找到 2/2' })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'missing 已找到 1/2' })).toBeVisible();
    await page.getByLabel('按对应函数数量筛选').selectOption('1');
    await expect(page.getByRole('checkbox', { name: 'missing 已找到 1/2' })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: /duplicate/ })).toHaveCount(0);
    await page.getByLabel('按对应函数数量筛选').selectOption('complete');
    await expect(page.getByRole('checkbox', { name: /missing/ })).toHaveCount(0);
    for (const name of ['duplicate', 'ambiguous', 'no-export', 'legacy']) await page.getByRole('checkbox', { name: new RegExp(`^${name} `) }).check();
    await page.getByRole('button', { name: '检查对应函数' }).click();
    await expect(page.getByRole('button', { name: '制定精度对比方案' })).toBeDisabled();
    await expect(page.getByRole('row', { name: /ambiguous/ })).toContainText('kernel_a');
    await expect(page.getByRole('row', { name: /ambiguous/ })).toContainText('kernel_b');
    await page.getByLabel('ambiguous baseline 候选函数').selectOption('kernel_a');
    await expect(page.getByRole('button', { name: '制定精度对比方案' })).toBeEnabled();
    await expect(page.getByRole('heading', { name: '函数信息' })).toHaveCount(0);
    const evidenceButton = (name: string) => page.getByRole('button', { name: `查看匹配依据 · ${name}`, exact: true });
    const openEvidence = async (name: string) => {
      await evidenceButton(name).click();
      const evidence = page.getByRole('region', { name: `${name} 的匹配依据`, exact: true });
      await expect(evidence).toBeVisible();
      return evidence;
    };
    await expect(evidenceButton('duplicate')).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByText('include/source.h:4', { exact: false })).toHaveCount(0);
    const duplicateRow = page.getByRole('row').filter({ has: evidenceButton('duplicate') });
    await expect(duplicateRow).toContainText('duplicate');
    const duplicate = await openEvidence('duplicate');
    const expandedButton = page.getByRole('button', { name: '收起匹配依据 · duplicate' });
    await expect(expandedButton).toHaveAttribute('aria-expanded', 'true');
    expect(await expandedButton.evaluate(button => button.closest('tr')?.nextElementSibling?.querySelector('[role=region]')?.id)).toBe(await duplicate.getAttribute('id'));
    await expect(duplicate).toContainText('int kernel(int x);');
    await expect(duplicate).toContainText('include/source.h:4');
    await expect(duplicate).toContainText('入口库导出：已导出 · lib/baseline.so');
    await expect(duplicate).toContainText('导出证据：lib/baseline.so · T kernel');
    await expect(duplicate).not.toContainText('lib/other.so');
    const noExport = await openEvidence('no-export');
    await expect(duplicate).toHaveCount(0);
    await expect(noExport).toContainText('入口库导出：未导出');
    const legacy = await openEvidence('legacy');
    await expect(legacy).toContainText('入口库导出：未核验');
    await expect(legacy).toContainText('清单条目证据未提供或无法解析');
    await page.getByRole('button', { name: '修改接口' }).click();
    await page.getByRole('checkbox', { name: /^ambiguous / }).uncheck();
    await page.getByRole('button', { name: '检查对应函数' }).click();
    await expect(page.getByRole('button', { name: '制定精度对比方案' })).toBeEnabled();
    for (const status of ['UNAVAILABLE', 'TRUNCATED'] as const) {
      scanStatus = status;
      await page.getByRole('button', { name: '修改接口' }).click();
      await page.getByRole('button', { name: '上一步' }).click();
      await page.getByRole('checkbox', { name: /other/ }).check();
      await expect(page.getByRole('button', { name: '下一步：选择接口' })).toBeEnabled();
      await page.getByRole('checkbox', { name: /other/ }).uncheck();
      await expect(page.getByRole('button', { name: '下一步：选择接口' })).toBeEnabled();
      await page.getByRole('button', { name: '下一步：选择接口' }).click();
      await page.getByRole('button', { name: '检查对应函数' }).click();
      const details = await openEvidence('no-export');
      await expect(details).toContainText('入口库导出：未核验 · lib/baseline.so · 扫描不完整');
      const found = await openEvidence('duplicate');
      await expect(found).toContainText(`入口库导出：${status === 'TRUNCATED' ? '已导出' : '未核验'}`);
    }
    await page.getByRole('button', { name: '修改接口' }).click();
    await page.getByRole('button', { name: '上一步' }).click();
    await page.getByRole('radio', { name: /other/ }).check();
    await expect(page.getByRole('button', { name: '下一步：选择接口' })).toBeEnabled();
    await page.getByRole('button', { name: '下一步：选择接口' }).click();
    await page.getByLabel('按对应函数数量筛选').selectOption('all');
    await expect(page.getByRole('checkbox', { name: 'missing 已找到 1/2' })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'legacy 已找到 1/2' })).toBeVisible();
  } finally { await fixture.close(); }
});

test('precision comparison asks for a project function and uploaded package, not an ARM manifest', async ({ page }) => {
  const fixture = await startWebFixture({ webRoot: process.env.COREPILOT_PRECISION_WEBROOT });
  try {
    fixture.projects.add({ name: 'Precision fixture', repository_root: fixture.repo, config_path: fixture.configPath });
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.getByRole('navigation').getByRole('button', { name: '精度对比', exact: true }).click();
    await expect(page.getByRole('heading', { name: '选择精度对比对象' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '当前执行环境' })).toBeVisible();
    await expect(page.getByRole('button', { name: '上传新的库包' })).toBeVisible();
    await expect(page.getByLabel('ARM 资产清单 JSON')).toHaveCount(0);
    await expect(page.getByText(/fixture-model/)).toBeVisible();
    await expect(page.getByText(/fixture-model/)).toBeVisible();
    await page.getByRole('button', { name: '上传新的库包' }).click();
    const upload = page.getByRole('dialog', { name: '上传测试库包' });
    await upload.getByLabel('选择库包文件', { exact: true }).setInputFiles({ name: 'libprecision.so', mimeType: 'application/octet-stream', buffer: Buffer.from('precision fixture') });
    await upload.getByLabel('库包名称').fill('客户精度库');
    await upload.getByLabel('类别').fill('Test');
    await expect(upload.getByLabel('动态库入口')).toHaveValue('libprecision.so');
    await upload.getByRole('button', { name: '上传并固定版本' }).click();
    await expect(upload).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: /客户精度库/ })).toBeVisible();
  } finally { await fixture.close(); }
});

test('historical single-package draft link preserves the selected candidate and baseline', async ({ page }) => {
  const proposal = { status: 'ready', summary: '核对整数结果', cases: [{ case_id: 'constant-result', parameters: { expected: 2 } }],
    oracle_description: '独立整数参考 2', tolerance_rule: 'exact', tolerance_absolute: 0, tolerance_relative: 0,
    rationale: '整数结果应精确一致', assumptions: [], evidence_files: [] as string[] };
  const fixture = await startWebFixture({ correctnessPlanProposal: proposal, webRoot: process.env.COREPILOT_PRECISION_WEBROOT });
  try {
    const config = JSON.parse(fs.readFileSync(fixture.configPath, 'utf8'));
    config.runner = { mode: 'rpc', machine_id: 'fixture-machine' };
    fs.writeFileSync(fixture.configPath, JSON.stringify(config));
    const project = fixture.projects.add({ name: 'Precision selection fixture', repository_root: fixture.repo, config_path: fixture.configPath, source_branch: 'main' });
    await fixture.projects.discover(project.project_id, 'kernel');
    const createAsset = async (name: string) => {
      const asset = fixture.testing.assets.create({ name, version: '1' });
      await fixture.testing.assets.upload(asset.asset_id, 'include/kernel.h', (async function* () { yield Buffer.from('int kernel(void);\n'); })());
      await fixture.testing.assets.upload(asset.asset_id, `lib/${name}.so`, (async function* () { yield Buffer.from('offline fixture'); })());
      return fixture.testing.assets.finalize(asset.asset_id, { entry_path: `lib/${name}.so` });
    };
    const candidate = await createAsset('candidate-package'), baseline = await createAsset('baseline-package');
    proposal.evidence_files = [`package:${candidate.asset_id}/include/kernel.h`];
    await page.route('**/v1/machines', route => route.fulfill({ json: { machines: [{ machine_id: 'fixture-machine', name: 'Fixture', enabled: true, status: 'ONLINE', setup_complete: true }] } }));
    const requests: Array<Record<string, unknown>> = [];
    page.on('request', request => { if (request.method() === 'POST' && request.url().includes('/validation-assets/') && request.url().endsWith('/generate')) requests.push(request.postDataJSON()); });
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    const inventory = await fixture.precisionAgent.inventory(project.project_id, [candidate.asset_id, baseline.asset_id]);
    const mapping = fixture.precisionAgent.mappings(project.project_id).find(item => item.members.some(member => member.function_name === 'kernel'))!;
    fixture.precisionAgent.confirmMapping(project.project_id, mapping.mapping_id);
    const params = new URLSearchParams({ project: project.project_id, inventory: inventory.inventory_id, mapping: mapping.mapping_id,
      function: 'kernel', assets: [candidate.asset_id, baseline.asset_id].join(','), baselines: baseline.asset_id, candidate_asset: candidate.asset_id, candidate_kind: 'asset', auto: '1' });
    await page.goto(fixture.url + '/#/testing/new?' + params);
    await expect(page.getByRole('heading', { name: '审阅精度对比准备' })).toBeVisible();
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.reuse).toBe(true);
      expect(request.precision_selection).toMatchObject({ asset_ids: [candidate.asset_id, baseline.asset_id], baseline_asset_ids: [baseline.asset_id], candidate_asset_id: candidate.asset_id });
    }
    expect(new TestingStore(fixture.dataDir).tasks()).toHaveLength(0);
  } finally { await fixture.close(); }
});

test('precision comparison accepts an uploaded candidate and one different comparison package', async ({ page }) => {
  const fixture = await startWebFixture({ webRoot: process.env.COREPILOT_PRECISION_WEBROOT });
  try {
    const project = fixture.projects.add({ name: 'Uploaded candidate fixture', repository_root: fixture.repo, config_path: fixture.configPath });
    const createAsset = async (name: string) => {
      const asset = fixture.testing.assets.create({ name, version: '1' });
      await fixture.testing.assets.upload(asset.asset_id, 'include/kernel.h', (async function* () { yield Buffer.from('int kernel(void);\n'); })());
      await fixture.testing.assets.upload(asset.asset_id, `lib/${name}.so`, (async function* () { yield Buffer.from('fixture'); })());
      return fixture.testing.assets.finalize(asset.asset_id, { entry_path: `lib/${name}.so` });
    };
    const candidate = await createAsset('candidate-package');
    const baseline = await createAsset('baseline-package');
    await page.route('**/v1/precision-agent/projects/**/inventory', route => route.fulfill({ json: { inventory: { inventory_id: 'inventory-fixture', project_id: 'fixture-project', created_at: '2026-11-17T00:00:00Z', source_commit: null, asset_ids: [candidate.asset_id, baseline.asset_id], entries: [], unknowns: [], digest: 'd'.repeat(64) } } }));
    await page.route('**/v1/precision-agent/projects/**/mappings', route => route.fulfill({ json: { mappings: Array.from({ length: 14 }, (_, index) => ({
      mapping_id: `mapping-kernel-${index}`, logical_api: `kernel_${index}`, label: index === 2 ? '函数功能描述' : `kernel_${index}`, normalized_key: `kernel_${index}`,
      state: 'NEEDS_REVIEW', confidence: 'MEDIUM',
      members: index === 0 ? [] : index === 1 ? [{ asset_id: candidate.asset_id, function_name: `kernel_${index}` }] : [{ asset_id: candidate.asset_id, function_name: `kernel_${index}` }, { asset_id: baseline.asset_id, function_name: `kernel_${index}` }],
      semantic: { input_types: [], output_types: [], boundary_rules: [], computation_mode: [], status: 'NEEDS_REVIEW' }, evidence: [], blockers: [],
    })) } }));
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.getByRole('navigation').getByRole('button', { name: '精度对比', exact: true }).click();
    await expect(page.getByRole('heading', { name: '模型用量与预算' })).toHaveCount(0);
    await expect(page.locator('.precision-step.current')).toContainText('选择库包');
    await page.getByRole('radio', { name: /candidate-package/ }).check();
    await page.getByRole('checkbox', { name: /baseline-package/ }).check();
    await page.getByRole('button', { name: '查看库包详情' }).click();
    await expect(page.getByRole('heading', { name: '已选库包详情' })).toBeVisible();
    await expect(page.getByText(candidate.asset_id, { exact: false })).toBeVisible();
    await expect(page.getByText(baseline.asset_id, { exact: false })).toBeVisible();
    const next = page.getByRole('button', { name: '下一步：选择接口' });
    await expect(next).toBeEnabled();
    await next.click();
    await expect(page.getByRole('heading', { name: '选择要比较的接口' })).toBeVisible();
    await expect(page.locator('.precision-step.current')).toContainText('选择接口');
    await expect(page.getByRole('heading', { name: '接口列表' })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'kernel_0 已找到 0/2' })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'kernel_1 已找到 1/2' })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'kernel_2 已找到 2/2' })).toBeVisible();
    await page.getByLabel('搜索函数名').fill('kernel_2');
    await expect(page.getByRole('checkbox', { name: 'kernel_2 已找到 2/2' })).toBeVisible();
    await page.getByLabel('搜索函数名').fill('');
    await page.getByRole('checkbox', { name: 'kernel_0 已找到 0/2' }).check();
    await page.getByRole('button', { name: '下一页' }).click();
    await page.getByRole('checkbox', { name: 'kernel_12 已找到 2/2' }).check();
    await page.getByRole('button', { name: '上一页' }).click();
    await expect(page.getByRole('checkbox', { name: 'kernel_0 已找到 0/2' })).toBeChecked();
    await page.getByLabel('按对应函数数量筛选').selectOption('1');
    await expect(page.getByRole('checkbox', { name: 'kernel_1 已找到 1/2' })).toBeVisible();
    await expect(page.getByText('已选择 2 / 14')).toBeVisible();
    await page.getByRole('button', { name: '检查对应函数' }).click();
    await expect(page.getByRole('heading', { name: '对应函数', exact: true })).toBeVisible();
    await expect(page.getByText('部分函数未找到')).toBeVisible();
    await expect(page.getByRole('row', { name: /kernel_0/ })).toContainText('未找到');
    await expect(page.getByRole('row', { name: /kernel_12/ })).toContainText('已找到');
    await expect(page.getByRole('button', { name: '制定精度对比方案' })).toBeDisabled();
    await page.getByRole('button', { name: '修改接口' }).click();
    await page.getByRole('button', { name: '清空选择' }).click();
    await page.getByLabel('按对应函数数量筛选').selectOption('all');
    await page.getByLabel('搜索函数名').fill('kernel_12');
    await page.getByRole('checkbox', { name: 'kernel_12 已找到 2/2' }).check();
    await page.getByRole('button', { name: '检查对应函数' }).click();
    await expect(page.getByText('对应函数已找到')).toBeVisible();
    await expect(page.getByRole('button', { name: '制定精度对比方案' })).toBeEnabled();
    await page.getByRole('button', { name: '修改接口' }).click();
    await page.getByRole('button', { name: '清空选择' }).click();
    await page.getByLabel('搜索函数名').fill('');
    await page.getByRole('checkbox', { name: 'kernel_2 已找到 2/2' }).check();
    await page.getByRole('checkbox', { name: 'kernel_3 已找到 2/2' }).check();
    await page.getByRole('button', { name: '检查对应函数' }).click();
    await expect(page.getByRole('heading', { name: '测试目标' })).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: /补充测试范围/ })).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: '重新制定测试方案' })).toHaveCount(0);
    const workId = 'c'.repeat(64), control = fixture.controlIdentity.current();
    let work = { work_id: workId, project_id: project.project_id, control_identity: control, phase: 'AWAITING_APPROVAL', message: '整体方案已生成', model: 'fixture-model',
      asset_ids: [candidate.asset_id, baseline.asset_id], candidate_asset_id: candidate.asset_id, baseline_asset_ids: [baseline.asset_id],
      library_load_preflight: { state: 'PASSED', experiment_id: 'fixture-library-load', message: '库包加载已确认' },
      plan_summary: '按实际接口制定测试。', groups: [{ title: '整数接口', rationale: '逐项验证。', mapping_ids: ['mapping-kernel-2', 'mapping-kernel-3'] }],
      items: [2, 3].map(index => ({ mapping_id: `mapping-kernel-${index}`, function_name: `kernel_${index}`, phase: 'PENDING', message: '等待测试', results: {}, task_ids: {}, repair_ids: {}, analysis: {} })),
      events: Array.from({ length: 85 }, (_, index) => ({ at: new Date().toISOString(), message: `记录 ${index}` })) };
    await page.route(`**/precision-agent/work/${workId}**`, async route => {
      if (route.request().method() === 'POST') work = { ...work, phase: 'RUNNING', message: '开始执行' };
      await route.fulfill({ json: { work } });
    });
    await page.goto(fixture.url + '/#/testing/new?precision_work=' + workId);
    await expect(page.getByRole('heading', { name: '整体精度对比方案' })).toBeVisible();
    const plan = page.getByRole('region', { name: '测试安排' });
    await expect(plan.getByRole('rowheader')).toHaveText(['kernel_2', 'kernel_3']);
    await expect(plan.getByText('按实际接口制定测试。')).toBeHidden();
    await plan.getByText('查看已保存的原方案').click();
    await expect(plan.getByText('按实际接口制定测试。')).toBeVisible();
    const progress = page.locator('details.precision-work-events');
    await progress.getByText('实时进展', { exact: true }).click();
    await expect(progress.getByText(/记录 84/)).toBeVisible();
    await expect(progress.getByText(/记录 0/)).not.toBeVisible();
    await progress.getByText('查看更早的记录').click();
    await expect(progress.getByText(/记录 0/)).toBeVisible();
    await page.getByRole('button', { name: '确认方案并开始测试' }).click();
    await expect(page.getByText('开始执行')).toBeVisible();
    await page.getByRole('navigation').getByRole('button', { name: '模型与机器' }).click();
    await expect(page.getByRole('heading', { name: '模型用量与预算' })).toBeVisible();
  } finally { await fixture.close(); }
});

test('historical source draft link waits for build preparation', async ({ page }) => {
  const fixture = await startWebFixture({ webRoot: process.env.COREPILOT_PRECISION_WEBROOT });
  try {
    const config = JSON.parse(fs.readFileSync(fixture.configPath, 'utf8'));
    config.runner = { mode: 'rpc', machine_id: 'fixture-machine' };
    fs.writeFileSync(fixture.configPath, JSON.stringify(config));
    const project = fixture.projects.add({ name: 'Source preflight fixture', repository_root: fixture.repo, config_path: fixture.configPath, source_branch: 'main' });
    await fixture.projects.discover(project.project_id, 'kernel');
    const asset = fixture.testing.assets.create({ name: 'comparison-package', version: '1' });
    await fixture.testing.assets.upload(asset.asset_id, 'include/kernel.h', (async function* () { yield Buffer.from('int kernel(void);\n'); })());
    await fixture.testing.assets.upload(asset.asset_id, 'lib/comparison.so', (async function* () { yield Buffer.from('fixture'); })());
    await fixture.testing.assets.finalize(asset.asset_id, { entry_path: 'lib/comparison.so' });
    const commit = fixture.git('rev-parse', 'HEAD');
    const events: string[] = [];
    const starts: Array<Record<string, unknown>> = [];
    await page.route('**/v1/machines', route => route.fulfill({ json: { machines: [{ machine_id: 'fixture-machine', name: 'Fixture', enabled: true, status: 'ONLINE', setup_complete: true }] } }));
    const preparation = { preparation_id: 'b'.repeat(64), project_id: project.project_id, phase: 'WAITING', message: 'Runner is building',
      source_commit: commit, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), attempts: [] as unknown[] };
    await page.route('**/v1/precision-agent/build-preparations', async route => {
      starts.push(route.request().postDataJSON()); events.push('start');
      expect(route.request().headers()['idempotency-key']).toBeTruthy();
      await route.fulfill({ json: { preparation } });
    });
    await page.route('**/v1/precision-agent/build-preparations/*', async route => {
      events.push('completed');
      await route.fulfill({ json: { preparation: { ...preparation, phase: 'SUCCEEDED', artifact_sha256: 'a'.repeat(64),
        attempts: [{ status: 'FAILED', task_id: 'preflight-1', request_id: 'request-1' },
          { status: 'SUCCEEDED', task_id: 'preflight-2', request_id: 'request-2', build: { command: 'make fixed', cwd: '.', timeout_ms: 600000, artifact: 'build/libfixture.so' } }] } } });
    });
    page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/generate')) events.push('generate'); });
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    const inventory = await fixture.precisionAgent.inventory(project.project_id, [asset.asset_id]);
    const mapping = fixture.precisionAgent.mappings(project.project_id).find(item => item.members.some(member => member.function_name === 'kernel'))!;
    fixture.precisionAgent.confirmMapping(project.project_id, mapping.mapping_id);
    const params = new URLSearchParams({ project: project.project_id, inventory: inventory.inventory_id, mapping: mapping.mapping_id,
      function: 'kernel', assets: asset.asset_id, baselines: asset.asset_id, auto: '1' });
    await page.goto(fixture.url + '/#/testing/new?' + params);
    await expect(page.getByRole('heading', { name: '审阅精度对比准备' })).toBeVisible();
    expect(events.slice(0, 2)).toEqual(['start', 'completed']);
    expect(events.indexOf('generate')).toBeGreaterThan(events.indexOf('completed'));
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ project_id: project.project_id, machine_id: 'fixture-machine', branch: 'main', function_name: 'kernel' });
  } finally { await fixture.close(); }
});

test('a historical batch can still be paused, resumed and explicitly approved', async ({ page }) => {
  const fixture = await startWebFixture({ webRoot: process.env.COREPILOT_PRECISION_WEBROOT });
  try {
    fs.writeFileSync(`${fixture.repo}/kernel.c`, 'int kernel(void) { return 2; }\nint kernel2(void) { return 2; }\n');
    fs.writeFileSync(`${fixture.repo}/include/kernel.h`, 'int kernel(void);\nint kernel2(void);\n');
    fixture.git('add', '.'); fixture.git('commit', '-m', 'two fixture APIs');
    const config = JSON.parse(fs.readFileSync(fixture.configPath, 'utf8'));
    config.runner = { mode: 'rpc', machine_id: 'fixture-machine' };
    fs.writeFileSync(fixture.configPath, JSON.stringify(config));
    const project = fixture.projects.add({ name: 'Shared build fixture', repository_root: fixture.repo, config_path: fixture.configPath, source_branch: 'main' });
    await fixture.projects.discover(project.project_id, undefined, undefined, ['kernel', 'kernel2']);
    const asset = fixture.testing.assets.create({ name: 'comparison-package', version: '1' });
    await fixture.testing.assets.upload(asset.asset_id, 'include/kernel.h', (async function* () { yield Buffer.from('int kernel(void);\nint kernel2(void);\n'); })());
    await fixture.testing.assets.upload(asset.asset_id, 'lib/comparison.so', (async function* () { yield Buffer.from('fixture'); })());
    await fixture.testing.assets.finalize(asset.asset_id, { entry_path: 'lib/comparison.so' });
    let approvals = 0;
    let releasePause!: () => void;
    const pauseReply = new Promise<void>(resolve => { releasePause = resolve; });
    let work: Record<string, unknown> | null = null;
    await page.route('**/v1/machines', route => route.fulfill({ json: { machines: [{ machine_id: 'fixture-machine', name: 'Fixture', enabled: true, status: 'ONLINE', setup_complete: true }] } }));
    await page.route('**/precision-agent/work**', async route => {
      const request = route.request();
      if (!work && request.method() === 'GET') {
        const input = { mapping_ids: ['legacy-1', 'legacy-2'] };
        work = { work_id: 'a'.repeat(64), project_id: project.project_id, machine_id: 'fixture-machine', model: 'fixture-model',
          phase: 'AWAITING_APPROVAL', message: '方案已生成', plan_digest: 'd'.repeat(64), asset_ids: [asset.asset_id], baseline_asset_ids: [asset.asset_id],
          library_load_preflight: { state: 'PASSED', experiment_id: 'fixture-library-load', message: '库包加载已确认' },
          plan_details: { comparison_method: '两侧使用相同输入，分别与整数参考值比较。', pending_checks: ['核对返回类型。'] },
          planning_usage: { request_count: 1, usage: { input_tokens: 50, output_tokens: 25, total_tokens: 75 }, reported_tokens: { tokens: 75, complete: true } },
          groups: [{ title: '整数运算', rationale: '共用手算用例。', mapping_ids: [...input.mapping_ids].reverse(),
            focus: { [input.mapping_ids[0]]: '核对整数返回值。', [input.mapping_ids[1]]: '验证能手算的初始输入。' } }],
          items: input.mapping_ids.map((mapping_id, index) => ({ mapping_id, function_name: index ? 'kernel2' : 'kernel', phase: 'PENDING', message: '等待准备', task_ids: {}, results: {} })), events: [] };
      } else if (request.method() === 'POST' && request.url().endsWith('/approve')) {
        expect(request.postDataJSON()).toEqual({ plan_digest: 'd'.repeat(64) });
        approvals++; work = { ...work!, phase: 'RUNNING', message: '正在处理' };
      } else if (request.method() === 'POST' && request.url().endsWith('/stop')) {
        await pauseReply;
        work = { ...work!, phase: 'STOPPED', stop_requested: true };
      } else if (request.method() === 'POST' && request.url().endsWith('/retry')) {
        work = { ...work!, phase: 'AWAITING_APPROVAL', stop_requested: false };
      }
      await route.fulfill({ json: { work } });
    });
    await page.goto(fixture.url);
    await page.getByLabel('管理员访问凭据').fill(fixture.token);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.goto(fixture.url + '/#/testing/new?precision_work=' + 'a'.repeat(64));
    await expect(page.getByRole('heading', { name: '整体精度对比方案' })).toBeVisible();
    const plan = page.getByRole('region', { name: '测试安排' });
    await expect(plan.getByText('两侧使用相同输入，分别与整数参考值比较。')).toBeVisible();
    await expect(plan.getByText('comparison-package · 1')).toBeVisible();
    await expect(plan.getByRole('rowheader')).toHaveText(['kernel2', 'kernel']);
    await expect(plan.getByText('先测', { exact: true })).toBeVisible();
    await expect(plan.getByRole('heading', { name: '整数运算' })).toHaveCount(0);
    await expect(plan.getByText('核对返回类型。')).toBeHidden();
    await plan.getByText('待核验事项（1）').click();
    await expect(plan.getByText('核对返回类型。')).toBeVisible();
    await page.getByRole('button', { name: '立即暂停' }).click();
    try {
      await expect(page.getByRole('button', { name: '正在暂停…' })).toBeDisabled();
      await expect(page.getByRole('button', { name: '确认方案并开始测试' })).toBeDisabled();
    } finally { releasePause(); }
    await expect(page.getByRole('status').filter({ hasText: '已暂停' })).toBeVisible();
    await page.getByRole('button', { name: '继续未完成的工作' }).click();
    await expect(page.getByRole('heading', { name: '整体精度对比方案' })).toBeVisible();
    await page.getByRole('button', { name: '确认方案并开始测试' }).click();
    await expect(page.getByText('正在处理', { exact: false })).toBeVisible();
    expect(approvals).toBe(1);
  } finally { await fixture.close(); }
});
