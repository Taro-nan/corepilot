import test from 'node:test';
import assert from 'node:assert/strict';
import { commandForTestingSubject, resolveTestingPreloads } from '../src/application/testing-runtime-load.js';

test('each test side uses only its own pinned ordered preloads after the resource wrapper', () => {
  const command = { executable: 'python3', args: ['case.py'], environment: { LD_LIBRARY_PATH: '/candidate' }, cwd: '/work', timeout_ms: 1000 };
  const candidate = { dependencies: [] };
  const baseline = { preload_paths: ['/baseline/a.so', '/baseline/b.so'], dependencies: [
    { path: '/baseline/a.so', sha256: 'a'.repeat(64) }, { path: '/baseline/b.so', sha256: 'b'.repeat(64) },
  ] };
  assert.deepEqual(commandForTestingSubject(command, candidate), command);
  const wrapped = commandForTestingSubject(command, baseline);
  assert.equal(wrapped.executable, 'env');
  assert.deepEqual(wrapped.args, ['LD_PRELOAD=/baseline/a.so:/baseline/b.so', 'python3', 'case.py']);
  assert.equal(wrapped.environment.LD_PRELOAD, '');
  assert.deepEqual(JSON.parse(wrapped.environment.COREPILOT_EXPECTED_PRELOADS), baseline.preload_paths);
  assert.throws(() => commandForTestingSubject(command, { ...baseline, dependencies: baseline.dependencies.slice(0, 1) }), /不在已固定/);
});

test('preload resolution rejects traversal, duplicate and non-uploaded paths', () => {
  const asset = { entry_path: 'lib/main.so', files: [{ path: 'lib/main.so' }, { path: 'lib/a.so' }], preload_paths: ['lib/a.so'] };
  assert.deepEqual(resolveTestingPreloads(asset, '/runner/source'), ['/runner/source/lib/a.so']);
  for (const preload_paths of [['../outside.so'], ['lib/a.so', 'lib/a.so'], ['lib/main.so'], ['lib/missing.so']]) {
    assert.throws(() => resolveTestingPreloads({ ...asset, preload_paths }, '/runner/source'));
  }
  assert.throws(() => resolveTestingPreloads(asset, '/runner with spaces/source'), /不能包含空格/);
});
