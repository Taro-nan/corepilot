import fs from 'node:fs';
import path from 'node:path';
import type { ExecutionMachine } from '../contracts/machine.js';
import { runRemote } from '../machines/ssh.js';

export interface OptimizationResultEntry {
  status?: string;
  speedup?: number | string;
  updated?: string;
}

export interface OptimizationFailureEntry {
  stage?: string;
  reason?: string;
  updated?: string;
}

export interface OptimizationSummary {
  updated: string | null;
  results: Record<string, OptimizationResultEntry>;
  failures: Record<string, OptimizationFailureEntry>;
}

const SPLIT = '@@PHYOPT_RESULTS_SPLIT@@';
const CACHE_TTL_MS = 10_000;

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function parseObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const value = JSON.parse(trimmed);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

function fromText(resultsText: string, failuresText: string): OptimizationSummary | null {
  const resultsDoc = parseObject(resultsText);
  const failuresDoc = parseObject(failuresText);
  if (!resultsDoc && !failuresDoc) return null;
  const results = (resultsDoc?.functions && typeof resultsDoc.functions === 'object' && !Array.isArray(resultsDoc.functions)
    ? resultsDoc.functions : {}) as Record<string, OptimizationResultEntry>;
  const failures = (failuresDoc ?? {}) as Record<string, OptimizationFailureEntry>;
  const updated = typeof resultsDoc?.updated === 'string' ? resultsDoc.updated : null;
  return { updated, results, failures };
}

function readLocal(repositoryRoot: string): OptimizationSummary | null {
  const base = path.join(repositoryRoot, 'phy_tests');
  let resultsText = '';
  let failuresText = '';
  try { resultsText = fs.readFileSync(path.join(base, 'optimize_results.json'), 'utf8'); } catch { /* 没有结果文件 */ }
  try { failuresText = fs.readFileSync(path.join(base, 'function_failures.json'), 'utf8'); } catch { /* 没有失败记录 */ }
  return fromText(resultsText, failuresText);
}

function sshTarget(machine: ExecutionMachine) {
  if (machine.kind !== 'SSH' || !machine.host || !machine.username) return null;
  return { host: machine.host, port: machine.port ?? 22, username: machine.username, identityFile: machine.identity_file };
}

async function readRemote(machine: ExecutionMachine, repositoryRoot: string): Promise<OptimizationSummary | null> {
  const target = sshTarget(machine);
  if (!target) return null;
  const base = repositoryRoot.replace(/\\/g, '/') + '/phy_tests';
  const command = `cat ${shellQuote(base + '/optimize_results.json')} 2>/dev/null; printf '\\n${SPLIT}\\n'; cat ${shellQuote(base + '/function_failures.json')} 2>/dev/null`;
  const output = await runRemote(target, command, 12_000, 32 * 1024 * 1024);
  const index = output.indexOf(SPLIT);
  const resultsText = index >= 0 ? output.slice(0, index) : output;
  const failuresText = index >= 0 ? output.slice(index + SPLIT.length) : '';
  return fromText(resultsText, failuresText);
}

/** 读取 phy_agent 写入的优化结果；远程机器优先，失败回落本地仓库副本。 */
export class OptimizationSummaryReader {
  private readonly cache = new Map<string, { at: number; value: OptimizationSummary | null }>();

  async read(options: { cacheKey: string; repositoryRoot: string; remoteRoot: string | null; machine: ExecutionMachine | null }): Promise<OptimizationSummary | null> {
    const hit = this.cache.get(options.cacheKey);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
    let value: OptimizationSummary | null = null;
    if (options.machine && options.remoteRoot) {
      try { value = await readRemote(options.machine, options.remoteRoot); } catch { value = null; }
    }
    if (!value) value = readLocal(options.repositoryRoot);
    this.cache.set(options.cacheKey, { at: Date.now(), value });
    return value;
  }
}