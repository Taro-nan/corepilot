import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';
import { Type } from 'typebox';
import type { AgentTool } from '../agent/pi-agent-runtime.js';
import type { PrecisionRepair } from '../contracts/precision-agent.js';
import type { TestingTaskRecord } from '../contracts/testing.js';
import { evaluatorContentSha256 } from '../evaluator/formal-evaluator.js';
import type { TestingStore } from '../storage/testing-store.js';
import { numberedTestExcerpt } from './precision-repair-evidence.js';

function sameRepairInputs(prior: TestingTaskRecord, current: TestingTaskRecord, repair: PrecisionRepair): boolean {
  if (prior.input.mode !== 'correctness' || current.input.mode !== 'correctness' ||
      prior.input.analysis_project_id !== repair.project_id || current.input.analysis_project_id !== repair.project_id ||
      !isDeepStrictEqual(prior.request_control_identity, repair.control_identity) || !isDeepStrictEqual(current.request_control_identity, repair.control_identity) ||
      !['SUCCEEDED', 'FAILED'].includes(prior.execution.status) || prior.input.machine_id !== current.input.machine_id ||
      !prior.plan.ref?.target_id || !isDeepStrictEqual(prior.plan.ref, current.plan.ref) ||
      !isDeepStrictEqual(prior.input.plan, prior.plan.ref) || !isDeepStrictEqual(current.input.plan, current.plan.ref) ||
      !prior.plan.function_name || prior.plan.function_name !== current.plan.function_name ||
      prior.plan.evaluator.id !== current.plan.evaluator.id || prior.plan.evaluator.version !== current.plan.evaluator.version ||
      !/^[a-f0-9]{64}$/.test(prior.plan.evaluator.digest) ||
      (prior.input.expected_evaluator_digest !== undefined && prior.input.expected_evaluator_digest !== prior.plan.evaluator.digest)) return false;
  return (['candidate', 'baseline'] as const).every(role => {
    const old = prior.subjects[role], now = current.subjects[role], input = prior.input[role];
    const apiField = role === 'candidate' ? 'candidate_api' : 'baseline_api';
    const api = current.input.api_selection?.[role] ?? current.plan.test_plan[apiField];
    if (!api || (prior.input.api_selection?.[role] ?? prior.plan.test_plan[apiField]) !== api ||
        !old || !now || !input || old.kind !== now.kind || old.kind !== input.kind ||
        !isDeepStrictEqual(input, current.input[role]) || !old.version || old.version !== now.version ||
        !old.artifact_sha256 || !/^[a-f0-9]{64}$/.test(old.artifact_sha256) || old.artifact_sha256 !== now.artifact_sha256) return false;
    if (input.kind === 'source') return role === 'candidate' && !repair.selection.candidate_asset_id &&
      input.project_id === repair.project_id && !!old.source?.commit && old.source.commit === now.source?.commit;
    return input.asset_id === old.asset_id && old.asset_id === now.asset_id && repair.selection.asset_ids.includes(input.asset_id) &&
      (role === 'candidate' ? repair.selection.candidate_asset_id === input.asset_id : repair.selection.baseline_asset_ids.includes(input.asset_id));
  });
}

/** Only bytes covered by the historical task's evaluator digest can be returned to the model. */
function frozenTestFiles(root: string, expected: string) {
  const assets = new Map<string, Buffer>();
  let index: Buffer | undefined;
  const observed = evaluatorContentSha256(root, { maxBytes: 8 * 1024 * 1024, asset(relative, bytes) {
    if (relative === 'supporting-files.json') index = bytes;
    else if (relative === 'scripts/run-correctness.sh' || relative.startsWith('support/')) assets.set(relative, bytes);
  } });
  if (observed !== expected) throw new Error('Historical evaluator snapshot does not match its task.');
  const declared: unknown = index ? JSON.parse(index.toString('utf8')) : [];
  if (!Array.isArray(declared)) throw new Error('Invalid historical test file index.');
  const files = new Map<string, Buffer>();
  for (const name of ['scripts/run-correctness.sh', ...declared]) {
    const bytes = assets.get(name);
    if (bytes && name !== 'support/corepilot_test.py' && bytes.length <= 500_000 && !bytes.includes(0) && isUtf8(bytes) && bytes.toString('utf8').length <= 200_000) files.set(name, bytes);
  }
  return files;
}

