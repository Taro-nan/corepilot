import { contentText } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { Check, Errors } from 'typebox/value';
import { resolveOptimizationApiKey, resolveOptimizationProxy, type OptimizationConfig } from '../config/optimization-config.js';
import type { PrecisionOracleBaseline, PrecisionReferenceProgram, PrecisionSampleCase, PrecisionWork } from '../contracts/precision-agent.js';
import { observeGenerationModel } from '../model/generation-observer.js';
import { budgetedFetch } from '../model/model-budget.js';
import { modelErrorMessage } from '../model/model-error-message.js';
import { modelReasoningEffort } from '../model/model-reasoning.js';
import { createModelTransport, withModelAbortSignal, withModelInactivityTimeout } from '../model/model-transport.js';
import { createModelUsageRecorder } from '../model/model-usage-store.js';
import { COREPILOT_PI_PROVIDER_ID, createPiModels } from '../model/pi-provider.js';
import { programDigest, scanReferenceProgram } from './precision-reference-samples.js';

/**
 * Asks the project model for one reference program per interface plus the small cases that prove
 * it. The program is an independent implementation of the reviewed rule: it never calls either
 * library, so agreement between it and a library is a real comparison rather than a repeat.
 */

const STAGE = 'PRECISION_WORK_SAMPLES';

export interface ReferenceTarget {
  mapping_id: string;
  function_name: string;
  /** The saved draft rule this program must implement, frozen at the time of the request. */
  baseline: PrecisionOracleBaseline;
  /** Both sides' symbols, so the model can see the two libraries it stands in for. */
  symbols: Array<{ role: 'candidate' | 'comparison'; library: string; symbol: string }>;
}

/** One previous round whose expectation and program did not agree. */
export interface ReferenceRevision {
  mapping_id: string;
  program: PrecisionReferenceProgram;
  cases: PrecisionSampleCase[];
  /** Per-case disagreement, already rendered for the model. */
  failures: string[];
}

interface Input {
  dataDir: string;
  project_id: string;
  work: PrecisionWork;
  config: OptimizationConfig;
  targets: ReferenceTarget[];
  revisions?: ReferenceRevision[];
  signal?: AbortSignal;
}

export interface ReferenceProgramDraft {
  mapping_id: string;
  /** Why the previous round disagreed. Absent on the first round. */
  diagnosis?: 'EXPECTATION' | 'PROGRAM' | 'RULE';
  note?: string;
  program: PrecisionReferenceProgram;
  cases: PrecisionSampleCase[];
}

const shortText = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '^(?=[^\\r\\n]*\\S)[^\\r\\n]+$' });
const caseSchema = Type.Object({
  name: shortText(40),
  catches: shortText(60),
  inputs_text: shortText(200),
  expected_text: shortText(200),
  inputs: Type.Unknown(),
  params: Type.Unknown(),
  expected: Type.Unknown(),
}, { additionalProperties: false });
const programSchema = Type.Object({
  entry: Type.String({ minLength: 1, maxLength: 200 }),
  code: Type.String({ minLength: 20, maxLength: 60_000 }),
}, { additionalProperties: false });
const draftSchema = Type.Object({
  mapping_id: Type.String(),
  diagnosis: Type.Optional(Type.Union([Type.Literal('EXPECTATION'), Type.Literal('PROGRAM'), Type.Literal('RULE')])),
  note: Type.Optional(shortText(300)),
  program: programSchema,
  cases: Type.Array(caseSchema, { minItems: 2, maxItems: 3 }),
}, { additionalProperties: false });
// An empty list is a valid answer: it means every target in this batch lacks a usable rule.
const schema = Type.Object({ programs: Type.Array(draftSchema, { minItems: 0 }) }, { additionalProperties: false });

