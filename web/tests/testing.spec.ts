import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Page, type Request } from '@playwright/test';
import { startWebFixture, repositoryRoot } from '../../tests/web-fixture.js';
import type { CreateTestingTask, TestingAsset, TestingPlanPreview, TestingTaskDetails, TestingTaskRecord } from '../../src/contracts/testing.js';
import type { PrecisionWork } from '../../src/contracts/precision-agent.js';
import { ApiClient } from '../../src/client/api-client.js';
import { loadSourceOptimizationPreflight, sourceOptimizationContractDigest } from '../../src/workflow/source-optimization.js';
import { createTestingFixture, testingPlanRef } from '../../tests/testing-fixture.js';

let fixture: Awaited<ReturnType<typeof startWebFixture>>;
test.beforeEach(async () => { fixture = await startWebFixture({ execute: true, webRoot: process.env.COREPILOT_TEST_WEB_ROOT }); });
test.afterEach(async () => { await fixture.close(); });
const digest = 'a'.repeat(64);
const ref = { package_id: 'fixture-tests', package_version: '1', target_id: 'kernel' };
const plan: TestingPlanPreview = { ref, function_name: 'kernel', package_digest: digest, evaluator: { id: 'fixture-rules', version: '1', digest, qualification: 'DRAFT' },
  correctness: { definition: '独立整数参考：函数返回值应为 2', reference: { implementation: 'reference.c', accumulation: 'int32' }, tolerance: { rule: '整数精确相等', absolute: 0, relative: 0 } },
  build: { command: 'make -j4', cwd: '.', artifact: 'libkernel.so' }, code: { setup: true, correctness: true, performance: true, issues: [] },
  test_plan: { schema_version: 1, resources: { cpu_set: '0-7', numa_node: 0 }, sampling: { warmup_count: 2, sample_count: 9, order: 'paired' },
    seed: 1, inner_iterations: 100, timing_scope: 'kernel', candidate_api: 'kernel', baseline_api: 'kernel',
    execution_matrix: { thread_counts: [1, 4], profiles: [{ id: 'compact', name: '同节点紧凑', cpu_set: '0-7', numa_node: 0, cpu_allocation: 'shared', omp_proc_bind: 'close' }] } },
  cases: [{ case_id: 'check', parameters: { n: 8 }, threads: 1 }], workloads: [{ workload_id: 'p1', parameters: { n: 256 }, threads: 4, critical: true, weight: 1 }],
  note: 'Browser fixture only; no hardware or model is used.' };
function asset(id: string, name: string): TestingAsset {
  return { schema_version: 1, asset_id: id, name, version: '1', state: 'READY', files: [{ path: 'libkernel.so', sha256: digest, bytes: 40 }], entries: ['libkernel.so'], entry_path: 'libkernel.so', sha256: digest, created_at: '2026-11-04T00:00:00Z', finalized_at: '2026-11-04T00:00:00Z' };
}
function record(input: CreateTestingTask): TestingTaskRecord {
  return { schema_version: 1, task_id: 'testing:11111111-1111-4111-8111-111111111111', name: input.name ?? 'kernel 测试', request_id: 'browser-fixture', request_digest: digest, input, plan,
    machine: { machine_id: 'machine-fixture', name: '隔离 CPU', revision: 1, connection_key: digest, runner_id: 'fixture-runner', hardware: null },
    subjects: { candidate: { kind: input.candidate.kind, name: '待测库', version: '2', artifact_path: '/fixture/b/libkernel.so', artifact_sha256: digest, library_paths: [], dependencies: [] }, baseline: input.baseline ? { kind: input.baseline.kind, name: '对照库', version: '1', artifact_path: '/fixture/a/libkernel.so', artifact_sha256: digest, library_paths: [], dependencies: [] } : null },
    workspace: { run_root: '/fixture/testing', logs_root: '/fixture/testing/logs', assets_root: '/fixture/testing/assets', runtime_root: '/fixture/testing/runtime' },
    execution: { status: 'SUCCEEDED', phase: 'FINISHED', message: null, cancel_requested: false, submission_attempted: true, failure: null }, created_at: '2026-11-04T00:00:00Z', updated_at: '2026-11-04T00:00:01Z', formal_evidence: false };
}
function createdRecord(request: Request): TestingTaskRecord {
  const task = record(request.postDataJSON());
  const identity = new URL(request.url()).pathname.match(/\/control-identities\/([^/]+)\/([^/]+)\/testing-tasks$/);
  task.request_id = request.headers()['idempotency-key'];
  if (identity) task.request_control_identity = { database_id: identity[1], data_root_id: identity[2] };
  return task;
}
function details(task: TestingTaskRecord): TestingTaskDetails {
  return { task, status: null, formal_evidence: false, commands: [], measurements: [], output: null,
    summary: { correctness: { status: task.input.mode === 'performance' ? 'NOT_REQUESTED' : 'FAILED', planned: 1, passed: 0, failed: task.input.mode === 'performance' ? 0 : 1, missing: [], invalid: [] },
      performance: { status: 'REGRESSED', planned: 18, measured: 18, speedup: 0.8, interval: { lower: 0.7, upper: 0.9 }, issues: [] },
      comparisons: [{ workload_id: 'p1', parameters: { n: 256 }, threads: 4, critical: true, baseline_samples: [1], candidate_samples: [1.25], baseline_median: 1, candidate_median: 1.25, speedup: 0.8, interval: { lower: 0.7, upper: 0.9 }, conclusion: 'REGRESSED' }], conclusion_scope: '离线浏览器夹具，只证明界面行为。' } };
}
async function login(page: Page) {
  await page.goto(fixture.url); await page.getByLabel('管理员访问凭据').fill(fixture.token); await page.getByRole('button', { name: '进入工作台' }).click(); await expect(page.getByRole('main')).toBeVisible();
}
async function mockTesting(page: Page) {
  const libraries = [asset('library-a', '对照库'), asset('library-b', '待测库')];
  let current: TestingTaskRecord | null = null;
  const submissions: CreateTestingTask[] = [];
  const requestIds: string[] = [];
  const uploads: Array<{ name: string; bytes: number }> = [];
  await page.route('**/v1/catalog', route => route.fulfill({ json: { packages: [{ package_id: ref.package_id, version: '1', library_name: 'Fixture', qualification: { state: 'DRAFT' }, functions: [{ function_id: 'kernel', api: 'kernel' }], targets: [{ target_id: 'kernel', function_id: 'kernel', evaluator: { evaluator_id: 'fixture-rules', evaluator_version: '1', qualification: 'DRAFT' } }] }] } }));
  await page.route('**/v1/machines', route => route.fulfill({ json: { machines: [{ machine_id: 'machine-fixture', name: '隔离 CPU', enabled: true, status: 'ONLINE', setup_complete: true }] } }));
  await page.route('**/v1/testing-plans/preview', route => route.fulfill({ json: { plan } }));
  await page.route('**/v1/testing-assets**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() === 'PUT') { uploads.push({ name: url.searchParams.get('path')!, bytes: request.postDataBuffer()?.length ?? 0 }); await route.fulfill({ json: { file: { path: url.searchParams.get('path'), sha256: digest, bytes: 40 } } }); }
    else if (url.pathname.endsWith('/finalize')) { const library = { ...asset('library-upload', '新库'), entry_path: request.postDataJSON().entry_path }; libraries.push(library); await route.fulfill({ json: { asset: library } }); }
    else if (request.method() === 'POST') await route.fulfill({ json: { asset: { ...asset('library-upload', request.postDataJSON().name), state: 'UPLOADING' } } });
    else await route.fulfill({ json: { assets: libraries } });
  });
  await page.route('**/testing-tasks**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.pathname.endsWith('/cancel')) { current!.execution.cancel_requested = true; await route.fulfill({ json: details(current!) }); }
    else if (request.method() === 'POST') { submissions.push(request.postDataJSON()); requestIds.push(request.headers()['idempotency-key']); current = createdRecord(request); await route.fulfill({ status: 202, json: { task: current } }); }
    else if (url.pathname.endsWith('/testing-tasks')) await route.fulfill({ json: { tasks: current ? [current] : [] } });
    else await route.fulfill({ json: details(current!) });
  });
  return { libraries, submissions, requestIds, uploads, current: () => current };
}

