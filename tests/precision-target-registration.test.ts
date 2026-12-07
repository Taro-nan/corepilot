import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerPrecisionTarget, sourceFilesFromEvidence } from '../src/application/precision-target-registration.js';
import { evaluatorContentSha256 } from '../src/evaluator/formal-evaluator.js';

function catalog(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-target-'));
  const packageRoot = path.join(root, 'packages', 'project-aaaaaaaa', '0.1.0');
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({
    schema_version: 1, package_id: 'project-aaaaaaaa', version: '0.1.0', owner: 'human-review-required',
    library: { name: 'lib', source_compatibility: ['UNVERIFIED'], target_compatibility: ['UNVERIFIED'] },
    qualification: { state: 'DRAFT', reviewer: null, reviewed_at: null },
    functions: [{ function_id: 'seed', api: 'seedApi' }],
    build_definitions: [{ build_id: 'discovered-build', definition: 'build/discovered.json' }],
    formal_evaluators: [{ evaluator_id: 'project-aaaaaaaa-seed', version: '0.1.0', owner: 'human-review-required', digest: '1'.repeat(64), catalog_path: 'project-aaaaaaaa-seed/0.1.0' }],
    targets: [{ target_id: 'seed', function_id: 'seed', build_id: 'discovered-build',
      evaluator: { evaluator_id: 'project-aaaaaaaa-seed', evaluator_version: '0.1.0' },
      candidate_scope: { include: ['src/seed.cpp'], exclude: ['ctest/'] },
      development_benchmark: { evaluator: { evaluator_id: 'project-aaaaaaaa-seed', evaluator_version: '0.1.0' }, workload_ids: ['review-required'] },
      artifacts: { candidate: { artifact_id: 'unverified-candidate', relative_path: 'lib/lib.so' },
        baseline: { id: 'unverified-baseline', library: 'lib', version: 'UNVERIFIED', sha256: '0'.repeat(64) } },
      performance_acceptance: { weighted_geomean_min: 1, overall_ci_lower_min: 1, key_case_ci_lower_min: 1, confidence_level: 0.95 },
      analysis_sampling: { interleave_seed: 0, bootstrap_iterations: 100 },
      domain_payload: { onboarding_draft: true } }],
  }, null, 2));
  const evaluatorRoot = path.join(root, 'evaluators', 'project-aaaaaaaa-seed', '0.1.0');
  fs.mkdirSync(evaluatorRoot, { recursive: true });
  fs.writeFileSync(path.join(evaluatorRoot, 'manifest.json'), JSON.stringify({ evaluator_id: 'project-aaaaaaaa-seed', version: '0.1.0',
    digest: '0'.repeat(64), domain: { api: 'seedApi' }, target: { platform: 'UNKNOWN_REVIEW_REQUIRED' }, correctness: {}, performance: {} }, null, 2));
  fs.writeFileSync(path.join(evaluatorRoot, 'qualification.json'), JSON.stringify({ evaluator_id: 'project-aaaaaaaa-seed', version: '0.1.0',
    subject_digest: '1'.repeat(64), status: 'DRAFT' }, null, 2));
  fs.writeFileSync(path.join(evaluatorRoot, 'README.md'), 'placeholder');
  return root;
}

const input = { project_id: 'aaaaaaaa-1111-2222-3333-444444444444', package_id: 'project-aaaaaaaa',
  package_version: '0.1.0', api: 'ippiMin_8u_C3R', source_files: ['src/image-statistics-functions/ippiMin.cpp'] };

test('a new interface becomes a comparable target without editing the repository', () => {
  const root = catalog();
  const registered = registerPrecisionTarget({ ...input, catalogRoot: root });
  assert.equal(registered.created, true);
  assert.equal(registered.target_id, 'ippi-min-8u-c3r');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'packages', 'project-aaaaaaaa', '0.1.0', 'package.json'), 'utf8'));
  const target = manifest.targets.find((one: { target_id: string }) => one.target_id === 'ippi-min-8u-c3r');
  assert.deepEqual(target.candidate_scope.include, ['src/image-statistics-functions/ippiMin.cpp']);
  assert.equal(target.evaluator.evaluator_id, registered.evaluator_id);
  assert.equal(manifest.functions.at(-1).api, 'ippiMin_8u_C3R');
  // The recorded digest must be the one the loader will recompute, or the package stops loading.
  const evaluatorRoot = path.join(root, 'evaluators', registered.evaluator_id, registered.evaluator_version);
  assert.equal(manifest.formal_evaluators.at(-1).digest, evaluatorContentSha256(evaluatorRoot));
  assert.equal(JSON.parse(fs.readFileSync(path.join(evaluatorRoot, 'manifest.json'), 'utf8')).digest, evaluatorContentSha256(evaluatorRoot));
});

test('registering the same interface twice reuses the first record', () => {
  const root = catalog();
  const first = registerPrecisionTarget({ ...input, catalogRoot: root });
  const second = registerPrecisionTarget({ ...input, catalogRoot: root });
  assert.equal(second.created, false);
  assert.equal(second.target_id, first.target_id);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'packages', 'project-aaaaaaaa', '0.1.0', 'package.json'), 'utf8'));
  assert.equal(manifest.targets.filter((one: { function_id: string }) => one.function_id === 'ippi-min-8u-c3r').length, 1);
});

test('registration refuses another project package and missing source evidence', () => {
  const root = catalog();
  assert.throws(() => registerPrecisionTarget({ ...input, catalogRoot: root, package_id: 'project-bbbbbbbb' }), /自己的库包/);
  assert.throws(() => registerPrecisionTarget({ ...input, catalogRoot: root, source_files: [] }), /修改范围/);
});

test('source files come from the frozen repository evidence only', () => {
  assert.deepEqual(sourceFilesFromEvidence([
    { source: 'HEADER', detail: 'headers/hmppi.h' },
    { source: 'REPOSITORY_INSPECTION', detail: 'a/ippiMin.cpp, b/ippiMin.cpp' },
  ]), ['a/ippiMin.cpp', 'b/ippiMin.cpp']);
});