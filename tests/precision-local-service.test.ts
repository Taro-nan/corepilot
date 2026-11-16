import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PrecisionLocalService } from '../src/application/precision-local-service.js';
import { SqliteRunnerStore } from '../src/runner/sqlite-runner-store.js';
import { OPTIMIZATION_DOMAIN_SCHEMA_VERSION } from '../src/contracts/optimization-domain.js';

test('unconfirmed or invalid local precision requests do not create a measurement', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-precision-test-'));
  const service = new PrecisionLocalService(root);
  const control = { database_id: '12345678-1234-4567-8123-123456789abc', data_root_id: '12345678-1234-4567-8123-123456789abd' };
  try {
    await assert.rejects(service.result('bad-id', control), /任务 ID 无效/);
    const runId = '12345678-1234-4567-8123-123456789abc';
    await assert.rejects(service.result(runId, control), /不存在|尚未确认/);
    if (process.platform === 'win32' && process.arch === 'x64') {
      const driver = path.join(root, 'not-the-reviewed-driver.exe');
      fs.writeFileSync(driver, 'not a real driver');
      await assert.rejects(service.start({ run_id: runId, driver_path: driver, dll_directory: root }, control), /驱动身份不匹配/);
      assert.equal(fs.existsSync(path.join(root, 'precision-local', runId)), false);
      await assert.rejects(service.result(runId, control), /不存在|尚未确认/);
    }
  } finally {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('precision results remain bound to their original Control identity and legacy facts remain unknown', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-precision-control-'));
  const control = { database_id: '12345678-1234-4567-8123-123456789abc', data_root_id: '12345678-1234-4567-8123-123456789abd' };
  const other = { ...control, database_id: '12345678-1234-4567-8123-123456789abe' };
  const store = new SqliteRunnerStore(path.join(root, 'precision-runner.sqlite')); store.init();
  const now = new Date().toISOString();
  const record = (runId: string, identity: unknown) => ({ experiment: {
    schema_version: OPTIMIZATION_DOMAIN_SCHEMA_VERSION, experiment_id: `precision:${runId}`, task_id: 'test-task', candidate_id: 'test-candidate',
    type: 'DEVELOPMENT_FEEDBACK' as const, status: 'FAILED' as const, validity: 'UNKNOWN' as const, failure_category: null,
    evaluator: { id: 'test' }, baseline: { id: 'test' }, declared_context: { precision_kind: 'convert-8s64f-intel-v1', ...(identity ? { control_identity: identity } : {}) },
    observed_context: null, evaluation: null, started_at: null, ended_at: now, created_at: now, updated_at: now },
    steps: [], current_step: null, cancel_requested: false, failure: null });
  const runId = '12345678-1234-4567-8123-123456789abc', oldId = '12345678-1234-4567-8123-123456789abd';
  store.createExecution(record(runId, control)); store.createExecution(record(oldId, null)); store.close();
  const service = new PrecisionLocalService(root);
  try {
    assert.equal((await service.result(runId, control)).status, 'FAILED');
    await assert.rejects(service.result(runId, other), /身份不一致/);
    await assert.rejects(service.result(oldId, control), /缺少控制端身份/);
  } finally { await service.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