async function fillLibraryComparison(page: Page) {
  const composer = page.getByRole('dialog', { name: '创建测试任务' });
  await composer.getByLabel('执行机器').selectOption('machine-fixture');
  await composer.getByRole('group', { name: '待测对象 B', exact: true }).getByLabel('测试库包').selectOption('library-b');
  await composer.getByRole('group', { name: '比较对象 A', exact: true }).getByLabel('测试库包').selectOption('library-a');
  await composer.getByLabel('测试方案', { exact: true }).selectOption(JSON.stringify(ref));
  return composer;
}

async function mockRealTestingChoices(page: Page, machine: ReturnType<typeof createTestingFixture>['machine']) {
  await page.route('**/v1/catalog', route => route.fulfill({ json: { packages: [{ package_id: testingPlanRef.package_id,
    version: testingPlanRef.package_version, library_name: '测试库', qualification: { state: 'DRAFT' },
    functions: [{ function_id: 'test-function', api: 'cblas_saxpy' }], targets: [{ target_id: testingPlanRef.target_id,
      function_id: 'test-function', evaluator: { evaluator_id: 'test-evaluator', evaluator_version: '1.0.0', qualification: 'DRAFT' } }] }] } }));
  await page.route('**/v1/machines', route => route.fulfill({ json: { machines: [{ ...machine.identity, enabled: true, status: 'ONLINE', setup_complete: true }] } }));
}

async function fillRealLibraryComparison(page: Page, testing: ReturnType<typeof createTestingFixture>, candidateId: string, baselineId: string) {
  const composer = page.getByRole('dialog', { name: '创建测试任务' });
  await composer.getByLabel('执行机器').selectOption(testing.machine.identity.machine_id);
  await composer.getByRole('group', { name: '待测对象 B' }).getByLabel('测试库包').selectOption(candidateId);
  await composer.getByRole('group', { name: '比较对象 A' }).getByLabel('测试库包').selectOption(baselineId);
  await composer.getByLabel('测试方案', { exact: true }).selectOption(JSON.stringify(testingPlanRef));
  return composer;
}

test('a dropped HTTP response is reconciled with the actual testing service after refresh', async ({ page }) => {
  const testing = createTestingFixture(), server = await startWebFixture({ testingService: testing.service });
  const candidate = await testing.binary('被测库'), baseline = await testing.binary('比较库');
  if (candidate.kind !== 'binary' || baseline.kind !== 'binary') throw new Error('binary fixture required');
  const keys: string[] = [];
  try {
    await mockRealTestingChoices(page, testing.machine);
    await page.route('**/testing-tasks', async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      keys.push(route.request().headers()['idempotency-key']);
      expect((await route.fetch()).status()).toBe(202); await route.abort('failed');
    });
    await page.goto(server.url); await page.getByLabel('管理员访问凭据').fill(server.token); await page.getByRole('button', { name: '进入工作台' }).click();
    await page.goto(server.url + '/#/testing/new');
    const composer = await fillRealLibraryComparison(page, testing, candidate.asset_id, baseline.asset_id);
    await composer.getByRole('button', { name: '开始测试' }).click();
    await expect(composer).toContainText('上次测试创建请求尚未确认');
    await page.reload(); await expect(composer).toContainText('上次测试创建请求尚未确认');
    const lookup = await new ApiClient(server.url, { token: server.token }).testing.requestStatus(keys[0]);
    expect(lookup.state).toBe('CREATED');
    await composer.getByRole('button', { name: '核对原请求' }).click();
    await expect(page.getByLabel('测试结果')).toBeVisible();
    await expect.poll(() => testing.plans.length).toBe(1); expect(keys).toHaveLength(1);
    expect(testing.service.list()).toHaveLength(1);
  } finally { await server.close(); testing.close(); }
});

test('temporary browser storage failure after creation keeps the original request for recovery', async ({ page }) => {
  const testing = createTestingFixture(), server = await startWebFixture({ testingService: testing.service });
  const candidate = await testing.binary('被测库'), baseline = await testing.binary('比较库');
  if (candidate.kind !== 'binary' || baseline.kind !== 'binary') throw new Error('binary fixture required');
  const keys: string[] = [];
  try {
    await mockRealTestingChoices(page, testing.machine);
    await page.route('**/testing-tasks', async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      keys.push(route.request().headers()['idempotency-key']);
      const response = await route.fetch(); expect(response.status()).toBe(202);
      await page.evaluate(() => { Object.defineProperty(indexedDB, 'open', { value: () => { throw new Error('temporarily blocked'); }, configurable: true }); });
      await route.fulfill({ response });
    });
    await page.goto(server.url); await page.getByLabel('管理员访问凭据').fill(server.token); await page.getByRole('button', { name: '进入工作台' }).click();
    await page.goto(server.url + '/#/testing/new');
    const composer = await fillRealLibraryComparison(page, testing, candidate.asset_id, baseline.asset_id);
    await composer.getByRole('button', { name: '开始测试' }).click();
    await expect(composer.getByRole('alert')).toContainText('无法访问浏览器请求存储');
    await expect(composer.getByRole('button', { name: '开始测试' })).toBeDisabled();
    await page.reload(); await expect(composer).toContainText('上次测试创建请求尚未确认');
    await composer.getByRole('button', { name: '核对原请求' }).click();
    await expect(page.getByLabel('测试结果')).toBeVisible();
    await expect.poll(() => testing.plans.length).toBe(1);
    expect(keys).toHaveLength(1); expect(testing.service.list()).toHaveLength(1);
  } finally { await server.close(); testing.close(); }
});

test('a second tab can fence an in-flight creation without cancelling or duplicating a task', async ({ page }) => {
  const testing = createTestingFixture(), server = await startWebFixture({ testingService: testing.service });
  const candidate = await testing.binary('被测库'), baseline = await testing.binary('比较库');
  if (candidate.kind !== 'binary' || baseline.kind !== 'binary') throw new Error('binary fixture required');
  const second = await page.context().newPage(), keys: string[] = [];
  let markSent!: () => void, release!: () => void;
  const sent = new Promise<void>(resolve => { markSent = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await mockRealTestingChoices(page, testing.machine); await mockRealTestingChoices(second, testing.machine);
    await page.route('**/testing-tasks', async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      keys.push(route.request().headers()['idempotency-key']); markSent(); await gate;
      const response = await route.fetch(); expect(response.status()).toBe(409); await route.fulfill({ response });
    });
    await page.goto(server.url); await page.getByLabel('管理员访问凭据').fill(server.token); await page.getByRole('button', { name: '进入工作台' }).click();
    await page.goto(server.url + '/#/testing/new');
    const firstForm = await fillRealLibraryComparison(page, testing, candidate.asset_id, baseline.asset_id);
    await firstForm.getByRole('button', { name: '开始测试' }).click(); await sent;
    await second.goto(server.url + '/#/testing/new');
    const secondForm = second.getByRole('dialog', { name: '创建测试任务' });
    await expect(secondForm).toContainText('上次测试创建请求尚未确认');
    await secondForm.getByRole('button', { name: '关闭未创建的请求' }).click();
    await expect(secondForm).toContainText('原请求已关闭');
    const api = new ApiClient(server.url, { token: server.token });
    expect(await api.testing.requestStatus(keys[0])).toEqual({ state: 'CLOSED' });
    expect((await api.testing.list()).tasks).toHaveLength(0);
    release(); await expect(firstForm.getByRole('alert')).toContainText('原测试创建请求已关闭');
    await fillRealLibraryComparison(second, testing, candidate.asset_id, baseline.asset_id);
    await secondForm.getByRole('button', { name: '开始测试' }).click();
    await expect(second.getByLabel('测试结果')).toBeVisible();
    await expect.poll(() => testing.plans.length).toBe(1);
    expect(keys).toHaveLength(1); expect(testing.service.list()).toHaveLength(1);
  } finally { release(); await second.close(); await server.close(); testing.close(); }
});

