import fs from 'node:fs';
import os from 'node:os';
import type { RunnerMachineInfo } from '../contracts/runner-rpc.js';

type Features = NonNullable<RunnerMachineInfo['runtime_cpu_features']>;
const unknown = (): Features => ({ schema_version: 1, source: 'unavailable', scope: 'process', asimd: 'UNKNOWN', sve: 'UNKNOWN', sve2: 'UNKNOWN' });

/** Linux AArch64 HWCAP describes capabilities available to this process, not every core independently. */
export function parseArmAuxv(data: Buffer, endian: 'LE' | 'BE'): Features {
  if (!data.length || data.length % 16 !== 0) return unknown();
  const read = endian === 'LE' ? (offset: number) => data.readBigUInt64LE(offset) : (offset: number) => data.readBigUInt64BE(offset);
  let hwcap: bigint | undefined, hwcap2: bigint | undefined, terminated = false;
  for (let offset = 0; offset < data.length; offset += 16) {
    const type = read(offset), value = read(offset + 8);
    if (type === 0n) { terminated = true; break; }
    if (type === 16n) { if (hwcap !== undefined) return unknown(); hwcap = value; }
    if (type === 26n) { if (hwcap2 !== undefined) return unknown(); hwcap2 = value; }
  }
  if (!terminated) return unknown();
  const flag = (bits: bigint | undefined, mask: bigint): 'YES' | 'NO' | 'UNKNOWN' => bits === undefined ? 'UNKNOWN' : (bits & mask) !== 0n ? 'YES' : 'NO';
  return { schema_version: 1, source: 'linux-auxv', scope: 'process', asimd: flag(hwcap, 1n << 1n), sve: flag(hwcap, 1n << 22n), sve2: flag(hwcap2, 1n << 1n) };
}

export function probeArmRuntimeFeatures(): Features {
  if (process.platform !== 'linux' || process.arch !== 'arm64') return unknown();
  try { return parseArmAuxv(fs.readFileSync('/proc/self/auxv'), os.endianness()); }
  catch { return unknown(); }
}
