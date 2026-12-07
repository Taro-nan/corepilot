import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiClient } from '../src/client/api-client.js';
import { loadOptimizationConfig } from '../src/config/optimization-config.js';
import type { ValidationGenerationRecord } from '../src/contracts/validation-assets.js';
import { startWebFixture } from './web-fixture.js';

test('stream progress distinguishes headers, reasoning, and tool arguments without exposing private content', { timeout: 30000 }, async () => {
  const opened = Promise.withResolvers<void>();
  let stream: http.ServerResponse | undefined;
  const model = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      stream = response;
      response.setHeader('content-type', 'text/event-stream');
      response.setHeader('x-request-id', 'fixture-header-id');
      response.flushHeaders();
      opened.resolve();
    });
  });
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
  const address = model.address(); assert.ok(address && typeof address === 'object');
  const f = await startWebFixture();
  let generationId = '', projectId = '';
  try {
    const project = f.projects.add({ name: 'Stream progress', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    projectId = project.project_id;
    const discovered = await f.projects.discover(projectId, 'kernel');
    const pkg = discovered.evidence.generated, target = discovered.targets[0].target_id;
    f.readyValidation(project, pkg.package_id, pkg.version, target);
    const config = loadOptimizationConfig(f.configPath).config;
    config.model.endpoint = `http://127.0.0.1:${address.port}/v1`;
    const started = await f.projects.validationAssets.startGeneration(project, config, pkg.package_id, pkg.version, target, 'correctness');
    generationId = started.generation_id;
    const api = new ApiClient(f.url, { token: f.token });
    const endpoint = `validation-assets/${pkg.package_id}/${pkg.version}/${target}/generations/${generationId}`;
    const read = () => api.projectAction(projectId, endpoint) as Promise<ValidationGenerationRecord>;
    const waitFor = async (predicate: (record: ValidationGenerationRecord) => boolean, description: string) => {
      for (let i = 0; i < 150; i++) {
        const record = await read();
        if (predicate(record)) return record;
        await delay(20);
      }
      throw new Error(`No ${description} reached the generation API.`);
    };
    const waitForCount = async (min: number) => {
      for (let i = 0; i < 150; i++) {
        const record = await read();
        const count = /模型正在生成工具调用，已接收 (\d+) 个字符/.exec(record.message);
        if (count && Number(count[1]) >= min) return { record, count: Number(count[1]) };
        await delay(20);
      }
      throw new Error('No streamed tool-argument progress reached the generation API.');
    };
    await opened.promise;
    const sendDelta = (delta: object) => stream!.write(`data: ${JSON.stringify({ id: 'stream-fixture', model: 'fixture-model', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    const headers = await waitFor(record => record.model.request_id === 'fixture-header-id', 'response headers');
    assert.equal(headers.phase, 'CALLING_MODEL');
    assert.equal(headers.model.response_model, undefined);
    assert.doesNotMatch(headers.message, /推理|接收.*工具调用/);

    sendDelta({ role: 'assistant' });
    const metadata = await waitFor(record => record.model.response_model === 'fixture-model', 'first response metadata');
    assert.equal(metadata.message, '已收到模型响应数据，等待内容或工具调用');
    sendDelta({ reasoning_content: '' });
    await delay(100);
    assert.equal((await read()).message, metadata.message, 'an empty reasoning field is not reported as activity');
    sendDelta({ reasoning_content: 'PRIVATE_REASONING_SENTINEL' });
    const thinking = await waitFor(record => /已收到模型推理片段/.test(record.message), 'reasoning activity');
    assert.doesNotMatch(JSON.stringify(thinking), /PRIVATE_REASONING_SENTINEL/);
    assert.doesNotMatch(thinking.message, /\d|字符|tokens?/i);
    assert.equal(thinking.model.usage?.output_tokens, null);
    sendDelta({ reasoning_content: 'PRIVATE_REASONING_BURST_ONE' });
    sendDelta({ reasoning_content: 'PRIVATE_REASONING_BURST_TWO' });
    await delay(150);
    const throttledThinking = await read();
    assert.equal(throttledThinking.updated_at, thinking.updated_at, 'rapid reasoning chunks are sampled');
    assert.doesNotMatch(JSON.stringify(throttledThinking), /PRIVATE_REASONING/);
    await delay(1050);
    sendDelta({ reasoning_content: 'PRIVATE_REASONING_LATER' });
    const laterThinking = await waitFor(record => record.updated_at !== thinking.updated_at, 'sampled reasoning activity');
    assert.equal(laterThinking.message, thinking.message);
    assert.doesNotMatch(JSON.stringify(laterThinking), /PRIVATE_REASONING/);

    sendDelta({ content: 'PRIVATE_PREAMBLE_SENTINEL' });
    const firstPart = '{"status":"needs_input","generation_notes":"PRIVATE_ARGUMENT_SENTINEL';
    let preamble: ValidationGenerationRecord | undefined;
    for (let i = 0; i < 150; i++) {
      const record = await read();
      if (/模型正在输出，已接收 \d+ 个字符/.test(record.message)) { preamble = record; break; }
      await delay(20);
    }
    assert.ok(preamble, 'text-only progress reaches the generation API');
    assert.doesNotMatch(preamble.message, /PRIVATE_REASONING|PRIVATE_PREAMBLE/);
    sendDelta({ tool_calls: [{ index: 0, id: 'call-stream', type: 'function', function: { name: 'submit_validation_draft', arguments: '' } }] });
    const toolStart = await waitFor(record => record.message === '模型已开始生成工具调用，等待参数完成', 'tool-call start');
    assert.doesNotMatch(JSON.stringify(toolStart), /PRIVATE_REASONING|PRIVATE_PREAMBLE|PRIVATE_ARGUMENT/);
    sendDelta({ tool_calls: [{ index: 0, function: { arguments: firstPart } }] });
    const first = await waitForCount(firstPart.length);
    assert.equal(first.count, firstPart.length, 'preamble characters are not counted as tool arguments');
    assert.equal(first.record.phase, 'RECEIVING');
    const frame = (part: string) => stream!.write(`data: ${JSON.stringify({ id: 'stream-fixture', model: 'fixture-model', choices: [{ index: 0,
      delta: { tool_calls: [{ index: 0, function: { arguments: part } }] }, finish_reason: null }] })}\n\n`);
    const second = 'x'.repeat(20), third = 'y'.repeat(20), fourth = 'z'.repeat(20);
    frame(second); frame(third);
    sendDelta({ reasoning_content: 'PRIVATE_REASONING_AFTER_TOOL_START' });
    await delay(150);
    assert.equal((await read()).message, first.record.message, 'rapid chunks are sampled');
    await delay(1050);
    frame(fourth);
    const next = await waitForCount(firstPart.length + second.length + third.length + fourth.length);
    assert.equal(next.count, firstPart.length + second.length + third.length + fourth.length);
    for (const record of [first.record, next.record]) assert.doesNotMatch(record.message, /PRIVATE_REASONING|PRIVATE_PREAMBLE|PRIVATE_ARGUMENT|x{10}|y{10}|z{10}/);
    frame('","blockers":["ABI not proven"]}');
    stream!.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
    stream!.end('data: [DONE]\n\n');
    await assert.rejects(f.projects.validationAssets.generations.wait(projectId, generationId), /ABI not proven/);
    const settled = await read();
    assert.doesNotMatch(JSON.stringify(settled), /PRIVATE_REASONING|PRIVATE_PREAMBLE|PRIVATE_ARGUMENT/);
    assert.equal(settled.model.usage?.output_tokens, null);
  } finally {
    if (generationId) {
      try { f.projects.validationAssets.generations.cancel(projectId, generationId); } catch { /* Already settled. */ }
    }
    stream?.destroy();
    await f.close();
    await new Promise<void>(resolve => model.close(() => resolve()));
  }
});

test('the configured model timeout starts after the precision queue releases', { timeout: 30000 }, async () => {
  const f = await startWebFixture();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    const project = f.projects.add({ name: 'Queued model timeout', repository_root: f.repo, config_path: f.configPath, source_branch: 'main' });
    const discovered = await f.projects.discover(project.project_id, 'kernel');
    const pkg = discovered.evidence.generated, target = discovered.targets[0].target_id;
    const asset = f.testing.assets.create({ name: 'queue-comparison', version: '1' });
    await f.testing.assets.upload(asset.asset_id, 'include/api.h', (async function* () { yield Buffer.from('int kernel(void);\n'); })());
    await f.testing.assets.upload(asset.asset_id, 'lib/comparison.so', (async function* () { yield Buffer.from('fixture'); })());
    await f.testing.assets.finalize(asset.asset_id, { entry_path: 'lib/comparison.so' });
    const inventory = await f.precisionAgent.inventory(project.project_id, [asset.asset_id]);
    const mapping = f.precisionAgent.mappings(project.project_id).find(item => item.members.some(member => member.function_name === 'kernel'))!;
    f.precisionAgent.confirmMapping(project.project_id, mapping.mapping_id);
    const selection = { inventory_id: inventory.inventory_id, mapping_id: mapping.mapping_id, asset_ids: [asset.asset_id], baseline_asset_ids: [asset.asset_id] };
    const runs = f.projects.validationAssets.generations;
    const first = runs.start({ project_id: project.project_id, package_id: pkg.package_id, package_version: pkg.version, target_id: 'queue-reservation',
      evaluator_digest: 'fixture', scope: 'correctness', model: { endpoint: 'http://fixture.invalid', requested_model: 'fixture', request_count: 0 } },
    async () => { entered.resolve(); await release.promise; return { kind: 'CORRECTNESS_PLAN' } as never; }, value => value, false, true);
    await entered.promise;
    const config = loadOptimizationConfig(f.configPath).config;
    config.model.timeout_ms = 1500;
    const before = f.modelRequests.planBodies.length;
    const queued = await f.projects.validationAssets.startGeneration(project, config, pkg.package_id, pkg.version, target,
      'correctness', 'CORRECTNESS_PLAN', 'queue timeout fixture', false, selection);
    assert.equal(queued.phase, 'QUEUED');
    await delay(1800);
    const stillQueued = runs.get(project.project_id, queued.generation_id);
    assert.equal(stillQueued.phase, 'QUEUED');
    assert.equal(stillQueued.model.request_count, 0);
    assert.equal(f.modelRequests.planBodies.length, before);
    release.resolve();
    await runs.wait(project.project_id, first.generation_id);
    const result = await runs.wait(project.project_id, queued.generation_id);
    assert.ok('kind' in result);
    assert.equal(runs.get(project.project_id, queued.generation_id).status, 'SUCCEEDED');
    assert.equal(f.modelRequests.planBodies.length, before + 1);
    assert.equal(config.model.timeout_ms, 1500);
  } finally { release.resolve(); await f.close(); }
});
