import test from 'node:test';
import assert from 'node:assert/strict';
import { fixedDraftSourceExcerpts, precisionSourceReferences } from '../src/application/precision-source-references.js';

test('source context uses bounded recorded paths and line numbers, never command arguments', () => {
  assert.deepEqual(precisionSourceReferences('see interface/example.c:125/349 and interface/example.c:125'), [
    { path: 'interface/example.c', line: 125 }, { path: 'interface/example.c', line: 349 },
  ]);
  assert.deepEqual(precisionSourceReferences('no line number or plain prose'), []);
  assert.equal(precisionSourceReferences(Array.from({ length: 10 }, (_, i) => `src/file.c:${i + 1}`).join(' ')).length, 6);
});

test('fixed-plan CODE seeds compact passages for the selected symbol without neighboring APIs or unrelated discovery hits', () => {
  const files = [
    { file: 'misc.c', content: 'void cblas_cgemv_batch(void);' },
    { file: 'cblas.h', content: 'unrelated preamble'.repeat(400) + '\nvoid cblas_cgemv(int layout, int trans);\n' + 'x'.repeat(5000) },
    { file: 'interface/zgemv.c', content: 'void cblas_cgemv(int layout, int trans) { run(layout, trans); }' },
    { file: 'test.c', content: 'cblas_cgemv(0, 1);' },
  ];
  const evidence = fixedDraftSourceExcerpts(files, 'cblas_cgemv');
  assert.deepEqual(evidence.map(e => e.file), ['cblas.h', 'interface/zgemv.c']);
  assert.ok(evidence.every(e => e.content.includes('void cblas_cgemv(') && e.content.length <= 1400));
  assert.deepEqual(fixedDraftSourceExcerpts(files, 'missing'), []);
});