test('a lost creation response survives reload and opens the original request', async ({ page }) => {
  await mockTesting(page); await login(page);
  let saved: TestingTaskRecord | null = null; const posts: string[] = [], checks: string[] = [];
  await page.route('**/testing-tasks', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    posts.push(route.request().headers()['idempotency-key']); saved = createdRecord(route.request());
    await route.abort('failed');
  });
  await page.route('**/testing-tasks/**', route => route.fulfill({ json: details(saved!) }));
  await page.route('**/testing-requests', route => { checks.push(route.request().headers()['idempotency-key']);
    return route.fulfill({ json: { state: 'CREATED', task_id: saved!.task_id } }); });
  await page.goto(fixture.url + '/#/testing/new');
  let composer = await fillLibraryComparison(page);
  await composer.getByRole('button', { name: '开始测试' }).click();
  await expect(composer).toContainText('上次测试创建请求尚未确认');
  await expect(composer.getByLabel('执行机器')).toBeDisabled();
  await page.reload(); composer = page.getByRole('dialog', { name: '创建测试任务' });
  await expect(composer).toContainText('上次测试创建请求尚未确认');
  await expect(composer.getByRole('button', { name: '开始测试' })).toBeDisabled();
  const stored = await page.evaluate(() => new Promise<unknown>((resolve, reject) => {
    const open = indexedDB.open('corepilot-testing-request-v1', 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => { const database = open.result, request = database.transaction('pending').objectStore('pending').get('active');
      request.onsuccess = () => { database.close(); resolve(request.result); }; request.onerror = () => reject(request.error); };
  }));
  expect(stored).toMatchObject({ version: 2, id: posts[0], identity: fixture.controlIdentity.current() });
  expect(posts[0]).toMatch(/^[a-f0-9-]{36}$/);
  await composer.getByRole('button', { name: '核对原请求' }).click();
  await expect(page.getByLabel('测试结果')).toBeVisible();
  expect(checks).toEqual(posts); expect(posts).toHaveLength(1);
});

for (const closeState of ['CLOSED', 'CREATED'] as const) test(`an absent request is not replaced until atomic close reports ${closeState}`, async ({ page }) => {
  await mockTesting(page); await login(page);
  const posts: string[] = [], checks: string[] = [], closes: string[] = []; let saved: TestingTaskRecord | null = null;
  await page.route('**/testing-tasks', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    posts.push(route.request().headers()['idempotency-key']); saved = createdRecord(route.request());
    if (posts.length === 1) await route.abort('failed'); else await route.fulfill({ status: 202, json: { task: saved } });
  });
  await page.route('**/testing-tasks/**', route => route.fulfill({ json: details(saved!) }));
  await page.route('**/testing-requests**', route => {
    const id = route.request().headers()['idempotency-key'];
    if (route.request().method() === 'GET') { checks.push(id); return route.fulfill({ json: { state: 'NOT_FOUND' } }); }
    closes.push(id); return route.fulfill({ json: closeState === 'CREATED' ? { state: 'CREATED', task_id: saved!.task_id } : { state: 'CLOSED' } });
  });
  await page.goto(fixture.url + '/#/testing/new');
  const composer = await fillLibraryComparison(page);
  await composer.getByRole('button', { name: '开始测试' }).click();
  await expect(composer).toContainText('上次测试创建请求尚未确认');
  await composer.getByRole('button', { name: '核对原请求' }).click();
  await expect(composer).toContainText('它仍可能在途中');
  await expect(composer.getByRole('button', { name: '开始测试' })).toBeDisabled();
  expect(posts).toHaveLength(1);
  await composer.getByRole('button', { name: '关闭未创建的请求' }).click();
  if (closeState === 'CREATED') {
    await expect(page.getByLabel('测试结果')).toBeVisible(); expect(posts).toHaveLength(1);
  } else {
    await expect(composer).toContainText('原请求已关闭');
    await expect(composer.getByLabel('执行机器')).toHaveValue('machine-fixture');
    await composer.getByRole('button', { name: '开始测试' }).click();
    await expect(page.getByLabel('测试结果')).toBeVisible();
    expect(posts).toHaveLength(2); expect(posts[1]).not.toBe(posts[0]);
  }
  expect(checks).toEqual([posts[0]]); expect(closes).toEqual([posts[0]]);
});

for (const channelAvailable of [true, false]) test(`two tabs reserve one pending creation key with ${channelAvailable ? 'available' : 'blocked'} broadcast channel`, async ({ page }) => {
  if (!channelAvailable) await page.context().addInitScript(() => {
    Object.defineProperty(window, 'BroadcastChannel', { value: class { constructor() { throw new Error('channel blocked'); } }, configurable: true });
  });
  await mockTesting(page); await login(page);
  const second = await page.context().newPage(); await mockTesting(second);
  const posts: string[] = [];
  for (const tab of [page, second]) await tab.route('**/testing-tasks', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    posts.push(route.request().headers()['idempotency-key']); await route.abort('failed');
  });
  try {
    await Promise.all([page.goto(fixture.url + '/#/testing/new'), second.goto(fixture.url + '/#/testing/new')]);
    const [firstForm, secondForm] = await Promise.all([fillLibraryComparison(page), fillLibraryComparison(second)]);
    await Promise.all([firstForm.locator('form').evaluate(form => (form as HTMLFormElement).requestSubmit()),
      secondForm.locator('form').evaluate(form => (form as HTMLFormElement).requestSubmit())]);
    await expect.poll(() => posts.length).toBe(1);
    await expect(firstForm).toContainText('上次测试创建请求尚未确认');
    await expect(secondForm).toContainText('上次测试创建请求尚未确认');
    expect(posts).toHaveLength(1);
  } finally { await second.close(); }
});

test('unavailable request storage blocks submission without losing the draft', async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(window, 'indexedDB', { value: undefined, configurable: true }); });
  const data = await mockTesting(page); await login(page); await page.goto(fixture.url + '/#/testing/new');
  const composer = page.getByRole('dialog', { name: '创建测试任务' });
  await expect(composer.getByRole('alert')).toContainText('无法访问浏览器请求存储');
  await composer.getByLabel('执行机器').selectOption('machine-fixture');
  await expect(composer.getByRole('button', { name: '开始测试' })).toBeDisabled();
  await page.reload(); await expect(composer.getByLabel('执行机器')).toHaveValue('machine-fixture');
  expect(data.submissions).toHaveLength(0);
});

test('historical testing results show unchecked library identity without claiming an improvement', async ({ page }) => {
  const task = record({ machine_id: 'machine-fixture', plan: ref, mode: 'both',
    candidate: { kind: 'binary', asset_id: 'library-b' }, baseline: { kind: 'binary', asset_id: 'library-a' } });
  const result = details(task);
  result.summary.correctness = { ...result.summary.correctness, status: 'UNVERIFIED', passed: 1, failed: 0 };
  result.summary.performance = { ...result.summary.performance, status: 'UNVERIFIED', speedup: null, interval: null };
  result.summary.comparisons[0] = { ...result.summary.comparisons[0], conclusion: 'UNVERIFIED', baseline_median: null, candidate_median: null, speedup: null, interval: null };
  result.summary.provenance_issues = ['部分历史测量缺少有效的 Runner 库路径核对，原始记录已保留；请升级 Runner 并创建新测试。'];
  await page.route('**/testing-tasks/**', route => route.fulfill({ json: result }));
  await login(page);
  await page.goto(fixture.url + '/#/testing/' + encodeURIComponent(task.task_id));
  await expect(page.getByLabel('测试结果')).toContainText('身份待核对');
  await expect(page.getByLabel('测试结果')).toContainText('条原始样本');
  await expect(page.getByLabel('测试结果')).not.toContainText('有改善');
  await expect(page.getByRole('status').filter({ hasText: '库身份待核对' })).toContainText('原始记录已保留');
  await page.reload();
  await expect(page.getByLabel('测试结果')).toContainText('身份待核对');
  fs.mkdirSync(path.join(repositoryRoot, 'build/ux-review'), { recursive: true });
  await page.screenshot({ path: path.join(repositoryRoot, 'build/ux-review/testing-unverified.png'), fullPage: true });
});

