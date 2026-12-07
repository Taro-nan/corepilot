import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { VALIDATION_PYTHON_HARNESS } from '../src/application/validation-python-harness.js';
import { comparePrecisionCalls } from '../src/evaluator/precision-call-comparison.js';

const python = process.platform === 'win32' ? 'python' : 'python3';

test('non-finite diagnostics remain valid JSON and preserve the observed values', t => {
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python unavailable');
  const script = `import json, sys\nn={}\nexec(sys.stdin.read(), n)\nd=n['_json_safe_diagnostics']({'values':[float('nan'),float('inf'),float('-inf'),1.25]})\nprint(json.dumps(d, allow_nan=False))\n`;
  const run = spawnSync(python, ['-c', script], { input: VALIDATION_PYTHON_HARNESS, encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { values: ['NaN', 'Infinity', '-Infinity', 1.25] });
});

test('separate correctness processes resolve each selected symbol and retain their outputs', t => {
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0 || spawnSync('gcc', ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python or C compiler unavailable');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-dual-loader-'));
  try {
    fs.mkdirSync(path.join(root, 'support')); fs.mkdirSync(path.join(root, 'correctness'));
    fs.writeFileSync(path.join(root, 'support', 'corepilot_test.py'), VALIDATION_PYTHON_HARNESS);
    // A historical same-name module is not an opt-in to input preflight.
    fs.writeFileSync(path.join(root, 'support', 'test_inputs.py'), 'legacy_value = 42\n');
    fs.writeFileSync(path.join(root, 'test-plan.json'), JSON.stringify({ candidate_api: 'unused', baseline_api: 'unused' }));
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ correctness: { tolerance: {} } }));
    fs.writeFileSync(path.join(root, 'correctness', 'cases.json'), JSON.stringify({ cases: [{ case_id: 'fixed', parameters: { n: 4 } }] }));
    const script = path.join(root, 'support', 'check.py');
    fs.writeFileSync(script, `import os\nfrom corepilot_test import TestContext\nctx=TestContext.for_correctness(__file__)\nlib=ctx.load_library()\napi=ctx.plan['baseline_api'] if ctx.role=='BASELINE' else ctx.plan['candidate_api']\nvalue=lib[api]()\nctx.emit_correctness(value == 7, {'actual':value, 'pid':os.getpid()})\n`);
    const observations = [];
    for (const [role, api, value] of [['CANDIDATE', 'candidate_kernel', 7], ['BASELINE', 'different_kernel', 9]] as const) {
      const source = path.join(root, `${role}.c`), library = path.join(root, `${role}.${process.platform === 'win32' ? 'dll' : 'so'}`);
      fs.writeFileSync(source, `#if defined(_WIN32)\n__declspec(dllexport)\n#endif\nint ${api}(void) { return ${value}; }\n`);
      const compiled = spawnSync('gcc', ['-shared', '-fPIC', '-o', library, source], { encoding: 'utf8', windowsHide: true });
      assert.equal(compiled.status, 0, compiled.stderr);
      const run = spawnSync(python, [script, 'fixed', library, '1', root], { encoding: 'utf8', windowsHide: true, env: { ...process.env,
        COREPILOT_TEST_ASSETS_ROOT: root, COREPILOT_TEST_SEED: '5', COREPILOT_INNER_ITERATIONS: '1', COREPILOT_TIMING_SCOPE: 'kernel',
        COREPILOT_CORRECTNESS_ROLE: role, COREPILOT_CANDIDATE_API: 'candidate_kernel', COREPILOT_BASELINE_API: 'different_kernel' } });
      assert.equal(run.status, 0, run.stderr);
      const result = JSON.parse(run.stdout.trim().slice('COREPILOT_MEASUREMENT '.length));
      assert.equal(result.role, role); assert.equal(result.domain_payload.symbol_resolution.api, api);
      assert.equal(result.domain_payload.artifact_identity.resolved_symbol_path, fs.realpathSync(library));
      assert.equal(result.domain_payload.diagnostics.actual, value);
      observations.push(result);
    }
    assert.notEqual(observations[0].domain_payload.diagnostics.pid, observations[1].domain_payload.diagnostics.pid);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('precision call captures original buffers, actual selected call and resulting bytes', t => {
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0 || spawnSync('gcc', ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python or C compiler unavailable');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-observed-call-'));
  try {
    fs.mkdirSync(path.join(root, 'support')); fs.mkdirSync(path.join(root, 'correctness'));
    fs.writeFileSync(path.join(root, 'support', 'corepilot_test.py'), VALIDATION_PYTHON_HARNESS);
    fs.writeFileSync(path.join(root, 'test-plan.json'), JSON.stringify({ candidate_api: 'kernel', baseline_api: 'kernel' }));
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ correctness: { tolerance: {} } }));
    fs.writeFileSync(path.join(root, 'correctness', 'cases.json'), JSON.stringify({ cases: [{ case_id: 'case', parameters: {} }] }));
    const source = path.join(root, 'library.c'), library = path.join(root, process.platform === 'win32' ? 'library.dll' : 'library.so');
    fs.writeFileSync(source, '#if defined(_WIN32)\n__declspec(dllexport)\n#endif\nvoid kernel(float *x, float *y, int n) { for(int i=0;i<n;i++) y[i]=x[i]; }\n');
    const compiled = spawnSync('gcc', ['-shared', '-fPIC', '-o', library, source], { encoding: 'utf8', windowsHide: true });
    assert.equal(compiled.status, 0, compiled.stderr);
    const script = path.join(root, 'support', 'check.py');
    fs.writeFileSync(script, `import ctypes\nfrom corepilot_test import TestContext\nctx=TestContext.for_correctness(__file__)\nlib=ctx.load_library()\nfn=lib['kernel']\nfn.argtypes=[ctypes.POINTER(ctypes.c_float),ctypes.POINTER(ctypes.c_float),ctypes.c_int]\nfn.restype=None\nx=(ctypes.c_float*2)(1.25,-2.5)\ny=(ctypes.c_float*2)(9,9)\nctx.capture_precision_call(fn,(x,y,ctypes.c_int(2)),{'x':x},{'y':y})\nctx.emit_correctness(list(y)==list(x))\n`);
    const run = spawnSync(python, [script, 'case', library, '1', root], { encoding: 'utf8', windowsHide: true, env: { ...process.env,
      COREPILOT_TEST_ASSETS_ROOT: root, COREPILOT_TEST_SEED: '1', COREPILOT_INNER_ITERATIONS: '1', COREPILOT_TIMING_SCOPE: 'kernel', COREPILOT_CORRECTNESS_ROLE: 'CANDIDATE' } });
    assert.equal(run.status, 0, run.stderr);
    const output = JSON.parse(run.stdout.trim().slice('COREPILOT_MEASUREMENT '.length));
    assert.equal(output.value, 'PASS');
    const observed = output.domain_payload.precision_call;
    assert.equal(observed.api, 'kernel'); assert.equal(observed.input_buffers.length, 2); assert.equal(observed.output_buffers[0].dtype, 'f32');
    assert.notEqual(observed.input_buffers[1].base64, observed.output_buffers[0].base64);
    assert.equal(observed.input_buffers[0].base64, observed.output_buffers[0].base64);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a contiguous floating-point structure return is captured component by component', t => {
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0 || spawnSync('gcc', ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python or C compiler unavailable');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-struct-return-'));
  try {
    fs.mkdirSync(path.join(root, 'support')); fs.mkdirSync(path.join(root, 'correctness'));
    fs.writeFileSync(path.join(root, 'support', 'corepilot_test.py'), VALIDATION_PYTHON_HARNESS);
    fs.writeFileSync(path.join(root, 'test-plan.json'), JSON.stringify({ candidate_api: 'kernel', baseline_api: 'kernel' }));
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ correctness: { tolerance: {} } }));
    fs.writeFileSync(path.join(root, 'correctness', 'cases.json'), JSON.stringify({ cases: [{ case_id: 'case', parameters: {} }] }));
    const source = path.join(root, 'library.c'), library = path.join(root, process.platform === 'win32' ? 'library.dll' : 'library.so');
    fs.writeFileSync(source, 'struct Pair { float r; float i; };\n#if defined(_WIN32)\n__declspec(dllexport)\n#endif\nstruct Pair kernel(void) { struct Pair x = {1.25f,-2.5f}; return x; }\n');
    const compiled = spawnSync('gcc', ['-shared', '-fPIC', '-o', library, source], { encoding: 'utf8', windowsHide: true });
    assert.equal(compiled.status, 0, compiled.stderr);
    const script = path.join(root, 'support', 'check.py');
    fs.writeFileSync(script, `import ctypes\nfrom corepilot_test import TestContext\nclass Pair(ctypes.Structure): _fields_=[('r',ctypes.c_float),('i',ctypes.c_float)]\nctx=TestContext.for_correctness(__file__)\nlib=ctx.load_library()\nfn=lib['kernel']; fn.argtypes=[]; fn.restype=Pair\nvalue=ctx.capture_precision_call(fn,(),{}, {})\nctx.emit_correctness(value.r == 1.25 and value.i == -2.5)\n`);
    const run = spawnSync(python, [script, 'case', library, '1', root], { encoding: 'utf8', windowsHide: true, env: { ...process.env,
      COREPILOT_TEST_ASSETS_ROOT: root, COREPILOT_TEST_SEED: '1', COREPILOT_INNER_ITERATIONS: '1', COREPILOT_TIMING_SCOPE: 'kernel', COREPILOT_CORRECTNESS_ROLE: 'CANDIDATE' } });
    assert.equal(run.status, 0, run.stderr);
    const output = JSON.parse(run.stdout.trim().slice('COREPILOT_MEASUREMENT '.length));
    const captured = output.domain_payload.precision_call.output_buffers[0];
    assert.equal(captured.name, '$return'); assert.equal(captured.dtype, 'f32'); assert.equal(captured.size, 8);
    const bytes = Buffer.from(captured.base64, 'base64');
    assert.equal(bytes.readFloatLE(0), 1.25); assert.equal(bytes.readFloatLE(4), -2.5);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('by-value structures use their actual scalar layout when comparing two library calls', t => {
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0 || spawnSync('gcc', ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python or C compiler unavailable');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-struct-argument-'));
  try {
    fs.mkdirSync(path.join(root, 'support')); fs.mkdirSync(path.join(root, 'correctness'));
    fs.writeFileSync(path.join(root, 'support', 'corepilot_test.py'), VALIDATION_PYTHON_HARNESS);
    fs.writeFileSync(path.join(root, 'test-plan.json'), JSON.stringify({ candidate_api: 'kernel', baseline_api: 'kernel' }));
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ correctness: { tolerance: {} } }));
    fs.writeFileSync(path.join(root, 'correctness', 'cases.json'), JSON.stringify({ cases: [{ case_id: 'case', parameters: {} }] }));
    const source = path.join(root, 'library.c'), library = path.join(root, process.platform === 'win32' ? 'library.dll' : 'library.so');
    fs.writeFileSync(source, 'struct Shape { int w; int h; };\n#if defined(_WIN32)\n__declspec(dllexport)\n#endif\nint kernel(float *x, struct Shape shape, float *out) { out[0] = x[0] + shape.w + shape.h; return 0; }\n');
    const compiled = spawnSync('gcc', ['-shared', '-fPIC', '-o', library, source], { encoding: 'utf8', windowsHide: true });
    assert.equal(compiled.status, 0, compiled.stderr);
    const script = path.join(root, 'support', 'check.py');
    fs.writeFileSync(script, `import ctypes, os\nfrom corepilot_test import TestContext\nclass CandidateShape(ctypes.Structure): _fields_=[('width',ctypes.c_int32),('height',ctypes.c_int32)]\nclass BaselineShape(ctypes.Structure): _fields_=[('w',ctypes.c_int32),('h',ctypes.c_int32)]\nclass PointerShape(ctypes.Structure): _fields_=[('p',ctypes.c_void_p)]\nctx=TestContext.for_correctness(__file__)\nlib=ctx.load_library(); fn=lib['kernel']\nshape_type=BaselineShape if ctx.role=='BASELINE' else CandidateShape\nfn.argtypes=[ctypes.POINTER(ctypes.c_float),shape_type,ctypes.POINTER(ctypes.c_float)]; fn.restype=ctypes.c_int32\nx=(ctypes.c_float*1)(1.25); out=(ctypes.c_float*1)(0)\ntry:\n ctx.capture_precision_call(fn,(x,PointerShape(123),out),{'x':x},{'out':out})\n raise AssertionError('pointer structure must not be called')\nexcept ValueError as error:\n assert 'pointer' in str(error)\nshape=shape_type(int(os.environ['TEST_WIDTH']),2)\nstatus=ctx.capture_precision_call(fn,(x,shape,out),{'x':x},{'out':out},return_kind='status',return_status_codes={'0':'SUCCESS'})\nctx.emit_correctness(status==0 and out[0]==1.25+shape.w+shape.h if ctx.role=='BASELINE' else status==0 and out[0]==1.25+shape.width+shape.height)\n`);
    const calls = [];
    for (const [role, width] of [['CANDIDATE', '3'], ['BASELINE', '3'], ['BASELINE', '4']] as const) {
      const run = spawnSync(python, [script, 'case', library, '1', root], { encoding: 'utf8', windowsHide: true, env: { ...process.env,
        COREPILOT_TEST_ASSETS_ROOT: root, COREPILOT_TEST_SEED: '1', COREPILOT_INNER_ITERATIONS: '1', COREPILOT_TIMING_SCOPE: 'kernel', COREPILOT_CORRECTNESS_ROLE: role, TEST_WIDTH: width } });
      assert.equal(run.status, 0, run.stderr);
      const result = JSON.parse(run.stdout.trim().slice('COREPILOT_MEASUREMENT '.length));
      assert.equal(result.value, 'PASS'); calls.push(result.domain_payload.precision_call);
    }
    assert.equal(calls[0].arguments[1].struct.size, 8);
    assert.deepEqual(calls[0].arguments[1], calls[1].arguments[1]);
    assert.equal(comparePrecisionCalls(calls[0], calls[1], { candidate: 'kernel', baseline: 'kernel' }, { absolute: 0, relative: 0 }).status, 'MATCH');
    assert.equal(comparePrecisionCalls(calls[0], calls[2], { candidate: 'kernel', baseline: 'kernel' }, { absolute: 0, relative: 0 }).status, 'UNVERIFIED');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('captured output regions and per-library status meanings survive real ctypes calls', t => {
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0 || spawnSync('gcc', ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python or C compiler unavailable');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-region-capture-'));
  try {
    fs.mkdirSync(path.join(root, 'support')); fs.mkdirSync(path.join(root, 'correctness'));
    fs.writeFileSync(path.join(root, 'support', 'corepilot_test.py'), VALIDATION_PYTHON_HARNESS);
    fs.writeFileSync(path.join(root, 'test-plan.json'), JSON.stringify({ candidate_api: 'kernel', baseline_api: 'kernel' }));
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ correctness: { tolerance: {} } }));
    fs.writeFileSync(path.join(root, 'correctness', 'cases.json'), JSON.stringify({ cases: [{ case_id: 'case', parameters: {} }] }));
    const source = path.join(root, 'library.c'), library = path.join(root, process.platform === 'win32' ? 'library.dll' : 'library.so');
    fs.writeFileSync(source, '#if defined(_WIN32)\n__declspec(dllexport)\n#endif\nint kernel(float *out) { out[1]=1; out[2]=2; out[5]=3; out[6]=4; return 0; }\n');
    const compiled = spawnSync('gcc', ['-shared', '-fPIC', '-o', library, source], { encoding: 'utf8', windowsHide: true });
    assert.equal(compiled.status, 0, compiled.stderr);
    const script = path.join(root, 'support', 'check.py');
    fs.writeFileSync(script, `import ctypes\nfrom corepilot_test import TestContext\nctx=TestContext.for_correctness(__file__)\nfn=ctx.load_library()['kernel']; fn.argtypes=[ctypes.POINTER(ctypes.c_float)]; fn.restype=ctypes.c_int32\nout=(ctypes.c_float*8)()\nbad={'offset_bytes':2,'row_bytes':8,'row_stride_bytes':16,'rows':2}\ntry:\n ctx.capture_precision_call(fn,(out,),{}, {'out':out},output_regions={'out':bad},return_kind='status')\n raise AssertionError('invalid region was accepted')\nexcept ValueError:\n assert list(out)==[0]*8\nregion={'offset_bytes':4,'row_bytes':8,'row_stride_bytes':16,'rows':2}\nstatus=ctx.capture_precision_call(fn,(out,),{}, {'out':out},output_regions={'out':region},return_kind='status',return_status_codes={'0':'SUCCESS'})\nctx.emit_correctness(status==0 and out[6]==4)\n`);
    const calls = [];
    for (const role of ['CANDIDATE', 'BASELINE']) {
      const run = spawnSync(python, [script, 'case', library, '1', root], { encoding: 'utf8', windowsHide: true, env: { ...process.env,
        COREPILOT_TEST_ASSETS_ROOT: root, COREPILOT_TEST_SEED: '1', COREPILOT_INNER_ITERATIONS: '1', COREPILOT_TIMING_SCOPE: 'kernel', COREPILOT_CORRECTNESS_ROLE: role } });
      assert.equal(run.status, 0, run.stderr);
      const result = JSON.parse(run.stdout.trim().slice('COREPILOT_MEASUREMENT '.length));
      assert.equal(result.value, 'PASS'); calls.push(result.domain_payload.precision_call);
    }
    assert.deepEqual(calls[0].output_buffers[0].comparison_region, { offset_bytes: 4, row_bytes: 8, row_stride_bytes: 16, rows: 2 });
    assert.deepEqual(calls[0].return_status_codes, { '0': 'SUCCESS' });
    const result = comparePrecisionCalls(calls[0], calls[1], { candidate: 'kernel', baseline: 'kernel' }, { absolute: 0, relative: 0 });
    assert.equal(result.status, 'MATCH'); assert.equal(result.evidence?.finite_float_pairs, 4);
    assert.equal(result.evidence?.return_comparison?.status, 'MATCH');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('large precision buffers are saved as content-addressed files instead of truncated measurement output', t => {
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0 || spawnSync('gcc', ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python or C compiler unavailable');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corepilot-large-capture-'));
  try {
    fs.mkdirSync(path.join(root, 'support')); fs.mkdirSync(path.join(root, 'correctness'));
    fs.writeFileSync(path.join(root, 'support', 'corepilot_test.py'), VALIDATION_PYTHON_HARNESS);
    fs.writeFileSync(path.join(root, 'test-plan.json'), JSON.stringify({ candidate_api: 'kernel', baseline_api: 'kernel' }));
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ correctness: { tolerance: {} } }));
    fs.writeFileSync(path.join(root, 'correctness', 'cases.json'), JSON.stringify({ cases: [{ case_id: 'case', parameters: {} }] }));
    const source = path.join(root, 'library.c'), library = path.join(root, process.platform === 'win32' ? 'library.dll' : 'library.so');
    fs.writeFileSync(source, '#if defined(_WIN32)\n__declspec(dllexport)\n#endif\nvoid kernel(float *x, float *y, int n) { for(int i=0;i<n;i++) y[i]=x[i]; }\n');
    const compiled = spawnSync('gcc', ['-shared', '-fPIC', '-o', library, source], { encoding: 'utf8', windowsHide: true });
    assert.equal(compiled.status, 0, compiled.stderr);
    const script = path.join(root, 'support', 'check.py');
    fs.writeFileSync(script, `import ctypes\nfrom corepilot_test import TestContext\nctx=TestContext.for_correctness(__file__)\nlib=ctx.load_library()\nfn=lib['kernel']\nfn.argtypes=[ctypes.POINTER(ctypes.c_float),ctypes.POINTER(ctypes.c_float),ctypes.c_int]\nfn.restype=None\nx=(ctypes.c_float*50000)(*range(50000))\ny=(ctypes.c_float*50000)()\nctx.capture_precision_call(fn,(x,y,ctypes.c_int(50000)),{'x':x},{'y':y})\nctx.emit_correctness(y[49999]==49999, {'actual_values': list(y), 'max_absolute_error': 0})\n`);
    const env = { ...process.env, COREPILOT_TEST_ASSETS_ROOT: root, COREPILOT_TEST_SEED: '1', COREPILOT_INNER_ITERATIONS: '1',
      COREPILOT_TIMING_SCOPE: 'kernel', COREPILOT_CORRECTNESS_ROLE: 'CANDIDATE', COREPILOT_PRECISION_CAPTURE_FILES: '1', COREPILOT_PRECISION_DIAGNOSTIC_FILES: '1' };
    const run = spawnSync(python, [script, 'case', library, '1', root], { encoding: 'utf8', windowsHide: true, env });
    assert.equal(run.status, 0, run.stderr); assert.ok(run.stdout.length < 120000);
    const result = JSON.parse(run.stdout.trim().slice('COREPILOT_MEASUREMENT '.length));
    const captures = [...result.domain_payload.precision_call.input_buffers, ...result.domain_payload.precision_call.output_buffers];
    assert.equal(result.value, 'PASS'); assert.ok(captures.every(item => item.file_sha256 === item.sha256 && !item.base64));
    for (const item of captures) assert.equal(fs.statSync(path.join(root, 'precision-captures', `${item.sha256}.bin`)).size, 200000);
    const diagnostic = result.domain_payload.diagnostics;
    assert.equal(diagnostic.max_absolute_error, 0); assert.equal(diagnostic.full_record_file.format, 'json-utf8');
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'precision-captures', `${diagnostic.full_record_file.sha256}.bin`), 'utf8'));
    assert.equal(raw.actual_values.length, 50000); assert.equal(raw.actual_values[49999], 49999);
    const withoutCapability = spawnSync(python, [script, 'case', library, '1', root], { encoding: 'utf8', windowsHide: true, env: { ...env, COREPILOT_PRECISION_CAPTURE_FILES: '0' } });
    assert.notEqual(withoutCapability.status, 0); assert.match(withoutCapability.stderr, /file-backed capture support/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Python adapter asks the platform loader for symbol ownership', t => {
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python unavailable');
  const script = `import ctypes, json, os, sys\nnamespace={}\nexec(sys.stdin.read(),namespace)\np=namespace['_symbol_library_path'](ctypes.pythonapi.Py_IsInitialized)\nprint(json.dumps({'path':p,'exists':os.path.isfile(p)}))\n`;
  const run = spawnSync(python, ['-c', script], { input: VALIDATION_PYTHON_HARNESS, encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout) as { path: string; exists: boolean };
  assert.equal(result.exists, true);
  assert.equal(path.isAbsolute(result.path), true);
});

