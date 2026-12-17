import assert from 'node:assert/strict';
import test from 'node:test';
import { parseElf, looksLikeElf } from '../src/source-library/elf.js';

/** 构造一个够解析的最小 64 位小端 ELF：ehdr + 节表 + .dynamic + .dynstr。 */
function fakeElf(machine: number, needed: string[]): Buffer {
  const shoff = 64;
  const shentsize = 64;
  const shnum = 3;
  const dynOffset = shoff + shentsize * shnum;
  const dynamic = Buffer.alloc(16 * (needed.length + 1));
  const names = ['', ...needed];
  const strings = Buffer.from(names.join('\0') + '\0');
  const strOffset = dynOffset + dynamic.length;
  let cursor = 1;
  needed.forEach((name, index) => {
    dynamic.writeBigUInt64LE(1n, index * 16);
    dynamic.writeBigUInt64LE(BigInt(cursor), index * 16 + 8);
    cursor += Buffer.byteLength(name) + 1;
  });
  dynamic.writeBigUInt64LE(0n, needed.length * 16);

  const buffer = Buffer.alloc(strOffset + strings.length);
  buffer.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  buffer.writeUInt16LE(machine, 18);
  buffer.writeBigUInt64LE(BigInt(shoff), 0x28);
  buffer.writeUInt16LE(shentsize, 0x3a);
  buffer.writeUInt16LE(shnum, 0x3c);
  buffer.set(dynamic, dynOffset);
  buffer.set(strings, strOffset);

  const section = (index: number, type: number, offset: number, size: number, link: number) => {
    const base = shoff + index * shentsize;
    buffer.writeUInt32LE(type, base + 4);
    buffer.writeBigUInt64LE(BigInt(offset), base + 0x18);
    buffer.writeBigUInt64LE(BigInt(size), base + 0x20);
    buffer.writeUInt32LE(link, base + 0x28);
  };
  section(1, 6, dynOffset, dynamic.length, 2);
  section(2, 3, strOffset, strings.length, 0);
  return buffer;
}

test('ELF 解析：识别架构与依赖', () => {
  const buffer = fakeElf(0xb7, ['libc.so.6', 'libgomp.so.1']);
  assert.equal(looksLikeElf(buffer), true);
  const info = parseElf(buffer);
  assert.equal(info.architecture, 'aarch64');
  assert.equal(info.byteOrder, 'little');
  assert.deepEqual(info.needed, ['libc.so.6', 'libgomp.so.1']);
});

test('ELF 解析：x86-64 与无依赖', () => {
  const info = parseElf(fakeElf(0x3e, []));
  assert.equal(info.architecture, 'x86-64');
  assert.deepEqual(info.needed, []);
});

test('ELF 解析：非 ELF 直接报错', () => {
  assert.equal(looksLikeElf(Buffer.from('hello')), false);
  assert.throws(() => parseElf(Buffer.from('hello')));
});