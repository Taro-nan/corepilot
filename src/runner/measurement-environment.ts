import fs from 'node:fs';
import os from 'node:os';

function read(filename: string) { try { return fs.readFileSync(filename, 'utf8').trim(); } catch { return null; } }
function numeric(filename: string) { const value = read(filename); return value !== null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null; }

/** A bounded observation of declared CPUs; resource enforcement is recorded separately. */
export function observeDeclaredCpus(sets: readonly string[], readValue: (filename: string) => string | null = read) {
  if (!sets.length) return null;
  const cpus = new Set<number>();
  let complete = true;
  for (const set of sets) {
    if (!/^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/.test(set)) { complete = false; continue; }
    for (const part of set.split(',')) {
      const [firstText, lastText = firstText] = part.split('-');
      const first = Number(firstText), last = Number(lastText);
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first > last || last > 1_000_000) { complete = false; continue; }
      for (let cpu = first; cpu <= last; cpu++) {
        if (cpus.size >= 256 && !cpus.has(cpu)) { complete = false; break; }
        cpus.add(cpu);
      }
    }
  }
  const entries = [...cpus].sort((a, b) => a - b).map(cpu => {
    const root = `/sys/devices/system/cpu/cpu${cpu}`;
    const freq = readValue(`${root}/cpufreq/scaling_cur_freq`);
    const frequency = freq !== null && freq.trim() !== '' && Number.isFinite(Number(freq)) && Number(freq) > 0 ? Number(freq) : null;
    return { cpu, governor: readValue(`${root}/cpufreq/scaling_governor`) || null, frequency_khz: frequency };
  });
  return { scope: 'declared' as const, complete, cpus: entries };
}

/** Kernel cumulative tick counters for declared CPUs; snapshots include all activity, including this experiment. */
export function observeCpuTimeCounters(sets: readonly string[], procStat: string | null) {
  const declared = observeDeclaredCpus(sets, () => null);
  if (!declared) return null;
  const wanted = new Set(declared.cpus.map(item => item.cpu));
  const counters = new Map<number, number[] | null>();
  if (procStat !== null) for (const line of procStat.split('\n')) {
    const match = /^cpu(\d+)\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    const cpu = Number(match[1]);
    if (!wanted.has(cpu)) continue;
    if (counters.has(cpu)) { counters.set(cpu, null); continue; }
    const fields = match[2].trim().split(/\s+/);
    const values = fields.map(field => /^\d+$/.test(field) ? Number(field) : NaN);
    counters.set(cpu, fields.length >= 4 && values.every(Number.isSafeInteger) ? values : null);
  }
  const cpus = declared.cpus.map(({ cpu }) => ({ cpu, ticks: counters.get(cpu) ?? null }));
  return { scope: 'declared' as const, source: '/proc/stat' as const, unit: 'USER_HZ ticks' as const,
    fields: ['user', 'nice', 'system', 'idle', 'iowait', 'irq', 'softirq', 'steal', 'guest', 'guest_nice'],
    complete: declared.complete && procStat !== null && cpus.every(item => item.ticks !== null), cpus };
}

/** Observation only; unavailable kernel counters remain unknown. */
export function observeMeasurementEnvironment(cpuSets: readonly string[] = []) {
  return { recorded_at: new Date().toISOString(), platform: process.platform,
    load_average: process.platform === 'linux' ? os.loadavg() : null, free_memory_bytes: os.freemem(),
    declared_cpu_observations: observeDeclaredCpus(cpuSets),
    declared_cpu_time_counters: process.platform === 'linux' ? observeCpuTimeCounters(cpuSets, read('/proc/stat')) : null,
    cpu0: { governor: read('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor'),
      frequency_khz: numeric('/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq'),
      thermal_throttle_count: numeric('/sys/devices/system/cpu/cpu0/thermal_throttle/core_throttle_count') },
    notes: ['Observations do not prove absence of external workloads. CPU0 frequency is a platform probe, not a frequency measurement for every benchmark core.',
      'Declared CPU observations are snapshots, not proof of affinity or that a core executed a workload.',
      'CPU time counters include this experiment, other processes and kernel activity; they cannot attribute or exclude interference.'] };
}
