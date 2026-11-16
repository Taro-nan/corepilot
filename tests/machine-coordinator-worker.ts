import { MachineCoordinator } from '../src/runner/machine-coordinator.js';

const [filename, id] = process.argv.slice(2);
const coordinator = new MachineCoordinator(filename);
try {
  const acquired = coordinator.acquire({ store_id: id, experiment_id: `experiment:${id}`, acquired_at: new Date().toISOString() });
  process.stdout.write(acquired ? 'ACQUIRED\n' : 'BUSY\n');
} finally { coordinator.close(); }
