import { modelReasoningEffort } from '../model/model-reasoning.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Type } from 'typebox';
import type { ProjectRecord } from '../contracts/project.js';
import type { TestingSummary } from '../contracts/testing.js';
import type { PrecisionInventory, PrecisionMapping, PrecisionWork, PrecisionWorkGroup, PrecisionWorkPlanDetails, PrecisionWorkPlanningUsage } from '../contracts/precision-agent.js';
import type { OptimizationConfig } from '../config/optimization-config.js';
import { resolveOptimizationApiKey, resolveOptimizationProxy } from '../config/optimization-config.js';
import { runPiAgentRuntime, type AgentTool } from '../agent/pi-agent-runtime.js';
import { COREPILOT_PI_PROVIDER_ID, createPiModels, createPiToolSubmissionStream } from '../model/pi-provider.js';
import { budgetedFetch } from '../model/model-budget.js';
import { createModelTransport, withModelAbortSignal, withModelInactivityTimeout } from '../model/model-transport.js';
import { modelErrorMessage } from '../model/model-error-message.js';
import { observeGenerationModel } from '../model/generation-observer.js';
import { reportedModelTokens } from '../contracts/model-usage.js';
import { createModelUsageRecorder } from '../model/model-usage-store.js';
import type { TestingService } from './testing-service.js';
import { ulpEvidence, validateUlpClaims } from './precision-ulp-claims.js';
import { createPrecisionRecordReader, precisionEvidenceIndex } from './precision-result-evidence.js';
import { readGitSourceLines } from '../workspace/git-source-lines.js';

function sourceDeclaration(lines: string[], header: string, symbol: string) {
  const name = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const text = lines.join('\n'), code = maskSourceComments(text), declaration = new RegExp(`\\b${name}\\s*\\(`, 'g');
  for (let match: RegExpExecArray | null; (match = declaration.exec(code));) {
    const open = code.indexOf('(', match.index + symbol.length);
    let depth = 1, end = open + 1;
    for (; end < code.length && depth; end++) {
      if (code[end] === '(') depth++;
      else if (code[end] === ')') depth--;
    }
    if (depth) continue;
    const suffix = /^\s*(?:(?:const|noexcept)\s*)?;/.exec(code.slice(end));
    if (!suffix) continue;
    const statement = Math.max(code.lastIndexOf('\n', match.index - 1), code.lastIndexOf(';', match.index - 1),
      code.lastIndexOf('{', match.index - 1), code.lastIndexOf('}', match.index - 1)) + 1;
    const prefix = code.slice(statement, match.index).trim();
    if (/^(?:#|return\b)/.test(prefix) || /(?:=|\.|->)\s*$/.test(prefix)) continue;
    const line = text.slice(0, match.index).split('\n').length;
    const start = Math.max(0, line - 2);
    const excerpt = lines.slice(start, line + 7).join('\n').slice(0, 1400);
    const firstToken = code.slice(statement, match.index).search(/\S/);
    const prototype = text.slice(firstToken < 0 ? match.index : statement + firstToken, end + suffix[0].length).trim().slice(0, 600);
    return { path: header, first_line: start + 1, last_line: start + excerpt.split('\n').length, excerpt, prototype, line };
  }
}

function maskSourceComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
    value => value.replace(/[^\r\n]/g, ' '));
}

function requestSignal(owner: AbortSignal | undefined, timeoutMs: number): AbortSignal | undefined {
  if (timeoutMs <= 0) return owner;
  const timeout = AbortSignal.timeout(timeoutMs);
  return owner ? AbortSignal.any([owner, timeout]) : timeout;
}

type ReportCase = NonNullable<NonNullable<TestingSummary['cross_library_correctness']>['cases']>[number];

/** Keep the overview small; the complete per-case evidence remains in the record reader. */
function reportCaseOverview(item: ReportCase) {
  const preview = (value: string | undefined) => value && value.length > 500 ? value.slice(0, 500) + '…' : value;
  const evidence = item.evidence;
  const buffers = evidence?.extent?.buffers ?? [];
  const returned = evidence?.return_comparison;
  const special = (value: NonNullable<ReportCase['evidence']>['special_values']['candidate'] | undefined) => value && ({
    nan: value.nan, positive_infinity: value.positive_infinity, negative_infinity: value.negative_infinity,
    positive_zero: value.positive_zero, negative_zero: value.negative_zero });
  return { case_id: item.case_id, status: item.status, reason: preview(item.reason), identical_input: item.identical_input,
    bitwise_equal: item.bitwise_equal, max_abs_error: item.max_abs_error, max_rel_error: item.max_rel_error,
    mismatched_elements: item.mismatched_elements, decimal_places: item.decimal_places,
    ...(evidence ? { evidence: { extent: { total_buffers: buffers.length, buffers_truncated: buffers.length > 4,
      buffers: buffers.slice(0, 4).map(buffer => ({ name: preview(buffer.name), dtype: preview(buffer.dtype), size_bytes: buffer.size_bytes,
        compared_elements: buffer.compared_elements, ...(buffer.region ? { region: { offset_bytes: buffer.region.offset_bytes, row_bytes: buffer.region.row_bytes,
          row_stride_bytes: buffer.region.row_stride_bytes, rows: buffer.region.rows } } : {}) })) },
      finite_float_pairs: evidence.finite_float_pairs, nonfinite_float_pairs: evidence.nonfinite_float_pairs,
      special_values: evidence.special_values ? { candidate: special(evidence.special_values.candidate), baseline: special(evidence.special_values.baseline) } : undefined,
      return_comparison: returned ? { kind: returned.kind, status: returned.status, reason: preview(returned.reason),
        candidate: preview(returned.candidate), baseline: preview(returned.baseline),
        candidate_meaning: preview(returned.candidate_meaning), baseline_meaning: preview(returned.baseline_meaning) } : null } } : {}),
    ulp: item.ulp?.status === 'AVAILABLE' ? { status: item.ulp.status, max_distance: item.ulp.max_distance, compared_elements: item.ulp.compared_elements }
      : item.ulp?.status === 'UNAVAILABLE' ? { status: item.ulp.status, reason: preview(item.ulp.reason) } : undefined };
}

