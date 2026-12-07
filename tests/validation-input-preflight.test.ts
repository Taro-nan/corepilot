import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { VALIDATION_PYTHON_HARNESS } from '../src/application/validation-python-harness.js';

const python = process.platform === 'win32' ? 'python' : 'python3';

test('input preflight visits the approved inventory and reports a later construction error without loading a library', t => {
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python unavailable');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-input-preflight-'));
  try {
    fs.mkdirSync(path.join(root, 'support')); fs.mkdirSync(path.join(root, 'correctness'));
    const harness = path.join(root, 'support', 'corepilot_test.py');
    fs.writeFileSync(harness, VALIDATION_PYTHON_HARNESS);
    const script = path.join(root, 'support', 'test-correctness.py');
    fs.writeFileSync(script, `import json\nfrom corepilot_test import TestContext\nfrom test_inputs import build_inputs\nctx = TestContext.for_correctness(__file__)\nprint(json.dumps(ctx.build_inputs(build_inputs)))\n`);
    const cases = [1, 7, 64, 0, -5].map((n, index) => ({ case_id: `case-${index}`, threads: index + 1, parameters: { n }, execution: { input_id: `input-${index}` } }));
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ correctness: { case_ids: cases.map(c => c.case_id), tolerance: {} } }));
    fs.writeFileSync(path.join(root, 'correctness', 'cases.json'), JSON.stringify({ cases }));
    fs.writeFileSync(path.join(root, 'correctness', 'input-generation.json'), JSON.stringify({ inputs: Object.fromEntries(cases.map(c => [c.execution.input_id, `recipe-${c.parameters.n}`])) }));
    fs.writeFileSync(path.join(root, 'test-plan.json'), JSON.stringify({ candidate_api: 'kernel', baseline_api: 'kernel' }));
    const artifact = path.join(root, 'not-a-library'); fs.writeFileSync(artifact, 'not a dynamic library');
    const env = { ...process.env, COREPILOT_TEST_ASSETS_ROOT: root, COREPILOT_TEST_SEED: '42', COREPILOT_INNER_ITERATIONS: '1', COREPILOT_TIMING_SCOPE: 'kernel' };
    const run = () => spawnSync(python, [harness, '--preflight-inputs', artifact, '1', root], { env, encoding: 'utf8', windowsHide: true });
    const result = (stdout: string) => JSON.parse(stdout.trim().split(/\r?\n/).find(line => line.startsWith('COREPILOT_INPUT_PREFLIGHT '))!.slice('COREPILOT_INPUT_PREFLIGHT '.length));
    assert.equal(result(run().stdout).status, 'UNSUPPORTED');
    const hook = path.join(root, 'support', 'test_inputs.py');
    fs.writeFileSync(hook, 'legacy_value = 42\n');
    assert.equal(result(run().stdout).status, 'UNSUPPORTED');
    fs.writeFileSync(path.join(root, 'support', 'corepilot-input-preflight-v1'), 'COREPILOT_INPUT_PREFLIGHT_V1\n');
    fs.unlinkSync(hook);
    const missingHook = run(); assert.notEqual(missingHook.status, 0); assert.match(missingHook.stderr, /test_inputs.py is missing/);
    // A real failure pattern: the first, one-element case works but later input indexing exceeds its allocation.
    fs.writeFileSync(hook, `def build_inputs(ctx):\n    n = ctx.parameters['n']\n    assert ctx.seed == 42 and ctx.input_generation == 'recipe-' + str(n)\n    assert ctx.threads == int(ctx.subject_id.split('-')[-1]) + 1\n    values = [0] * max(0, n)\n    for i in range(max(0, n)):\n        values[2*i] = i\n    return values\n`);
    const failed = run(); assert.equal(failed.status, 1, failed.stderr);
    const report = result(failed.stdout);
    assert.equal(report.status, 'FAIL');
    assert.deepEqual(report.cases.map((item: { status: string }) => item.status), ['READY', 'FAIL', 'FAIL', 'READY', 'READY']);
    assert.match(report.cases[1].error, /IndexError/);
    fs.writeFileSync(hook, `def build_inputs(ctx):\n    n = max(0, ctx.parameters['n'])\n    values = [0] * (2*n)\n    for i in range(n): values[2*i] = i\n    return values\n`);
    const passed = run(); assert.equal(passed.status, 0, passed.stderr);
    assert.equal(result(passed.stdout).status, 'READY');
    const ordinary = spawnSync(python, [script, 'case-1', artifact, '2', root], { env, encoding: 'utf8', windowsHide: true });
    assert.equal(ordinary.status, 0, ordinary.stderr);
    assert.deepEqual(JSON.parse(ordinary.stdout), [0, 0, 1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0]);
    const selected = spawnSync(python, [harness, '--preflight-inputs', artifact, '1', root, JSON.stringify(['case-1'])], { env, encoding: 'utf8', windowsHide: true });
    assert.deepEqual(result(selected.stdout).cases.map((item: { case_id: string }) => item.case_id), ['case-1']);
    fs.writeFileSync(hook, 'def build_inputs(ctx):\n    ctx.parameters.get("n")\n');
    const missingReturn = run();
    assert.equal(missingReturn.status, 1);
    assert.match(result(missingReturn.stdout).cases[0].error, /build_inputs returned None/);
    fs.writeFileSync(hook, 'def build_inputs(ctx):\n    return {"nullable_pointer": None}\n');
    assert.equal(result(run().stdout).status, 'READY');
    fs.writeFileSync(script, 'from corepilot_test import TestContext\nctx = TestContext.for_correctness(__file__)\n');
    const unused = run(); assert.notEqual(unused.status, 0); assert.match(unused.stderr, /must import build_inputs/);
    fs.writeFileSync(script, `from corepilot_test import TestContext\nfrom test_inputs import build_inputs\nctx = TestContext.for_correctness(__file__)\nif False: ctx.build_inputs(build_inputs)\nctx.emit_correctness(True)\n`);
    const bypass = spawnSync(python, [script, 'case-1', artifact, '2', root], { env, encoding: 'utf8', windowsHide: true });
    assert.notEqual(bypass.status, 0); assert.match(bypass.stderr, /ctx.build_inputs\(build_inputs\) was not called/);
    fs.writeFileSync(script, `from corepilot_test import TestContext\nfrom test_inputs import build_inputs\nctx = TestContext.for_correctness(__file__)\nctx.build_inputs(build_inputs)\n`);
    fs.writeFileSync(hook, `def build_inputs(ctx):\n    ctx.load_library()\n`);
    const blocked = run(); assert.equal(blocked.status, 1);
    assert.match(result(blocked.stdout).cases[0].error, /cannot load the tested library/);
    fs.writeFileSync(path.join(root, 'correctness', 'cases.json'), JSON.stringify({ cases: cases.slice(0, 1) }));
    const mismatch = run(); assert.notEqual(mismatch.status, 0); assert.match(mismatch.stderr, /does not match cases.json/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
