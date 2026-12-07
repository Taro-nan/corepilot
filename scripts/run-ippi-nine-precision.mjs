import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PiModelProvider } from '../dist/model/pi-provider.js';

const benchmarkSource = path.resolve(process.env.IPPI_PRECISION_SOURCE ?? 'D:/Projects/phytium/ippi/ippi-ft/benchmark/precision_pipeline_20261116');
const runSuffix = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const benchmarkRoot = path.resolve(process.env.IPPI_PRECISION_ROOT ?? `D:/Projects/phytium/ippi/ippi-ft/benchmark/precision_pipeline_20261116_product_${runSuffix}`);
const dataRoot = path.resolve(process.env.COREPILOT_DATA_DIR ?? 'D:/Projects/corepilot/corepilot-data');
const runRoot = path.join(dataRoot, 'precision-agent', 'ippi-nine-20261116');
const functions = [
  'ippiMean_16s_C3R', 'ippiMean_32f_C1R', 'ippiMean_32f_C3CMR',
  'ippiSub_32f_C1R', 'ippiAdd_32f_C3R', 'ippiMean_StdDev_32f_C1R',
  'ippiConvert_32s32f_C1R', 'ippiMean_8u_C3CMR', 'ippiDistanceTransform_3x3_8u32f_C1R',
];

function read(file, fallback = '') {
  try { return fs.readFileSync(file, 'utf8'); } catch { return fallback; }
}
function write(name, value) {
  fs.mkdirSync(runRoot, { recursive: true });
  fs.writeFileSync(path.join(runRoot, name), value.endsWith('\n') ? value : `${value}\n`, 'utf8');
}
function json(name, value) { write(name, `${JSON.stringify(value, null, 2)}\n`); }
function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; process.stdout.write(chunk); });
    child.stderr.on('data', chunk => { stderr += chunk; process.stderr.write(chunk); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`${command} ${args.join(' ')} exited ${code}\n${stderr}`)));
  });
}
async function waitRemote(action, pattern, timeoutMs = 30 * 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const result = await run('python', ['stage.py', action], benchmarkRoot);
    if (pattern.test(result.stdout)) return result.stdout;
    await new Promise(resolve => setTimeout(resolve, 30_000));
  }
  throw new Error(`remote ${action} did not reach the expected completion state`);
}
async function modelCall(provider, name, task, context, constraints) {
  const result = await provider.call(task, context, constraints);
  json(`${name}.meta.json`, { ok: result.ok, provider: result.provider, model: result.model, request_id: result.request_id, attempts: result.attempts, timed_out: result.timed_out, error: result.error });
  if (!result.ok || !result.output) throw new Error(`DeepSeek ${name} call failed: ${result.error ?? 'empty response'}`);
  write(`${name}.md`, result.output);
  return result.output;
}

const apiKey = process.env.DEEPSEEK_API_KEY;
if (!apiKey?.trim()) throw new Error('DEEPSEEK_API_KEY is not available to CorePilot');
if (!fs.existsSync(benchmarkSource)) throw new Error(`benchmark source does not exist: ${benchmarkSource}`);
if (!fs.existsSync(benchmarkRoot)) {
  fs.cpSync(benchmarkSource, benchmarkRoot, { recursive: true, filter: source => {
    const normalized = source.replaceAll('\\', '/');
    return !/(^|\/)results($|\/)|(^|\/)analysis($|\/)|(^|\/)analysis_final($|\/)|(^|\/)analysis_attempt_1($|\/)|(^|\/)corpus($|\/)|\.log$|\.stdout$|\.stderr$|\.failure\.json$/.test(normalized);
  } });
  fs.symlinkSync(path.join(benchmarkSource, 'corpus'), path.join(benchmarkRoot, 'corpus'), 'junction');
}

