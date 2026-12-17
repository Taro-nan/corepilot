import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { ExecutionMachineRecord } from '../src/contracts/execution-machine.js';
import type { OptExecutor } from '../src/optrun/executor.js';
import { OptRunService } from '../src/optrun/service.js';
import { OptRunStore } from '../src/storage/opt-run-store.js';

function setup() {
  const db = new DatabaseSync(':memory:');
  const store = new OptRunStore(db, work => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  });
  store.init();
  const machines: ExecutionMachineRecord[] = [
    { machine_id: 'a', name: 'A', enabled: true, revision: 1, target: { ssh_alias: 'a', workspace_root: '/tmp' } },
    { machine_id: 'b', name: 'B', enabled: true, revision: 1, target: { ssh_alias: 'b', workspace_root: '/tmp' } },
  ] as ExecutionMachineRecord[];
  const probes: string[] = [];
  const executor = {
    online: async (target: { ssh_alias?: string }) => { probes.push(String(target.ssh_alias)); return true; },
  } as unknown as OptExecutor;
  const service = new OptRunService(store, () => machines, () => true, executor);
  return { db, machines, probes, service };
}

test('执行机器启用或停用后，源码优化服务器缓存会立即失效', async () => {
  const { db, machines, probes, service } = setup();
  try {
    assert.deepEqual((await service.servers()).map(server => server.id), ['a', 'b']);
    machines[1].enabled = false;
    // 没有失效通知时，旧缓存仍会在短时间返回旧列表。
    assert.deepEqual((await service.servers()).map(server => server.id), ['a', 'b']);
    service.invalidateServers();
    assert.deepEqual((await service.servers()).map(server => server.id), ['a']);
    assert.equal(probes.filter(id => id === 'b').length, 1);

    machines[1].enabled = true;
    service.invalidateServers();
    assert.deepEqual((await service.servers()).map(server => server.id), ['a', 'b']);
    assert.equal(probes.filter(id => id === 'b').length, 2);
  } finally { db.close(); }
});
