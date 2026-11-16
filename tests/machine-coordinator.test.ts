import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { MachineCoordinator } from '../src/runner/machine-coordinator.js';

test('concurrent processes cannot both acquire a machine lane, and an unconfirmed owner survives restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-machine-concurrent-'));
  const filename = path.join(root, 'machine.sqlite');
  const worker = path.resolve('tests/machine-coordinator-worker.ts');
  const run = (id: string) => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', worker, filename, id], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += String(data); }); child.stderr.on('data', data => { stderr += String(data); });
    child.once('error', reject); child.once('close', code => code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr)));
  });
  try {
    const results = await Promise.all([run('store-a'), run('store-b')]);
    assert.deepEqual([...results].sort(), ['ACQUIRED', 'BUSY']);
    const coordinator = new MachineCoordinator(filename);
    try {
      const owner = coordinator.owner()!;
      assert.ok(['store-a', 'store-b'].includes(owner.store_id));
      assert.throws(() => coordinator.release('other-store', owner.experiment_id), /owner changed/);
      assert.deepEqual(coordinator.owner(), owner);
      assert.equal(coordinator.acquire({ store_id: 'other-store', experiment_id: 'other', acquired_at: new Date().toISOString() }), false);
      coordinator.release(owner.store_id, owner.experiment_id);
      assert.equal(coordinator.owner(), null);
    } finally { coordinator.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('multiple fresh coordinator databases tolerate concurrent process initialization', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-machine-first-open-'));
  const worker = path.resolve('tests/machine-coordinator-worker.ts');
  const run = (filename: string, id: string) => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', worker, filename, id], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += String(data); }); child.stderr.on('data', data => { stderr += String(data); });
    child.once('error', reject); child.once('close', code => code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr)));
  });
  try {
    for (let round = 0; round < 5; round++) {
      const filename = path.join(root, `round-${round}.sqlite`);
      assert.deepEqual((await Promise.all([run(filename, 'store-a'), run(filename, 'store-b')])).sort(), ['ACQUIRED', 'BUSY']);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('opening an existing WAL coordinator preserves its journal mode and owner', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-machine-existing-wal-'));
  const filename = path.join(root, 'machine.sqlite');
  try {
    const initial = new MachineCoordinator(filename);
    const claim = { store_id: 'store', experiment_id: 'existing', acquired_at: new Date().toISOString() };
    assert.equal(initial.acquire(claim), true); initial.close();
    const db = new DatabaseSync(filename);
    db.exec('PRAGMA journal_mode=WAL'); db.close();
    const opened = new MachineCoordinator(filename);
    try { assert.deepEqual({ ...opened.owner() }, claim); } finally { opened.close(); }
    const inspect = new DatabaseSync(filename);
    try { assert.equal((inspect.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal'); }
    finally { inspect.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
