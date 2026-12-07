import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { planPrecisionOracles, previewPrecisionOracleReferences } from '../src/application/precision-oracle-planning.js';
import { TestingAssetService } from '../src/application/testing-assets.js';
import type { PrecisionInventory, PrecisionMapping, PrecisionWork } from '../src/contracts/precision-agent.js';
import type { ProjectRecord } from '../src/contracts/project.js';
import type { OptimizationConfig } from '../src/config/optimization-config.js';
import type { PrecisionReferenceMatchInput, PrecisionReferenceRule } from '../src/library-package/precision-reference.js';
import { ModelBudget } from '../src/model/model-budget.js';
import { TestingStore } from '../src/storage/testing-store.js';

type Body = { model: string; messages: Array<{ role: string; content: string }>; tools?: unknown; tool_choice?: unknown;
  thinking?: unknown; reasoning_effort?: unknown; max_tokens?: number; stream: boolean };
type Context = { mapping_id: string; libraries: Array<{ role: string; library: string; symbol: string; asset_id?: string }>;
  evidence: { key: string; source: string; detail: string }[]; unresolved: string[] };
function interfaces(body: Body): Context[] {
  return JSON.parse(body.messages.find(message => message.role === 'user')!.content).interfaces;
}
function draft(body: Body) {
  return { baselines: interfaces(body).map(row => {
    const square = row.mapping_id === 'm-square_i16';
    const color = row.mapping_id === 'm-color_count';
    return {
      mapping_id: row.mapping_id, reference_rule: color ? '若三个通道都满足范围，逐像素计数；通道组合规则待核对。' :
        square ? '用整数运算独立计算输入的平方。' : '该接口的计算公式尚未提供。',
      summary: color ? { operation: 'RGB 范围计数', reference: '若三个通道都在范围内则计数，通道组合规则待核对。',
        pass: '计数与独立计算结果相等。' } : square ?
        { operation: '逐项平方', reference: '把每个输入独立相乘；溢出情况待核对。', pass: '每个输出等于参考值。' } :
        { operation: '操作待确认', reference: '该接口的计算公式尚未提供。', pass: '数值比较规则和阈值尚未提供。' },
      summary_semantic_evidence: row.evidence.filter(item => item.source.includes('文档') && item.detail.includes('Square each element')).map(item => item.key),
      summary_criterion_evidence: row.evidence.filter(item => item.source.includes('文档') && item.detail.includes('Square each element')).map(item => item.key),
      outputs: ['逐项核对输出缓冲区。'], pass_criteria: ['逐项比较整数结果。'],
      evidence: row.evidence.map(item => item.key), unresolved: color ? ['三个颜色通道是全部满足还是分别计数，仍待核对。'] :
        square ? ['整数溢出语义待核对。'] : ['该接口的计算公式及数值比较规则待核对。'],
    };
  }).reverse() };
}
function sse(res: http.ServerResponse, text: string, reason = 'stop') {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'offline-request' });
  const send = (delta: object, finish_reason: string | null) => res.write('data: ' +
    JSON.stringify({ id: 'fixture', model: 'deepseek-flash', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
  send({ role: 'assistant', reasoning_content: 'private reasoning; never an oracle rule' }, null);
  send({ content: text.slice(0, 18) }, null);
  send({ content: text.slice(18) }, null);
  send({}, reason);
  res.write('data: {"choices":[],"usage":{"prompt_tokens":80,"completion_tokens":30,"total_tokens":110}}\n\n');
  res.end('data: [DONE]\n\n');
}

test('one-shot planner uses the configured thinking model and validates fixed per-interface evidence at the HTTP boundary', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'precision-oracle-http-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const assets = new TestingAssetService(new TestingStore(root));
  const asset = assets.create({ name: 'Math comparison' });
  async function* bytes(text: string) { yield Buffer.from(text); }
  const headerText = [
    '/** @brief Square each element using integer arithmetic. For valid inputs that fit the output, each output equals the mathematical square exactly. */',
    'void square_i16(const int *x, int *out);',
    '// The next declaration has no associated documentation.',
    'void mystery(const int *x, int *out);',
    '/** @return Nonzero on failure. */',
    'int status_only(const int *x, int *out);',
    '/** @brief Count RGB pixels within a range. */',
    'void color_count(const int *x, int *out);',
    '/** unrelated-private-header-text */',
    'void unrelated(void);',
  ].join('\n');
  await assets.upload(asset.asset_id, 'include/math.h', bytes(headerText));
  await assets.upload(asset.asset_id, 'lib/math.a', bytes('fixture'));
  const pinned = await assets.finalize(asset.asset_id, { entry_path: 'lib/math.a' });
  const items = ['square_i16', 'mystery', 'status_only', 'color_count'].map(name => ({ mapping_id: 'm-' + name, function_name: name }));
  const commit = '1'.repeat(40);
  const inventory = { project_id: 'p', inventory_id: 'inventory', digest: 'digest', source_commit: commit,
    asset_digests: { [asset.asset_id]: pinned.sha256 }, entries: items.flatMap(item => [
      { entry_id: item.mapping_id, asset_id: asset.asset_id, function_name: item.function_name, source_kind: 'LIBRARY_ASSET', header: 'include/math.h', evidence: [] },
      { entry_id: 'source-' + item.mapping_id, function_name: item.function_name, source_kind: 'PROJECT_SOURCE',
        header: 'include/kernel.h', signature: 'void ' + item.function_name + '(const int *x, int *out);', evidence: [] },
    ]) } as unknown as PrecisionInventory;
  const mappings = items.map(item => ({ ...item, inventory_id: inventory.inventory_id, members: [
    { entry_id: 'source-' + item.mapping_id, function_name: item.function_name, library_name: 'Math candidate' }, { entry_id: item.mapping_id,
    function_name: item.function_name, library_name: asset.name, asset_id: asset.asset_id }] })) as unknown as PrecisionMapping[];
  const work = { project_id: 'p', model: 'deepseek-flash', source_commit: commit, work_id: 'w', asset_ids: [asset.asset_id],
    asset_digests: inventory.asset_digests, baseline_asset_ids: [asset.asset_id], inventory_id: inventory.inventory_id,
    inventory_digest: inventory.digest, items } as unknown as PrecisionWork;
  const config = { model: { model_id: work.model, endpoint: 'https://api.deepseek.com/v1', api_key: 'fixture-secret',
    max_output_tokens: 16384, deepseek_thinking: { 'deepseek-flash': { enabled: true, effort: 'high' } }, timeout_ms: 5000 } } as OptimizationConfig;
  const input = { dataDir: root, project: { project_id: 'p' } as ProjectRecord, assets, inventory, mappings, work, config };
  const reviewedRule: PrecisionReferenceRule = {
    id: 'fixture-square-reference', revision: 'r1', scope: '所选源码与精确固定比较库的合法整数输入。',
    criterion_origin: 'LOCAL', criterion_scope: '只比较合法输入目标 ROI。',
    summary: { operation: '逐项平方', reference: '每个输入独立相乘。', pass: '目标 ROI 每项与参考值相等。' },
    reference_rule: '用整数运算计算每个输入的平方。', outputs: ['目标 ROI 内的输出。'],
    pass_criteria: ['CorePilot 本地判据：逐项精确相等。'],
    evidence: [{ source: '已审手册', path: 'manual.pdf', detail: 'fixture-details-kept-locally' }],
    unresolved: ['目标类型溢出行为另行核对。'],
    examples: [{ name: 'small fixture', symbol: 'square_i16', roi: { width: 1, height: 1 },
      src_step_bytes: 1, dst_step_bytes: 1, src_bytes: [231], expected_roi_rows: [[232]] }],
  };
  const headerDigest = createHash('sha256').update(headerText).digest('hex');
  const fixtureMatcher = ({ source, comparison }: PrecisionReferenceMatchInput): PrecisionReferenceRule | undefined =>
    source.commit === commit && source.header_path === 'include/kernel.h' && source.symbol === 'square_i16' &&
    source.signature === 'void square_i16(const int *x, int *out);' && comparison.asset_digest === pinned.sha256 &&
    comparison.header_sha256 === headerDigest && comparison.symbol === 'square_i16' &&
    comparison.signature === 'void square_i16(const int *x, int *out);' ? structuredClone(reviewedRule) : undefined;
  const requests: Body[] = [];
  let reply = (body: Body, res: http.ServerResponse) => sse(res, JSON.stringify(draft(body)));
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    reply(body, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const loopback = 'http://127.0.0.1:' + address.port + '/v1/chat/completions';
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  // Exercise Pi's actual DeepSeek payload builder and HTTP client. Route every fetch to loopback only.
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), 'https://api.deepseek.com/v1/chat/completions');
    assert.equal(init.redirect, 'error');
    return nativeFetch(loopback, init);
  });
  const savedProxy = process.env.COREPILOT_MODEL_PROXY;
  const savedKey = process.env.COREPILOT_MODEL_API_KEY;
  process.env.COREPILOT_MODEL_API_KEY = 'fixture-secret';
  delete process.env.COREPILOT_MODEL_PROXY;
  t.after(() => {
    if (savedProxy !== undefined) process.env.COREPILOT_MODEL_PROXY = savedProxy;
    if (savedKey !== undefined) process.env.COREPILOT_MODEL_API_KEY = savedKey;
    else delete process.env.COREPILOT_MODEL_API_KEY;
  });

  await t.test('one streamed completion covers all interfaces and retains grounded summaries and uncertainty', async () => {
    const { baselines } = await planPrecisionOracles(input);
    assert.equal(requests.length, 1);
    const body = requests[0];
    assert.deepEqual(body.thinking, { type: 'enabled' });
    assert.equal(body.reasoning_effort, 'high');
    assert.equal(body.model, 'deepseek-flash');
    assert.equal(body.max_tokens, 16384);
    assert.equal(body.stream, true);
    assert.equal(body.tools, undefined);
    assert.equal(body.tool_choice, undefined);
    assert.deepEqual(interfaces(body)[0].libraries, [
      { role: 'candidate', library: 'Math candidate', symbol: 'square_i16' },
      { role: 'comparison', library: 'Math comparison', symbol: 'square_i16', asset_id: asset.asset_id },
    ]);
    assert.doesNotMatch(JSON.stringify(body.messages), /unrelated-private-header-text|fixture-secret/);
    const system = body.messages.find(message => message.role === 'system')!.content;
    assert.match(system, /summary_semantic_evidence/);
    assert.match(system, /summary_criterion_evidence/);
    assert.match(system, /独立计算/);
    assert.deepEqual(baselines.map(row => row.mapping_id), items.map(row => row.mapping_id));
    assert.equal(baselines[0].reference_rule, '用整数运算独立计算输入的平方。');
    assert.deepEqual(baselines[0].summary, { operation: '逐项平方', reference: '把每个输入独立相乘；溢出情况待核对。',
      pass: '每个输出等于参考值。' });
    assert.deepEqual(baselines[0].criterion_provenance, { source: 'DOCUMENTATION_CITED', review: 'MODEL_PROPOSAL' });
    assert.ok(baselines[0].unresolved.includes('整数溢出语义待核对。'));
    const doc = baselines[0].evidence.find(item => item.source.includes('文档'))!;
    assert.equal(doc.path, 'include/math.h'); assert.equal(doc.line, 1);
    assert.match(doc.detail, /Square each element/);
    assert.ok(doc.detail.includes(asset.asset_id));
    assert.equal(baselines[1].reference_rule, '该接口的计算公式尚未提供。');
    assert.ok(baselines[1].unresolved.length);
    assert.ok(baselines[2].evidence.some(item => item.source.includes('文档') && item.detail.includes('Nonzero on failure')));
    for (const row of baselines.slice(1, 3)) {
      assert.deepEqual(row.summary, { operation: '操作待确认', reference: '该接口的计算公式尚未提供。',
        pass: '数值比较规则和阈值尚未提供。' });
      assert.equal(row.reference_rule, '该接口的计算公式尚未提供。');
      assert.deepEqual(row.criterion_provenance, { source: 'LOCAL', review: 'MODEL_PROPOSAL' });
      assert.ok(row.unresolved.length > 0);
    }
    assert.deepEqual(baselines[3].summary, { operation: 'RGB 范围计数',
      reference: '若三个通道都在范围内则计数，通道组合规则待核对。', pass: '计数与独立计算结果相等。' });
    assert.ok(baselines[3].unresolved.includes('三个颜色通道是全部满足还是分别计数，仍待核对。'));
    assert.ok(baselines.every(row => !('summary_semantic_evidence' in row) && !('summary_criterion_evidence' in row)));
    const receipts = await fs.readdir(path.join(root, 'model-usage'));
    assert.equal(receipts.length, 1);
    const observation = JSON.parse(await fs.readFile(path.join(root, 'model-usage', receipts[0]), 'utf8')).observation;
    assert.equal(observation.request_count, 1);
    assert.equal(observation.usage.total_tokens, 110);
  });

  await t.test('an uncited numerical criterion retains its local provenance and the concrete missing threshold', async () => {
    const before = requests.length;
    reply = (body, res) => {
      const result = draft(body);
      const row = result.baselines.find(item => item.mapping_id === 'm-square_i16')!;
      row.summary.pass = '每个输出与参考值的绝对误差不超过 0.01。';
      row.summary_criterion_evidence = [];
      row.unresolved.push('建议阈值需要人工确认。');
      Object.assign(row, { criterion_scope: '合法输入的目标 ROI 内逐项比较。' });
      sse(res, JSON.stringify(result));
    };
    const { baselines } = await planPrecisionOracles(input);
    assert.equal(requests.length - before, 1);
    assert.equal(baselines[0].summary?.pass, '每个输出与参考值的绝对误差不超过 0.01。');
    assert.deepEqual(baselines[0].criterion_provenance, { source: 'LOCAL', review: 'MODEL_PROPOSAL',
      scope: '合法输入的目标 ROI 内逐项比较。' });
    assert.ok(baselines[0].unresolved.includes('建议阈值需要人工确认。'));
  });

  await t.test('standalone source labels do not hide concrete conditions or unresolved rules', async () => {
    const before = requests.length;
    reply = (body, res) => {
      const result = draft(body);
      const row = result.baselines.find(item => item.mapping_id === 'm-color_count')!;
      row.summary.reference = '拟按：若三个通道均在范围内则计数；通道组合规则待核对。';
      row.summary.pass = '建议：仅对已确认的通道组合逐项比较计数。';
      sse(res, JSON.stringify(result));
    };
    const { baselines } = await planPrecisionOracles(input);
    assert.equal(requests.length - before, 1);
    assert.equal(baselines[3].summary?.reference, '若三个通道均在范围内则计数；通道组合规则待核对。');
    assert.equal(baselines[3].summary?.pass, '仅对已确认的通道组合逐项比较计数。');
    assert.ok(baselines[3].unresolved.some(gap => gap.includes('三个颜色通道')));
  });

  await t.test('a cited signature cannot supply semantic or criterion evidence', async () => {
    const before = requests.length;
    reply = (body, res) => {
      const result = draft(body);
      const row = result.baselines.find(item => item.mapping_id === 'm-square_i16')!;
      const signature = interfaces(body).find(item => item.mapping_id === row.mapping_id)!.evidence.find(item => item.source.includes('仅签名'))!;
      row.summary_semantic_evidence = [signature.key];
      row.summary_criterion_evidence = [signature.key];
      sse(res, JSON.stringify(result));
    };
    const { baselines } = await planPrecisionOracles(input);
    assert.equal(requests.length - before, 1);
    assert.equal(baselines[0].summary?.operation, '逐项平方');
    assert.equal(baselines[0].summary?.reference, '把每个输入独立相乘；溢出情况待核对。');
    assert.equal(baselines[0].summary?.pass, '每个输出等于参考值。');
    assert.equal(baselines[0].reference_rule, '用整数运算独立计算输入的平方。');
    assert.deepEqual(baselines[0].criterion_provenance, { source: 'LOCAL', review: 'MODEL_PROPOSAL' });
    assert.ok(baselines[0].unresolved.includes('整数溢出语义待核对。'));
  });

  await t.test('a signature cannot turn a proposed criterion into a published rule', async () => {
    const before = requests.length;
    reply = (body, res) => {
      const result = draft(body);
      const row = result.baselines.find(item => item.mapping_id === 'm-square_i16')!;
      const signature = interfaces(body).find(item => item.mapping_id === row.mapping_id)!.evidence.find(item => item.source.includes('仅签名'))!;
      row.summary_criterion_evidence = [signature.key];
      sse(res, JSON.stringify(result));
    };
    const { baselines } = await planPrecisionOracles(input);
    assert.equal(requests.length - before, 1);
    assert.equal(baselines[0].summary?.reference, '把每个输入独立相乘；溢出情况待核对。');
    assert.equal(baselines[0].summary?.pass, '每个输出等于参考值。');
    assert.deepEqual(baselines[0].criterion_provenance, { source: 'LOCAL', review: 'MODEL_PROPOSAL' });
  });

  await t.test('reference preview is read-only and does not dispatch to the model', async () => {
    const before = requests.length;
    const preview = await previewPrecisionOracleReferences(input);
    assert.equal(requests.length, before);
    assert.deepEqual(preview, items.map(item => ({ mapping_id: item.mapping_id })));
  });

  await t.test('one mixed request confirms the pinned profile and retains authoritative details locally', async () => {
    const before = requests.length;
    reply = (body, res) => {
      const ordinary = draft(body).baselines.filter(item => item.mapping_id !== 'm-square_i16');
      sse(res, JSON.stringify({ baselines: [...ordinary,
        { mapping_id: 'm-square_i16', profile_id: reviewedRule.id, profile_revision: reviewedRule.revision }] }));
    };
    const { baselines } = await planPrecisionOracles(input, { matchReferenceRule: fixtureMatcher });
    assert.equal(requests.length - before, 1);
    const sent = interfaces(requests.at(-1)!);
    const square = sent.find(row => row.mapping_id === 'm-square_i16')!;
    const profile = (square as Context & { reviewed_reference: Record<string, unknown> }).reviewed_reference;
    assert.equal(profile.id, reviewedRule.id);
    assert.equal(profile.revision, reviewedRule.revision);
    assert.equal(profile.reference_rule, reviewedRule.reference_rule);
    assert.equal(profile.criterion_scope, reviewedRule.criterion_scope);
    assert.deepEqual(profile.evidence, [{ source: '已审手册', path: 'manual.pdf' }]);
    assert.doesNotMatch(JSON.stringify(square), /src_bytes|expected_roi_rows|fixture-details-kept-locally/);
    assert.ok(sent.filter(row => row.mapping_id !== 'm-square_i16').every(row => !('reviewed_reference' in row)));
    const baseline = baselines[0];
    assert.deepEqual(baseline.summary, reviewedRule.summary);
    assert.equal(baseline.reference_rule, reviewedRule.reference_rule);
    assert.deepEqual(baseline.outputs, reviewedRule.outputs);
    assert.deepEqual(baseline.pass_criteria, reviewedRule.pass_criteria);
    assert.deepEqual(baseline.criterion_provenance, { source: 'LOCAL', review: 'REVIEWED_PROFILE', scope: reviewedRule.criterion_scope });
    assert.deepEqual(baseline.reference_profile, { id: reviewedRule.id, revision: reviewedRule.revision, scope: reviewedRule.scope,
      matches: [{ source_symbol: 'square_i16', comparison_symbol: 'square_i16', comparison_asset_id: asset.asset_id }],
      examples: reviewedRule.examples });
    assert.ok(baseline.evidence.some(item => item.detail === 'fixture-details-kept-locally'));
    assert.ok(baseline.unresolved.includes('目标类型溢出行为另行核对。'));
    assert.deepEqual(baselines.slice(1).map(row => row.mapping_id), items.slice(1).map(item => item.mapping_id));
  });

  await t.test('an entirely profiled batch needs only one confirmation per mapping', async () => {
    const before = requests.length;
    const selected = [items[0], items[3]];
    const matchTwo = (candidate: PrecisionReferenceMatchInput): PrecisionReferenceRule | undefined => {
      const square = fixtureMatcher(candidate);
      if (square) return square;
      return candidate.source.symbol === 'color_count' && candidate.comparison.symbol === 'color_count' &&
        candidate.comparison.asset_digest === pinned.sha256 && candidate.comparison.header_sha256 === headerDigest
        ? { ...structuredClone(reviewedRule), id: 'fixture-color-reference', revision: 'r2' } : undefined;
    };
    reply = (body, res) => {
      const confirmations = interfaces(body).map(row => {
        const profile = (row as Context & { reviewed_reference: { id: string; revision: string } }).reviewed_reference;
        return { mapping_id: row.mapping_id, profile_id: profile.id, profile_revision: profile.revision };
      });
      sse(res, JSON.stringify({ baselines: confirmations.reverse() }));
    };
    const { baselines } = await planPrecisionOracles({ ...input, work: { ...work, items: selected },
      mappings: [mappings[0], mappings[3]] }, { matchReferenceRule: matchTwo });
    assert.equal(requests.length - before, 1);
    assert.deepEqual(baselines.map(row => [row.mapping_id, row.reference_profile?.id, row.reference_profile?.revision]), [
      ['m-square_i16', 'fixture-square-reference', 'r1'], ['m-color_count', 'fixture-color-reference', 'r2'],
    ]);
  });

  await t.test('a changed source signature does not inherit the matched profile', async () => {
    const before = requests.length;
    const changedInventory = { ...inventory, entries: inventory.entries.map(entry => entry.entry_id === 'source-m-square_i16'
      ? { ...entry, signature: 'void square_i16(const int *x, short *out);' } : entry) };
    reply = (body, res) => sse(res, JSON.stringify(draft(body)));
    const { baselines } = await planPrecisionOracles({ ...input, inventory: changedInventory }, { matchReferenceRule: fixtureMatcher });
    assert.equal(requests.length - before, 1);
    assert.equal(baselines[0].reference_profile, undefined);
    assert.equal(baselines[0].criterion_provenance?.review, 'MODEL_PROPOSAL');
  });

  for (const bad of ['wrong id', 'wrong revision', 'full replacement', 'profile on unmatched row']) {
    await t.test('mixed profile request rejects ' + bad + ' without retry', async () => {
      const before = requests.length;
      reply = (body, res) => {
        const all = draft(body).baselines;
        const ordinary = all.filter(item => item.mapping_id !== 'm-square_i16' &&
          (bad !== 'profile on unmatched row' || item.mapping_id !== 'm-mystery'));
        const confirmation = { mapping_id: 'm-square_i16', profile_id: bad === 'wrong id' ? 'other' : reviewedRule.id,
          profile_revision: bad === 'wrong revision' ? 'other' : reviewedRule.revision };
        const replacement = bad === 'full replacement' ? all.find(item => item.mapping_id === 'm-square_i16')! : confirmation;
        const fabricated = bad === 'profile on unmatched row'
          ? [{ mapping_id: 'm-mystery', profile_id: reviewedRule.id, profile_revision: reviewedRule.revision }] : [];
        sse(res, JSON.stringify({ baselines: [...ordinary, replacement, ...fabricated] }));
      };
      await assert.rejects(planPrecisionOracles(input, { matchReferenceRule: fixtureMatcher }));
      assert.equal(requests.length - before, 1);
    });
  }

  await t.test('other comparison libraries in a matched mapping do not inherit the profile', async () => {
    const extra = assets.create({ name: 'Unmatched comparison' });
    await assets.upload(extra.asset_id, 'include/extra.h', bytes('void square_i16(const int *x, int *out);'));
    await assets.upload(extra.asset_id, 'lib/extra.a', bytes('other library'));
    const extraPinned = await assets.finalize(extra.asset_id, { entry_path: 'lib/extra.a' });
    const extraInventory = { ...inventory, asset_digests: { ...inventory.asset_digests, [extra.asset_id]: extraPinned.sha256 },
      entries: [...inventory.entries, { entry_id: 'extra-square', asset_id: extra.asset_id, function_name: 'square_i16',
        source_kind: 'LIBRARY_ASSET', header: 'include/extra.h', evidence: [] }] } as PrecisionInventory;
    const extraMappings = mappings.map(mapping => mapping.mapping_id === 'm-square_i16' ? { ...mapping, members: [...mapping.members,
      { entry_id: 'extra-square', function_name: 'square_i16', library_name: 'Unmatched comparison', asset_id: extra.asset_id }] } : mapping);
    const extraWork = { ...work, asset_ids: [...work.asset_ids, extra.asset_id], baseline_asset_ids: [...work.baseline_asset_ids, extra.asset_id],
      asset_digests: extraInventory.asset_digests! };
    const before = requests.length;
    reply = (body, res) => sse(res, JSON.stringify({ baselines: [...draft(body).baselines.filter(item => item.mapping_id !== 'm-square_i16'),
      { mapping_id: 'm-square_i16', profile_id: reviewedRule.id, profile_revision: reviewedRule.revision }] }));
    const { baselines } = await planPrecisionOracles({ ...input, inventory: extraInventory, mappings: extraMappings, work: extraWork },
      { matchReferenceRule: fixtureMatcher });
    assert.equal(requests.length - before, 1);
    assert.deepEqual(baselines[0].reference_profile?.matches, [{ source_symbol: 'square_i16', comparison_symbol: 'square_i16',
      comparison_asset_id: asset.asset_id }]);
    assert.ok(baselines[0].unresolved.some(gap => gap.includes('Unmatched comparison') && gap.includes('未匹配')));
  });

  for (const status of [429, 500, 503, 307]) {
    await t.test('HTTP ' + status + ' makes exactly one HTTP request', async () => {
      const before = requests.length;
      reply = (_body, res) => { res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '0', location: loopback });
        res.end('{"error":{"message":"offline failure"}}'); };
      await assert.rejects(planPrecisionOracles(input));
      assert.equal(requests.length - before, 1);
    });
  }
  for (const kind of ['cross-mapping citation', 'fabricated citation', 'cross-mapping summary citation', 'uncited summary evidence',
    'missing summary', 'missing summary evidence', 'blank summary', 'empty summary label', 'generic placeholder', 'generic evidence placeholder', 'multiline summary', 'long summary',
    'missing mapping', 'duplicate mapping', 'blank output', 'malformed JSON', 'truncated']) {
    await t.test(kind + ' fails without a model repair request', async () => {
      const before = requests.length;
      reply = (body, res) => {
        const result = draft(body);
        const [one, two] = result.baselines;
        if (kind === 'cross-mapping citation') one.evidence = two.evidence;
        if (kind === 'fabricated citation') one.evidence = ['made-up'];
        if (kind === 'cross-mapping summary citation') one.summary_semantic_evidence = two.evidence;
        if (kind === 'uncited summary evidence') {
          const key = one.evidence.at(-1)!;
          one.evidence = one.evidence.slice(0, 1);
          one.summary_semantic_evidence = [key];
        }
        if (kind === 'missing summary') Reflect.deleteProperty(one, 'summary');
        if (kind === 'missing summary evidence') Reflect.deleteProperty(one, 'summary_semantic_evidence');
        if (kind === 'blank summary') one.summary.operation = '  ';
        if (kind === 'empty summary label') one.summary.reference = '拟按：';
        if (kind === 'generic placeholder') one.summary.reference = '若计算规则可用，再独立计算参考值。';
        if (kind === 'generic evidence placeholder') one.summary.pass = '本次证据未明确。';
        if (kind === 'multiline summary') one.summary.reference = '第一行\n第二行';
        if (kind === 'long summary') one.summary.operation = '字'.repeat(49);
        if (kind === 'missing mapping') result.baselines.pop();
        if (kind === 'duplicate mapping') two.mapping_id = one.mapping_id;
        if (kind === 'blank output') one.outputs = ['  '];
        sse(res, kind === 'malformed JSON' ? '{}' + JSON.stringify(result) : JSON.stringify(result), kind === 'truncated' ? 'length' : 'stop');
      };
      await assert.rejects(planPrecisionOracles(input));
      assert.equal(requests.length - before, 1);
    });
  }
  await t.test('a single selected mapping sends only its own evidence', async () => {
    const before = requests.length;
    reply = (body, res) => sse(res, JSON.stringify(draft(body)));
    const { baselines } = await planPrecisionOracles({ ...input, work: { ...work, items: work.items.slice(0, 1) }, mappings: mappings.slice(0, 1) });
    assert.equal(requests.length - before, 1);
    assert.deepEqual(baselines.map(row => row.mapping_id), [items[0].mapping_id]);
    assert.doesNotMatch(JSON.stringify(interfaces(requests.at(-1)!)), /mystery|status_only|color_count/);
  });
  await t.test('in-flight owner cancellation aborts a request waiting for headers', async () => {
    const before = requests.length;
    const controller = new AbortController();
    let arrived!: () => void;
    const pending = new Promise<void>(resolve => { arrived = resolve; });
    reply = () => arrived();
    const result = planPrecisionOracles({ ...input, signal: controller.signal });
    await pending;
    controller.abort(new Error('offline owner cancelled'));
    await assert.rejects(result, /offline owner cancelled/);
    assert.equal(requests.length - before, 1);
  });
  await t.test('cancellation and project budget denial before sending make zero HTTP requests', async () => {
    const before = requests.length;
    await assert.rejects(planPrecisionOracles({ ...input, signal: AbortSignal.abort() }));
    const budget = new ModelBudget(root);
    try { budget.configure('p', 0, null); } finally { budget.close(); }
    await assert.rejects(planPrecisionOracles(input), /预算/);
    assert.equal(requests.length, before);
  });
});
