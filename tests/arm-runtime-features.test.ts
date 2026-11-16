import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArmAuxv, probeArmRuntimeFeatures } from '../src/runner/arm-runtime-features.js';
import { probeRunnerMachine } from '../src/runner/machine-probe.js';

function auxv(entries: Array<[bigint, bigint]>, endian: 'LE' | 'BE' = 'LE'): Buffer {
  const data = Buffer.alloc((entries.length + 1) * 16);
  entries.forEach(([type, value], index) => {
    if (endian === 'LE') { data.writeBigUInt64LE(type, index * 16); data.writeBigUInt64LE(value, index * 16 + 8); }
    else { data.writeBigUInt64BE(type, index * 16); data.writeBigUInt64BE(value, index * 16 + 8); }
  });
  return data;
}

test('AArch64 auxiliary vector reports only OS-declared process capabilities', () => {
  assert.deepEqual(parseArmAuxv(auxv([[16n, (1n << 1n) | (1n << 22n)], [26n, 2n]]), 'LE'),
    { schema_version: 1, source: 'linux-auxv', scope: 'process', asimd: 'YES', sve: 'YES', sve2: 'YES' });
  const limited = parseArmAuxv(auxv([[16n, 2n]], 'BE'), 'BE');
  assert.equal(limited.asimd, 'YES'); assert.equal(limited.sve, 'NO'); assert.equal(limited.sve2, 'UNKNOWN');
  assert.equal(parseArmAuxv(auxv([[16n, 0n], [16n, 2n]]), 'LE').source, 'unavailable');
  assert.equal(parseArmAuxv(Buffer.alloc(15), 'LE').asimd, 'UNKNOWN');
  const truncated = auxv([[16n, 2n]]).subarray(0, 16);
  assert.equal(parseArmAuxv(truncated, 'LE').sve, 'UNKNOWN');
});

test('machine probe exposes capabilities without changing its existing machine identity', () => {
  const machine = probeRunnerMachine();
  assert.deepEqual(machine.runtime_cpu_features, probeArmRuntimeFeatures());
  assert.match(machine.machine_identity_sha256, /^[0-9a-f]{64}$/);
  if (process.platform !== 'linux' || process.arch !== 'arm64') assert.equal(machine.runtime_cpu_features?.asimd, 'UNKNOWN');
});
