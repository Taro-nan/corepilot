import fs from 'node:fs';
import { TextDecoder } from 'node:util';

export interface ElfExports {
  status: 'AVAILABLE' | 'UNAVAILABLE' | 'TRUNCATED';
  symbols: string[];
  reason?: string;
}

const MAX_FILE_BYTES = 128 * 1024 * 1024;
const MAX_SYMBOLS = 20_000;
const MAX_ENTRIES = 1_000_000;
const MAX_NAME_BYTES = 4096;

class InspectionError extends Error {}

/**
 * Inspect ELF metadata without loading or executing the binary. Shared objects
 * and executables use their dynamic symbol table. Relocatable objects do not
 * establish exports of a loadable entry. Names are unversioned and sorted.
 * An incomplete result must never be used to conclude a symbol is absent.
 */
export function readElfExports(filename: string): ElfExports {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const before = fs.fstatSync(fd);
    if (!before.isFile()) throw new InspectionError('Not a regular file');
    if (before.size > MAX_FILE_BYTES) return { status: 'TRUNCATED', symbols: [], reason: 'ELF file exceeds inspection size limit' };
    const data = Buffer.alloc(before.size);
    let read = 0;
    while (read < data.length) {
      const count = fs.readSync(fd, data, read, data.length - read, read);
      if (!count) throw new InspectionError('File changed or ended during inspection');
      read += count;
    }
    const after = fs.fstatSync(fd);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new InspectionError('File changed during inspection');
    }
    return inspectElf(data);
  } catch (error) {
    return { status: 'UNAVAILABLE', symbols: [], reason: error instanceof Error ? error.message : 'ELF inspection failed' };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* The read result is already determined. */ }
    }
  }
}

