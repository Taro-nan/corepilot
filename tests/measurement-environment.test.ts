import test from 'node:test';
import assert from 'node:assert/strict';
import { observeCpuTimeCounters, observeDeclaredCpus } from '../src/runner/measurement-environment.js';

test('declared CPU snapshots retain per-core values and missing readings without asserting affinity', () => {
  const files: Record<string, string> = {
    '/sys/devices/system/cpu/cpu2/cpufreq/scaling_governor': 'performance',
    '/sys/devices/system/cpu/cpu2/cpufreq/scaling_cur_freq': '1800000',
    '/sys/devices/system/cpu/cpu3/cpufreq/scaling_cur_freq': '',
  };
  const result = observeDeclaredCpus(['2-3', '3'], name => files[name] ?? null)!;
  assert.equal(result.scope, 'declared'); assert.equal(result.complete, true);
  assert.deepEqual(result.cpus, [{ cpu: 2, governor: 'performance', frequency_khz: 1800000 }, { cpu: 3, governor: null, frequency_khz: null }]);
  assert.equal(observeDeclaredCpus([], () => null), null);
});

test('invalid and excessive declared CPU sets cannot silently appear complete', () => {
  const result = observeDeclaredCpus(['0-999999', 'invalid'], () => null)!;
  assert.equal(result.complete, false);
  assert.equal(result.cpus.length, 256);
  assert.equal(result.cpus[255].cpu, 255);
});

test('CPU time snapshots preserve selected kernel counters without interpreting activity', () => {
  const stat = 'cpu 100 2 40 300\ncpu0 4 5 6 7 8 9 10 11 12 13\ncpu1 20 21 22 23 24 25 26 27 28 29\ncpu2 1 2 3 4\n';
  const result = observeCpuTimeCounters(['0-1'], stat)!;
  assert.equal(result.complete, true);
  assert.equal(result.unit, 'USER_HZ ticks');
  assert.deepEqual(result.cpus, [{ cpu: 0, ticks: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13] },
    { cpu: 1, ticks: [20, 21, 22, 23, 24, 25, 26, 27, 28, 29] }]);
  assert.equal(observeCpuTimeCounters([], stat), null);
});

test('unreadable, missing, duplicate, malformed or unsafe CPU counters remain incomplete', () => {
  assert.equal(observeCpuTimeCounters(['0'], null)!.complete, false);
  for (const stat of ['cpu1 1 2 3 4', 'cpu0 1 2 3', 'cpu0 1 2 x 4', 'cpu0 1 2 3 9007199254740992',
    'cpu0 1 2 3 4\ncpu0 5 6 7 8']) {
    const result = observeCpuTimeCounters(['0'], stat)!;
    assert.equal(result.complete, false, stat);
    assert.equal(result.cpus[0].ticks, null, stat);
  }
  assert.equal(observeCpuTimeCounters(['0', 'bad'], 'cpu0 1 2 3 4')!.complete, false);
});