test('generated adapter reports the selected API provider and refuses an absent symbol', t => {
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0) return t.skip('Python unavailable');
  if (spawnSync('gcc', ['--version'], { windowsHide: true }).status !== 0) return t.skip('C compiler unavailable');
  const temp = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'corepilot-loader-test-'));
  assert.ok(path.resolve(root).startsWith(temp + path.sep));
  try {
    const support = path.join(root, 'support'), correctness = path.join(root, 'correctness'), benchmark = path.join(root, 'benchmark');
    for (const folder of [support, correctness, benchmark]) fs.mkdirSync(folder);
    const source = path.join(root, 'library.c');
    fs.writeFileSync(source, `#if defined(_WIN32)\n#define EXPORT __declspec(dllexport)\n#else\n#define EXPORT __attribute__((visibility("default")))\n#endif\nEXPORT int candidate_kernel(void) { return 7; }\nEXPORT int baseline_kernel(void) { return 9; }\n`);
    const library = path.join(root, process.platform === 'win32' ? 'library.dll' : 'library.so');
    const compiled = spawnSync('gcc', ['-shared', '-fPIC', '-o', library, source], { encoding: 'utf8', windowsHide: true });
    assert.equal(compiled.status, 0, compiled.stderr);
    fs.writeFileSync(path.join(support, 'corepilot_test.py'), VALIDATION_PYTHON_HARNESS);
    fs.writeFileSync(path.join(root, 'test-plan.json'), JSON.stringify({ candidate_api: 'candidate_kernel', baseline_api: 'baseline_kernel' }));
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ correctness: { tolerance: {} } }));
    fs.writeFileSync(path.join(correctness, 'cases.json'), JSON.stringify({ cases: [{ case_id: 'case', parameters: {} }] }));
    fs.writeFileSync(path.join(benchmark, 'workloads.json'), JSON.stringify({ workloads: [{ workload_id: 'workload', parameters: {} }] }));
    const script = path.join(support, 'fixture.py');
    fs.writeFileSync(script, `import sys\nfrom corepilot_test import TestContext\nartifact,root=sys.argv[1:3]\nsys.argv=['fixture','case',artifact,'1',root]\nctx=TestContext.for_correctness(__file__)\ntry: ctx.emit_correctness(True)\nexcept RuntimeError: pass\nelse: raise AssertionError('An unloaded library must not produce a measurement')\nlib=ctx.load_library()\nassert lib.candidate_kernel()==7\nctx.emit_correctness(True)\nsys.argv=['fixture','sample','BASELINE','workload',artifact,'0','1',root]\nctx=TestContext.for_performance(__file__)\nlib=ctx.load_library()\nassert lib.baseline_kernel()==9\nctx.emit_performance(1.0)\nctx.plan['baseline_api']='absent_kernel'\ntry: ctx.emit_performance(1.0)\nexcept (AttributeError,RuntimeError): pass\nelse: raise AssertionError('Missing API must not produce a measurement')\n`);
    const run = spawnSync(python, [script, library, root], { encoding: 'utf8', windowsHide: true,
      env: { ...process.env, COREPILOT_TEST_ASSETS_ROOT: root, COREPILOT_TEST_SEED: '1', COREPILOT_INNER_ITERATIONS: '1', COREPILOT_TIMING_SCOPE: 'kernel' } });
    assert.equal(run.status, 0, run.stderr);
    const lines = run.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 2);
    for (const [index, line] of lines.entries()) {
      assert.ok(line.startsWith('COREPILOT_MEASUREMENT '));
      const output = JSON.parse(line.slice('COREPILOT_MEASUREMENT '.length));
      assert.equal(output.domain_payload.artifact_identity.resolved_symbol_path, fs.realpathSync(library));
      assert.deepEqual(output.domain_payload.symbol_resolution, { api: index ? 'baseline_kernel' : 'candidate_kernel', method: 'ctypes_lookup_at_emit' });
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