export function createRepairHistoryReader(store: TestingStore, current: TestingTaskRecord, getRepair: () => PrecisionRepair,
  clean: (text: string) => string): AgentTool {
  return {
    name: 'read_repair_history_test', label: '读取本次修复的历史测试',
    description: 'Read prior frozen tests from this repair. Supply symbol to find a Python def/class in the latest matching task in one call; optionally provide path or task_id to disambiguate. A path without task_id also selects the latest matching task. Without path or symbol, list tasks or the selected task’s files (page with task_offset or file_offset). start_line selects an absolute line and next_line continues. Earlier code is evidence to compare, not an approved replacement.',
    parameters: Type.Object({ task_offset: Type.Optional(Type.Integer({ minimum: 0 })), task_id: Type.Optional(Type.String()),
      file_offset: Type.Optional(Type.Integer({ minimum: 0 })),
      path: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })), symbol: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      start_line: Type.Optional(Type.Integer({ minimum: 1 })), line_count: Type.Optional(Type.Integer({ minimum: 1, maximum: 600 })) }),
    execute: async (_id, value) => {
      const q = value as { task_id?: string; task_offset?: number; file_offset?: number; path?: string; symbol?: string; start_line?: number; line_count?: number };
      const repair = getRepair();
      if (repair.task_ids.at(-1) !== current.task_id) throw new Error('The repair has advanced to another task.');
      const priorIds = repair.task_ids.slice(0, -1).reverse();
      const load = (id: string) => {
        const dir = store.taskRoot(id);
        const expected = path.join(fs.realpathSync(store.root), 'tasks', path.basename(dir));
        if (path.relative(expected, fs.realpathSync(dir)) || !fs.lstatSync(path.join(dir, 'task.json')).isFile()) throw new Error('Invalid historical task directory.');
        const prior = store.task(id);
        return sameRepairInputs(prior, current, repair) ? prior : undefined;
      };
      const result = (data: object) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: {} });
      if (q.task_id === undefined && q.path === undefined && q.symbol === undefined) {
        const offset = q.task_offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid task offset.');
        const page = priorIds.slice(offset, offset + 20);
        return result({ tasks: page.flatMap(id => {
          try {
            const prior = load(id);
            return prior ? [{ task_id: id, status: prior.execution.status, evaluator_digest: prior.plan.evaluator.digest }] : [];
          } catch { return []; }
        }), next_task_offset: offset + page.length < priorIds.length ? offset + page.length : null });
      }
      let taskId = q.task_id;
      if (taskId === undefined) {
        const offset = q.task_offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid task offset.');
        taskId = priorIds.slice(offset, offset + 20).find(id => {
          try { return !!load(id); } catch { return false; }
        });
        if (!taskId) throw new Error('No matching historical task on this page; list tasks and continue with task_offset.');
      }
      if (taskId === current.task_id || !priorIds.includes(taskId)) throw new Error('Task is outside this repair history.');
      const prior = load(taskId);
      if (!prior) throw new Error('Historical task interface, library or ownership could not be verified.');
      const root = path.join(store.taskRoot(taskId), 'evaluator');
      if (!fs.lstatSync(root).isDirectory()) throw new Error('Historical evaluator snapshot is unavailable.');
      const files = frozenTestFiles(root, prior.plan.evaluator.digest);
      const identity = { task_id: prior.task_id, evaluator_digest: prior.plan.evaluator.digest };
      if (q.path === undefined && q.symbol === undefined) {
        const offset = q.file_offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid file offset.');
        const entries = [...files].slice(offset, offset + 40);
        return result({ ...identity, files: entries.map(([path, file]) => ({
          path, bytes: file.length, sha256: createHash('sha256').update(file).digest('hex'),
        })), next_file_offset: offset + entries.length < files.size ? offset + entries.length : null });
      }
      const definitions = (lines: string[], symbol: string) => lines.flatMap((line, i) =>
        /^\s*(?:async\s+)?(?:def|class)\s+([^\s(:\[]+)/.exec(line)?.[1] === symbol ? [i + 1] : []);
      let selectedPath = q.path;
      if (selectedPath === undefined && q.symbol !== undefined) {
        const matches = [...files].flatMap(([name, bytes]) => definitions(clean(bytes.toString('utf8')).split('\n'), q.symbol!)
          .map(line => ({ path: name, line })));
        if (matches.length !== 1) throw new Error(matches.length
          ? `Ambiguous symbol; specify path and start_line from ${matches.slice(0, 20).map(item => `${item.path}:${item.line}`).join(', ')}.`
          : 'Symbol not found in the verified test files for this task.');
        selectedPath = matches[0].path;
      }
      const file = selectedPath === undefined ? undefined : files.get(selectedPath);
      if (!file) throw new Error('Path is outside the verified test files for this task.');
      const lines = clean(file.toString('utf8')).split('\n');
      let first = q.start_line ?? 1;
      if (q.symbol !== undefined) {
        if (q.start_line !== undefined) throw new Error('Choose either symbol or start_line.');
        const matches = definitions(lines, q.symbol);
        if (matches.length !== 1) throw new Error(matches.length ? `Ambiguous symbol; select start_line from ${matches.slice(0, 20).join(', ')}.` : 'Symbol not found in this file.');
        first = matches[0];
      }
      return result({ ...identity, path: selectedPath, bytes: file.length, sha256: createHash('sha256').update(file).digest('hex'),
        ...numberedTestExcerpt(lines, first, q.line_count ?? 80) });
    },
  };
}
