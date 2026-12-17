import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ExecutionMachineStore } from '../src/storage/execution-machine-store.js';

function setup() {
  const db = new DatabaseSync(':memory:');
  const store = new ExecutionMachineStore(db);
  store.init();
  return { db, store };
}

test('注册 SSH 机器并读取', () => {
  const { db, store } = setup();
  try {
    const machine = store.insert({ name: '飞腾 S5000C', kind: 'SSH', host: '10.31.31.69', port: 22,
      username: 'chenmn', identity_file: 'C:/keys/id', workspace_root: '/home/chenmn/phyopt-work' });
    assert.equal(machine.status, 'UNKNOWN');
    assert.equal(machine.enabled, true);
    assert.equal(store.list().length, 1);
    assert.equal(store.byHostPort('10.31.31.69', 22)?.machine_id, machine.machine_id);
  } finally { db.close(); }
});

test('同一主机+端口重复注册被拒', () => {
  const { db, store } = setup();
  try {
    store.insert({ name: 'A', kind: 'SSH', host: '10.0.0.1', port: 22, username: 'u', identity_file: 'k', workspace_root: '/w' });
    assert.throws(() => store.insert({ name: 'B', kind: 'SSH', host: '10.0.0.1', port: 22, username: 'u2', identity_file: 'k', workspace_root: '/w' }));
  } finally { db.close(); }
});

test('本机不受唯一索引约束，停用与删除', () => {
  const { db, store } = setup();
  try {
    const a = store.insert({ name: '本机', kind: 'LOCAL', workspace_root: '/w' });
    const b = store.insert({ name: '本机2', kind: 'LOCAL', workspace_root: '/w2' });
    assert.notEqual(a.machine_id, b.machine_id);
    store.setEnabled(a.machine_id, false);
    assert.equal(store.list(true).length, 1);
    assert.equal(store.remove(a.machine_id), true);
    assert.equal(store.byId(a.machine_id), undefined);
  } finally { db.close(); }
});

test('检测结果写回', () => {
  const { db, store } = setup();
  try {
    const m = store.insert({ name: 'X', kind: 'SSH', host: '10.0.0.2', port: 22, username: 'u', identity_file: 'k', workspace_root: '/w' });
    store.saveProbe(m.machine_id, { status: 'ONLINE', error: null, architecture: 'aarch64',
      cpu_model: '飞腾 S5000C', cpu_cores: 64, memory_bytes: 137438953472 });
    const after = store.byId(m.machine_id)!;
    assert.equal(after.status, 'ONLINE');
    assert.equal(after.architecture, 'aarch64');
    assert.equal(after.cpu_cores, 64);
  } finally { db.close(); }
});