import type { FormalResourceCommandRunner, FormalResourceContext, FormalResourceDeclaration } from '../src/runner/resource-enforcement.js';
import { runValidationCommand } from '../src/workspace/validation-runner.js';

// Emulates resource observations in offline tests; it is not OS enforcement.
export const fakeEnforcedResourceRunner: FormalResourceCommandRunner = async (command, resources, signal) => {
  return { result: await runValidationCommand(command, command.cwd, { signal }), resourceContext: fixtureResourceContext(resources) };
};

export function fixtureResourceContext(resources: FormalResourceDeclaration): FormalResourceContext {
  const threads = String(resources.threads), node = String(resources.numa_node);
  return {
    declared: resources, applied: { cpu_affinity: { mechanism: 'taskset', cpu_set: resources.cpu_set },
      numa_policy: { mechanism: 'numactl', policy: 'bind', cpu_nodes: node, memory_nodes: node },
      thread_configuration: { OMP_NUM_THREADS: threads, OPENBLAS_NUM_THREADS: threads, GOTO_NUM_THREADS: threads } },
    observed: { cpu_set: resources.cpu_set, child_cpu_set: resources.cpu_set, mems_allowed_list: node,
      numa_policy: { policy: 'bind', cpu_nodes: node, node_bind: node, memory_nodes: node },
      thread_configuration: { OMP_NUM_THREADS: threads, OPENBLAS_NUM_THREADS: threads, GOTO_NUM_THREADS: threads },
      max_runtime_threads: resources.threads, runtime_thread_observation: 'OBSERVED' },
    enforcement: { cpu_set: 'ENFORCED', numa_node: 'ENFORCED', threads: 'ENFORCED' },
    validity: 'VALID', errors: [] };
}
