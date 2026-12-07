import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PrecisionReferenceProgram, PrecisionSampleCase } from '../contracts/precision-agent.js';

/**
 * Runs the model-written reference program that produces expected values for precision cases.
 *
 * This is a development convenience on one operator-controlled machine, not a sandbox. The
 * static scan and the timeout below stop accidents and infinite loops; they do not contain
 * deliberately hostile code. Serving multiple users requires running the program inside the
 * Runner's isolated environment instead.
 */

/** Standard-library modules that only compute. Anything that can touch the machine is refused. */
const ALLOWED_MODULES = new Set(['numpy', 'math', 'json', 'typing', 'dataclasses', 'itertools', 'functools', 'collections']);

/** Calls the scan refuses even when every import is allowed. */
const FORBIDDEN_CALLS = [
  'open(', 'eval(', 'exec(', 'compile(', '__import__', 'input(', 'breakpoint(',
  'os.', 'sys.', 'subprocess', 'socket', 'shutil', 'pathlib', 'ctypes', 'importlib', 'pickle', 'requests',
];

const MAX_PROGRAM_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

/** The harness that loads the program, feeds one case at a time and prints a tagged result line. */
const HARNESS = `import importlib.util, json, sys

def main():
    with open('job.json', 'r', encoding='utf-8') as handle:
        job = json.load(handle)
    spec = importlib.util.spec_from_file_location('reference_program', 'program.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    entry = getattr(module, job['entry'], None)
    if not callable(entry):
        print('@@COREPILOT@@' + json.dumps({'fatal': 'entry point is not callable'}))
        return
    results = []
    for case in job['cases']:
        try:
            value = entry(case['params'], case['inputs'])
            results.append({'ok': True, 'value': json.loads(json.dumps(value))})
        except Exception as error:
            results.append({'ok': False, 'error': type(error).__name__ + ': ' + str(error)[:400]})
    print('@@COREPILOT@@' + json.dumps(results))

main()
`;

export function programDigest(program: Pick<PrecisionReferenceProgram, 'entry' | 'code'>): string {
  return createHash('sha256').update(`${program.entry}\n${program.code}`).digest('hex');
}

/** Refuses a program that could reach the machine, before anything is written to disk. */
export function scanReferenceProgram(code: string): void {
  if (Buffer.byteLength(code, 'utf8') > MAX_PROGRAM_BYTES) throw new Error('参考程序超过 64 KiB，拒绝执行。');
  const imports = [...code.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)]
    .map(match => (match[1] ?? match[2] ?? '').split('.')[0]).filter(Boolean);
  const denied = imports.find(name => !ALLOWED_MODULES.has(name));
  if (denied) throw new Error(`参考程序导入了不允许的模块：${denied}。只允许 ${[...ALLOWED_MODULES].join('、')}。`);
  const call = FORBIDDEN_CALLS.find(name => code.includes(name));
  if (call) throw new Error(`参考程序包含不允许的调用：${call}`);
  if (!/\bdef\s+reference\s*\(/.test(code)) throw new Error('参考程序未定义 reference(params, inputs)。');
}

export interface ReferenceRunOutcome {
  /** Present when the program returned a value for this case. */
  value?: unknown;
  error?: string;
}

/**
 * Executes the program once for every case in a single isolated process.
 * A crash, timeout or malformed result marks each case failed instead of raising.
 */
export async function runReferenceProgram(input: { program: PrecisionReferenceProgram; cases: PrecisionSampleCase[];
  timeoutMs?: number }): Promise<ReferenceRunOutcome[]> {
  scanReferenceProgram(input.program.code);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-reference-'));
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    fs.writeFileSync(path.join(directory, 'program.py'), input.program.code, 'utf8');
    fs.writeFileSync(path.join(directory, 'harness.py'), HARNESS, 'utf8');
    fs.writeFileSync(path.join(directory, 'job.json'), JSON.stringify({
      entry: input.program.entry.replace(/^def\s+/, '').replace(/\(.*$/, '').trim() || 'reference',
      cases: input.cases.map(one => ({ inputs: one.inputs, params: one.params })),
    }), 'utf8');
    const output = await spawnPython(path.join(directory, 'harness.py'), directory, timeoutMs);
    const tagged = output.split('\n').find(line => line.startsWith('@@COREPILOT@@'));
    if (!tagged) return input.cases.map(() => ({ error: `参考程序未返回结果：${output.slice(-300) || '无输出'}` }));
    const parsed = JSON.parse(tagged.slice('@@COREPILOT@@'.length)) as unknown;
    if (parsed && typeof parsed === 'object' && 'fatal' in parsed) {
      return input.cases.map(() => ({ error: String((parsed as { fatal: unknown }).fatal) }));
    }
    if (!Array.isArray(parsed) || parsed.length !== input.cases.length) {
      return input.cases.map(() => ({ error: '参考程序返回的结果数量与用例数量不一致。' }));
    }
    return parsed.map(one => one && typeof one === 'object' && (one as { ok?: boolean }).ok === true
      ? { value: (one as { value: unknown }).value }
      : { error: String((one as { error?: unknown })?.error ?? '参考程序执行失败') });
  } finally {
    removeDirectory(directory);
  }
}

function spawnPython(script: string, cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('python', ['-I', script], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    // A killed process still owns its working directory until it exits, so the reason is
    // remembered here and reported only once the close event arrives.
    let stopReason: string | undefined;
    let settled = false;
    const finish = (action: () => void) => { if (!settled) { settled = true; action(); } };
    const timer = setTimeout(() => {
      stopReason = `参考程序超过 ${Math.round(timeoutMs / 1000)} 秒未结束，已终止。`;
      child.kill();
    }, timeoutMs);
    child.stdout.on('data', chunk => {
      if (out.length < MAX_OUTPUT_BYTES) out += chunk;
      else { stopReason ??= '参考程序输出超过 1 MiB，已终止。'; child.kill(); }
    });
    child.stderr.on('data', chunk => { if (err.length < MAX_OUTPUT_BYTES) err += chunk; });
    child.on('error', error => { clearTimeout(timer); finish(() => reject(new Error(`无法启动 Python：${error.message}`))); });
    child.on('close', code => {
      clearTimeout(timer);
      finish(() => stopReason ? reject(new Error(stopReason))
        : code === 0 ? resolve(out)
          : reject(new Error(`参考程序退出码 ${code}：${(err || out).slice(-400)}`)));
    });
  });
}

/** Windows keeps a hand on files a freshly killed process still owns, so cleanup retries briefly. */
function removeDirectory(directory: string): void {
  const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try { fs.rmSync(directory, { recursive: true, force: true }); return; }
    catch { if (attempt === 4) return; pause(); }
  }
}

/**
 * Structural equality used for small cases. Numbers must match exactly; a case that needs a
 * tolerance has no independent basis for one, so it is not silently rounded here.
 */
export function valuesAgree(expected: unknown, actual: unknown): boolean {
  if (typeof expected === 'number' && typeof actual === 'number') return Object.is(expected, actual) || expected === actual;
  if (Array.isArray(expected) && Array.isArray(actual)) {
    return expected.length === actual.length && expected.every((one, index) => valuesAgree(one, actual[index]));
  }
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object') {
    const left = Object.keys(expected as Record<string, unknown>).sort();
    const right = Object.keys(actual as Record<string, unknown>).sort();
    return left.length === right.length && left.every((key, index) => key === right[index]
      && valuesAgree((expected as Record<string, unknown>)[key], (actual as Record<string, unknown>)[key]));
  }
  return expected === actual;
}