test('SIGILL results identify the affected library, retain the healthy verdict and link skipped smoke comparisons', async ({ page }) => {
  const task = record({ analysis_project_id: 'fixture', machine_id: 'machine-fixture', plan: ref, mode: 'correctness',
    candidate: { kind: 'binary', asset_id: 'library-b' }, baseline: { kind: 'binary', asset_id: 'library-a' }, case_ids: ['check'] });
  task.execution.status = 'FAILED'; task.correctness_execution = 'DUAL_V1';
  const result = details(task);
  result.summary.correctness = { status: 'PASSED', planned: 1, passed: 1, failed: 0, invalid: [], missing: [] };
  result.summary.baseline_correctness = { ...result.summary.correctness, status: 'SUSPECTED_SIGILL', passed: 0, missing: ['check'] };
  const signal = { signal: 'SIGILL', confidence: 'SUSPECTED', role: 'BASELINE', library_name: '对照库', api: 'kernel', asset_id: 'library-a',
    case_id: 'check', machine_id: task.machine.machine_id, command_execution_id: 'crash-command', artifact_sha256: digest, evidence: 'SHELL_EXIT_132' } as const;
  result.summary.library_signals = [signal];
  result.summary.cross_library_correctness = { status: 'UNVERIFIED', reason: '缺少比较库输出' };
  await page.route('**/testing-tasks/**', route => route.fulfill({ json: result }));
  await login(page);
  await page.goto(fixture.url + '/#/testing/' + encodeURIComponent(task.task_id));
  const panel = page.locator('section.panel').filter({ has: page.getByRole('heading', { name: '非法指令诊断' }) });
  await expect(panel).toContainText('比较库 · 对照库');
  await expect(panel).toContainText('疑似 SIGILL');
  await expect(panel).toContainText('Shell 退出码 132');
  await expect(panel).toContainText('crash-command');
  await expect(page.getByLabel('测试结果')).toContainText('1 / 1 通过');
  const workId = '1'.repeat(64);
  await page.route(`**/precision-agent/work/${workId}`, route => route.fulfill({ json: { work: {
    work_id: workId, phase: 'PARTIAL', message: '', model: 'fixture', updated_at: task.updated_at, events: [], items: [
      { mapping_id: 'next', function_name: 'next', phase: 'FAILED', message: '', results: {}, task_ids: {},
        skipped_comparisons: { 'library-a': { task_id: task.task_id, signal } } },
    ] } } }));
  await page.goto(fixture.url + '/#/testing/new?precision_work=' + workId);
  const row = page.getByRole('row').filter({ hasText: 'next' });
  await expect(row).toContainText('已跳过（对照库 · 疑似 SIGILL）');
  await expect(row.getByRole('link', { name: '查看原始信号记录' })).toHaveAttribute('href', '#/testing/' + encodeURIComponent(task.task_id));
});





test('batch precision results distinguish bitwise equality from reference failure and link attempts', async ({ page }) => {
  const task = record({ machine_id: 'machine-fixture', plan: ref, mode: 'correctness',
    candidate: { kind: 'binary', asset_id: 'library-b' }, baseline: { kind: 'binary', asset_id: 'library-a' } });
  const summary = details(task).summary;
  summary.baseline_correctness = summary.correctness;
  summary.cross_library_correctness = { status: 'MATCH', reason: 'recorded', cases: [{ case_id: 'check', status: 'MATCH',
    reason: 'bitwise equal', identical_input: true, bitwise_equal: true, max_abs_error: 0 }] };
  const workId = 'a'.repeat(64), now = new Date().toISOString();
  const work: PrecisionWork = { schema_version: 1, work_id: workId, request_id: 'browser-fixture', input_digest: digest,
    control_identity: fixture.controlIdentity.current(), project_id: 'fixture', machine_id: 'machine-fixture', branch: 'main',
    source_commit: null, configuration_digest: digest, inventory_id: 'inventory', inventory_digest: digest,
    asset_ids: ['library-a'], asset_digests: { 'library-a': digest }, baseline_asset_ids: ['library-a'], model: 'fixture-model',
    phase: 'PARTIAL', message: '报告已整理', created_at: now, updated_at: now, events: [{ at: now, message: '记录双库结果' }],
    items: [{ mapping_id: 'kernel', function_name: 'kernel', phase: 'FAILED', message: '参考检查失败', analysis: {}, repair_ids: {},
      task_ids: { 'library-a': 'testing:original' }, results: { 'library-a': { task_id: task.task_id, repair_status: 'FAILED',
        execution_status: 'FAILED', summary, attempt_ids: ['testing:original', task.task_id] } } }] };
  await page.route(`**/precision-agent/work/${workId}`, route => route.fulfill({ json: { work } }));
  await page.route(`**/precision-agent/work/${workId}/usage`, route => route.fulfill({ json: { usage: { rows: [{ mapping_id: 'kernel', stage: '结果分析', requests: 2,
    total: { known: 12, unknown_requests: 1 }, input: { known: 8, unknown_requests: 1 }, output: { known: 4, unknown_requests: 1 },
    cache_hit: { known: 0, unknown_requests: 2 }, cache_miss: { known: 0, unknown_requests: 2 } }], missing_records: 0, limitations: ['历史记录可能不完整'] } } }));
  await page.route('**/testing-assets?include_archived=true', route => route.fulfill({ json: { assets: [asset('library-a', '对照库')] } }));
  await login(page);
  await page.goto(fixture.url + '/#/testing/new?precision_work=' + workId);
  await expect(page.getByRole('status').filter({ hasText: 'fixture-model' })).toContainText('最近更新');
  const row = page.getByRole('row').filter({ hasText: 'kernel' });
  await expect(row).toContainText('执行失败 · 逐位一致');
  await row.getByText('对照库 · 执行失败 · 逐位一致').click();
  await expect(row).toContainText('待测库参考判定 · 未通过');
  await expect(row).toContainText('比较库参考判定 · 未通过');
  await expect(row.getByRole('link', { name: '查看原始结果' })).toHaveAttribute('href', '#/testing/' + encodeURIComponent(task.task_id));
  await row.getByText('查看先前轮次').click();
  await expect(row.getByRole('link', { name: '第 1 轮' })).toBeVisible();
  const usage = page.locator('section.precision-card').filter({ has: page.getByRole('heading', { name: '模型用量' }) });
  await expect(usage).toContainText('已知 Token 12（1 次未知）');
  await usage.getByText('按接口和阶段查看').click();
  await expect(usage).toContainText('kernel 合计');
  await expect(usage).toContainText('结果分析合计');
});