const provider = new PiModelProvider({
  modelId: process.env.COREPILOT_PRECISION_MODEL ?? 'deepseek-flash',
  endpoint: 'https://api.deepseek.com/v1',
  apiKey,
  maxRetries: 2,
  timeoutMs: 1_200_000,
  maxOutputTokens: 16_384,
});
const evidence = {
  functions,
  benchmark_root: benchmarkRoot,
  driver: read(path.join(benchmarkRoot, 'driver.cpp')).slice(0, 40_000),
  manifest: read(path.join(benchmarkRoot, 'corpus', 'manifest.json')).slice(0, 30_000),
};

const plan = await modelCall(provider, 'test-program-plan',
  '为以下九个 IPPI-FT/HMPPI/Intel IPPI 精度接口设计并编写可审阅的统一测试程序方案。必须覆盖相同输入、五个主尺寸、独立参考、误差统计、保护区、重复调用和后端函数映射。请明确哪些代码可以复用，哪些地方需要逐接口处理。输出应包含可执行测试程序设计和检查清单。',
  JSON.stringify(evidence),
  '你是 CorePilot 精度测试程序生成器。只依据给出的工程事实，不虚构库行为；区分已知代码、待核实语义和建议检查。');

write('execution-scope.json', JSON.stringify({ functions, benchmark_root: benchmarkRoot, model: provider.model }, null, 2));

// Execute the existing project test assets through the CorePilot orchestration process.
await run('python', ['run_intel.py'], benchmarkRoot);
await run('python', ['stage.py', 'build'], benchmarkRoot);
await waitRemote('status', /results\/build_progress\.json[\s\S]*?"stage":\s*"complete"/);
await run('python', ['stage.py', 'test'], benchmarkRoot);
await waitRemote('status', /results\/progress\.json[\s\S]*?"stage":\s*"complete"/);
await run('python', ['stage.py', 'collect'], benchmarkRoot);
await run('python', ['stage.py', 'compact'], benchmarkRoot);
await waitRemote('compact-status', /"stage":\s*"complete"/);
await run('python', ['stage.py', 'collect-compact'], benchmarkRoot);
await run('python', ['analyze.py'], benchmarkRoot);
await run('python', ['analyze.py', '--corrected'], benchmarkRoot);
await run('python', ['audit.py'], benchmarkRoot);
await run('python', ['deliver.py'], benchmarkRoot);

const facts = {
  audit: read(path.join(benchmarkRoot, 'analysis_final', 'audit.json')),
  completion: read(path.join(benchmarkRoot, 'analysis_final', 'completion.json')),
  primary_summary: read(path.join(benchmarkRoot, 'analysis_final', 'primary_summary.tsv')),
  stress_summary: read(path.join(benchmarkRoot, 'analysis_final', 'stress_summary.tsv')).slice(0, 60_000),
  provenance: read(path.join(benchmarkRoot, 'results', 'S5000C', 'provenance.json')).slice(0, 20_000),
};
write('facts.json', JSON.stringify(facts, null, 2));

const analysis = await modelCall(provider, 'analysis',
  '分析这次九个接口三库精度测试。只把 facts 中明确出现的结果作为事实；对差异给出可能原因并标记为推测；说明测试是否完整、哪些接口完全一致、哪些接口在特殊输入下存在误差。不得把模型判断当成测试通过结论。',
  JSON.stringify({ functions, facts }),
  '你是 CorePilot 精度分析器。必须区分测量事实、独立参考、误差、假设和后续检查；不得补写缺失数据。');

const report = await modelCall(provider, 'report',
  '根据测试方案、完整测试事实和分析结果，撰写一份中文工程报告。报告必须包括：执行范围、后端调用、输入和尺寸、每个接口的精度结果、特殊输入异常、完整性、复现路径和限制。不要把未测内容写成通过。',
  JSON.stringify({ functions, plan, facts, analysis }),
  '你是 CorePilot 工程报告生成器。报告中的数字只能来自 facts；模型解释和事实必须分开；明确本报告不代表性能 Evidence。');

json('run.json', { status: 'SUCCEEDED', model: provider.model, functions, benchmark_root: benchmarkRoot, artifacts: ['test-program-plan.md', 'analysis.md', 'report.md', 'facts.json', 'execution-scope.json'] });
console.log(`CorePilot precision pipeline complete: ${runRoot}`);
