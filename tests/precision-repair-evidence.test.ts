import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { applyRepairEdits, failedTestLocation, replaceDraftLines, verifyNumericalRepairEvidence } from '../src/application/precision-repair-evidence.js';
import { numericalFailureEvidence } from '../src/application/precision-agent-service.js';

test('repair traceback keeps the executed line and digest when a checkpoint moves the helper', () => {
  const file = { path: 'support/test-correctness.py', content: 'def inputs():\n    raise ValueError()\ninputs()\n' };
  const original = [file, { path: 'support/corepilot_test.py', content: 'def validate():\n    raise ValueError()' }];
  const working = new Map([[file.path, file]]);
  const traceback = ['Traceback (most recent call last):', '  File "/runner/support/test-correctness.py", line 3, in <module>',
    'x'.repeat(2200), '  File "/runner/support/test-correctness.py", line 2, in inputs',
    '  File "/runner/support/corepilot_test.py", line 2, in validate', '  File "/python/lib/external.py", line 4, in validate'].join('\n');
  const current = failedTestLocation(traceback, original, working)!;
  assert.equal(current.failing_test_frame.path, file.path);
  assert.equal(current.failing_test_frame.line, 2);
  assert.equal(current.failing_test_frame.revision, 'current');
  working.set(file.path, { ...file, content: '# new line\n' + file.content });
  const resumed = failedTestLocation(traceback, original, working)!;
  assert.equal(resumed.failing_test_frame.revision, 'original');
  assert.equal(resumed.failing_test_frame.sha256, createHash('sha256').update(file.content).digest('hex'));
  assert.match(resumed.failing_test_frame.excerpt, /^2:     raise ValueError\(\)$/m);
  assert.deepEqual(resumed.failed_file_outline, ['1: def inputs():']);
  assert.equal(failedTestLocation('No recorded traceback', [file], working), undefined);
});

test('numerical failure is selected for diagnosis only when measured failures exist', () => {
  const failure = { code: 'CANDIDATE_CORRECTNESS_FAILED', stage: 'CORRECTNESS' };
  const rows = [{ kind: 'CORRECTNESS_CASE', validity: 'VALID', subject_id: 'case', role: 'CANDIDATE', value: 'FAIL', domain_payload: { parameters: { n: 2 }, diagnostics: { actual: 2 } } },
    { kind: 'CORRECTNESS_CASE', validity: 'VALID', subject_id: 'case', role: 'BASELINE', value: 'PASS', domain_payload: { diagnostics: { actual: 1 } } }];
  const details = { task: { execution: { failure } }, measurements: rows };
  const evidence = JSON.parse(numericalFailureEvidence(details as never)!);
  assert.equal(evidence.length, 2);
  assert.equal(JSON.parse(evidence[0].diagnostics_excerpt).actual, 2);
  assert.equal(numericalFailureEvidence({ ...details, measurements: [rows[1]] } as never), null);
  assert.equal(numericalFailureEvidence({ ...details, task: { execution: { failure: { ...failure, stage: 'BUILD' } } } } as never), null);
});

test('line edits use the exact inspected file version and reject stale changes', () => {
  const files = [{ path: 'support/test-correctness.py', content: 'first\nwrong line\nthird\n' }];
  const digest = createHash('sha256').update(files[0].content).digest('hex');
  const edit = { path: files[0].path, start_line: 2, end_line: 2, expected_sha256: digest, replacement: 'correct line' };
  assert.equal(replaceDraftLines(files, edit)[0].content, 'first\ncorrect line\nthird\n');
  assert.throws(() => replaceDraftLines(files, { ...edit, expected_sha256: '0'.repeat(64) }), /changed/);
  assert.throws(() => replaceDraftLines(files, { ...edit, end_line: 10 }), /invalid/);
});

test('line edits allow a real larger repair while preserving file identity and size checks', () => {
  const original = Array.from({ length: 250 }, (_, i) => `line ${i}`).join('\n');
  const files = [{ path: 'support/test-correctness.py', content: original }];
  const digest = createHash('sha256').update(original).digest('hex');
  const replacement = 'corrected\n'.repeat(1500);
  const changed = replaceDraftLines(files, { path: files[0].path, start_line: 10, end_line: 200, expected_sha256: digest, replacement });
  assert.ok(changed[0].content.includes(replacement));
  assert.ok(changed[0].content.endsWith('line 249'));
  assert.throws(() => replaceDraftLines(files, { path: files[0].path, start_line: 1, end_line: 1,
    expected_sha256: digest, replacement: 'x'.repeat(200_001) }), /size|limit/);
});

test('small repair edits apply only once to an existing non-platform file', () => {
  const original = [{ path: 'support/test-correctness.py', content: 'before\nold exact text\nafter' }, { path: 'support/corepilot_test.py', content: 'protected adapter contents' }];
  const edit = { path: original[0].path, old_text: 'old exact text', new_text: 'new exact text' };
  assert.equal(applyRepairEdits(original, [edit])[0].content, 'before\nnew exact text\nafter');
  assert.equal(original[0].content, 'before\nold exact text\nafter');
  assert.throws(() => applyRepairEdits(original, [{ ...edit, old_text: 'missing anchor' }]));
  assert.throws(() => applyRepairEdits([{ ...original[0], content: 'old exact text\nold exact text' }], [edit]));
  assert.throws(() => applyRepairEdits(original, [{ ...edit, path: 'support/corepilot_test.py' }]));
  assert.throws(() => applyRepairEdits(original, [{ ...edit, path: 'new.py' }]));
});

test('repair evidence must quote actual inspected source and the original failed test', () => {
  const inspected = new Map([['src/function.c:10', 'if (stride < 0) adjust_pointer();'], ['search:foo', 'invented search text']]);
  const files = [{ path: 'support/test-correctness.py', content: 'pointer = adjust_pointer(buffer)' }];
  const evidence = { source_key: 'src/function.c:10', source_quote: 'if (stride < 0)', test_path: files[0].path, test_quote: 'pointer = adjust_pointer(buffer)', explanation: 'The pointer is adjusted twice.' };
  assert.match(verifyNumericalRepairEvidence(evidence, inspected, files), /independent validation/);
  assert.match(verifyNumericalRepairEvidence({ ...evidence, source_key: 'src/function.c:12' }, inspected, files), /independent validation/);
  assert.throws(() => verifyNumericalRepairEvidence({ ...evidence, source_key: 'src/other.c:10' }, inspected, files));
  assert.throws(() => verifyNumericalRepairEvidence({ ...evidence, source_quote: 'fabricated source' }, inspected, files));
  assert.throws(() => verifyNumericalRepairEvidence({ ...evidence, test_quote: 'fabricated test' }, inspected, files));
  assert.throws(() => verifyNumericalRepairEvidence({ ...evidence, source_key: 'search:foo', source_quote: 'invented search text' }, inspected, files));
});

test('repair may cite the unchanged saved input recipe as evidence of a test implementation mistake', () => {
  const plan = new Map([['saved-plan/case/example', '{"seed":0,"input_generation":"fixed recipe"}']]);
  const files = [{ path: 'support/test-correctness.py', content: 'seed = 123  # wrong seed' }];
  const evidence = { source_key: 'saved-plan/case/example', source_quote: '"seed":0', test_path: files[0].path,
    test_quote: 'seed = 123', explanation: 'The test must follow the saved seed.' };
  assert.match(verifyNumericalRepairEvidence(evidence, plan, files), /independent validation/);
  assert.throws(() => verifyNumericalRepairEvidence({ ...evidence, source_quote: '"seed":1' }, plan, files));
});