test('precision action errors remain visible through background refresh and clear on a successful retry', async ({ page }) => {
  const workId = 'b'.repeat(64), now = new Date().toISOString();
  const work: PrecisionWork = { schema_version: 1, work_id: workId, request_id: 'browser-fixture', input_digest: digest,
    control_identity: fixture.controlIdentity.current(), project_id: 'fixture', machine_id: 'machine-fixture', branch: 'main',
    source_commit: null, configuration_digest: digest, inventory_id: 'inventory', inventory_digest: digest,
    asset_ids: ['library-a'], asset_digests: { 'library-a': digest }, baseline_asset_ids: ['library-a'], model: 'fixture-model',
    phase: 'STOPPED', message: '已暂停', created_at: now, updated_at: now, events: [],
    items: [{ mapping_id: 'kernel', function_name: 'kernel', phase: 'FAILED', message: '失败', analysis: {}, repair_ids: {}, task_ids: {}, results: {} }] };
  let refreshes = 0, attempts = 0;
  await page.route(`**/precision-agent/work/${workId}`, route => { refreshes++; return route.fulfill({ json: { work } }); });
  await page.route(`**/precision-agent/work/${workId}/replan`, route => {
    attempts++;
    return attempts === 1 ? route.fulfill({ status: 400, json: { error: { message: '配置已变化，请核对原任务。' } } })
      : route.fulfill({ json: { work } });
  });
  await page.route(`**/precision-agent/work/${workId}/usage`, route => route.fulfill({ json: { usage: { rows: [], missing_records: 0, limitations: [] } } }));
  await login(page);
  await page.goto(fixture.url + '/#/testing/new?precision_work=' + workId);
  await page.getByRole('button', { name: '重新制定方案' }).click();
  await page.getByLabel('重新制定原因').fill('修复测试方案');
  await page.getByRole('button', { name: '保存并重新制定' }).click();
  await expect(page.getByText('配置已变化，请核对原任务。')).toBeVisible();
  await expect.poll(() => refreshes, { timeout: 10_000 }).toBeGreaterThan(1);
  await expect(page.getByText('配置已变化，请核对原任务。')).toBeVisible();
  await page.getByRole('button', { name: '保存并重新制定' }).click();
  await expect(page.getByText('配置已变化，请核对原任务。')).toHaveCount(0);
  await expect(page.getByLabel('重新制定原因')).toHaveCount(0);
});

test('a paused precision work continues existing results with the selected reasoning effort', async ({ page }) => {
  const workId = 'c'.repeat(64), continuedId = 'd'.repeat(64), now = new Date().toISOString();
  const original: PrecisionWork = { schema_version: 1, work_id: workId, request_id: 'browser-original', input_digest: digest,
    control_identity: fixture.controlIdentity.current(), project_id: 'fixture', machine_id: 'machine-fixture', branch: 'main',
    source_commit: null, configuration_digest: digest, inventory_id: 'inventory', inventory_digest: digest,
    asset_ids: ['library-a'], asset_digests: { 'library-a': digest }, baseline_asset_ids: ['library-a'], model: 'fixture-model',
    phase: 'STOPPED', stop_requested: true, message: '已暂停', created_at: now, updated_at: now, events: [],
    items: [{ mapping_id: 'kernel', function_name: 'kernel', phase: 'ANALYZING', message: '', analysis: {}, repair_ids: {},
      task_ids: { 'library-a': 'testing:original' }, results: {} }] };
  const continued: PrecisionWork = { ...original, work_id: continuedId, phase: 'RUNNING', stop_requested: false,
    analysis_continuation: { source_work_id: workId, reasoning_effort: 'low' } };
  let submitted: unknown, key = '';
  await page.route(`**/precision-agent/work/${workId}`, route => route.fulfill({ json: { work: original } }));
  await page.route(`**/precision-agent/work/${continuedId}`, route => route.fulfill({ json: { work: continued } }));
  await page.route('**/precision-agent/work/*/usage', route => route.fulfill({ json: { usage: { rows: [], missing_records: 0, limitations: [] } } }));
  await page.route(`**/precision-agent/work/${workId}/continue-analysis`, route => {
    submitted = route.request().postDataJSON(); key = route.request().headers()['idempotency-key'];
    return route.fulfill({ status: 202, json: { work: continued } });
  });
  await login(page);
  await page.goto(fixture.url + '/#/testing/new?precision_work=' + workId);
  await page.getByLabel('后续分析推理强度').selectOption('low');
  await page.getByRole('button', { name: '使用已有结果继续分析' }).click();
  await expect.poll(() => submitted).toEqual({ reasoning_effort: 'low' });
  expect(key).toBeTruthy();
  await expect(page).toHaveURL(new RegExp(continuedId));
  await expect(page.getByText('复用已有测试和已完成的分析', { exact: false })).toBeVisible();
});

test('viewing recorded results does not silently invoke the project model', async ({ page }) => {
  const task = record({ analysis_project_id: 'fixture', machine_id: 'machine-fixture', plan: ref, mode: 'correctness',
    candidate: { kind: 'binary', asset_id: 'library-b' }, baseline: { kind: 'binary', asset_id: 'library-a' } });
  let calls = 0;
  await page.route('**/testing-tasks/**/analyze', route => {
    calls++;
    return route.fulfill({ json: { analysis: { model: 'fixture', interpretation: 'recorded', possible_causes: 'unknown', next_checks: 'review' } } });
  });
  await page.route(`**/v1/testing-tasks/${encodeURIComponent(task.task_id)}`, route => route.fulfill({ json: details(task) }));
  await login(page);
  await page.goto(fixture.url + '/#/testing/' + encodeURIComponent(task.task_id));
  await expect(page.getByText('查看原始结果不会调用模型。')).toBeVisible();
  expect(calls).toBe(0);
  await page.getByRole('button', { name: '生成模型分析' }).click();
  await expect.poll(() => calls).toBe(1);
});

test('a report can be revised with feedback without rerunning tests', async ({ page }) => {
  const workId = 'e'.repeat(64), now = new Date().toISOString();
  let work: PrecisionWork = { schema_version: 1, work_id: workId, request_id: 'fixture', input_digest: digest,
    control_identity: fixture.controlIdentity.current(), project_id: 'fixture', machine_id: 'machine-fixture', branch: 'main', source_commit: null,
    configuration_digest: digest, inventory_id: 'inventory', inventory_digest: digest, asset_ids: [], asset_digests: {}, baseline_asset_ids: [],
    model: 'fixture-model', phase: 'COMPLETED', message: '报告已生成', created_at: now, updated_at: now, events: [],
    report: { text: '模型原报告', model: 'fixture-model', created_at: now }, report_warning: '报告的指标解释需要核对。',
    items: [{ mapping_id: 'm', function_name: 'kernel', phase: 'COMPLETED', message: 'done', analysis: {}, repair_ids: {}, task_ids: {}, results: {} }] };
  let feedback: unknown, key = '', reads = 0;
  await page.route(`**/precision-agent/work/${workId}`, route => { reads++; return route.fulfill({ json: { work } }); });
  await page.route(`**/precision-agent/work/${workId}/usage`, route => route.fulfill({ json: { usage: { rows: [], missing_records: 0, limitations: [] } } }));
  await page.route(`**/precision-agent/work/${workId}/regenerate-report`, route => {
    feedback = route.request().postDataJSON(); key = route.request().headers()['idempotency-key'];
    work = { ...work, phase: 'REPORTING', report: undefined };
    return route.fulfill({ status: 202, json: { work } });
  });
  await login(page);
  await page.goto(fixture.url + '/#/testing/new?precision_work=' + workId);
  await expect(page.getByRole('alert')).toContainText('指标解释需要核对');
  await expect.poll(() => reads).toBeGreaterThanOrEqual(2);
  const settledReads = reads;
  await page.waitForTimeout(3000);
  expect(reads).toBe(settledReads);
  await page.getByRole('button', { name: '按意见修改报告' }).click();
  await page.getByLabel('报告修改意见').fill('请根据原始记录核对误差口径');
  await page.getByRole('button', { name: '重新生成报告' }).click();
  await expect.poll(() => feedback).toEqual({ feedback: '请根据原始记录核对误差口径' });
  expect(key).toBeTruthy();
});

