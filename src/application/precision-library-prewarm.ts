import path from 'node:path';
import { RunnerClient, requireRunnerStoreIdentity } from '../client/runner-client.js';
import type { ControlIdentity } from '../contracts/control-identity.js';
import type { ResolvedExecutionMachine } from '../contracts/execution-machine.js';
import type { TestingAssetService } from './testing-assets.js';
import { verifyPrecisionLibrary } from './precision-library-verification.js';
import { prewarmPrecisionLibraryViaRunner } from '../workspace/runner-content-staging.js';

/** Best-effort cache preparation only; it never submits or loads a library. */
export async function prewarmPrecisionLibraries(input: {
  machine: ResolvedExecutionMachine; assets: Pick<TestingAssetService, 'get' | 'verify' | 'filesRoot'>;
  assetIds: string[]; control: ControlIdentity; signal: AbortSignal; guard: () => void;
  client?: Pick<RunnerClient, 'probe' | 'bindStoreIdentity' | 'uploadSourceArchive' | 'stagePrecisionLibraryContent'>;
}): Promise<void> {
  const { machine, signal } = input;
  const runner = input.client ?? new RunnerClient({ baseUrl: machine.runner.endpoint, token: machine.runner.token,
    requestTimeoutMs: machine.runner.request_timeout_ms });
  input.guard(); signal.throwIfAborted();
  const probe = await runner.probe(signal);
  const capabilities = probe.health.capabilities;
  // Older Runners may support formal staging but not the cache-only action.
  if (capabilities?.precision_library_prewarm_v1 !== 1 || capabilities.precision_library_staging_v1 !== 1 || capabilities.source_archive_upload !== 1) return;
  const store = requireRunnerStoreIdentity(probe.health);
  runner.bindStoreIdentity(store);
  const root = machine.target.workspace_root.replaceAll('\\', '/').replace(/\/+$/, '');
  if (!path.posix.isAbsolute(root)) throw new Error('库缓存目录无效。');
  for (const id of input.assetIds) {
    input.guard(); signal.throwIfAborted();
    const record = input.assets.get(id);
    if (record.state !== 'READY' || !record.sha256 || record.archived) continue;
    const asset = await verifyPrecisionLibrary({ assets: input.assets, id, digest: record.sha256, signal,
      scope: { control: input.control, endpoint: machine.runner.endpoint, store, root } });
    input.guard(); signal.throwIfAborted();
    await prewarmPrecisionLibraryViaRunner({ localRoot: input.assets.filesRoot(id), remoteBase: root, files: asset.files,
      controlIdentity: input.control, runnerScope: { endpoint: machine.runner.endpoint, store }, runner, signal,
      beforeUpload: input.guard });
  }
}
