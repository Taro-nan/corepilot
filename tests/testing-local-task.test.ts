import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PrecisionAgentService } from '../src/application/precision-agent-service.js';
import { TestingService } from '../src/application/testing-service.js';
import { ValidationGenerationRuns } from '../src/application/validation-generation-runs.js';
import type { Measurement } from '../src/contracts/optimization-domain.js';
import type { TestingTaskDetails, TestingTaskRecord } from '../src/contracts/testing.js';
import { TestingStore, testingRequestIdentity } from '../src/storage/testing-store.js';
import { precisionAgentRoutes } from '../src/http/precision-agent-routes.js';

const control = { database_id: '11111111-1111-4111-8111-111111111111', data_root_id: '22222222-2222-4222-8222-222222222222' };
const originalId = 'testing:33333333-3333-4333-8333-333333333333';
const generationId = '44444444-4444-4444-8444-444444444444';
const workId = 'a'.repeat(64), repairId = 'b'.repeat(64), digest = 'c'.repeat(64);
const now = '2026-01-01T00:00:00.000Z';

function savedTask(): TestingTaskRecord {
  const ref = { package_id: 'fixture', package_version: '1', target_id: 'example' };
  const subject = (role: string) => ({ kind: 'binary', name: role, version: '1', artifact_path: `/fixture/${role}.so`,
    artifact_sha256: digest, library_paths: [], dependencies: [] });
  return { schema_version: 1, task_id: originalId, name: 'offline fixture', request_control_identity: control,
    input: { machine_id: 'machine', plan: ref, mode: 'correctness', candidate: { kind: 'binary', asset_id: 'candidate' },
      baseline: { kind: 'binary', asset_id: 'baseline' }, api_selection: { candidate: 'example', baseline: 'example' } },
    plan: { ref, function_name: 'example', package_digest: digest, evaluator: { id: 'fixture', version: '1', digest, qualification: 'DRAFT' },
      correctness: { definition: 'fixture', reference: { implementation: 'fixture', accumulation: 'f32' }, tolerance: { rule: 'exact', absolute: 0, relative: 0 } },
      build: { command: 'fixture', cwd: '.', artifact: 'fixture.so' }, code: { setup: true, correctness: true, performance: false, issues: [] },
      test_plan: { schema_version: 1, resources: { cpu_set: '0', numa_node: 0 }, sampling: { warmup_count: 0, sample_count: 1, order: 'paired' },
        seed: 1, inner_iterations: 1, timing_scope: 'kernel', candidate_api: 'example', baseline_api: 'example' },
      cases: [{ case_id: 'case-1', parameters: {}, threads: 1 }], workloads: [], note: 'fixture' },
    machine: { machine_id: 'machine', name: 'fixture', revision: 1, connection_key: digest, runner_id: null, hardware: null },
    subjects: { candidate: subject('CANDIDATE'), baseline: subject('BASELINE') },
    workspace: { run_root: '/fixture', logs_root: '/fixture/logs', assets_root: '/fixture/assets', runtime_root: '/fixture/runtime' },
    execution: { status: 'FAILED', phase: 'FINISHED', message: null, cancel_requested: false, submission_attempted: true, failure: null },
    correctness_execution: 'DUAL_V1', created_at: now, updated_at: now, formal_evidence: false } as unknown as TestingTaskRecord;
}

