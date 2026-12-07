import type { PrecisionFormalCase, PrecisionReferenceProgram } from '../contracts/precision-agent.js';
import type { PrecisionCallSpec } from './precision-call-spec.js';

/**
 * Builds the correctness test that runs the frozen formal cases.
 *
 * Three things are fixed here and must stay fixed: the reference program is embedded unchanged,
 * the library under test is only observed, and the call is driven by an explicit call spec.
 * The spec exists because guessing the argument list produced a script that could not run:
 * the shared harness has no `ctx.library`, `emit_correctness` takes positionals, and C++ exports
 * are reached through `library[name]`.
 */

export interface ReferenceSymbols {
  /** Symbol as exported by the candidate library; IPPI-FT exports C++ mangled names. */
  candidate: string;
  /** Symbols tried when the plain name is absent, in order. */
  candidate_aliases?: string[];
  comparison: string;
  comparison_aliases?: string[];
}

export interface CorrectnessCodeInput {
  /** Library file the Runner loads for this role, relative to the assets root. */
  program: PrecisionReferenceProgram;
  cases: PrecisionFormalCase[];
  symbols: ReferenceSymbols;
  /** How the case input is laid out, so the generator can size the buffers. */
  layout: 'PLANE_C1' | 'PLANE_C3';
  /** Element width in bytes for the input plane. */
  element_bytes: number;
  /** Reviewed argument list. Generation refuses to guess one. */
  call: PrecisionCallSpec;
}

const q = (text: string): string => JSON.stringify(text);

/** Stable case identity, so the evaluator inventory and this script name the same cases. */
export function precisionCaseId(symbol: string, one: { kind: string; width: number }): string {
  const slug = symbol.replace(/_/g, '-').replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
  return `${slug}-${one.width}-${one.kind.toLowerCase()}`;
}

