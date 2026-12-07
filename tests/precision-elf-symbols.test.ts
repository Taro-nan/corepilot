import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readElfExports } from '../src/application/precision-elf-symbols.js';

type SymbolSpec = { name: string; binding?: number; kind?: number; visibility?: number; section?: number };

// Constructs ELF metadata independently of a compiler, machine, or private binary.
function elf(bits: 32 | 64, little: boolean, specs: SymbolSpec[], options: { type?: number; extended?: boolean } = {}) {
  const is64 = bits === 64, eh = is64 ? 64 : 52, sh = is64 ? 64 : 40, sym = is64 ? 24 : 16;
  const names = [Buffer.from([0])];
  let nextOffset = 1;
  const offsets = specs.map(spec => { const offset = nextOffset; const name = Buffer.from(spec.name + '\0'); names.push(name); nextOffset += name.length; return offset; });
  const strings = Buffer.concat(names), symbolOffset = eh, stringOffset = symbolOffset + (specs.length + 1) * sym;
  const sectionOffset = stringOffset + strings.length, data = Buffer.alloc(sectionOffset + 3 * sh);
  const u16 = (at: number, n: number) => little ? data.writeUInt16LE(n, at) : data.writeUInt16BE(n, at);
  const u32 = (at: number, n: number) => little ? data.writeUInt32LE(n, at) : data.writeUInt32BE(n, at);
  const word = (at: number, n: number) => is64 ? (little ? data.writeBigUInt64LE(BigInt(n), at) : data.writeBigUInt64BE(BigInt(n), at)) : u32(at, n);
  data.set([0x7f, 0x45, 0x4c, 0x46, is64 ? 2 : 1, little ? 1 : 2, 1]);
  u16(16, options.type ?? 3); u32(20, 1); word(is64 ? 40 : 32, sectionOffset);
  u16(is64 ? 52 : 40, eh); u16(is64 ? 58 : 46, sh); u16(is64 ? 60 : 48, options.extended ? 0 : 3);
  if (options.extended) word(sectionOffset + (is64 ? 32 : 20), 3);
  const symbolSection = sectionOffset + sh, stringSection = sectionOffset + 2 * sh;
  u32(symbolSection + 4, options.type === 1 ? 2 : 11);
  word(symbolSection + (is64 ? 24 : 16), symbolOffset); word(symbolSection + (is64 ? 32 : 20), (specs.length + 1) * sym);
  u32(symbolSection + (is64 ? 40 : 24), 2); word(symbolSection + (is64 ? 56 : 36), sym);
  u32(stringSection + 4, 3); word(stringSection + (is64 ? 24 : 16), stringOffset); word(stringSection + (is64 ? 32 : 20), strings.length);
  strings.copy(data, stringOffset);
  specs.forEach((spec, i) => {
    const at = symbolOffset + (i + 1) * sym;
    u32(at, offsets[i]); data[at + (is64 ? 4 : 12)] = ((spec.binding ?? 1) << 4) | (spec.kind ?? 2);
    data[at + (is64 ? 5 : 13)] = spec.visibility ?? 0; u16(at + (is64 ? 6 : 14), spec.section ?? 1);
  });
  return { data, sectionOffset, stringOffset, symbolOffset, sh, sym, u16, u32, word };
}