function reportComparisonOverview(comparison: TestingSummary['cross_library_correctness']) {
  if (!comparison) return undefined;
  const cases = comparison.cases ?? [];
  const picked = [...cases.filter(item => item.status !== 'MATCH'),
    ...cases.filter(item => item.status === 'MATCH' && item.evidence?.return_comparison),
    ...cases.filter(item => item.status === 'MATCH' && !item.evidence?.return_comparison)].slice(0, 3);
  const returnCounts = new Map<string, { kind: string; status: string; cases: number }>();
  for (const item of cases) {
    const returned = item.evidence?.return_comparison;
    if (!returned) continue;
    const kind = ['status', 'value', 'unknown'].includes(returned.kind) ? returned.kind : 'unknown';
    const status = ['MATCH', 'DIFFERENT', 'UNVERIFIED'].includes(returned.status) ? returned.status : 'UNKNOWN';
    const key = JSON.stringify([kind, status]);
    const count = returnCounts.get(key) ?? { kind, status, cases: 0 };
    count.cases++; returnCounts.set(key, count);
  }
  const withEvidence = cases.filter(item => item.evidence);
  const withExtent = withEvidence.filter(item => Array.isArray(item.evidence?.extent?.buffers));
  const preview = (value: string | undefined) => value && value.length > 500 ? value.slice(0, 500) + '…' : value;
  return { status: comparison.status, reason: preview(comparison.reason), case_count: cases.length,
    ...(withEvidence.length ? { evidence_summary: { cases_with_evidence: withEvidence.length,
      cases_without_evidence: cases.length - withEvidence.length, cases_with_recorded_region: withExtent.filter(item => item.evidence!.extent.buffers.some(buffer => !!buffer.region)).length,
      cases_with_extent_but_no_region: withExtent.filter(item => !item.evidence!.extent.buffers.some(buffer => !!buffer.region)).length,
      cases_without_extent: cases.length - withExtent.length, return_comparisons: [...returnCounts.values()],
      cases_without_return_comparison: cases.filter(item => !item.evidence?.return_comparison).length } } : {}),
    cases_truncated: picked.length < cases.length,
    ...(picked.length < cases.length ? { case_selection: 'Partial preview prioritizes non-matching cases and return comparisons; use the case evidence index for all cases.' } : {}),
    cases: picked.map(reportCaseOverview) };
}

