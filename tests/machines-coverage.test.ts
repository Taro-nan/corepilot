import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { ApiClient } from '../src/client/api-client.js';
import { SqliteTaskStore } from '../src/storage/sqlite-task-store.js';
import { ExecutionMachineService } from '../src/application/execution-machine-service.js';
import { MachineService } from '../src/machines/service.js';
import { OptimizationWorkflowService } from '../src/workflow/optimization-workflow-service.js';
import type { PublicWorkflowRequest } from '../src/contracts/public-workflow.js';
import { addFixtureMachine, fixtureMachineStore } from './helpers/machine-fixture.js';
import { startWebFixture } from './web-fixture.js';

/** 离线夹具：真实 Git、SQLite 与优化工作流服务；不调用模型、不连接 Runner。 */
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phyopt-machines-'));
  const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  git('init', '--initial-branch=main'); git('config', 'user.name', 'Machines fixture'); git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'kernel.c'), 'int kernel(void) { return 1 + 1; }\n');
  git('add', '.'); git('commit', '-m', 'machines baseline');
  const configPath = path.join(root, 'phyopt.json');
  fs.writeFileSync(configPath, JSON.stringify({
    model: { model_id: 'fixture-model', endpoint: 'https://model.invalid/v1', api_key: 'fixture-model-key', timeout_ms: 1000 },
    target: { ssh_alias: 'config-alias', workspace_root: '/config/workspace' },
    build: { executable: '', args: [] },
    validation: { testpack: 'missing-testpack.yaml' },
    output_dir: path.join(root, 'runs'),
  }));
  const store = new SqliteTaskStore(path.join(root, 'control.sqlite')); store.init();
  const machineStore = fixtureMachineStore(store);
  const machines = new ExecutionMachineService(store, machineStore);
  const service = new OptimizationWorkflowService({ store, publicExecution: false, publicEnablePerformance: true,
    worktreeRoot: path.join(root, 'worktrees'),
    transportFactory: () => ({ transport_type: 'mock', runRemote: () => { throw new Error('offline fixture must not SSH'); } }) });
  const sourceRequest = (machineId: string): PublicWorkflowRequest => ({
    verification_mode: 'source_only', config_path: configPath, function_name: 'kernel', entry_file: 'kernel.c',
    repository_root: repo, source_branch: 'main', candidate_scope: { include: ['kernel.c'], exclude: [] }, machine_id: machineId,
  });
  return { root, repo, configPath, store, machineStore, machines, service, sourceRequest,
    close: () => { store.close(); remove(root); } };
}