const COMMON = [
  '你为每个接口编写一份“参考程序”：纯 Python，可用 numpy，入口固定为 def reference(params, inputs)，返回一个 dict（键与判定基准中“应核对的输出”对应）。',
  '参考程序必须只根据判定基准里的规则独立计算期望值。禁止调用 IPPI-FT、HMPPI 或任何动态库，禁止读文件、联网、启动进程。它代表规则本身，不是第三个实现。',
  'inputs、params、expected 必须是 JSON 能表示的普通结构。图像用行优先二维列表（[[...]]），标量用数字，通道数组用一维列表。不要用 numpy 数组作为 JSON 值。',
  '每条用例必须小到人能亲手核验：单行像素数不超过 8，二维不超过 3×3，标量输入不超过 6 个值。',
  '每条用例必须能区分正确实现和错误实现。写完后自检：把最可能写错的版本代进去（例如忽略 roiSize 而处理整行、把行末填充也算进结果、边界用严格小于而不是小于等于、通道数乘错），如果这样算出来的结果和你的 expected 相同，说明这条用例挡不住这个错误，必须换一组输入让结果真的改变。',
  'catches 用一句短语写明这条用例能挡住哪种错误实现，例如“把行末填充也算进最大值”。',
  '每个接口给 2 条用例：第一条覆盖常规取值，第二条覆盖最容易出错的那个边界（如阈值相等、钳位端点、索引首尾）。',
  'expected 必须与你写的程序在同一规则下一致——程序就是这条规则的实现，两者对不上说明你自己写错了。',
  'inputs_text 和 expected_text 是给人读的一行短文本，用中文描述参数与结果，例如“源 1×4：[10,20,30,40] · 常量 20 · 比较 LESS”和“[255,0,0,0]”。不要写代码块或 Markdown。',
  '程序只允许 import：numpy、math、json、typing、dataclasses、itertools、functools、collections。禁止 open/eval/exec/compile/__import__/input 等调用，禁止 import os、sys、subprocess、socket、pathlib、ctypes、shutil。',
  'expected 只写参考程序自己算得出的数值结果。参考程序不调用任何库，因此不要在 expected 里写库的返回码或状态名：合法输入各库应返回成功、非法输入各库应返回错误，这是正式测试的检查项，不进入参考值。',
  '判定基准的 unresolved 只说明资料没写全，不等于规则无法执行。只要规则本身能算出确定结果，就必须给出程序：资料没给出的枚举、常量或状态码，由你在 params 里用有意义的符号名表示（例如 op 取 "LESS"、"GREATER"），程序只处理这些符号名，不要因为资料没写明枚举值就省略接口。',
  '某库文档没有覆盖某个输入时，仍然要为它写用例，不要跳过；在 catches 或 note 里说明该输入只有一侧有明确依据、另一侧按同语义假定，让审阅者知道对比范围。',
  '只有连“输出是什么、按什么算”都无法确定时才省略该接口；省略比编造好，但可执行的规则一律要写。',
];

const prompt = [
  ...COMMON,
  '输出仅一个 JSON 对象：{"programs":[{"mapping_id":"输入中的ID","program":{"entry":"def reference(params, inputs)","code":"完整可运行的 Python 源码"},"cases":[{"name":"这条用例验什么","catches":"能挡住哪种错误实现","inputs_text":"…","expected_text":"…","inputs":{},"params":{},"expected":{}}]}]}。',
  '每个目标接口恰好一行。不输出解释文字。',
].join('\n');

const revisionPrompt = [
  ...COMMON,
  '本轮是复核：上一轮的参考程序与它自己的预期不一致。请先判断是哪一边错了，再修正。',
  'diagnosis 只能取：EXPECTATION（手算预期算错了，程序是对的）、PROGRAM（程序实现错了）、RULE（判定基准的规则本身有问题，程序无法按它算出确定结果）。',
  '选择 RULE 时不要改程序去凑一个含糊的结果：把基准规则里缺什么写进 note，本轮不作答程序。',
  'note 用一句话说明你改了哪一边、为什么。',
  '输出仅一个 JSON 对象：{"programs":[{"mapping_id":"…","diagnosis":"EXPECTATION|PROGRAM|RULE","note":"…","program":{"entry":"…","code":"…"},"cases":[…]}]}。',
].join('\n');

export async function planReferencePrograms(input: Input): Promise<{ drafts: ReferenceProgramDraft[]; missing: string[] }> {
  input.signal?.throwIfAborted();
  const { config, work } = input;
  const { apiKey } = resolveOptimizationApiKey(config);
  const clean = (text: string) => text.split(apiKey).join('[redacted]').replace(/Bearer\s+[\w.+/=-]+/gi, 'Bearer [redacted]');
  const reasoning = modelReasoningEffort(config.model);
  const models = createPiModels({ endpoint: config.model.endpoint, modelId: work.model, apiKey,
    reasoningEffort: reasoning, maxOutputTokens: config.model.max_output_tokens });
  const model = models.getModel(COREPILOT_PI_PROVIDER_ID, work.model);
  if (!model) throw new Error('当前项目模型不可用。');
  const transport = createModelTransport(resolveOptimizationProxy(config)?.proxy);
  try {
    const receipt = createModelUsageRecorder(input.dataDir, { stage: STAGE, model: work.model, project_id: input.project_id, task_id: work.work_id });
    const observed = observeGenerationModel(withModelInactivityTimeout(transport.fetch, config.model.inactivity_timeout_ms), receipt);
    const admitted = budgetedFetch(input.dataDir, input.project_id, STAGE, observed);
    const timeout = config.model.timeout_ms > 0 ? AbortSignal.timeout(config.model.timeout_ms) : undefined;
    const signal = timeout && input.signal ? AbortSignal.any([timeout, input.signal]) : timeout ?? input.signal;
    let requested = false;
    let transportFailure: Error | undefined;
    const once: typeof fetch = async (url, init) => {
      signal?.throwIfAborted();
      if (requested) throw new Error('本次小用例验证只允许一次模型请求。');
      requested = true;
      try {
        return await admitted(url, { ...init, ...(config.model.timeout_ms === 0 ? { signal } : {}), redirect: 'error' });
      } catch (error) {
        if (error instanceof Error) transportFailure = error;
        throw error;
      }
    };
    const revisions = new Map((input.revisions ?? []).map(one => [one.mapping_id, one]));
    const payload = {
      candidate: work.candidate_asset_id ?? { project_id: work.project_id, commit: work.source_commit },
      comparison_assets: work.baseline_asset_ids,
      interfaces: input.targets.map(target => ({
        mapping_id: target.mapping_id,
        function_name: target.function_name,
        symbols: target.symbols,
        rule: { reference: target.baseline.reference_rule, outputs: target.baseline.outputs,
          pass: target.baseline.pass_criteria, operation: target.baseline.summary?.operation,
          unresolved: target.baseline.unresolved },
        ...(revisions.has(target.mapping_id) ? { previous: renderRevision(revisions.get(target.mapping_id)!) } : {}),
      })),
    };
    const message = await models.completeSimple(model, { systemPrompt: input.revisions?.length ? revisionPrompt : prompt,
      messages: [{ role: 'user', timestamp: Date.now(), content: clean(JSON.stringify(payload)) }] }, {
      fetch: withModelAbortSignal(once, signal), maxRetries: 0, signal, reasoning, maxTokens: model.maxTokens,
      ...(config.model.timeout_ms > 0 ? { timeoutMs: config.model.timeout_ms } : {}),
    });
    signal?.throwIfAborted();
    if (transportFailure) throw transportFailure;
    if (message.stopReason !== 'stop' || message.content.some(part => part.type === 'toolCall')) {
      throw new Error(message.errorMessage ?? `模型未完整给出参考程序（${message.stopReason}）。`);
    }
    return validate(clean(contentText(message.content)), input.targets, !!input.revisions?.length);
  } catch (error) {
    throw new Error(modelErrorMessage(clean((error as Error).message)).slice(0, 1200));
  } finally {
    await transport.close();
  }
}

