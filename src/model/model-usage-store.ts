import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ModelUsageObservation } from '../contracts/model-usage.js';

type Observation = Partial<ModelUsageObservation>;

/** Persist model receipts without request contents, response contents or credentials. */
export function createModelUsageRecorder(dataDir: string, context: {
  stage: 'BUILD_PLANNING' | 'TESTING_ANALYSIS' | 'PRECISION_WORK_PLANNING' | 'PRECISION_WORK_SAMPLES' | 'PRECISION_WORK_REPORT';
  model: string;
  project_id?: string;
  task_id?: string;
  operation_id?: string;
  work_id?: string;
}): (patch: Observation) => void {
  const directory = path.join(dataDir, 'model-usage');
  const id = randomUUID();
  const filename = path.join(directory, id + '.json');
  const record = { schema_version: 1, id, ...context, revision: 0, created_at: new Date().toISOString(), updated_at: '', observation: {} as Observation };
  return patch => {
    Object.assign(record.observation, patch);
    record.revision++;
    record.updated_at = new Date().toISOString();
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = filename + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
    try { fs.renameSync(temporary, filename); }
    catch (error) {
      // On Windows another process can briefly hold the previous receipt
      // without delete sharing. Preserve this snapshot under a new name;
      // readers group snapshots by recorder id and use the newest revision.
      if (!['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      fs.renameSync(temporary, path.join(directory, randomUUID() + '.json'));
    }
  };
}