export function buildCorrectnessScript(input: CorrectnessCodeInput): string {
  const { call } = input;
  if (!call?.params?.length) throw new Error('缺少调用规格：请先从固定头文件证据生成参数表。');
  const src = call.params.find(param => param.role === 'src');
  if (!src) throw new Error('调用规格缺少源图像指针。');
  const cases = input.cases.map(one => ({ case_id: precisionCaseId(input.symbols.candidate, one),
    name: one.name, kind: one.kind, width: one.width, height: one.height, params_text: one.params_text }));
  const spec = { ...call, element: src.ctype };
  return `#!/usr/bin/env python3
"""Precision correctness test generated from the frozen formal plan.

Expected values come from the reviewed reference program embedded below; the library under
test is only observed. Regenerate this file instead of editing it: the reference digest is
what ties the run to the approved rule, and the call spec is what ties the run to the ABI.
"""
import ctypes
import json

from corepilot_test import TestContext

CANDIDATE_SYMBOL = ${q(input.symbols.candidate)}
CANDIDATE_ALIASES = ${JSON.stringify(input.symbols.candidate_aliases ?? [])}
COMPARISON_SYMBOL = ${q(input.symbols.comparison)}
COMPARISON_ALIASES = ${JSON.stringify(input.symbols.comparison_aliases ?? [])}
LAYOUT = ${q(input.layout)}
ELEMENT_BYTES = ${input.element_bytes}
REFERENCE_DIGEST = ${q(input.program.digest)}
# Recorded from the header. UNREVIEWED means a human still has to accept this ABI.
CALL_SPEC = ${JSON.stringify(spec, null, 2)}
CASES = ${JSON.stringify(cases, null, 2)}

CTYPES = {'uint8': ctypes.c_uint8, 'int8': ctypes.c_int8, 'uint16': ctypes.c_uint16,
          'int16': ctypes.c_int16, 'int32': ctypes.c_int32, 'float': ctypes.c_float,
          'double': ctypes.c_double}
ELEMENT = CTYPES[${q(src.ctype)}]


class Roi(ctypes.Structure):
    """Both vendors pass the ROI size by value as two int32 fields."""
    _fields_ = [('width', ctypes.c_int32), ('height', ctypes.c_int32)]


${input.program.code.split('\n').join('\n')}


def resolve(library, name, aliases):
    """The two libraries disagree on linkage; library[name] falls back to the mangled export."""
    for candidate in [name] + list(aliases):
        try:
            return library[candidate]
        except AttributeError:
            continue
    raise AttributeError('none of the recorded spellings exist: ' + ', '.join([name] + list(aliases)))


def build_input(case):
    """Deterministic plane: extremes sit where a wrong loop or a wide read would miss them."""
    width, height = case['width'], case['height']
    channels = 3 if LAYOUT == 'PLANE_C3' else 1
    rows = []
    for y in range(height):
        row = []
        for x in range(width):
            for c in range(channels):
                if case['kind'] == 'BOUNDARY':
                    edge = x in (0, width - 1) or y in (0, height - 1)
                    row.append((c * 97) % 256 if edge else ((x * 7 + y * 13 + c) % 64) + 1)
                else:
                    row.append((x * 3 + y * 5 + c * 41) % 251)
        rows.append(row)
    return rows


def argument_list(ctx, library, case, rows, buffers, outputs):
    """Builds the real argument list from the recorded spec, not from a fixed guess."""
    width, height = case['width'], case['height']
    channels = 3 if LAYOUT == 'PLANE_C3' else 1
    flat = [value for row in rows for value in row]
    src = (ELEMENT * len(flat))(*flat)
    buffers['src'] = src
    step = width * channels * ELEMENT_BYTES
    args, types = [], []
    for param in CALL_SPEC['params']:
        role = param['role']
        if role == 'src':
            args.append(src); types.append(ctypes.POINTER(ELEMENT))
        elif role == 'src_step':
            args.append(step); types.append(ctypes.c_int32)
        elif role == 'dst':
            dst = (ELEMENT * len(flat))()
            buffers[param['out_key']] = dst; outputs[param['out_key']] = dst
            args.append(dst); types.append(ctypes.POINTER(ELEMENT))
        elif role == 'dst_step':
            args.append(step); types.append(ctypes.c_int32)
        elif role == 'roi':
            args.append(Roi(width, height)); types.append(Roi)
        elif role == 'axis':
            args.append(int(json.loads(case['params_text'])['flip'])); types.append(ctypes.c_int32)
        elif role == 'out':
            count = int(param.get('out_elements') or 1)
            out = (ELEMENT * count)()
            buffers[param['out_key']] = out; outputs[param['out_key']] = out
            args.append(out); types.append(ctypes.POINTER(ELEMENT))
        else:
            raise RuntimeError('unknown parameter role in call spec: ' + str(role))
    # The harness loads one library per role, so the symbol has to follow the role too.
    if ctx.role == 'BASELINE':
        name, aliases = COMPARISON_SYMBOL, COMPARISON_ALIASES
    else:
        name, aliases = CANDIDATE_SYMBOL, CANDIDATE_ALIASES
    function = resolve(library, name, aliases)
    function.argtypes = types
    function.restype = ctypes.c_int32
    return function, args


def collect(case, buffers):
    """Turns the written buffers into the same keys the reference program returns."""
    width, height = case['width'], case['height']
    channels = 3 if LAYOUT == 'PLANE_C3' else 1
    produced = {}
    for param in CALL_SPEC['params']:
        if param['role'] == 'dst':
            data = buffers[param['out_key']]
            produced[param['out_key']] = [
                [int(data[(y * width + x) * channels + c]) for x in range(width) for c in range(channels)]
                for y in range(height)]
        elif param['role'] == 'out':
            data = buffers[param['out_key']]
            count = int(param.get('out_elements') or 1)
            produced[param['out_key']] = int(data[0]) if count == 1 else [int(data[i]) for i in range(count)]
    return produced


def run_case(ctx, library, case):
    rows = build_input(case)
    params = json.loads(case['params_text'])
    # Dimensions come from the case itself; the stored params only carry the rule's other knobs.
    params['w'], params['h'] = case['width'], case['height']
    params.pop('srcStep', None)
    params.pop('dstStep', None)
    expected = reference(params, {'src': rows})
    buffers, outputs = {}, {}
    function, args = argument_list(ctx, library, case, rows, buffers, outputs)
    status = ctx.capture_precision_call(function, args, inputs={'src': buffers['src']},
                                        outputs=outputs, return_kind='status')
    produced = collect(case, buffers)
    produced['status'] = 'ippStsNoErr' if int(status or 0) == 0 else int(status or 0)
    return expected, produced


def run():
    """One invocation reports exactly the case the evaluator asked for."""
    ctx = TestContext.for_correctness(__file__)
    selected = [case for case in CASES if case['case_id'] == ctx.subject_id]
    if len(selected) != 1:
        raise RuntimeError('case id ' + str(ctx.subject_id) + ' is not one of: ' +
                           ', '.join(case['case_id'] for case in CASES))
    library = ctx.load_library()
    expected, produced = run_case(ctx, library, selected[0])
    ctx.emit_correctness(produced == expected,
                         {'case': selected[0]['name'], 'expected': expected, 'produced': produced})


if __name__ == '__main__':
    run()
`;
}

/** The published digest is the contract that ties a run to the reviewed rule. */
export function scriptDigestNote(program: PrecisionReferenceProgram): string {
  return `reference program ${program.digest} (${program.entry})`;
}