/** The project model groups selected interfaces using their already recorded evidence. */
export async function planPrecisionWork(input: {
  dataDir: string;
  project: ProjectRecord;
  config: OptimizationConfig;
  inventory: PrecisionInventory;
  mappings: PrecisionMapping[];
  work: PrecisionWork;
  signal?: AbortSignal;
  progress: (message: string, usage?: PrecisionWorkPlanningUsage) => void;
}): Promise<{ details: PrecisionWorkPlanDetails; groups: PrecisionWorkGroup[] }> {
  const { work, project, config, inventory } = input;
  input.signal?.throwIfAborted();
  const selectedIds = new Set(work.items.map(item => item.mapping_id));
  const selected = new Map(input.mappings.filter(item => selectedIds.has(item.mapping_id)).map(item => [item.mapping_id, item]));
  if (selected.size !== work.items.length) throw new Error('所选接口不属于固定清单。');
  const entries = new Map(inventory.entries.map(entry => [entry.entry_id, entry]));
  const sourceHeaders = new Map<string, ReturnType<typeof sourceDeclaration>>();
  const headerLines = new Map<string, string[]>();
  const pinnedSourceDeclaration = (mapping: PrecisionMapping) => {
    if (!sourceHeaders.has(mapping.mapping_id)) {
      const source = work.candidate_asset_id ? undefined : mapping.members.find(member => !member.asset_id);
      const header = source && entries.get(source.entry_id)?.header;
      if (source && header && work.source_commit) {
        let lines = headerLines.get(header);
        if (!lines) {
          try {
            const text = execFileSync('git', ['-C', project.repository_root, 'show', `${work.source_commit}:${header}`],
              { encoding: 'utf8', windowsHide: true, maxBuffer: 2 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
            lines = text.split(/\r?\n/);
          } catch { lines = []; }
          headerLines.set(header, lines);
        }
        sourceHeaders.set(mapping.mapping_id, sourceDeclaration(lines, header, source.function_name));
      } else sourceHeaders.set(mapping.mapping_id, undefined);
    }
    return sourceHeaders.get(mapping.mapping_id);
  };
  const inspected = new Set<string>();
  const inspectedImplementations = new Map<string, Array<{ path: string; content: string }>>();
  const implementationPaths = (mapping: PrecisionMapping) => {
    if (work.candidate_asset_id || !work.source_commit) return [];
    const member = mapping.members.find(item => !item.asset_id);
    const entry = member && entries.get(member.entry_id);
    return [...new Set((entry?.evidence ?? []).filter(item => item.source === 'REPOSITORY_INSPECTION')
      .flatMap(item => (item.detail ?? '').split(', ')).filter(file => file && !file.startsWith('/') && !file.includes('\\') &&
        !file.includes(':') && !file.includes('\0') && !file.split('/').some(part => !part || part === '..') && /\.(?:c|cc|cpp|cxx|h|hpp|hh|hxx|f|f90|s)$/i.test(file)))];
  };
  const observations = (mapping: PrecisionMapping) => {
    const roles = [work.candidate_asset_id, ...work.baseline_asset_ids];
    return roles.map((assetId, index) => {
      const matches = mapping.members.filter(member => member.asset_id === assetId);
      const recorded = matches.flatMap(member => entries.get(member.entry_id) ?? []);
      const recordedDeclaration = recorded.find(entry => entry.signature)?.signature;
      // Repository inventory can include uncommitted working-tree declarations.
      // Planning must use the frozen commit for a source candidate.
      const declaration = assetId ? recordedDeclaration : pinnedSourceDeclaration(mapping)?.prototype;
      const files = [...new Set(recorded.flatMap(entry => [entry.header, entry.binary_path, ...entry.evidence.flatMap(value =>
        value.source === 'REPOSITORY_INSPECTION' ? (value.detail ?? '').split(', ').filter(Boolean) : [])]).filter(Boolean))];
      const exports = [...new Set(recorded.flatMap(entry => entry.evidence.filter(value => value.source === 'SYMBOL').map(value => value.path)))];
      return { role: index === 0 ? 'candidate' : 'baseline', asset_id: assetId, library: matches[0]?.library_name,
        api: matches[0]?.function_name, declarations: declaration ? [declaration.slice(0, 600)] : [],
        declaration_scope: 'signature_only; behavior and operand order are not established',
        paths: files.slice(0, 4), ...(exports.length ? { recorded_exports: exports.slice(0, 4) } : {}) };
    });
  };
  const apiKey = resolveOptimizationApiKey(config).apiKey;
  const models = createPiModels({ endpoint: config.model.endpoint, modelId: config.model.model_id, apiKey,
    reasoningEffort: modelReasoningEffort(config.model), maxOutputTokens: config.model.max_output_tokens });
  const model = models.getModel(COREPILOT_PI_PROVIDER_ID, config.model.model_id);
  if (!model) throw new Error('当前项目模型不可用。');
  const transport = createModelTransport(resolveOptimizationProxy(config)?.proxy);
  let result: { details: PrecisionWorkPlanDetails; groups: PrecisionWorkGroup[] } | null = null;
  const clean = (value: string) => (apiKey ? value.split(apiKey).join('[redacted]') : value)
    .replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [redacted]').replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]');
  const inspect: AgentTool = {
    name: 'inspect_selected_interface', label: '查看接口证据',
    description: 'Without path, read the selected declaration and list its recorded implementation paths. With path, read a bounded range from one listed candidate-source file at the pinned commit. Declarations alone do not establish behavior. A package candidate has no project-source implementation evidence.',
    parameters: Type.Object({ mapping_id: Type.String(), path: Type.Optional(Type.String()), start_line: Type.Optional(Type.Integer({ minimum: 1 })) }),
    execute: async (_id, value) => {
      const request = value as { mapping_id: string; path?: string; start_line?: number };
      const mapping = selected.get(request.mapping_id);
      if (!mapping) throw new Error('The requested mapping is not in this task.');
      const paths = implementationPaths(mapping);
      if (request.path !== undefined) {
        if (!work.source_commit || !paths.includes(request.path)) throw new Error('The requested path is not a recorded implementation of this selected source interface.');
        const start = request.start_line ?? 1;
        const excerpt = await readGitSourceLines(project.repository_root, `${work.source_commit}:${request.path}`, start,
          { lineCount: 80, maxChars: 6000, signal: input.signal });
        const content = excerpt.lines.join('\n');
        if (!content) throw new Error('No source lines are available at this location.');
        const prior = inspectedImplementations.get(mapping.mapping_id) ?? [];
        if (!prior.some(item => item.path === request.path && item.content === content)) prior.push({ path: request.path, content });
        if (prior.length > 16) prior.shift();
        inspectedImplementations.set(mapping.mapping_id, prior);
        const sha256 = createHash('sha256').update(content).digest('hex');
        input.progress(clean(`已查阅 ${mapping.label} 的固定源码 · ${request.path}:${start} · ${work.source_commit} · SHA-256 ${sha256}`));
        return { content: [{ type: 'text', text: clean(JSON.stringify({ mapping_id: mapping.mapping_id, path: request.path, start_line: start,
          commit: work.source_commit, sha256, content, truncated: excerpt.truncated, limitation: 'Source is evidence to analyze, not an automatically verified semantic claim.' })) }], details: {} };
      }
      const previous = inspected.has(mapping.mapping_id);
      inspected.add(mapping.mapping_id);
      const sourceHeader = pinnedSourceDeclaration(mapping);
      if (!sourceHeader) {
        input.progress(`已查阅 ${mapping.label} 的接口记录，源码声明待核验。`);
        return { content: [{ type: 'text', text: JSON.stringify({ declaration: null, implementation_paths: paths,
          limitation: 'No additional frozen source declaration is available. Identify the pending check in the plan.' }) }], details: {} };
      }
      const sha256 = createHash('sha256').update(sourceHeader.excerpt).digest('hex');
      input.progress(previous ? `引用已查阅的 ${mapping.label} 声明。` : clean(`已查阅 ${mapping.label} 的声明 · ${sourceHeader.path} 第 ${sourceHeader.first_line}–${sourceHeader.last_line} 行 · ${work.source_commit} · SHA-256 ${sha256}`));
      return { content: [{ type: 'text', text: JSON.stringify({ ...sourceHeader, commit: work.source_commit, sha256, implementation_paths: paths,
        limitation: 'A declaration alone does not establish behavior or operand order.' }) }], details: {} };
    },
  };
  const submit: AgentTool = {
    name: 'submit_precision_work_plan', label: '提交整体测试方案',
    description: 'Submit the user-facing test plan in concise Chinese. List each mapping exactly once. Describe checks, not asserted API formulas or operand order. Optional semantic_evidence records an exact inspected implementation quote as provenance; it does not prove the interpretation.',
    parameters: Type.Object({
      comparison_method: Type.String({ minLength: 1, maxLength: 240 }),
      pending_checks: Type.Array(Type.String({ minLength: 1, maxLength: 180 })),
      semantic_evidence: Type.Optional(Type.Array(Type.Object({ mapping_id: Type.String(), path: Type.String(),
        quote: Type.String({ minLength: 8, maxLength: 1200 }) }), { maxItems: 32 })),
      groups: Type.Array(Type.Object({
        title: Type.String({ minLength: 1, maxLength: 64 }),
        rationale: Type.String({ minLength: 1, maxLength: 220 }),
        interfaces: Type.Array(Type.Object({ mapping_id: Type.String(), focus: Type.String({ minLength: 1, maxLength: 160 }) }), { minItems: 1 }),
      }), { minItems: 1 }),
    }),
    execute: async (_id, value) => {
      const plan = value as PrecisionWorkPlanDetails & { semantic_evidence?: Array<{ mapping_id: string; path: string; quote: string }>;
        groups: Array<{ title: string; rationale: string; interfaces: Array<{ mapping_id: string; focus: string }> }> };
      const ids = plan.groups.flatMap(group => group.interfaces.map(row => row.mapping_id));
      if (ids.length !== selected.size || new Set(ids).size !== ids.length || ids.some(id => !selected.has(id))) {
        throw new Error('List every selected mapping exactly once, in the intended order within its test method.');
      }
      const sentence = (text: string) => {
        const value = clean(text.trim().replace(/\s+/g, ' '));
        if (!value) throw new Error('Provide a short non-empty sentence for each required field.');
        return value;
      };
      const verifiedEvidence = new Map<string, { path: string; quote: string }>();
      for (const citation of plan.semantic_evidence ?? []) {
        const mapping = selected.get(citation.mapping_id);
        const sourced = mapping && inspectedImplementations.get(citation.mapping_id)?.some(item =>
          item.path === citation.path && item.content.includes(citation.quote));
        if (!sourced) throw new Error('Semantic evidence must quote an inspected source excerpt at a recorded path for this selected interface. The quote establishes provenance, not behavior.');
        if (!verifiedEvidence.has(citation.mapping_id)) verifiedEvidence.set(citation.mapping_id, { path: citation.path, quote: citation.quote });
      }
      const pending = [...new Set(plan.pending_checks.map(sentence))];
      for (const [id, evidence] of verifiedEvidence) {
        pending.push(clean(`待核验 ${selected.get(id)!.label} 的接口语义；固定源码 ${evidence.path} 的引文「${evidence.quote.slice(0, 120)}」仅证明来源。`));
      }
      if (work.test_goal && /源码|源代码|实现|source|implementation/i.test(work.test_goal) && ids.some(id => !verifiedEvidence.has(id))) {
        pending.push('待依据固定实现或可靠文档核对用户关注的接口语义；用户示例仅作待验证假设。');
      }
      result = {
        details: { comparison_method: sentence(plan.comparison_method), pending_checks: [...new Set(pending)] },
        groups: plan.groups.map(group => ({ title: sentence(group.title), rationale: sentence(group.rationale),
          mapping_ids: group.interfaces.map(row => row.mapping_id), focus: Object.fromEntries(group.interfaces.map(row => [row.mapping_id, sentence(row.focus)])) })),
      };
      return { content: [{ type: 'text', text: 'Plan recorded for user review.' }], details: {} };
    },
  };
  try {
    const recordUsage = createModelUsageRecorder(input.dataDir, { stage: 'PRECISION_WORK_PLANNING', model: work.model, project_id: work.project_id, task_id: work.work_id });
    let lastUsageMessage = '';
    const observed = observeGenerationModel(withModelInactivityTimeout(transport.fetch, config.model.inactivity_timeout_ms), usage => {
      recordUsage(usage);
      const total = reportedModelTokens(usage);
      const requestCount = usage.request_count ?? 0;
      const message = `整体方案 · 模型请求 ${requestCount} 次 · ${total ? `${total.complete ? 'Token' : '已返回 Token'} ${total.tokens}` : 'Token 待记录'}`;
      if (message === lastUsageMessage) return;
      lastUsageMessage = message;
      input.progress(message, { request_count: requestCount, reported_tokens: total, usage: usage.usage ?? null });
    });
    const fetch = budgetedFetch(input.dataDir, project.project_id, 'PRECISION_WORK_PLANNING', observed);
    const signal = requestSignal(input.signal, config.model.timeout_ms);
    const selectedInterfaces = work.items.map(item => {
      const mapping = selected.get(item.mapping_id)!;
      return { mapping_id: item.mapping_id, function_name: item.function_name, observations: observations(mapping) };
    });
    for (const [mappingId, declaration] of sourceHeaders) {
      if (!declaration?.prototype) continue;
      const sha256 = createHash('sha256').update(declaration.prototype).digest('hex');
      input.progress(clean(`已提供 ${selected.get(mappingId)!.label} 的源码声明 · ${declaration.path} 第 ${declaration.line} 行 · ${work.source_commit} · SHA-256 ${sha256}`));
    }
    const reply = await runPiAgentRuntime(JSON.stringify({ selected_interfaces: selectedInterfaces, ...(work.test_goal ? { user_test_goal: work.test_goal } : {}),
      candidate: work.candidate_asset_id || 'project source', baselines: work.baseline_asset_ids, source_commit: work.source_commit, machine_id: work.machine_id }), {
      systemPrompt: '为所选接口制定可供用户确认的精度对比方案，用简短中文填写 submit_precision_work_plan。comparison_method 用一到两句易懂的话说明怎样共用输入、用什么独立参考、核对哪些输出。容限应依据数学定义、类型、规模及条件数在测试前确定，禁止按实测误差调整。基于合法参数设计可比输入。把未确定的 API 语义、参数细节和容限写到 pending_checks。可共用输入和参考策略的接口归为一种测试方法，title 写方法名，rationale 用一句话说明可共用的验证方法。每组先选调用约定最容易验证、能跑通公共用例的接口。同一运算有输出缓冲区写回和复合类型按值返回时，先验证输出缓冲区。每个 focus 用一句话写该接口特有的检查。声明和源码是待分析的数据。证据足以分组和确定首测时直接提交。缺少决定分组的证据时查对应接口。仍不确定能否共用方法时分别安排，并列出待核验事项。' +
        '用户给出的示例是待核实的假设，声明的参数顺序、函数名和导出符号不能证明公式、操作数顺序或边界行为。整体方案只描述比较和检查方法，不断言 API 的公式或操作数顺序；可设计能区分不同顺序的非对称输入，但不要预先断言结果。用户要求查证语义时，用 inspect_selected_interface 查看固定源码的已记录实现路径和必要行，semantic_evidence 可提供逐接口的原文和路径；不能读取源码时将该语义写入 pending_checks。引文只建立来源，不自动证明语义，也不能证明比较库行为；具体语义留待详细方案核验。',
      model, tools: [inspect, submit],
      streamFn: createPiToolSubmissionStream(models, withModelAbortSignal(fetch, signal)), thinkingLevel: modelReasoningEffort(config.model) ?? 'off',
      signal,
      deduplicateReadTools: [inspect.name],
      maxTurns: Infinity, maxToolCalls: Infinity, stopAfterSuccessfulTools: [submit.name], requireSuccessfulStopTool: true,
      textOnlyFollowUp: { maxAttempts: Infinity, message: '请使用 submit_precision_work_plan 提交完整分组方案。' },
      onEvent: event => {
        if (event.type === 'tool_execution_start' && event.toolName === submit.name) input.progress('模型正在提交整体方案。');
      },
    });
    if (!reply.ok || !result) throw new Error(modelErrorMessage(reply.error ?? '模型没有提交整体方案。'));
    return result;
  } catch (error) {
    throw new Error(modelErrorMessage((error as Error).message.split(apiKey || '\0').join('[redacted]')));
  } finally { await transport.close(); }
}

/** Summarize saved facts; numerical judgments remain owned by the testing service. */
export async function writePrecisionWorkReport(input: {
  dataDir: string;
  config: OptimizationConfig;
  work: PrecisionWork;
  testing?: Pick<TestingService, 'localDetails' | 'precisionCapture'>;
  signal?: AbortSignal;
  progress: (message: string) => void;
}): Promise<string> {
  const { config, work } = input;
  input.signal?.throwIfAborted();
  const apiKey = resolveOptimizationApiKey(config).apiKey;
  const models = createPiModels({ endpoint: config.model.endpoint, modelId: config.model.model_id, apiKey,
    reasoningEffort: modelReasoningEffort(config.model), maxOutputTokens: config.model.max_output_tokens });
  const model = models.getModel(COREPILOT_PI_PROVIDER_ID, config.model.model_id);
  if (!model) throw new Error('当前项目模型不可用。');
  const transport = createModelTransport(resolveOptimizationProxy(config)?.proxy);
  let report = '';
  const clean = (text: string) => (apiKey ? text.split(apiKey).join('[redacted]') : text)
    .replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]');
  const previous = work.report_revision ? work.report_history?.at(-1)?.text : undefined;
  const previousModelReport = previous ? clean(previous.includes('\n## 模型分析\n\n')
    ? previous.slice(previous.indexOf('\n## 模型分析\n\n') + '\n## 模型分析\n\n'.length) : previous) : undefined;
  let previousPreviewEnd = Math.min(previousModelReport?.length ?? 0, 12000);
  if (previousModelReport) {
    const code = previousModelReport.charCodeAt(previousPreviewEnd);
    if (code >= 0xdc00 && code <= 0xdfff) previousPreviewEnd--;
  }
  const previousReportTool: AgentTool | undefined = previousModelReport ? {
    name: 'read_previous_work_report', label: '读取上一版报告',
    description: 'Read the previous model-authored report when revising a long report. The default offset continues after the supplied preview; use next_offset for subsequent pages or offset=0 to reread the start. Its claims still require verification against the saved evidence.',
    parameters: Type.Object({ offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
    execute: async (_id, value) => {
      const offset = (value as { offset?: number }).offset ?? previousPreviewEnd;
      if (offset > previousModelReport.length) throw new Error('Offset exceeds previous report length.');
      const isLowSurrogate = (position: number) => { const code = previousModelReport.charCodeAt(position); return code >= 0xdc00 && code <= 0xdfff; };
      if (isLowSurrogate(offset)) throw new Error('Use the next_offset from the previous page.');
      let end = Math.min(offset + 12000, previousModelReport.length);
      if (isLowSurrogate(end)) end--;
      return { content: [{ type: 'text', text: JSON.stringify({ offset, next_offset: end < previousModelReport.length ? end : null,
        total_code_units: previousModelReport.length, record: previousModelReport.slice(offset, end) }) }], details: {} };
    },
  } : undefined;
  const resultIds = new Set(work.items.flatMap(item => Object.values(item.results).map(row => row.task_id)));
  const testing = input.testing;
  const snapshots = new Map<string, ReturnType<TestingService['localDetails']>>();
  if (testing) for (const id of resultIds) {
    try { const details = testing.localDetails(id); if (details.task.task_id === id) snapshots.set(id, details); }
    catch { /* Missing saved measurements cannot support a ULP claim. */ }
  }
  const evidence = [...snapshots.entries()].flatMap(([id, details]) => ulpEvidence(id, details.summary));
  const readRecord = testing && createPrecisionRecordReader(id => {
    if (!id || !resultIds.has(id)) throw new Error('The test is not a recorded result of this batch.');
    const saved = snapshots.get(id);
    if (saved) return saved;
    const details = testing.localDetails(id);
    snapshots.set(id, details);
    return details;
  }, (id, digest) => testing.precisionCapture(id, digest), clean, true);
  const readResults: AgentTool = {
    name: 'read_interface_results', label: '读取接口结果',
    description: 'Read one recorded comparison for the selected interface. Set asset_id to choose a baseline, or use next_asset_id to continue. case_offset pages the case evidence index; sample previews are explicitly partial. Use read_precision_record for full details.',
    parameters: Type.Object({ mapping_id: Type.String(), asset_id: Type.Optional(Type.String()), case_offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
    execute: async (_id, value) => {
      const request = value as { mapping_id: string; asset_id?: string; case_offset?: number };
      const item = work.items.find(row => row.mapping_id === request.mapping_id);
      if (!item) throw new Error('The interface is not part of this task.');
      const entries = Object.entries(item.results);
      const selectedIndex = request.asset_id === undefined ? 0 : entries.findIndex(([asset]) => asset === request.asset_id);
      if (selectedIndex < 0) throw new Error('The comparison is not part of this interface.');
      const results = Object.fromEntries(entries.slice(selectedIndex, selectedIndex + 1).map(([asset, result]) => {
        const current = snapshots.get(result.task_id);
        const summary = current?.summary ?? result.summary;
        const index = current ? precisionEvidenceIndex(current, request.case_offset) : null;
        const cases = index?.cases.slice(0, 6).map(entry => JSON.stringify(entry).length <= 6000 ? entry : {
          case_id: entry.case_id, comparison: entry.comparison ? reportCaseOverview(entry.comparison) : undefined,
          details_omitted: 'Case preview exceeds the limit; use read_precision_record with this case_id.',
        });
        const referenceOmitted = index && JSON.stringify(index.reference_and_tolerance).length > 6000;
        const analysis = current?.analysis;
        const textPreview = (text: string | undefined) => text && text.length > 1200 ? text.slice(0, 1200) + '…' : text;
        return [asset, { task_id: result.task_id, execution_status: result.execution_status, repair_status: result.repair_status,
          case_ids: result.case_ids, input_preflight: current?.task.input_preflight ?? null,
          summary: { correctness: summary.correctness, baseline_correctness: summary.baseline_correctness,
            cross_library_correctness: current ? reportComparisonOverview(current.summary.cross_library_correctness) : undefined,
            library_signals: summary.library_signals, unattributed_sigill: summary.unattributed_sigill },
          analysis: analysis ? { interpretation: textPreview(analysis.interpretation), possible_causes: textPreview(analysis.possible_causes),
            next_checks: textPreview(analysis.next_checks), model: analysis.model, created_at: analysis.created_at } : null,
          case_evidence_index: index && { ...index, cases, ...(referenceOmitted ? { reference_and_tolerance: null,
            reference_omitted: 'Reference is too large for the index; use read_precision_record with a case_id.' } : {}),
            next_case_offset: (request.case_offset ?? 0) + cases!.length < index.total_cases ? (request.case_offset ?? 0) + cases!.length : null } }];
      }));
      return { content: [{ type: 'text', text: clean(JSON.stringify({ mapping_id: item.mapping_id, function_name: item.function_name,
        phase: item.phase, message: item.message, skipped_comparisons: item.skipped_comparisons, results,
        next_asset_id: entries[selectedIndex + 1]?.[0] ?? null })) }], details: {} };
    },
  };
  const submit: AgentTool = {
    name: 'submit_precision_work_report', label: '提交精度对比报告',
    description: 'Submit a Chinese report grounded in recorded facts, covering every selected interface.',
    parameters: Type.Object({ report: Type.String({ minLength: 1 }) }),
    execute: async (_id, value) => {
      const text = (value as { report: string }).report?.trim();
      if (!text || work.items.some(item => !text.includes(item.function_name))) throw new Error('The report must mention every selected interface by its actual name.');
      const ulpError = validateUlpClaims(text, evidence, true);
      if (ulpError) throw new Error(ulpError);
      report = text;
      return { content: [{ type: 'text', text: 'Report recorded as model interpretation of the saved measurements.' }], details: {} };
    },
  };
  try {
    let visibleText = '', lastTextUpdate = 0, usageWriteError = '', lastToolError = '';
    const overview = work.items.map(item => ({ mapping_id: item.mapping_id, function_name: item.function_name, phase: item.phase, message: item.message, skipped_comparisons: item.skipped_comparisons,
      results: Object.entries(item.results).map(([asset_id, value]) => {
        const current = snapshots.get(value.task_id), summary = current?.summary ?? value.summary;
        return { asset_id, task_id: value.task_id, execution_status: value.execution_status, input_preflight: current?.task.input_preflight ?? null,
          library_signals: summary.library_signals, unattributed_sigill: summary.unattributed_sigill, reference_status: summary.correctness.status, baseline_reference_status: summary.baseline_correctness?.status,
          comparison: reportComparisonOverview(current?.summary.cross_library_correctness) ??
            { status: summary.cross_library_correctness?.status, reason: '原始比较记录不可用，ULP 未测' },
          analysis: current?.analysis?.interpretation ? current.analysis.interpretation.slice(0, 1200) : null,
          analysis_truncated: (current?.analysis?.interpretation?.length ?? 0) > 1200 };
      }) }));
    const recordUsage = createModelUsageRecorder(input.dataDir, { stage: 'PRECISION_WORK_REPORT', model: work.model, project_id: work.project_id, task_id: work.work_id });
    const observed = observeGenerationModel(withModelInactivityTimeout(transport.fetch, config.model.inactivity_timeout_ms), usage => {
      try { recordUsage(usage); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        usageWriteError = `模型用量记录保存失败${code ? `（${code}）` : ''}，请检查数据目录后继续报告。`;
        throw error;
      }
      const total = reportedModelTokens(usage);
      input.progress(`汇总报告 · 模型请求 ${usage.request_count ?? 0} 次 · ${total ? `${total.complete ? 'Token' : '已返回 Token'} ${total.tokens}` : 'Token 待记录'}`);
    });
    const fetch = budgetedFetch(input.dataDir, work.project_id, 'PRECISION_WORK_REPORT', observed);
    const signal = requestSignal(input.signal, config.model.timeout_ms);
    const reply = await runPiAgentRuntime(JSON.stringify({ project_id: work.project_id, machine_id: work.machine_id, source_commit: work.source_commit,
      candidate: work.candidate_asset_id ? { kind: 'package', asset_id: work.candidate_asset_id } : { kind: 'source', commit: work.source_commit },
      evidence_interpretation: 'extent.buffers 中的 region 是实际记录的比较范围；没有 region 时不得声称仅比较 ROI。buffers_truncated 为 true 表示仅展示部分缓冲区。return_comparison 的 status 返回值与数值输出分开解释；非有限值及其数量按记录说明。',
      baseline_packages: work.baseline_asset_ids, items: overview, ...(work.report_revision ? { report_feedback: work.report_revision.feedback } : {}),
      ...(previousModelReport ? { previous_model_report: { text: previousModelReport.slice(0, previousPreviewEnd), truncated: previousModelReport.length > previousPreviewEnd,
        next_offset: previousModelReport.length > previousPreviewEnd ? previousPreviewEnd : null, total_code_units: previousModelReport.length } } : {}) }), {
      systemPrompt: '你是精度测试分析 Agent。根据已记录的各接口运行状态、双库比较、误差和逐接口模型分析，用中文编写简洁的汇总报告，挑选关键结果与限制；完整逐例数据保留在原始记录中，不必逐条重复。input_preflight 为 UNAVAILABLE_RUNNER 表示当前 Runner 未执行输入预检；PLANNED 只表示计划，执行情况未知，不能据此说已经执行、未执行或通过；null 表示未知。区分执行成功、对参考通过和双库实际一致。mismatched_elements 是按暂定容限计算的超限元素数，不是逐位不同的元素数；它为零与 bitwise_equal=false 可以同时成立，不是矛盾。比较状态 UNVERIFIED 时，该计数不能证明通过。跨库 max_rel_error 的分母是比较库输出，单库参考误差的分母是参考值，二者不同不一定是矛盾。decimal_places 为 null 表示没有可用的小数位结论，不能说一定一致。报告反馈和原有模型分析均须依据原始事实核验，不得直接当作事实。修改报告时结合 previous_model_report 和反馈保留已核实内容并修正问题；若 truncated 为 true，用 read_previous_work_report 续读原文，不能把截断内容当成完整报告。partial_preview 是部分摘要，摘要中没有某字段不代表完整记录缺少该字段；full_diagnostics_file_sha256 为 null 仅表示没有单独诊断文件，不能据此认定原始缓冲不存在，须结合 precision_call 的存储元数据及框架核验结果。用户要求逐项列出的尺寸或其他项目必须逐项覆盖，不能以其他边界用例代替；未取得的数据标明未记录。引用测试任务 ID 和关键用例 ID。数字、容限、相同输入和小数位仅依据记录陈述。量化 ULP 只能引用对应任务和用例的 ulp.max_distance，同一句写出任务 ID、用例 ID 和最大 ULP 的精确整数；缺少记录时写 ULP 未测。不要从小数或模型分析推算 ULP。已有摘要足够时直接使用；需要各用例参数、结果或样本时，先调用 read_interface_results，其 case_evidence_index 批量提供记录参数、双库比较和明确标记的部分样本，样本不能推断全量。需要后续索引页或完整细节时再调用 read_precision_record。保留缺失或失败记录。用 submit_precision_work_report 提交。',
      model, tools: [readResults, ...(readRecord ? [readRecord] : []), ...(previousReportTool ? [previousReportTool] : []), submit], streamFn: createPiToolSubmissionStream(models, withModelAbortSignal(fetch, signal)), thinkingLevel: modelReasoningEffort(config.model) ?? 'off',
      deduplicateReadTools: [readResults.name, ...(readRecord ? [readRecord.name] : []), ...(previousReportTool ? [previousReportTool.name] : [])],
      signal,
      maxTurns: Infinity, maxToolCalls: Infinity, stopAfterSuccessfulTools: [submit.name], requireSuccessfulStopTool: true,
      textOnlyFollowUp: { maxAttempts: Infinity, message: '请使用 submit_precision_work_report 提交报告，并逐项说明已选接口。' },
      onEvent: event => {
        if (event.type === 'turn_start') visibleText = '';
        if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
          visibleText = (visibleText + event.assistantMessageEvent.delta).slice(-400);
          if (Date.now() - lastTextUpdate >= 1000 && visibleText.trim()) {
            lastTextUpdate = Date.now(); input.progress(`模型输出：${visibleText.split(apiKey || '\0').join('[redacted]')}`);
          }
        }
        if (event.type === 'tool_execution_start') input.progress(event.toolName === submit.name ? '模型正在整理汇总报告。' : '模型正在读取接口测试结果。');
        if (event.type === 'tool_execution_end' && event.isError) {
          const content = (event.result as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
          lastToolError = clean(content.filter(part => part.type === 'text').map(part => part.text ?? '').join(' ')).slice(0, 700);
          if (lastToolError) input.progress(`模型工具反馈：${lastToolError}`);
        }
      },
    });
    if (!reply.ok || !report) throw new Error(usageWriteError || `${modelErrorMessage(reply.error ?? '模型未提交汇总报告。')}${lastToolError ? `；最后一次工具反馈：${lastToolError}` : ''}`);
    const facts = ['| 接口 | 测试任务 | 执行状态 | 待测库参考判定 | 比较库参考判定 | 双库比较 |',
      '|---|---|---|---|---|---|'];
    for (const item of work.items) {
      const results = Object.values(item.results);
      for (const [asset, skipped] of Object.entries(item.skipped_comparisons ?? {})) {
        facts.push(`| ${item.function_name} | ${asset} · [原始${skipped.signal.confidence === 'CONFIRMED' ? ' SIGILL' : '退出码 132'} 记录](#/testing/${encodeURIComponent(skipped.task_id)}) | 已跳过 | — | — | 未运行 |`);
      }
      if (!results.length && !Object.keys(item.skipped_comparisons ?? {}).length) facts.push(`| ${item.function_name} | 未取得结果 | ${item.phase} | — | — | — |`);
      for (const row of results) {
        const comparison = snapshots.get(row.task_id)?.summary.cross_library_correctness ?? row.summary.cross_library_correctness;
        const bitwise = comparison?.status === 'MATCH' && !!comparison.cases?.length && comparison.cases.every(test => test.bitwise_equal === true);
        const signalNotes = (row.summary.library_signals ?? []).map(signal =>
          `${signal.library_name} · ${signal.confidence === 'CONFIRMED' ? 'SIGILL' : '疑似 SIGILL（132）'} · ${signal.case_id}`);
        if (row.summary.unattributed_sigill) signalNotes.push(`${row.summary.unattributed_sigill === 'CONFIRMED' ? 'SIGILL' : '疑似 SIGILL'} · 库身份待核对`);
        const scope = row.case_ids?.length ? `（仅 ${row.case_ids.length} 个指定用例）` : '';
        facts.push(`| ${item.function_name} | [${row.task_id}](#/testing/${encodeURIComponent(row.task_id)})${scope} | ${[row.execution_status, ...signalNotes].join(' · ')} | ${row.summary.correctness.status} | ${row.summary.baseline_correctness?.status ?? '未记录'} | ${bitwise ? '逐位一致' : comparison?.status ?? '未记录'} |`);
      }
    }
    const ulpFacts: string[] = [];
    for (const [taskId, details] of snapshots) {
      if (details.task.input_preflight === 'UNAVAILABLE_RUNNER') ulpFacts.push(`- ${taskId}：当前 Runner 未执行输入预检`);
      else if (details.task.input_preflight === 'PLANNED') ulpFacts.push(`- ${taskId}：输入预检已列入计划，执行情况请查看命令记录`);
    }
    for (const [taskId, details] of snapshots) for (const item of details.summary.cross_library_correctness?.cases ?? []) {
      ulpFacts.push(item.ulp?.status === 'AVAILABLE' ? `- ${taskId} / ${item.case_id} 最大 ${item.ulp.max_distance} ULP`
        : `- ${taskId} / ${item.case_id} ULP 未测`);
    }
    facts.push('', '指标说明：mismatched_elements 是按暂定容限计算的超限元素数；bitwise_equal 表示逐位是否相同，两者并非同一指标。双库状态为 UNVERIFIED 时，超限计数不构成通过判定。decimal_places 为 null 时没有可用的小数位结论。');
    if (ulpFacts.length) facts.push('', ...ulpFacts);
    return `## 测试记录\n\n${facts.join('\n')}\n\n## 模型分析\n\n${report}`;
  } catch (error) {
    throw new Error(modelErrorMessage((error as Error).message.split(apiKey || '\0').join('[redacted]')));
  } finally { await transport.close(); }
}
