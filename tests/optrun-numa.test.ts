import assert from 'node:assert/strict';
import test from 'node:test';
import { parseNuma, selectNuma } from '../src/optrun/numa.js';

test('NUMA selection uses real node IDs, memory availability and deterministic ties', () => {
  const inventory = parseNuma('node 0 free: 1 MB\nnode 3 free: 5 MB\nnode 2 free: 5 MB\nnode 1 free: 0 MB\n', false);
  assert.equal(inventory.nodes[1].freeMem, 5 * 1024 * 1024);
  assert.equal(selectNuma(inventory, null), 2);
  assert.equal(selectNuma(inventory, 0), 0);
  assert.throws(() => selectNuma(inventory, 1), { code: 'NUMA_UNAVAILABLE' });
  assert.throws(() => selectNuma(parseNuma('node 0 free: 1 MB\n', true), null), { code: 'NUMA_UNAVAILABLE' });
  const busyOne = parseNuma('node 0 free: 4 MB\nnode 1 free: 8 MB\n', [1]);
  assert.equal(busyOne.nodes.find(node => node.id === 1)?.busy, true);
  assert.equal(selectNuma(busyOne, null), 0);
  assert.throws(() => selectNuma(busyOne, 1), { code: 'NUMA_UNAVAILABLE' });
  assert.throws(() => selectNuma({ online: false, nodes: [], recommended: null }, null), { code: 'MACHINE_OFFLINE' });
});
