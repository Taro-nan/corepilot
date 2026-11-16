import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { publishPrecisionAnalysis, readPrecisionAnalysis } from '../src/application/precision-analysis-store.js';

test('concurrent analyses publish exactly one complete record without overwriting it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-analysis-'));
  try {
    const filename = path.join(root, 'analysis.json');
    const values = [{ model: 'first', text: 'a'.repeat(16000) }, { model: 'second', text: 'b'.repeat(16000) }];
    const results = await Promise.all(values.map(value => publishPrecisionAnalysis(filename, value)));
    assert.deepEqual([...results].sort(), [false, true]);
    assert.deepEqual(JSON.parse(fs.readFileSync(filename, 'utf8')), values[results.indexOf(true)]);
    assert.deepEqual(fs.readdirSync(root), ['analysis.json']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('an incomplete existing analysis remains untouched for investigation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-analysis-damaged-'));
  try {
    const filename = path.join(root, 'analysis.json');
    fs.writeFileSync(filename, '{"incomplete":');
    assert.equal(await publishPrecisionAnalysis(filename, { model: 'new' }), false);
    await assert.rejects(readPrecisionAnalysis(filename, 'input', 'output'), /损坏/);
    assert.equal(fs.readFileSync(filename, 'utf8'), '{"incomplete":');
    assert.deepEqual(fs.readdirSync(root), ['analysis.json']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('only a well-formed analysis bound to the current raw results is returned', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-analysis-read-'));
  try {
    const filename = path.join(root, 'analysis.json');
    assert.equal(await readPrecisionAnalysis(filename, 'in', 'out'), null);
    const value = { interpretation: '观察', possible_causes: '推测', next_checks: '检查', model: 'model',
      input_sha256: 'in', output_sha256: 'out', created_at: '2026-11-11T00:00:00.000Z' };
    await publishPrecisionAnalysis(filename, value);
    assert.deepEqual(await readPrecisionAnalysis(filename, 'in', 'out'), value);
    await assert.rejects(readPrecisionAnalysis(filename, 'in', 'other'), /身份不一致/);
    fs.writeFileSync(filename, JSON.stringify({ ...value, interpretation: null }));
    await assert.rejects(readPrecisionAnalysis(filename, 'in', 'out'), /格式无效/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
