/** 最小 ELF 读取：架构、字节序、DT_NEEDED、DT_SONAME。足够判断“这个包能不能在这台机器上加载”。 */

export interface ElfInfo {
  architecture: string;
  byteOrder: 'little' | 'big';
  needed: string[];
  soname: string | null;
}

const MACHINES: Record<number, string> = {
  0x03: 'x86',
  0x28: 'arm',
  0x3e: 'x86-64',
  0xb7: 'aarch64',
  0xf3: 'riscv',
};

const SHT_DYNAMIC = 6;
const DT_NULL = 0;
const DT_NEEDED = 1;
const DT_STRTAB = 5;
const DT_STRSZ = 10;
const DT_SONAME = 14;

export function looksLikeElf(buffer: Buffer): boolean {
  return buffer.length >= 20 && buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46;
}

function readString(table: Buffer, offset: number): string {
  if (offset < 0 || offset >= table.length) return '';
  const end = table.indexOf(0, offset);
  return table.toString('utf8', offset, end === -1 ? table.length : end);
}

export function parseElf(buffer: Buffer): ElfInfo {
  if (!looksLikeElf(buffer)) throw new Error('不是 ELF 文件');
  const is64 = buffer[4] === 2;
  const little = buffer[5] === 1;
  const u16 = (at: number) => little ? buffer.readUInt16LE(at) : buffer.readUInt16BE(at);
  const u32 = (at: number) => little ? buffer.readUInt32LE(at) : buffer.readUInt32BE(at);
  const u64 = (at: number) => Number(little ? buffer.readBigUInt64LE(at) : buffer.readBigUInt64BE(at));

  const machine = u16(18);
  const architecture = MACHINES[machine] ?? ('machine-0x' + machine.toString(16));
  const result: ElfInfo = { architecture, byteOrder: little ? 'little' : 'big', needed: [], soname: null };

  const shoff = is64 ? u64(0x28) : u32(0x20);
  const shentsize = is64 ? u16(0x3a) : u16(0x2e);
  const shnum = is64 ? u16(0x3c) : u16(0x30);
  if (!shoff || !shentsize || !shnum) return result;

  const sections: Array<{ type: number; offset: number; size: number; link: number }> = [];
  for (let index = 0; index < shnum; index += 1) {
    const base = shoff + index * shentsize;
    if (base + shentsize > buffer.length) break;
    sections.push({
      type: u32(base + 4),
      offset: is64 ? u64(base + 0x18) : u32(base + 0x10),
      size: is64 ? u64(base + 0x20) : u32(base + 0x14),
      link: u32(base + (is64 ? 0x28 : 0x18)),
    });
  }

  for (const section of sections) {
    if (section.type !== SHT_DYNAMIC) continue;
    const dynstr = sections[section.link];
    if (!dynstr) continue;
    const strings = buffer.subarray(dynstr.offset, dynstr.offset + dynstr.size);
    const entry = is64 ? 16 : 8;
    for (let at = section.offset; at + entry <= section.offset + section.size; at += entry) {
      const tag = is64 ? u64(at) : u32(at);
      const value = is64 ? u64(at + 8) : u32(at + 4);
      if (tag === DT_NULL) break;
      if (tag === DT_STRTAB || tag === DT_STRSZ) continue;
      const text = readString(strings, value);
      if (!text) continue;
      if (tag === DT_NEEDED) result.needed.push(text);
      if (tag === DT_SONAME) result.soname = text;
    }
    break;
  }
  result.needed = [...new Set(result.needed)].sort();
  return result;
}