function inspectElf(data: Buffer): ElfExports {
  const fail = (message: string): never => { throw new InspectionError(message); };
  const range = (offset: number, size: number) => {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0 || offset > data.length || size > data.length - offset) {
      fail('ELF structure extends beyond file bounds');
    }
  };
  range(0, 16);
  if (data[0] !== 0x7f || data[1] !== 0x45 || data[2] !== 0x4c || data[3] !== 0x46) fail('Not an ELF file');
  const is64 = data[4] === 2;
  if (data[4] !== 1 && !is64) fail('Unsupported ELF class');
  if (data[5] !== 1 && data[5] !== 2) fail('Unsupported ELF byte order');
  if (data[6] !== 1) fail('Unsupported ELF identification version');
  const little = data[5] === 1;
  const u16 = (offset: number) => { range(offset, 2); return little ? data.readUInt16LE(offset) : data.readUInt16BE(offset); };
  const u32 = (offset: number) => { range(offset, 4); return little ? data.readUInt32LE(offset) : data.readUInt32BE(offset); };
  const u64 = (offset: number) => {
    range(offset, 8);
    const value = little ? data.readBigUInt64LE(offset) : data.readBigUInt64BE(offset);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail('ELF value exceeds safe integer range');
    return Number(value);
  };
  const word = (offset: number) => is64 ? u64(offset) : u32(offset);
  const headerSize = is64 ? 64 : 52, sectionSize = is64 ? 64 : 40, symbolSize = is64 ? 24 : 16;
  range(0, headerSize);
  const type = u16(16);
  if (type !== 1 && type !== 2 && type !== 3) fail('Unsupported ELF file type');
  if (type === 1) fail('Relocatable ELF does not provide a loadable dynamic export table');
  const declaredHeaderSize = u16(is64 ? 52 : 40);
  if (u32(20) !== 1 || declaredHeaderSize < headerSize) fail('Invalid ELF header');
  range(0, declaredHeaderSize);
  const sectionOffset = word(is64 ? 40 : 32);
  const sectionEntrySize = u16(is64 ? 58 : 46);
  let sectionCount = u16(is64 ? 60 : 48);
  if (!sectionOffset) fail('ELF section table is unavailable');
  if (sectionEntrySize < sectionSize) fail('Invalid ELF section entry size');
  range(sectionOffset, sectionSize);
  if (u32(sectionOffset + 4) !== 0) fail('Invalid ELF null section');
  if (!sectionCount) sectionCount = word(sectionOffset + (is64 ? 32 : 20));
  if (!sectionCount || sectionCount > 1_000_000) fail('Invalid ELF section count');
  range(sectionOffset, sectionCount * sectionEntrySize);
  const section = (index: number) => sectionOffset + index * sectionEntrySize;
  const sectionType = (index: number) => u32(section(index) + 4);
  const sectionData = (index: number) => {
    const base = section(index);
    const offset = word(base + (is64 ? 24 : 16));
    const size = word(base + (is64 ? 32 : 20));
    range(offset, size);
    return { offset, size };
  };
  const symbolType = 11; // SHT_DYNSYM
  const tables: number[] = [];
  for (let i = 1; i < sectionCount; i++) if (sectionType(i) === symbolType) tables.push(i);
  if (!tables.length) fail('ELF dynamic symbol table is unavailable');
  const names = new Set<string>();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let examined = 0;
  for (const index of tables) {
    const base = section(index), link = u32(base + (is64 ? 40 : 24));
    const entrySize = word(base + (is64 ? 56 : 36));
    if (link === 0 || link >= sectionCount || sectionType(link) !== 3) fail('Invalid symbol string table link');
    const symbols = sectionData(index), strings = sectionData(link);
    if (entrySize < symbolSize || symbols.size < entrySize || symbols.size % entrySize !== 0 || !strings.size ||
        data[strings.offset] !== 0 || data[strings.offset + strings.size - 1] !== 0) fail('Invalid ELF symbol or string table');
    if (data.subarray(symbols.offset, symbols.offset + symbolSize).some(byte => byte !== 0)) fail('Invalid ELF null symbol');
    for (let pos = 0; pos < symbols.size; pos += entrySize) {
      if (++examined > MAX_ENTRIES) return { status: 'TRUNCATED', symbols: [...names].sort(), reason: 'ELF symbol entry limit reached' };
      const at = symbols.offset + pos, nameOffset = u32(at);
      const info = data[at + (is64 ? 4 : 12)], visibility = data[at + (is64 ? 5 : 13)] & 3;
      const defined = u16(at + (is64 ? 6 : 14));
      const binding = info >> 4, kind = info & 15;
      if (defined === 0xffff) fail('Extended symbol section indices are unsupported');
      // Ordinary functions, GNU indirect functions and untyped assembly
      // symbols can be callable. Data objects and TLS are not API functions.
      if (defined === 0 || ![1, 2, 10].includes(binding) || ![0, 2, 10].includes(kind) || (visibility !== 0 && visibility !== 3)) continue;
      if (defined < 0xff00 && defined >= sectionCount) fail('Invalid symbol section index');
      if (nameOffset === 0) continue;
      if (nameOffset >= strings.size) fail('Invalid symbol name offset');
      const start = strings.offset + nameOffset;
      const remaining = strings.offset + strings.size - start;
      const length = data.subarray(start, start + Math.min(remaining, MAX_NAME_BYTES + 1)).indexOf(0);
      if (length < 0) {
        if (remaining > MAX_NAME_BYTES) return { status: 'TRUNCATED', symbols: [...names].sort(), reason: 'ELF symbol name exceeds inspection limit' };
        fail('Unterminated ELF symbol name');
      }
      const end = start + length;
      const name = decoder.decode(data.subarray(start, end));
      if (name) names.add(name);
      if (names.size > MAX_SYMBOLS) {
        names.delete(name);
        return { status: 'TRUNCATED', symbols: [...names].sort(), reason: 'ELF export limit reached' };
      }
    }
  }
  return { status: 'AVAILABLE', symbols: [...names].sort() };
}