function renderRevision(revision: ReferenceRevision): Record<string, unknown> {
  return {
    program: revision.program.code,
    cases: revision.cases.map((one, index) => ({ name: one.name, inputs: one.inputs, params: one.params,
      expected: one.expected, actual_text: one.actual_text, failure: revision.failures[index] })),
  };
}

/** A reply is only accepted when every draft names a requested target and carries a runnable program.
 *  A target the model left out stays missing: one interface without a defensible rule must not
 *  invalidate the rest of the batch. */
function validate(text: string, targets: ReferenceTarget[], isRevision: boolean): { drafts: ReferenceProgramDraft[]; missing: string[] } {
  let parsed: unknown;
  try { parsed = JSON.parse(stripFence(text)); } catch { throw new Error('模型输出不是合法 JSON。'); }
  if (!Check(schema, parsed)) throw new Error(`模型输出结构不符合参考程序格式：${describeSchemaFailure(parsed)}`);
  const known = new Map(targets.map(target => [target.mapping_id, target]));
  const drafts = (parsed as { programs: Array<{ mapping_id: string; diagnosis?: ReferenceProgramDraft['diagnosis']; note?: string;
    program: { entry: string; code: string }; cases: PrecisionSampleCase[] }> }).programs;
  const seen = new Set<string>();
  const result: ReferenceProgramDraft[] = [];
  for (const draft of drafts) {
    const target = known.get(draft.mapping_id);
    if (!target) throw new Error(`模型返回了未请求的接口 ${draft.mapping_id}。`);
    if (seen.has(draft.mapping_id)) throw new Error(`模型重复返回了接口 ${draft.mapping_id}。`);
    seen.add(draft.mapping_id);
    if (isRevision && !draft.diagnosis) throw new Error(`复核结果缺少 diagnosis（${target.function_name}）。`);
    if (draft.diagnosis === 'RULE') {
      result.push({ mapping_id: draft.mapping_id, diagnosis: 'RULE', note: draft.note ?? '判定基准规则不足以算出确定结果。',
        program: { language: 'python', ...draft.program, digest: programDigest(draft.program) }, cases: draft.cases });
      continue;
    }
    const program: PrecisionReferenceProgram = { language: 'python', ...draft.program, digest: programDigest(draft.program) };
    try { scanReferenceProgram(program.code); }
    catch (error) { throw new Error(`${target.function_name} 的参考程序被拒绝：${(error as Error).message}`); }
    const cases = draft.cases.map(one => ({ ...one, expected_text: one.expected_text.trim() }));
    if (cases.some(one => one.expected === undefined || one.expected === null)) {
      throw new Error(`${target.function_name} 的用例缺少结构性预期值。`);
    }
    result.push({ mapping_id: draft.mapping_id, ...(draft.diagnosis ? { diagnosis: draft.diagnosis } : {}),
      ...(draft.note ? { note: draft.note } : {}), program, cases });
  }
  const missing = targets.filter(target => !seen.has(target.mapping_id)).map(target => target.mapping_id);
  return { drafts: result, missing };
}

/** Models sometimes wrap JSON in a fenced block even when asked not to. */
function stripFence(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith('```') ? trimmed.replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '') : trimmed;
}

/** The first few schema violations, so a rejected reply is diagnosable rather than anonymous. */
function describeSchemaFailure(parsed: unknown): string {
  try {
    const list = [...Errors(schema, parsed)];
    return list.slice(0, 3).map(error => `${error.instancePath || '/'} ${error.message}`).join('；') || '结构性错误';
  } catch { return '结构性错误'; }
}