test('standalone library comparison preserves conditions and separates execution from correctness and performance', async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(window.crypto, 'randomUUID', { value: undefined, configurable: true }); });
  const data = await mockTesting(page); await login(page);
  await page.getByRole('navigation').getByRole('button', { name: '测试任务', exact: true }).click();
  await page.getByRole('button', { name: '创建测试任务' }).click();
  let composer = page.getByRole('dialog', { name: '创建测试任务' });
  await composer.getByLabel('执行机器').selectOption('machine-fixture');
  await composer.getByRole('group', { name: '待测对象 B', exact: true }).getByLabel('测试库包').selectOption('library-b');
  await composer.getByRole('group', { name: '比较对象 A', exact: true }).getByLabel('测试库包').selectOption('library-a');
  await composer.getByLabel('测试方案', { exact: true }).selectOption(JSON.stringify(ref));
  await expect(composer.getByRole('region', { name: '本次测试条件' })).toContainText('1 / 4 线程');
  await expect(composer).toContainText('CPU 0-7'); await expect(composer).toContainText('每端 9 个样本');
  await expect(composer.getByRole('region', { name: '本次测试条件' })).toContainText('整数精确相等');
  await page.setViewportSize({ width: 1280, height: 720 });
  const startButton = await composer.getByRole('button', { name: '开始测试' }).boundingBox();
  expect(startButton).not.toBeNull(); expect(startButton!.y + startButton!.height).toBeLessThanOrEqual(720);
  await page.setViewportSize({ width: 1440, height: 1100 });
  await composer.locator('summary').filter({ hasText: '任务名称' }).click(); await composer.getByLabel('测试任务名称').fill('两个库的独立比较');
  await composer.locator('summary').filter({ hasText: '任务名称' }).click(); await expect(composer.locator('summary').filter({ hasText: '任务名称' })).toContainText('已调整');
  await page.keyboard.press('Escape'); await page.getByRole('button', { name: '创建测试任务' }).click();
  composer = page.getByRole('dialog', { name: '创建测试任务' }); await expect(composer.getByLabel('执行机器')).toHaveValue('machine-fixture');
  await expect(composer.getByRole('group', { name: '待测对象 B' }).getByLabel('测试库包')).toHaveValue('library-b');
  await composer.getByRole('button', { name: '开始测试' }).click();
  await expect(page.getByRole('heading', { name: '两个库的独立比较' })).toBeVisible();
  const outcome = page.getByRole('definition').filter({ hasText: '执行' }).first();
  await expect(page.getByLabel('测试结果')).toContainText('执行完成'); await expect(page.getByLabel('测试结果')).toContainText('失败'); await expect(page.getByLabel('测试结果')).toContainText('有退化');
  await expect(page.getByRole('button', { name: /批准|交付/ })).toHaveCount(0);
  await page.reload(); await expect(page.getByRole('heading', { name: '两个库的独立比较' })).toBeVisible();
  for (const width of [1440, 1280, 390]) { await page.setViewportSize({ width, height: 1000 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true); }
  await page.setViewportSize({ width: 1440, height: 1000 }); await page.screenshot({ path: path.join(repositoryRoot, 'build/ux-review/testing-result.png'), fullPage: true });
  expect(data.submissions[0].candidate).toEqual({ kind: 'binary', asset_id: 'library-b' }); expect(data.submissions[0].baseline).toEqual({ kind: 'binary', asset_id: 'library-a' });
  expect(data.submissions[0]).toMatchObject({ expected_evaluator_digest: digest, expected_package_digest: digest });
  expect(data.requestIds[0]).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  expect(fixture.modelRequests.inference).toBe(0); expect(fixture.service.list()).toHaveLength(0);
});

test('missing browser entropy leaves the independent testing form usable and does not submit', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window.crypto, 'randomUUID', { value: undefined, configurable: true });
    Object.defineProperty(window.crypto, 'getRandomValues', { value: undefined, configurable: true });
  });
  const data = await mockTesting(page); await login(page); await page.goto(fixture.url + '/#/testing/new');
  const composer = page.getByRole('dialog', { name: '创建测试任务' });
  await composer.getByLabel('执行机器').selectOption('machine-fixture');
  await composer.getByRole('group', { name: '待测对象 B', exact: true }).getByLabel('测试库包').selectOption('library-b');
  await composer.getByRole('group', { name: '比较对象 A', exact: true }).getByLabel('测试库包').selectOption('library-a');
  await composer.getByLabel('测试方案', { exact: true }).selectOption(JSON.stringify(ref));
  await composer.getByRole('button', { name: '开始测试' }).click();
  await expect(composer.getByRole('alert')).toContainText('无法提供安全随机数');
  await expect(composer.getByLabel('执行机器')).toHaveValue('machine-fixture');
  expect(data.submissions).toHaveLength(0);
});

test('normal source selection fills both branches and pins the reviewed build settings', async ({ page }) => {
  const project = fixture.projects.add({ name: '双源码示例', repository_root: fixture.repo, config_path: fixture.configPath, source_branch: 'main' });
  const data = await mockTesting(page); await login(page); await page.goto(fixture.url + '/#/testing/new');
  const composer = page.getByRole('dialog', { name: '创建测试任务' });
  const candidate = composer.getByRole('group', { name: '待测对象 B', exact: true });
  const baseline = composer.getByRole('group', { name: '比较对象 A', exact: true });
  await composer.getByLabel('执行机器').selectOption('machine-fixture');
  await candidate.getByRole('button', { name: '源码分支', exact: true }).click();
  await candidate.getByLabel('源码项目').selectOption(project.project_id);
  await baseline.getByRole('button', { name: '源码分支', exact: true }).click();
  await baseline.getByLabel('源码项目').selectOption(project.project_id);
  await composer.getByLabel('测试方案', { exact: true }).selectOption(JSON.stringify(ref));
  await expect(candidate.getByLabel('测试分支', { exact: true })).toHaveValue('main');
  await expect(baseline.getByLabel('测试分支', { exact: true })).toHaveValue('main');
  await composer.getByRole('button', { name: '开始测试' }).click();
  await expect.poll(() => data.submissions.length).toBe(1);
  expect(data.submissions[0].candidate).toMatchObject({ kind: 'source', project_id: project.project_id, branch: 'main', build: { cwd: '.' } });
  expect(data.submissions[0].baseline).toMatchObject({ kind: 'source', project_id: project.project_id, branch: 'main', build: { cwd: '.' } });
  expect(fixture.modelRequests.inference).toBe(0);
});

test('correctness-only can explicitly provide a comparison library without requesting performance', async ({ page }) => {
  const data = await mockTesting(page); await login(page); await page.goto(fixture.url + '/#/testing/new');
  const composer = page.getByRole('dialog', { name: '创建测试任务' });
  await composer.getByLabel('执行机器').selectOption('machine-fixture');
  await composer.getByLabel('测试内容').selectOption('correctness');
  await expect(composer.getByRole('group', { name: '比较对象 A' })).toHaveCount(0);
  await composer.getByLabel('向正确性脚本提供比较库').check();
  await composer.getByRole('group', { name: '待测对象', exact: true }).getByLabel('测试库包').selectOption('library-b');
  await composer.getByRole('group', { name: '比较对象 A', exact: true }).getByLabel('测试库包').selectOption('library-a');
  await composer.getByLabel('测试方案', { exact: true }).selectOption(JSON.stringify(ref));
  await composer.getByRole('button', { name: '开始测试' }).click();
  await expect.poll(() => data.submissions.length).toBe(1);
  expect(data.submissions[0]).toMatchObject({ mode: 'correctness', baseline: { kind: 'binary', asset_id: 'library-a' } });
  expect(fixture.modelRequests.inference).toBe(0);
});