function withFile(data: Buffer, run: (filename: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-elf-test-'));
  try { const filename = path.join(dir, 'sample.elf'); fs.writeFileSync(filename, data); run(filename); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

for (const bits of [32, 64] as const) for (const little of [true, false]) {
  test(`ELF${bits} ${little ? 'little' : 'big'} endian exports`, () => {
    const { data } = elf(bits, little, [
      { name: 'visible_function' }, { name: 'global_object', kind: 1 }, { name: 'weak', binding: 2 },
      { name: 'protected', visibility: 3 }, { name: 'ifunc', kind: 10 }, { name: 'tls', kind: 6 },
      { name: 'assembly_label', kind: 0 }, { name: 'unique', binding: 10, kind: 1 },
      { name: 'undefined', section: 0 }, { name: 'local', binding: 0 }, { name: 'hidden', visibility: 2 },
      { name: 'internal', visibility: 1 }, { name: 'section_symbol', kind: 3 }, { name: 'visible_function' },
    ], { extended: true });
    withFile(data, filename => assert.deepEqual(readElfExports(filename), { status: 'AVAILABLE', symbols: [
      'assembly_label', 'ifunc', 'protected', 'visible_function', 'weak',
    ] }));
  });
}

test('relocatable objects cannot establish loadable exports; empty dynamic tables remain available', () => {
  withFile(elf(64, true, [{ name: 'exported' }], { type: 1 }).data, filename => assert.equal(readElfExports(filename).status, 'UNAVAILABLE'));
  withFile(elf(32, false, []).data, filename => assert.deepEqual(readElfExports(filename), { status: 'AVAILABLE', symbols: [] }));
});

test('executables and shared objects do not mistake a static symbol table for dynamic exports', () => {
  for (const type of [2, 3]) {
    const f = elf(64, true, [{ name: 'not_a_dynamic_export' }], { type });
    f.u32(f.sectionOffset + f.sh + 4, 2);
    withFile(f.data, filename => assert.equal(readElfExports(filename).status, 'UNAVAILABLE'));
  }
});

test('missing, non-ELF, truncated, unsupported and malformed files are unavailable', () => {
  assert.equal(readElfExports(path.join(os.tmpdir(), 'corepilot-elf-no-such-file-987654321')).status, 'UNAVAILABLE');
  withFile(Buffer.from('not an ELF'), filename => assert.equal(readElfExports(filename).status, 'UNAVAILABLE'));
  const original = elf(64, true, [{ name: 'export' }]);
  for (const length of [0, 4, 16, 63, original.data.length - 1]) {
    withFile(original.data.subarray(0, length), filename => assert.equal(readElfExports(filename).status, 'UNAVAILABLE'));
  }
  const cases: Array<(f: ReturnType<typeof elf>) => void> = [
    f => { f.data[1] = 0xc5; }, f => { f.data[4] = 3; }, f => { f.data[5] = 0; }, f => { f.data[6] = 0; },
    f => { f.u16(16, 4); }, f => { f.word(40, 0); }, f => { f.u16(58, 1); },
    f => { f.word(40, Number.MAX_SAFE_INTEGER); },
    f => { f.u32(f.sectionOffset + f.sh + 40, 9); },
    f => { f.u32(f.sectionOffset + 2 * f.sh + 4, 1); },
    f => { f.word(f.sectionOffset + f.sh + 56, 0); },
    f => { f.word(f.sectionOffset + f.sh + 32, 0); },
    f => { f.data[f.symbolOffset] = 1; },
    f => { f.u32(f.sectionOffset + 4, 1); },
    f => { f.u32(f.symbolOffset + f.sym, 99999); },
    f => { f.u16(f.symbolOffset + f.sym + 6, 0xffff); },
    f => { f.u16(f.symbolOffset + f.sym + 6, 42); },
    f => { f.data[f.stringOffset + 7] = 65; },
    f => { f.data[f.stringOffset + 1] = 0xff; },
  ];
  for (const corrupt of cases) {
    const f = elf(64, true, [{ name: 'export' }]); corrupt(f);
    withFile(f.data, filename => { const result = readElfExports(filename); assert.equal(result.status, 'UNAVAILABLE'); assert.deepEqual(result.symbols, []); assert.ok(result.reason); });
  }
});

test('resource ceilings return TRUNCATED rather than an authoritative absence', () => {
  const specs = Array.from({ length: 20_001 }, (_, i) => ({ name: `f${i}` }));
  withFile(elf(64, true, specs).data, filename => {
    const result = readElfExports(filename); assert.equal(result.status, 'TRUNCATED'); assert.equal(result.symbols.length, 20_000); assert.ok(result.reason);
  });
  withFile(Buffer.alloc(0), filename => {
    fs.truncateSync(filename, 128 * 1024 * 1024 + 1);
    const result = readElfExports(filename); assert.equal(result.status, 'TRUNCATED'); assert.deepEqual(result.symbols, []); assert.ok(result.reason);
  });
  withFile(elf(64, true, [{ name: 'x'.repeat(4097) }]).data, filename => assert.equal(readElfExports(filename).status, 'TRUNCATED'));
});
