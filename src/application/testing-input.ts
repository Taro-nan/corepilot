import { createHash } from 'node:crypto';
import type { CreateTestingTask, TestingSubject } from '../contracts/testing.js';
import { ApiError } from '../core/api-error.js';

function invalid(message: string): never { throw new ApiError(400, 'INVALID_TESTING_INPUT', message); }
function relative(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || /^(?:\/|\\|[A-Za-z]:)/.test(value) || value.includes('\0') || value.split(/[\\/]/).includes('..')) invalid(`${label}应为源码内相对路径。`);
  return value.replaceAll('\\', '/');
}
function subject(value: unknown): TestingSubject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('请选择需要测试的源码或库文件。');
  const input = value as Record<string, unknown>;
  if (input.kind === 'binary') {
    if (typeof input.asset_id !== 'string' || !/^[a-f0-9-]{36}$/.test(input.asset_id)) invalid('请选择已上传并固定的库文件。');
    return { kind: 'binary', asset_id: input.asset_id };
  }
  if (input.kind !== 'source' || typeof input.project_id !== 'string' || !input.project_id || typeof input.branch !== 'string' || !input.branch.trim() || input.branch.includes('\0')) invalid('请选择源码项目及分支。');
  if (input.commit !== undefined && (typeof input.commit !== 'string' || !/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/.test(input.commit))) invalid('指定源码版本需要完整的 Git commit。');
  if (input.reuse_build_task_id !== undefined && (typeof input.reuse_build_task_id !== 'string' || !/^testing:[a-f0-9-]{36}$/.test(input.reuse_build_task_id))) invalid('构建预检任务标识无效。');
  let build: Extract<TestingSubject, { kind: 'source' }>['build'];
  if (input.build !== undefined) {
    if (!input.build || typeof input.build !== 'object' || Array.isArray(input.build)) invalid('构建配置无效。');
    const source = input.build as Record<string, unknown>;
    if (typeof source.command !== 'string' || !source.command.trim() || source.command.length > 32000) invalid('请填写构建命令，最多 32000 字符。');
    if (source.timeout_ms !== undefined && (typeof source.timeout_ms !== 'number' || !Number.isInteger(source.timeout_ms) || source.timeout_ms <= 0 || source.timeout_ms > 2147483647)) invalid('构建超时必须是有效的正整数毫秒数。');
    build = { command: source.command, ...(source.cwd === undefined ? {} : { cwd: relative(source.cwd, '构建目录') }),
      ...(source.timeout_ms === undefined ? {} : { timeout_ms: source.timeout_ms as number }) };
  }
  return { kind: 'source', project_id: input.project_id, branch: input.branch.trim(),
    ...(input.commit === undefined ? {} : { commit: (input.commit as string).toLowerCase() }),
    ...(build ? { build } : {}), ...(input.artifact === undefined ? {} : { artifact: relative(input.artifact, '产物路径') }),
    ...(input.reuse_build_task_id === undefined ? {} : { reuse_build_task_id: input.reuse_build_task_id as string }) };
}
export function parseTestingInput(value: unknown): CreateTestingTask {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('请填写测试任务。');
  const input = value as Record<string, unknown>;
  if (typeof input.machine_id !== 'string' || !input.machine_id) invalid('请选择执行机器。');
  if (!['correctness', 'performance', 'both', 'build'].includes(String(input.mode))) invalid('请选择正确性、性能或两者都测。');
  if (input.name !== undefined && (typeof input.name !== 'string' || input.name.length > 160)) invalid('测试名称最多 160 字。');
  if (input.analysis_project_id !== undefined && input.analysis_project_id !== null && (typeof input.analysis_project_id !== 'string' || !/^[a-f0-9-]{36}$/.test(input.analysis_project_id))) invalid('模型配置所属项目无效。');
  const plan = input.plan as Record<string, unknown> | null;
  if (!plan || ['package_id', 'package_version', 'target_id'].some(key => typeof plan[key] !== 'string' || !plan[key])) invalid('请选择已有测试方案。');
  if (input.mode !== 'correctness' && input.mode !== 'build' && input.baseline === undefined) invalid('两库性能对比需要同时选择被测库和比较库。');
  if (input.case_ids !== undefined && (input.mode !== 'correctness' || !Array.isArray(input.case_ids) || !input.case_ids.length || input.case_ids.length > 200 ||
      input.case_ids.some(item => typeof item !== 'string' || !item.trim() || item.length > 200 || /[\0\r\n]/.test(item)) || new Set(input.case_ids).size !== input.case_ids.length)) invalid('失败用例复测范围无效。');
  if (input.correctness_timeout_ms !== undefined && (!['correctness', 'both'].includes(String(input.mode)) ||
      !Number.isSafeInteger(input.correctness_timeout_ms) || Number(input.correctness_timeout_ms) <= 0 || Number(input.correctness_timeout_ms) > 2147483647)) invalid('正确性测试超时必须是有效的正整数毫秒数。');
  if (input.mode === 'build' && ((input.candidate as Record<string, unknown>)?.kind !== 'source' || input.baseline !== undefined || !(input.candidate as Record<string, unknown>)?.build || !(input.candidate as Record<string, unknown>)?.artifact)) invalid('构建预检需要源码、明确的构建方案和产物路径，不能指定比较库。');
  if ((input.baseline as Record<string, unknown> | undefined)?.reuse_build_task_id !== undefined ||
      (input.mode === 'build' && (input.candidate as Record<string, unknown>)?.reuse_build_task_id !== undefined)) invalid('构建预检产物只能用于待测源码的后续测试。');
  for (const key of ['expected_evaluator_digest', 'expected_package_digest']) {
    if (input[key] !== undefined && (typeof input[key] !== 'string' || !/^[a-f0-9]{64}$/.test(input[key] as string))) invalid('测试方案版本无效，请重新读取。');
  }
  let apiSelection: CreateTestingTask['api_selection'];
  if (input.api_selection !== undefined) {
    const selection = input.api_selection as Record<string, unknown> | null;
    if (!selection || !input.baseline || typeof selection.candidate !== 'string' || !selection.candidate.trim() || selection.candidate.length > 500 ||
        typeof selection.baseline !== 'string' || !selection.baseline.trim() || selection.baseline.length > 500 ||
        /[\0\r\n]/.test(selection.candidate + selection.baseline)) invalid('请选择两端有效的接口符号。');
    apiSelection = { candidate: selection.candidate.trim(), baseline: selection.baseline.trim() };
  }
  return { ...(typeof input.name === 'string' && input.name.trim() ? { name: input.name.trim() } : {}),
    ...(input.analysis_project_id === undefined ? {} : { analysis_project_id: input.analysis_project_id === null ? null : input.analysis_project_id as string }), machine_id: input.machine_id,
    mode: input.mode as CreateTestingTask['mode'], ...(input.case_ids === undefined ? {} : { case_ids: input.case_ids as string[] }),
    ...(input.correctness_timeout_ms === undefined ? {} : { correctness_timeout_ms: input.correctness_timeout_ms as number }),
    plan: { package_id: plan.package_id as string, package_version: plan.package_version as string, target_id: plan.target_id as string },
    candidate: subject(input.candidate), ...(input.baseline === undefined ? {} : { baseline: subject(input.baseline) }), ...(apiSelection ? { api_selection: apiSelection } : {}),
    ...(input.expected_evaluator_digest === undefined ? {} : { expected_evaluator_digest: input.expected_evaluator_digest as string }),
    ...(input.expected_package_digest === undefined ? {} : { expected_package_digest: input.expected_package_digest as string }) };
}
export function testingRequestDigest(input: CreateTestingTask): string { return createHash('sha256').update(JSON.stringify(input)).digest('hex'); }
