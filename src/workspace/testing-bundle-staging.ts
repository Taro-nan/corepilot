import type { TargetConfig } from '../config/target-config.js';
import type { BaselineBundleFile, RunnerBundleInspection } from '../contracts/baseline-bundle.js';
import { RunnerClient } from '../client/runner-client.js';
import { stageContentTreeViaRunner } from './runner-content-staging.js';

/** Upload the frozen testing bundle through the authenticated, identity-bound Runner. */
export async function stageTestingBundleViaRunner(input: {
  localRoot: string;
  remoteRoot: string;
  target: TargetConfig;
  runner: { endpoint: string; token: string; requestTimeoutMs: number; storeInstanceId?: string };
  entryPath: string;
  preloadPaths?: string[];
  files: BaselineBundleFile[];
  signal?: AbortSignal;
}): Promise<RunnerBundleInspection> {
  const client = new RunnerClient({ baseUrl: input.runner.endpoint, token: input.runner.token,
    requestTimeoutMs: Math.max(input.runner.requestTimeoutMs, 300_000) });
  if (input.runner.storeInstanceId) client.bindStoreIdentity(input.runner.storeInstanceId);
  if (input.preloadPaths?.length) {
    const probe = await client.probe(input.signal);
    if (probe.health.capabilities?.bundle_preload_inspection_v1 !== 1) throw new Error('当前 Runner 不支持所选库包的预加载检查，请更新 Runner。');
  }
  await stageContentTreeViaRunner({ localRoot: input.localRoot, remoteRoot: input.remoteRoot,
    files: input.files, runner: client, signal: input.signal });
  const result = await client.inspectBaselineBundle({ bundle_root: input.remoteRoot, entry_path: input.entryPath, files: input.files,
    ...(input.preloadPaths?.length ? { preload_paths: input.preloadPaths } : {}) }, input.signal);
  if (input.preloadPaths?.length && (result.load_validation !== 'DEFERRED_TO_CONTROLLED_PROCESS' ||
      JSON.stringify(result.preload_paths) !== JSON.stringify(input.preloadPaths))) throw new Error('Runner 未确认库包的预加载检查配置。');
  return result;
}