function fixture(captureCount = 1, captureSize = 1024 * 1024) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-local-task-'));
  const store = new TestingStore(root), task = savedTask();
  const captureRoot = path.join(store.taskRoot(originalId), 'precision-captures');
  fs.mkdirSync(captureRoot, { recursive: true });
  const outputBuffers = Array.from({ length: captureCount }, (_, index) => {
    const bytes = Buffer.alloc(captureSize, index + 7);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path.join(captureRoot, sha256 + '.bin'), bytes);
    return { name: `y${index}`, dtype: 'u8', byte_order: 'little', size: bytes.length, sha256, file_sha256: sha256 };
  });
  const captureFile = path.join(captureRoot, outputBuffers[0].sha256 + '.bin');
  const measurements = (['CANDIDATE', 'BASELINE'] as const).map(role => {
    const input = `/fixture/${role}.so`, fileId = { device: '1', inode: role === 'BASELINE' ? '1' : '2' };
    return { schema_version: 1, measurement_id: role, experiment_id: originalId, kind: 'CORRECTNESS_CASE', role,
      subject_id: 'case-1', sample_index: null, value: 'PASS', unit: null, validity: 'VALID', evaluator: null, recorded_at: now,
      domain_payload: { artifact_identity: { input_path: input, resolved_symbol_path: input, sha256: digest },
        runner_artifact_path_check: { planned_path: input, input_realpath: input, input_file_id: fileId,
          reported_paths: [{ field: 'input_path', path: input, realpath: input, file_id: fileId },
            { field: 'resolved_symbol_path', path: input, realpath: input, file_id: fileId }] },
        evaluator_binary_identity: { sha256: 'f'.repeat(64) },
        precision_call: { schema_version: 1, api: 'example', arguments: [], input_buffers: [], return_value: null,
          output_buffers: outputBuffers } } } as Measurement;
  });
  store.saveTask(task);
  assert.equal(store.saveResult({ task, status: null, commands: [], measurements, output: null, summary: {} as never, formal_evidence: false }), true);
  const testing = new TestingService({ dataDir: root, projects: { get() { throw new Error('unexpected project access'); } },
    machines: { resolve() { throw new Error('unexpected machine access'); } } });
  const generations = { list: () => [], get: () => ({ status: 'CANCELLED' }), cancel: () => { throw new Error('unexpected generation cancellation'); } };
  const projects = { validationAssets: { generations } };
  const precision = new PrecisionAgentService(root, projects as never, testing);
  const internal = precision as unknown as { preparationControl: () => typeof control; advanceRepair(id: string): Promise<void> };
  internal.preparationControl = () => control;
  store.createPrecisionRepair({ repair_id: repairId, work_id: workId, project_id: 'project', control_identity: control,
    phase: 'GENERATING', selection: { mapping_id: 'mapping' }, task_ids: [originalId], generation_id: generationId,
    created_at: now, updated_at: now } as never);
  store.createPrecisionWork({ schema_version: 1, work_id: workId, request_id: 'work', input_digest: digest, control_identity: control,
    project_id: 'project', machine_id: 'machine', branch: 'main', source_commit: null, configuration_digest: digest,
    inventory_id: 'inventory', inventory_digest: digest, asset_ids: ['baseline'], asset_digests: {}, baseline_asset_ids: ['baseline'],
    model: 'fixture', phase: 'STOPPED', stop_requested: true, build: {}, events: [], created_at: now, updated_at: now,
    items: [{ mapping_id: 'mapping', function_name: 'example', phase: 'RUNNING', message: '', task_ids: { baseline: originalId },
      repair_ids: { baseline: repairId }, analysis: {}, results: {} }] } as never);
  return { root, store, task, testing, projects, precision, internal, captureFile, close: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('task-only reads retain the local status projection and full details recheck captured evidence', () => {
  const f = fixture();
  try {
    assert.deepEqual(f.testing.localTask(originalId), f.testing.localDetails(originalId).task);
    const original = f.testing.localDetails(originalId);
    assert.equal(original.summary.cross_library_correctness?.cases?.[0].status, 'MATCH');
    fs.writeFileSync(f.captureFile, Buffer.alloc(1024 * 1024, 8));
    const changed = f.testing.localDetails(originalId);
    assert.equal(changed.summary.cross_library_correctness?.cases?.[0].status, 'UNVERIFIED');
    assert.equal(original.summary.cross_library_correctness?.cases?.[0].status, 'MATCH');
    f.store.updateTask(originalId, task => { task.execution.status = 'PREPARING'; });
    assert.equal(f.testing.localTask(originalId).execution.status, 'UNKNOWN');
    assert.deepEqual(f.testing.localTask(originalId), f.testing.localDetails(originalId).task);
    assert.throws(() => f.testing.localTask('testing:44444444-4444-4444-8444-444444444444'), /不存在/);
  } finally { f.close(); }
});

test('paused repair scans skip captured results while reconciling a late testing request', async () => {
  const f = fixture();
  const cancelled: string[] = [];
  f.testing.cancel = async id => { cancelled.push(id); f.store.updateTask(id, task => { task.execution.cancel_requested = true; }); return {} as TestingTaskDetails; };
  f.store.updatePrecisionWork(workId, work => {
    work.report = { text: `${originalId} case-1 最大 1 ULP`, model: 'fixture', created_at: now };
    work.items.push({ mapping_id: 'done', function_name: 'completed', phase: 'COMPLETED', message: '', task_ids: { baseline: originalId },
      repair_ids: {}, analysis: {}, results: { baseline: { task_id: originalId, repair_status: 'SUCCEEDED', execution_status: 'SUCCEEDED', summary: {} as never } } });
    return true;
  });
  // Public stop responses must retain report validation, even though repeated
  // background reconciliation only needs the saved work and task statuses.
  assert.match(f.precision.stopWork(workId, control).report_warning ?? '', /ULP/);
  const readFile = fs.readFileSync;
  let captureReads = 0;
  fs.readFileSync = ((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (String(file).includes('precision-captures')) captureReads++;
    return (readFile as (...args: unknown[]) => unknown)(file, ...args);
  }) as typeof fs.readFileSync;
  try {
    f.testing.localDetails(originalId);
    assert.ok(captureReads > 0, 'the fixture must exercise file-backed result verification');
    captureReads = 0;
    // This is the background worker's actual paused-repair step, not a call to a mock scheduler.
    for (let tick = 0; tick < 3; tick++) await f.internal.advanceRepair(repairId);
    assert.equal(captureReads, 0);
    assert.deepEqual(cancelled, []);
    assert.equal(f.store.precisionWork(workId).phase, 'STOPPED');

    const requestId = 'late-request', late = structuredClone(f.task);
    late.task_id = testingRequestIdentity(requestId).taskId;
    late.request_id = requestId;
    late.execution.status = 'RUNNING';
    assert.equal(f.store.claimRequest(late).created, true);
    f.store.updatePrecisionRepair(repairId, current => { current.next_request_id = requestId; return true; });
    await f.internal.advanceRepair(repairId);
    assert.deepEqual(cancelled, [late.task_id]);
    assert.ok(f.store.precisionWork(workId).paused_task_ids?.includes(late.task_id));
    assert.equal(captureReads, 0);
  } finally {
    fs.readFileSync = readFile;
    f.close();
  }
});

test('benchmark periodic stopped-repair scans with active work and usage polling', { skip: process.env.COREPILOT_BENCH_PAUSED_SCAN !== '1', timeout: 45000 }, async () => {
  // All records and captures are synthetic and isolated in a temporary directory.
  const f = fixture(16, 4 * 1024 * 1024);
  // If provided, copy the pinned asset once; all timed verification reads use
  // the isolated copy and must still match every saved file digest and length.
  const assetDir = process.env.COREPILOT_BENCH_ASSET_DIR;
  let asset: { asset_id: string; sha256: string; files: Array<{ path: string; bytes: number; sha256: string }> } | undefined;
  let assetCopyRoot = '';
  if (assetDir) {
    asset = JSON.parse(fs.readFileSync(path.join(assetDir, 'asset.json'), 'utf8'));
    assert.ok(asset && /^[a-f0-9-]{36}$/.test(asset.asset_id));
    const originalRoot = path.resolve(assetDir, 'files');
    assetCopyRoot = path.resolve(f.root, 'testing', 'assets', asset.asset_id, 'files');
    for (const file of asset.files) {
      const original = path.resolve(originalRoot, ...file.path.split('/')), copy = path.resolve(assetCopyRoot, ...file.path.split('/'));
      for (const [root, filename] of [[originalRoot, original], [assetCopyRoot, copy]]) {
        const relative = path.relative(root, filename);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('invalid fixture asset path');
      }
      const stat = fs.lstatSync(original);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== file.bytes) throw new Error('source asset changed');
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.copyFileSync(original, copy);
    }
    fs.writeFileSync(path.join(path.dirname(assetCopyRoot), 'asset.json'), JSON.stringify(asset));
    assert.equal((await f.testing.assets.verify(asset.asset_id)).sha256, asset.sha256);
  }
  const generationDir = path.join(f.root, 'projects', 'project', 'validation-generations');
  fs.mkdirSync(generationDir, { recursive: true });
  for (let index = 0; index < 39; index++) {
    const id = index === 0 ? generationId : randomUUID();
    fs.writeFileSync(path.join(generationDir, id + '.json'), JSON.stringify({ generation_id: id, project_id: 'project',
      status: 'CANCELLED', created_at: now, model: { request_count: 1, usage: null }, checkpoint: { draft: 'x'.repeat(56 * 1024) } }));
  }
  const usageDir = path.join(f.root, 'model-usage');
  fs.mkdirSync(usageDir, { recursive: true });
  for (let index = 0; index < 94; index++) {
    const id = randomUUID();
    fs.writeFileSync(path.join(usageDir, id + '.json'), JSON.stringify({ schema_version: 1, id, stage: 'OTHER', updated_at: now,
      observation: { request_count: 1, usage: null }, padding: 'x'.repeat(4 * 1024) }));
  }
  f.store.updatePrecisionWork(workId, work => {
    work.items.push({ mapping_id: 'done', function_name: 'completed', phase: 'COMPLETED', message: '', task_ids: { baseline: originalId },
      repair_ids: {}, analysis: {}, results: { baseline: { task_id: originalId, repair_status: 'SUCCEEDED', execution_status: 'SUCCEEDED',
        summary: { padding: 'x'.repeat(180 * 1024) } as never } } });
    return true;
  });
  f.projects.validationAssets.generations = new ValidationGenerationRuns(f.root) as never;
  // Match the real scan's approximate amount of completed historical state.
  for (const [directory, count, phase] of [['precision-work', 17, 'STOPPED'], ['precision-preparations', 14, 'SUCCEEDED'], ['precision-repairs', 20, 'FAILED']] as const) {
    const root = path.join(f.root, 'testing', directory);
    fs.mkdirSync(root, { recursive: true });
    for (let index = 1; index <= count; index++) {
      const id = index.toString(16).padStart(64, '0');
      const identity = directory === 'precision-work' ? { work_id: id } : directory === 'precision-preparations' ? { preparation_id: id } : { repair_id: id };
      fs.writeFileSync(path.join(root, id + '.json'), JSON.stringify({ ...identity, phase, ...(directory === 'precision-work' ? { asset_ids: [], padding: 'x'.repeat(128 * 1024) } : {}) }));
    }
  }
  // Replay the former task-only lookup through the full result path while
  // keeping the same real scheduler, fixtures and filesystem for both runs.
  const previousTesting = new Proxy(f.testing, { get(target, property) {
    if (property === 'localTask') return (id: string) => target.localDetails(id).task;
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const previous = new PrecisionAgentService(f.root, f.projects as never, previousTesting);
  const readFile = fs.readFileSync, createReadStream = fs.createReadStream;
  let captureReads = 0, captureBytes = 0, generationBytes = 0;
  let verificationChunkSize = 0, verificationChunks = 0, verificationBytes = 0;
  fs.createReadStream = ((filename: fs.PathLike, options?: unknown) => {
    if (!verificationChunkSize || !String(filename).startsWith(assetCopyRoot + path.sep)) return (createReadStream as (...args: unknown[]) => fs.ReadStream)(filename, options);
    const stream = createReadStream(filename, { ...(options && typeof options === 'object' ? options : {}), highWaterMark: verificationChunkSize });
    stream.on('data', (chunk: Buffer | string) => { verificationChunks++; verificationBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length; });
    return stream;
  }) as typeof fs.createReadStream;
  fs.readFileSync = ((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    const result = (readFile as (...args: unknown[]) => Buffer | string)(file, ...args);
    if (String(file).includes('precision-captures')) {
      captureReads++;
      captureBytes += typeof result === 'string' ? Buffer.byteLength(result) : result.length;
    }
    if (String(file).includes('validation-generations')) generationBytes += typeof result === 'string' ? Buffer.byteLength(result) : result.length;
    return result;
  }) as typeof fs.readFileSync;
  const run = async (service: PrecisionAgentService) => {
    captureReads = 0; captureBytes = 0; generationBytes = 0;
    const internal = service as unknown as { advanceRepair(id: string): Promise<void> };
    const advance = internal.advanceRepair.bind(service), tickTimes: number[] = [], delays: number[] = [];
    internal.advanceRepair = id => { const start = performance.now(), result = advance(id); tickTimes.push(performance.now() - start); return result; };
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/control-identity') {
        res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(control)); return;
      }
      if (req.method !== 'GET' || ![ `/v1/precision-agent/work/${workId}`, `/v1/precision-agent/work/${workId}/usage` ].includes(url.pathname)) {
        res.statusCode = 404; res.end(); return;
      }
      void precisionAgentRoutes(req, res, url, service, () => {}, control, f.root).catch(error => { res.statusCode = 500; res.end(String(error)); });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('fixture listener unavailable');
    const base = `http://127.0.0.1:${address.port}`, timings: Record<string, number[]> = { identity: [], work: [], usage: [] };
    const busy = [false, false], pending = new Set<Promise<void>>(), failures: string[] = [];
    const verification: Array<{ chunk_size: number; ms: number; chunks: number; bytes: number }> = [];
    const refresh = (tab: number) => {
      if (busy[tab]) return;
      busy[tab] = true;
      const pendingPoll = (async () => {
        for (const [name, route] of [['identity', '/v1/control-identity'], ['work', `/v1/precision-agent/work/${workId}`],
          ['usage', `/v1/precision-agent/work/${workId}/usage`]] as const) {
          const start = performance.now(), response = await fetch(base + route);
          if (!response.ok) throw new Error(`${name}: ${response.status}`);
          await response.json(); timings[name].push(performance.now() - start);
        }
      })().catch(error => { failures.push(String(error)); }).finally(() => { busy[tab] = false; pending.delete(pendingPoll); });
      pending.add(pendingPoll);
    };
    let last = performance.now();
    const sampler = setInterval(() => { const now = performance.now(); delays.push(now - last - 20); last = now; }, 20);
    const started = performance.now();
    const pollers = [0, 1].map(tab => setInterval(() => refresh(tab), 2500));
    try {
      service.startBackground(() => control);
      refresh(0); refresh(1);
      const verifyAsset = (async () => {
        if (!asset) return;
        // ABBA / BAAB reduces order bias while allowing the periodic scan and
        // both polling clients to run throughout the verification samples.
        for (const chunkSize of [64 * 1024, 1024 * 1024, 1024 * 1024, 64 * 1024, 1024 * 1024, 64 * 1024, 64 * 1024, 1024 * 1024]) {
          await delay(300);
          verificationChunkSize = chunkSize; verificationChunks = 0; verificationBytes = 0;
          const start = performance.now();
          const checked = await f.testing.assets.verify(asset.asset_id);
          assert.equal(checked.sha256, asset.sha256);
          assert.equal(verificationBytes, asset.files.reduce((sum, file) => sum + file.bytes, 0));
          verification.push({ chunk_size: chunkSize, ms: +(performance.now() - start).toFixed(1), chunks: verificationChunks, bytes: verificationBytes });
          verificationChunkSize = 0;
        }
      })();
      await Promise.all([delay(6100), verifyAsset]);
    } finally {
      service.stopBackground(); clearInterval(sampler); pollers.forEach(clearInterval);
      await Promise.all([...pending]);
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    const elapsed = performance.now() - started;
    assert.equal(f.store.precisionWork(workId).phase, 'STOPPED');
    assert.deepEqual(failures, []);
    assert.ok(timings.work.length >= 4 && timings.usage.length >= 4, 'both tabs must complete repeated polling');
    const stats = (values: number[]) => ({ count: values.length, mean_ms: +(values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(1),
      max_ms: +Math.max(...values).toFixed(1) });
    return { ticks: tickTimes.length, elapsed_ms: +elapsed.toFixed(1), ticks_per_second: +(tickTimes.length * 1000 / elapsed).toFixed(2),
      scan_ms: tickTimes.map(value => +value.toFixed(1)), capture_reads: captureReads, capture_bytes: captureBytes,
      generation_bytes: generationBytes, polling: { identity: stats(timings.identity), work: stats(timings.work), usage: stats(timings.usage) }, verification,
      max_timer_delay_ms: +Math.max(0, ...delays).toFixed(1) };
  };
  try {
    const before = await run(previous);
    const after = await run(f.precision);
    assert.ok(before.capture_bytes >= 64 * 1024 * 1024, 'the previous worker must exercise capture verification');
    assert.equal(after.capture_reads, 0);
    console.log(JSON.stringify({ benchmark: 'two 2.5-second polling clients plus stopped-repair scheduler; 16 x 4 MiB captures and historical records', before, after }));
  } finally {
    fs.readFileSync = readFile;
    fs.createReadStream = createReadStream;
    f.close();
  }
});