function remove(root: string) {
  assert.ok(root.startsWith(os.tmpdir()));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

test('creating a run freezes the selected execution machine snapshot against later registry edits', async () => {
  const f = fixture();
  try {
    const machine = addFixtureMachine(f.store, { name: '冻结机器', host: 'freeze.invalid', port: 22, username: 'frozen',
      workspace_root: '/frozen/ws', probe: { status: 'ONLINE', architecture: 'aarch64', cpu_model: 'Fixture CPU', cpu_cores: 64 } });
    const { workflowId } = f.service.submitPublic(f.sourceRequest(machine.machine_id));
    const created = f.service.get(workflowId)!;
    // 运行记录保存机器标识：机器 ID、名称与配置版本。
    assert.deepEqual(created.execution_machine, { machine_id: machine.machine_id, name: '冻结机器', revision: 1 });
    // 关键执行属性随运行冻结在任务声明上下文里。
    const frozenTarget = { kind: 'registered', configuration: { host: 'freeze.invalid', username: 'frozen', port: 22, workspace_root: '/frozen/ws' } };
    const before = f.store.getOptimizationTask(created.optimization_task_id!)!.declared_context as
      { requested_machine_id: string; target: { kind: string; configuration: unknown } };
    assert.equal(before.requested_machine_id, machine.machine_id);
    assert.equal(before.target.kind, frozenTarget.kind);
    assert.deepEqual(before.target.configuration, frozenTarget.configuration);
    const beforeJson = f.store.getOptimizationWorkflowJson(workflowId)!;

    // 之后修改机器登记（改名、换主机、换工作目录）：已创建运行保持原快照。
    f.machineStore.update(machine.machine_id, { name: '改名后的机器', kind: 'SSH', host: 'renamed.invalid', port: 2222,
      username: 'renamed', identity_file: null, workspace_root: '/renamed/ws' });
    const after = f.service.get(workflowId)!;
    assert.deepEqual(after.execution_machine, { machine_id: machine.machine_id, name: '冻结机器', revision: 1 });
    assert.equal(f.store.getOptimizationWorkflowJson(workflowId), beforeJson);
    const task = f.store.getOptimizationTask(created.optimization_task_id!)!;
    assert.deepEqual((task.declared_context as { target: { configuration: unknown } }).target.configuration, frozenTarget.configuration);
    // 机器登记本身已经变了：快照冻结不等于忽略维护者的修改。
    const current = f.machines.details(machine.machine_id);
    assert.equal(current.name, '改名后的机器');
    assert.deepEqual(current.target, { host: 'renamed.invalid', username: 'renamed', port: 2222, workspace_root: '/renamed/ws' });
    // 对外报告只引用冻结快照里的机器身份。
    const report = f.service.report(workflowId)!;
    assert.match(report.markdown, /冻结机器/);
    assert.doesNotMatch(report.markdown, /改名后的机器/);
    assert.equal(report.report.workflow.execution_machine?.name, '冻结机器');
  } finally { await f.service.stop(); f.close(); }
});

test('no report or interface payload exposes a registered runner token', async () => {
  const f = await startWebFixture();
  const inlineToken = 'fixture-inline-runner-token-4f82a1';
  try {
    const machine = addFixtureMachine(f.store, { name: '令牌机器', host: 'token.invalid', workspace_root: '/token/ws',
      runner: { endpoint: 'http://127.0.0.1:1', token: inlineToken } });
    const config = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
    config.runner = { mode: 'rpc', machine_id: machine.machine_id };
    fs.writeFileSync(f.configPath, JSON.stringify(config));
    const project = f.projects.add({ name: 'Token payload', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    const api = new ApiClient(f.url, { token: f.token });
    const submitted = await api.submitOptimizationWorkflow({ verification_mode: 'source_only', config_path: f.configPath,
      function_name: 'kernel', entry_file: 'kernel.c', repository_root: f.repo, source_branch: 'main',
      candidate_scope: { include: ['kernel.c'], exclude: [] }, machine_id: machine.machine_id }) as { workflow_id: string };
    const record = f.service.get(submitted.workflow_id)!;

    // 前置条件：inline:<token> 引用在存储读取路径上确实还原成真实 token，否则下面的剥离断言没有意义。
    const stored = f.store.getExecutionMachine(machine.machine_id)!;
    assert.equal(stored.runner.mode, 'rpc');
    assert.equal(stored.runner.mode === 'rpc' ? stored.runner.token : null, inlineToken);
    assert.equal(f.projects.machines.resolve(machine.machine_id).runner.token, inlineToken);

    const machineStore = fixtureMachineStore(f.store);
    const reportResponse = await api.getOptimizationReport(submitted.workflow_id);
    const configResponse = await api.projectAction(project.project_id, 'config', undefined, 'GET');
    const payloads: Array<[string, unknown]> = [
      ['报告接口响应', reportResponse],
      ['项目配置接口响应', configResponse],
      ['机器详情', f.projects.machines.details(machine.machine_id)],
      ['机器摘要', f.projects.machines.get(machine.machine_id)],
      ['可执行机器清单', f.projects.machines.registered()],
      ['机器登记行', machineStore.list()],
      ['机器管理接口载荷', new MachineService(machineStore).list()],
      ['运行记录', record],
      ['运行记录 JSON', f.store.getOptimizationWorkflowJson(submitted.workflow_id)],
      ['领域任务声明上下文', f.store.getOptimizationTask(record.optimization_task_id!)],
    ];
    for (const [label, payload] of payloads) {
      assert.ok(!JSON.stringify(payload).includes(inlineToken), `${label}不得出现 runner token 明文`);
    }
    // 配置响应确实是这台机器绑定的配置（不是空载荷）。
    assert.ok(JSON.stringify(configResponse).includes(machine.machine_id));
    // 维护者表单拿到的连接必须是脱敏值，而不是空值：证明这里是剥离而不是丢弃字段。
    const details = f.projects.machines.details(machine.machine_id);
    assert.equal(details.runner.token, '[redacted]');
    assert.equal(details.runner.endpoint, 'http://127.0.0.1:1');
    // 报告仍然描述同一台机器（避免用『没有机器』的方式来躲开 token）。
    const report = reportResponse as { markdown: string; report: { workflow: { execution_machine?: { machine_id: string } } } };
    assert.match(report.markdown, /令牌机器/);
    assert.equal(report.report.workflow.execution_machine?.machine_id, machine.machine_id);
  } finally { await f.close(); }
});
