import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { validateArmPrecisionFacts } from '../src/application/precision-local-service.js';

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const input = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const output = Buffer.alloc(2048);
for (let i = 0; i < 256; i++) output.writeDoubleLE(i < 128 ? i : i - 256, i * 8);
const driver = { width: 256, height: 1, outputs: [{ status: 0 }, { status: 0 }], input_unchanged: true, guards_unchanged: true, padding_unchanged: true };
const record = { input_base64: input.toString('base64'), ft_base64: output.toString('base64'), hmppi_base64: output.toString('base64'), input_sha256: hash(input), ft_sha256: hash(output), hmppi_sha256: hash(output) };
const check = (d: unknown, r: unknown) => validateArmPrecisionFacts(JSON.stringify(d), 'CP_PRECISION_RESULT ' + JSON.stringify(r));

test('ARM results require two successful library calls and the fixed input', () => {
  const facts = check(driver, record);
  assert.equal(facts.libraries.length, 2);
  assert.deepEqual(facts.raw_outputs.map(item => item.name), ['IPPI-FT', 'HMPPI']);
  assert.equal(facts.raw_outputs[0].bytes.length, 2048);
  assert.ok(facts.libraries.every(item => item.result.mismatches === 0));
  assert.throws(() => check({ ...driver, outputs: [{ status: 0 }, { status: -1 }] }, record), /驱动/);
  assert.throws(() => check({ ...driver, guards_unchanged: false }, record), /驱动/);
  const other = Buffer.from(input); other[0] = 10;
  assert.throws(() => check(driver, { ...record, input_base64: other.toString('base64'), input_sha256: hash(other) }), /固定输入/);
  assert.throws(() => check(driver, { ...record, ft_sha256: '0'.repeat(64) }), /摘要/);
  assert.throws(() => check(driver, { ...record, hmppi_base64: output.subarray(0, 8).toString('base64') }), /长度/);
});