test('source and binary comparison reuses build settings and a fixed optimization commit', async ({ page }) => {
  const project = fixture.projects.add({ name: '源码示例', repository_root: fixture.repo, config_path: fixture.configPath, source_branch: 'main' });
  const data = await mockTesting(page); await login(page);
  const commit = fixture.git('rev-parse', 'HEAD');
  await page.goto(fixture.url + '/#/testing/new?' + new URLSearchParams({ project: project.project_id, branch: 'main', commit, function: 'kernel' }));
  const composer = page.getByRole('dialog', { name: '创建测试任务' });
  await expect(composer).toContainText('固定优化候选');
  await composer.getByLabel('执行机器').selectOption('machine-fixture');
  await composer.getByRole('group', { name: '比较对象 A' }).getByLabel('测试库包').selectOption('library-a');
  await composer.getByLabel('测试方案', { exact: true }).selectOption(JSON.stringify(ref));
  await composer.getByRole('group', { name: '待测对象 B' }).locator('summary').filter({ hasText: '构建设置' }).click();
  await composer.getByLabel('自定义本次构建').check(); await composer.getByLabel('构建命令').fill('make -j2');
  await composer.getByRole('group', { name: '待测对象 B' }).locator('summary').filter({ hasText: '构建设置' }).click();
  await expect(composer.getByRole('group', { name: '待测对象 B' }).locator('summary').filter({ hasText: '构建设置' })).toContainText('已调整');
  await page.screenshot({ path: path.join(repositoryRoot, 'build/ux-review/testing-composer.png'), fullPage: true });
  await composer.getByRole('button', { name: '开始测试' }).click();
  await expect.poll(() => data.submissions.length).toBe(1);
  expect(data.submissions[0].candidate).toMatchObject({ kind: 'source', project_id: project.project_id, branch: 'main', commit, build: { command: 'make -j2' } });
  expect(fixture.git('branch', '--show-current')).toBe('main'); expect(fixture.modelRequests.inference).toBe(0);
});

test('library upload keeps dependencies and explicitly selects the dynamic-library entry', async ({ page }) => {
  const data = await mockTesting(page); await login(page); await page.goto(fixture.url + '/#/testing/new');
  await page.getByRole('group', { name: '待测对象 B' }).getByRole('button', { name: '上传新的库包' }).click();
  const upload = page.getByRole('dialog', { name: '上传测试库包' });
  await upload.getByLabel('选择库包文件', { exact: true }).setInputFiles([{ name: 'libkernel.so', mimeType: 'application/octet-stream', buffer: Buffer.from('fixture ELF') }, { name: 'kernel.h', mimeType: 'text/plain', buffer: Buffer.from('int kernel(void);') }]);
  await upload.getByLabel('库包名称').fill('新库'); await upload.getByLabel('类别').fill('Test'); await expect(upload.getByLabel('动态库入口')).toHaveValue('libkernel.so');
  await upload.getByRole('button', { name: '上传并固定版本' }).click();
  await expect(page.getByRole('dialog', { name: '上传测试库包' })).toHaveCount(0);
  await expect(page.getByRole('group', { name: '待测对象 B' }).getByLabel('测试库包')).toHaveValue('library-upload');
  expect(data.uploads.map(item => item.name)).toEqual(['libkernel.so', 'kernel.h']); expect(fixture.modelRequests.inference).toBe(0);
});

test('library upload reaches the real asset service and saves the chosen entry and dependency', async ({ page }) => {
  await mockTesting(page);
  // Keep the UI fixtures for machine and plan choices, but exercise the real
  // control HTTP routes and storage for every asset create/upload/finalize call.
  await page.unroute('**/v1/testing-assets**');
  await login(page); await page.goto(fixture.url + '/#/testing/new');
  await page.getByRole('group', { name: '待测对象 B' }).getByRole('button', { name: '上传新的库包' }).click();
  const upload = page.getByRole('dialog', { name: '上传测试库包' });
  await upload.getByLabel('选择库包文件', { exact: true }).setInputFiles([
    { name: 'libkernel.so', mimeType: 'application/octet-stream', buffer: Buffer.from('fixture ELF') },
    { name: 'libdependency.so.1', mimeType: 'application/octet-stream', buffer: Buffer.from('fixture dependency') },
    { name: 'kernel.h', mimeType: 'text/plain', buffer: Buffer.from('int kernel(void);') },
  ]);
  await upload.getByLabel('库包名称').fill('真实上传回归库');
  await upload.getByLabel('类别').fill('Test');
  await upload.getByLabel('动态库入口').selectOption('libkernel.so');
  await upload.getByRole('button', { name: '上传并固定版本' }).click();
  await expect(upload).toHaveCount(0);
  const api = new ApiClient(fixture.url, { token: fixture.token });
  const saved = (await api.testing.listAssets()).assets.find(item => item.name === '真实上传回归库');
  expect(saved?.state).toBe('READY');
  expect(saved?.entry_path).toBe('libkernel.so');
  expect(saved?.files.map(file => file.path).sort()).toEqual(['kernel.h', 'libdependency.so.1', 'libkernel.so']);
});

test('an explicitly supplied library directory uploads through the real asset service', async ({ page }) => {
  const directory = process.env.COREPILOT_TEST_UPLOAD_DIR;
  test.skip(!directory, 'Set COREPILOT_TEST_UPLOAD_DIR for a real local package');
  await mockTesting(page); await page.unroute('**/v1/testing-assets**');
  await login(page); await page.goto(fixture.url + '/#/testing/new');
  await page.getByRole('group', { name: '待测对象 B' }).getByRole('button', { name: '上传新的库包' }).click();
  const upload = page.getByRole('dialog', { name: '上传测试库包' });
  await upload.getByLabel('库包名称').fill('目录上传回归库');
  await upload.getByLabel('类别').fill('Test');
  await upload.getByLabel('或选择已解压的库目录').setInputFiles(directory!);
  const selector = upload.getByLabel('动态库入口');
  const entries = await selector.locator('option').allTextContents();
  const entry = entries.find(value => /libHMPP_image\.so\.2\.5\.2$/.test(value));
  expect(entry).toBeTruthy();
  await selector.selectOption(entry!);
  await upload.getByRole('button', { name: '上传并固定版本' }).click();
  await expect(upload).toHaveCount(0, { timeout: 120_000 });
  const api = new ApiClient(fixture.url, { token: fixture.token });
  const saved = (await api.testing.listAssets()).assets.find(item => item.name === '目录上传回归库');
  expect(saved?.state).toBe('READY'); expect(saved?.entry_path).toBe(entry);
  expect(saved?.files.some(file => file.path.endsWith('/hmppi.h'))).toBeTruthy();
  expect(saved?.files.some(file => file.path.endsWith('/libHMPP_core.so.2.5.2'))).toBeTruthy();
});

test('without a test plan users can explicitly produce unverified source and preflight sends the selected mode', async ({ page }) => {
  const config = JSON.parse(fs.readFileSync(fixture.configPath, 'utf8')); config.validation.testpack = ''; fs.writeFileSync(fixture.configPath, JSON.stringify(config));
  fixture.projects.add({ name: '先优化代码', repository_root: fixture.repo, config_path: fixture.configPath, source_branch: 'main' });
  const checks: unknown[] = [];
  await page.route('**/v1/projects/*/check', route => { checks.push(route.request().postDataJSON()); return route.fulfill({ json: { message: '源码与模型输入可用' } }); });
  await login(page); await page.getByRole('button', { name: '创建优化任务', exact: true }).click();
  const task = page.getByRole('dialog', { name: '创建优化任务' });
  await expect(task.getByRole('radio', { name: /仅生成优化代码/ })).toBeChecked();
  await expect(task).toContainText('正确性未验证 · 性能未测量'); await expect(task.getByRole('button', { name: '开始优化' })).toBeEnabled();
  await task.getByRole('radio', { name: /优化并自动验证/ }).check(); await expect(task.getByRole('button', { name: '开始优化' })).toBeDisabled();
  await task.getByRole('radio', { name: /仅生成优化代码/ }).check();
  await task.getByLabel('允许修改的源码文件或目录').fill('kernel.c');
  await task.getByRole('button', { name: '运行前检查', exact: true }).click(); await expect(task.getByText('源码与模型输入可用')).not.toBeVisible();
  expect(checks).toEqual([expect.objectContaining({ verification_mode: 'source_only', candidate_scope: { include: ['kernel.c'], exclude: [] } })]);
  expect(fixture.modelRequests.inference).toBe(0); expect(fixture.service.list()).toHaveLength(0);
});

