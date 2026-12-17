export type { SourceRepository } from '../../../src/contracts/source-library';
export type { ListMode, NumaInventory, NumaMode, OptModel, OptModelSummary, OptPrompt, OptRun, OptRunStatus, OptServer,
  OptStart, OptStreamEvent, OptUpload } from '../../../src/optrun/contract';
export interface TaskPreparationContext {
  projectId: string;
  functionName: string;
  sourceBranch: string;
  machineId: string;
  returnTo: 'task' | 'overview' | 'testing';
  returnPath?: string;
}
