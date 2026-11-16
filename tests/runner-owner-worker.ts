import path from 'node:path';
import { ExperimentExecutor } from '../src/runner/experiment-executor.js';
import { SqliteRunnerStore } from '../src/runner/sqlite-runner-store.js';

const root = process.argv[2];
if (!root) throw new Error('fixture workspace is required');
const store = new SqliteRunnerStore(path.join(root, 'runner.sqlite'));
const executor = new ExperimentExecutor(store, { workspaceRoot: root });
executor.initialize();
process.stdout.write('ready\n');
setInterval(() => {}, 1000);