test('test-code preparation returns to the testing draft instead of the optimization flow', async ({ page }) => {
  const project = fixture.projects.add({ name: '测试准备返回', repository_root: fixture.repo, config_path: fixture.configPath, source_branch: 'main' });
  await mockTesting(page);
  let addedVersion = false;
  const catalogEntry = (version: string) => ({ package_id: ref.package_id, version, library_name: 'Fixture', qualification: { state: 'DRAFT' },
    functions: [{ function_id: 'kernel', api: 'kernel' }], targets: [{ target_id: 'kernel', function_id: 'kernel', evaluator: { evaluator_id: 'fixture-rules', evaluator_version: version, qualification: 'DRAFT' } }] });
  await page.route('**/v1/catalog', route => route.fulfill({ json: { packages: [catalogEntry('1'), ...(addedVersion ? [catalogEntry('2')] : [])] } }));
  await page.route('**/v1/testing-plans/preview', route => route.fulfill({ json: { plan: { ...plan, code: { setup: true, correctness: false, performance: true, issues: ['缺少正确性测试代码'] } } } }));
  await login(page); await page.goto(fixture.url + '/#/testing/new');
  let composer = page.getByRole('dialog', { name: '创建测试任务' });
  await composer.getByLabel('执行机器').selectOption('machine-fixture');
  await composer.getByLabel('测试方案', { exact: true }).selectOption(JSON.stringify(ref));
  await composer.getByRole('button', { name: '用 AI 起草或上传测试脚本' }).click();
  await expect(page.getByRole('button', { name: '返回测试配置', exact: true })).toBeVisible();
  addedVersion = true;
  await page.reload();
  await page.getByRole('button', { name: '返回测试配置', exact: true }).click();
  composer = page.getByRole('dialog', { name: '创建测试任务' });
  await expect(composer.getByLabel('执行机器')).toHaveValue('machine-fixture');
  await expect(composer.getByLabel('测试方案', { exact: true })).toHaveValue(JSON.stringify(ref));
  await expect(composer.getByLabel('测试方案', { exact: true }).locator('option')).toHaveCount(3);
  await expect(composer.getByLabel('源码项目')).toHaveValue(project.project_id);
  expect(fixture.modelRequests.inference).toBe(0); expect(fixture.service.list()).toHaveLength(0);
});

test('unavailable creation choices explain the failure and retry without reporting an empty machine registry', async ({ page }) => {
  await mockTesting(page); await login(page);
  let available = false;
  await page.route('**/v1/machines', route => route.fulfill(available ? { json: { machines: [{ machine_id: 'machine-fixture', name: '隔离 CPU', enabled: true, status: 'ONLINE' }] } }
    : { status: 503, json: { error: { code: 'TEMPORARY_UNAVAILABLE', message: '机器目录暂时不可用' } } }));
  await page.goto(fixture.url + '/#/testing/new');
  const composer = page.getByRole('dialog', { name: '创建测试任务' });
  await expect(composer.getByRole('alert')).toContainText('机器目录暂时不可用');
  await expect(composer.getByText('还没有执行机器。', { exact: false })).toHaveCount(0);
  available = true;
  await composer.getByRole('button', { name: '重新读取创建条件' }).click();
  await expect(composer.getByLabel('执行机器').locator('option')).toHaveCount(2);
  expect(fixture.modelRequests.inference).toBe(0); expect(fixture.testing.list()).toHaveLength(0);
});

test('source-only optimization runs through the real control API and opens testing for the exact frozen candidate', async ({ page }) => {
  const config = JSON.parse(fs.readFileSync(fixture.configPath, 'utf8'));
  config.validation = { testpack: '' }; config.build.executable = '';
  fs.writeFileSync(fixture.configPath, JSON.stringify(config));
  const project = fixture.projects.add({ name: '未验证候选联调', repository_root: fixture.repo, config_path: fixture.configPath, source_branch: 'main' });
  await login(page); await page.getByRole('button', { name: '创建优化任务', exact: true }).click();
  const composer = page.getByRole('dialog', { name: '创建优化任务' });
  await composer.getByLabel('优化函数').fill('kernel');
  await expect(composer.getByRole('radio', { name: /仅生成优化代码/ })).toBeChecked();
  await composer.getByLabel('允许修改的源码文件或目录').fill('kernel.c');
  await composer.getByRole('button', { name: '开始优化', exact: true }).click();
  await expect(page.getByLabel('源码优化结果')).toContainText('候选已冻结');
  await expect(page.getByLabel('最近进展')).not.toContainText('"git_status"');
  const workflow = fixture.service.list()[0];
  expect(workflow.verification_mode).toBe('source_only'); expect(workflow.experiment_id).toBeUndefined();
  await page.getByRole('button', { name: '查看源码差异', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '候选源码差异' })).toContainText('+int kernel(void) { return 2; }');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: /批准|交付/ })).toHaveCount(0);
  await page.screenshot({ path: path.join(repositoryRoot, 'build/ux-review/after-source-candidate.png'), fullPage: true });
  await page.getByRole('button', { name: '测试这个候选', exact: true }).click();
  const testing = page.getByRole('dialog', { name: '创建测试任务' });
  await expect(testing).toContainText('固定优化候选');
  await expect(testing).toContainText(workflow.candidate_commit!);
  expect(new URLSearchParams(page.url().split('?')[1]).get('commit')).toBe(workflow.candidate_commit);
  expect(new URLSearchParams(page.url().split('?')[1]).get('project')).toBe(project.project_id);
  expect(fixture.git('show', 'main:kernel.c')).toContain('return 1 + 1');
  expect(fixture.testing.list()).toHaveLength(0);
});

test('an older source session can be resumed only after its continuation scope is explicitly selected', async ({ page }) => {
  const config = JSON.parse(fs.readFileSync(fixture.configPath, 'utf8'));
  config.validation = { testpack: '' }; config.build.executable = '';
  fs.writeFileSync(fixture.configPath, JSON.stringify(config));
  const project = fixture.projects.add({ name: '历史源码会话', repository_root: fixture.repo, config_path: fixture.configPath, source_branch: 'main' });
  const client = new ApiClient(fixture.url, { token: fixture.token });
  const created = await client.submitOptimizationWorkflow({ project_id: project.project_id, function_name: 'kernel', source_branch: 'main',
    verification_mode: 'source_only', candidate_scope: { include: ['kernel.c'], exclude: [] } }) as { workflow_id: string };
  await expect.poll(() => fixture.service.get(created.workflow_id)?.status, { timeout: 30000 }).toBe('CANDIDATE_READY');
  const old = fixture.service.get(created.workflow_id)!; const task = fixture.store.getOptimizationTask(old.optimization_task_id!)!;
  delete old.source_scope_authorization; delete task.target.scope.candidate_scope;
  old.execution_contract_digest = sourceOptimizationContractDigest(loadSourceOptimizationPreflight({ verification_mode: 'source_only',
    function_name: old.function_name, entry_file: old.entry_file, config_path: old.config_path, repository_root: old.repository_root }, { historicalScope: true }));
  fixture.store.saveOptimizationTask(task); fixture.store.saveOptimizationWorkflowJson(old.workflow_id, JSON.stringify(old));
  await login(page); await page.getByRole('button', { name: '优化任务', exact: true }).click();
  await page.getByRole('row').filter({ hasText: 'kernel' }).click();
  await expect(page.getByText('历史任务未记录修改授权')).toBeVisible();
  await page.getByLabel('允许修改的源码文件或目录').fill('kernel.c');
  await page.getByRole('button', { name: '继续优化', exact: true }).click();
  await expect.poll(() => fixture.service.get(old.workflow_id)?.source_scope_authorization?.kind, { timeout: 10000 }).toBe('CONTINUATION');
  expect(fixture.service.get(old.workflow_id)!.source_scope_authorization?.previous_candidate_id).toBe(old.candidate_id);
});
