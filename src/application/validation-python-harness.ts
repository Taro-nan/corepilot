import { VERIFY_TESTING_PRELOADS_PYTHON } from './testing-runtime-load.js';

/** Shared Python protocol adapter; generated code supplies library calls and reference logic. */
export const VALIDATION_PYTHON_HARNESS = `import ctypes
import ctypes.util
import ast
import base64
import hashlib
import importlib
import json
import math
import os
import pathlib
import subprocess
import sys
import traceback

${VERIFY_TESTING_PRELOADS_PYTHON}

def _json_safe_diagnostics(value):
    """Retain non-finite numerical evidence without emitting non-standard JSON."""
    if isinstance(value, float) and not math.isfinite(value):
        return 'NaN' if math.isnan(value) else ('Infinity' if value > 0 else '-Infinity')
    if isinstance(value, dict):
        return {key: _json_safe_diagnostics(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe_diagnostics(item) for item in value]
    return value

def _input_preflight_enabled(root):
    marker = root / 'support' / 'corepilot-input-preflight-v1'
    return marker.is_file() and marker.read_bytes() == b'COREPILOT_INPUT_PREFLIGHT_V1\\n'

def _symbol_library_path(function):
    """Report the loader's owner for a symbol pointer; this does not prove it was called."""
    address = ctypes.cast(function, ctypes.c_void_p)
    if not address.value:
        raise RuntimeError('Cannot observe a null API symbol address')
    if sys.platform == 'win32':
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel.GetModuleHandleExW.argtypes = [ctypes.c_uint32, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
        kernel.GetModuleHandleExW.restype = ctypes.c_int
        kernel.GetModuleFileNameW.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_wchar), ctypes.c_uint32]
        kernel.GetModuleFileNameW.restype = ctypes.c_uint32
        module = ctypes.c_void_p()
        if not kernel.GetModuleHandleExW(0x00000006, address, ctypes.byref(module)):
            raise RuntimeError('Cannot identify the module containing the API symbol')
        filename = ctypes.create_unicode_buffer(32768)
        size = kernel.GetModuleFileNameW(module, filename, len(filename))
        if not size or size >= len(filename):
            raise RuntimeError('Cannot identify the API symbol module path')
        return str(pathlib.Path(filename.value).resolve(strict=True))
    class DlInfo(ctypes.Structure):
        _fields_ = [('dli_fname', ctypes.c_char_p), ('dli_fbase', ctypes.c_void_p),
                    ('dli_sname', ctypes.c_char_p), ('dli_saddr', ctypes.c_void_p)]
    loader = ctypes.CDLL(None)
    try:
        dladdr = loader.dladdr
    except AttributeError:
        name = ctypes.util.find_library('dl')
        if not name:
            raise RuntimeError('Cannot observe API symbol ownership: dladdr is unavailable')
        dladdr = ctypes.CDLL(name).dladdr
    dladdr.argtypes = [ctypes.c_void_p, ctypes.POINTER(DlInfo)]
    dladdr.restype = ctypes.c_int
    info = DlInfo()
    if not dladdr(address, ctypes.byref(info)) or not info.dli_fname:
        raise RuntimeError('Cannot identify the library containing the API symbol')
    return str(pathlib.Path(os.fsdecode(info.dli_fname)).resolve(strict=True))

class _Library(ctypes.CDLL):
    def __getitem__(self, name):
        try:
            return super().__getitem__(name)
        except AttributeError as original:
            if not isinstance(name, str) or name.startswith('_'):
                raise
            if '_corepilot_cpp_symbols' not in self.__dict__:
                try:
                    exported = subprocess.run(['nm', '-D', '--defined-only', str(self._name)], text=True, capture_output=True, check=True, timeout=15)
                    symbols = sorted(set(line.split()[-1].split('@', 1)[0] for line in exported.stdout.splitlines() if line.split() and line.split()[-1].startswith('_Z')))
                    demangled = subprocess.run(['c++filt'], input='\\n'.join(symbols) + '\\n', text=True, capture_output=True, check=True, timeout=15).stdout.splitlines()
                    self.__dict__['_corepilot_cpp_symbols'] = list(zip(symbols, demangled))
                except (OSError, subprocess.SubprocessError) as error:
                    raise RuntimeError('Cannot resolve API ' + name + ': no C export; C++ export inspection needs nm and c++filt or an explicit C ABI adapter') from error
            matches = [(symbol, declaration) for symbol, declaration in self.__dict__['_corepilot_cpp_symbols'] if declaration.startswith(name + '(')]
            if len(matches) != 1:
                detail = 'ambiguous C++ overloads' if matches else 'no matching exported function'
                raise RuntimeError('Cannot resolve API ' + name + ': ' + detail + '; use an explicit ABI adapter for this signature') from original
            symbol, declaration = matches[0]
            function = super().__getitem__(symbol)
            self.__dict__.setdefault('_corepilot_api_resolutions', {})[name] = {'symbol': symbol, 'declaration': declaration}
            return function

class TestContext:
    def __init__(self, script_file, correctness, _args=None, _input_preflight=False):
        args = sys.argv[1:] if _args is None else _args
        if len(args) != (4 if correctness else 7):
            raise ValueError("Unexpected test entrypoint arguments")
        self.correctness = correctness
        self.input_preflight = _input_preflight
        if correctness:
            self.subject_id, artifact, threads, runtime = args
            self.phase, self.role, self.sample_index = "sample", os.environ.get("COREPILOT_CORRECTNESS_ROLE", "EVALUATOR"), None
            if self.role not in ("EVALUATOR", "CANDIDATE", "BASELINE"):
                raise ValueError("Invalid correctness role")
        else:
            self.phase, self.role, self.subject_id, artifact, index, threads, runtime = args
            self.sample_index = int(index)
        self.artifact_path = str(pathlib.Path(artifact).resolve(strict=True))
        self.script_path = str(pathlib.Path(script_file).resolve(strict=True))
        self.runtime_root = pathlib.Path(runtime)
        self.threads = int(threads)
        self.assets_root = pathlib.Path(os.environ["COREPILOT_TEST_ASSETS_ROOT"])
        self.plan = json.loads((self.assets_root / "test-plan.json").read_text())
        for role in ("CANDIDATE", "BASELINE"):
            selected = os.environ.get("COREPILOT_" + role + "_API")
            if selected:
                self.plan[role.lower() + "_api"] = selected
        manifest = json.loads((self.assets_root / "manifest.json").read_text())
        self.tolerance = manifest["correctness"]["tolerance"]
        inventory_file = "correctness/cases.json" if correctness else "benchmark/workloads.json"
        inventory_key, id_key = ("cases", "case_id") if correctness else ("workloads", "workload_id")
        entries = json.loads((self.assets_root / inventory_file).read_text())[inventory_key]
        self.entry = next(item for item in entries if item[id_key] == self.subject_id)
        self.parameters = dict(self.entry["parameters"])
        self.input_id = self.entry.get("execution", {}).get("input_id", self.subject_id)
        recipe_file = self.assets_root / ("correctness/input-generation.json" if correctness else "benchmark/input-generation.json")
        recipes = json.loads(recipe_file.read_text())["inputs"] if recipe_file.is_file() else {}
        self.input_generation = recipes.get(self.input_id, "")
        self.seed = int(os.environ["COREPILOT_TEST_SEED"])
        self.inner_iterations = int(os.environ["COREPILOT_INNER_ITERATIONS"])
        self.timing_scope = os.environ["COREPILOT_TIMING_SCOPE"]

    @classmethod
    def for_correctness(cls, script_file):
        return cls(script_file, True)

    @classmethod
    def for_performance(cls, script_file):
        return cls(script_file, False)

    def load_library(self):
        if self.input_preflight:
            raise RuntimeError('Input preflight cannot load the tested library')
        _corepilot_verify_preloads()
        self._library = _Library(self.artifact_path)
        return self._library

    def build_inputs(self, builder):
        """Invoke the shared input builder used by both preflight and the test."""
        if builder is not importlib.import_module('test_inputs').build_inputs:
            raise ValueError('Use build_inputs imported from test_inputs')
        result = builder(self)
        if result is None:
            raise ValueError('build_inputs returned None; return the input data, or a container holding an intentional null argument')
        self._shared_inputs_built = True
        return result

    def _store_precision_bytes(self, raw):
        if os.environ.get('COREPILOT_PRECISION_CAPTURE_FILES') != '1':
            raise RuntimeError('Large precision records require a Runner with file-backed capture support')
        digest = hashlib.sha256(raw).hexdigest()
        directory = self.runtime_root / 'precision-captures'
        directory.mkdir(parents=True, exist_ok=True)
        filename = directory / (digest + '.bin')
        try:
            with filename.open('xb') as target:
                target.write(raw)
        except FileExistsError:
            if not filename.is_file() or self.sha256_file(filename) != digest:
                raise RuntimeError('Existing precision capture does not match its digest')
        return {'sha256': digest, 'file_sha256': digest, 'size': len(raw)}

    def capture_precision_call(self, function, args, inputs, outputs, comparison_rule=None, output_regions=None, return_kind=None, return_status_codes=None):
        """Call the selected API once and retain its actual argument/buffer bytes.

        inputs and outputs map stable names to ctypes arrays (the same arrays
        used in args). This is observation inside the test process, not a sandbox.
        """
        if not self.correctness or not hasattr(self, '_library'):
            raise RuntimeError('Load the selected correctness library before capturing a call')
        if comparison_rule not in (None, 'ABS_PLUS_REL_BASELINE'):
            raise ValueError('Unsupported explicit cross-library comparison rule')
        if return_kind not in (None, 'status', 'value'):
            raise ValueError('return_kind must be status, value or None')
        if return_kind is not None and function.restype is None:
            raise ValueError('A return kind requires a non-void return type')
        if return_kind == 'status' and function.restype not in (ctypes.c_int8, ctypes.c_uint8, ctypes.c_int16, ctypes.c_uint16,
                                                                 ctypes.c_int32, ctypes.c_uint32, ctypes.c_int64, ctypes.c_uint64):
            raise ValueError('A status return must be an integer scalar')
        if return_status_codes is not None:
            if return_kind != 'status' or not isinstance(return_status_codes, dict) or len(return_status_codes) > 256:
                raise ValueError('Status meanings require a status return and a code-to-meaning mapping')
            for code, meaning in return_status_codes.items():
                try:
                    canonical = isinstance(code, str) and len(code) <= 21 and str(int(code)) == code
                except ValueError:
                    canonical = False
                if not canonical or not isinstance(meaning, str) or not meaning.strip() or meaning != meaning.strip() or len(meaning) > 128:
                    raise ValueError('Invalid status code or meaning')
        api = self.plan['baseline_api'] if self.role == 'BASELINE' else self.plan['candidate_api']
        selected = self._library[api]
        if ctypes.cast(function, ctypes.c_void_p).value != ctypes.cast(selected, ctypes.c_void_p).value:
            raise ValueError('The captured function must be the selected API in the loaded library')
        if not isinstance(inputs, dict) or not isinstance(outputs, dict) or (not outputs and function.restype is None):
            raise ValueError('Provide named ctypes arrays or a scalar return value')
        if output_regions is None:
            output_regions = {}
        if not isinstance(output_regions, dict) or any(name not in outputs for name in output_regions):
            raise ValueError('Output regions must name captured output arrays')
        for name, region in output_regions.items():
            value = outputs[name]
            keys = ('offset_bytes', 'row_bytes', 'row_stride_bytes', 'rows')
            if not isinstance(value, ctypes.Array) or not isinstance(region, dict) or set(region) != set(keys) or any(type(region[key]) is not int or abs(region[key]) > 9007199254740991 for key in keys):
                raise ValueError('Invalid output region for ' + repr(name))
            element = value._type_
            while isinstance(element, type) and issubclass(element, ctypes.Array):
                element = element._type_
            if element not in (ctypes.c_float, ctypes.c_double, ctypes.c_int8, ctypes.c_uint8, ctypes.c_int16, ctypes.c_uint16,
                               ctypes.c_int32, ctypes.c_uint32, ctypes.c_int64, ctypes.c_uint64):
                raise ValueError('Output region requires a numeric element type')
            width = ctypes.sizeof(element)
            offset, length, stride, count = (region[key] for key in keys)
            last = offset + (count - 1) * stride
            if (offset < 0 or length <= 0 or count <= 0 or offset % width or length % width or stride % width or
                    (count > 1 and abs(stride) < length) or abs(last) > 9007199254740991 or
                    min(offset, last) < 0 or max(offset, last) + length > ctypes.sizeof(value)):
                raise ValueError('Output region is unaligned, overlapping or outside the captured array')
        registry = []
        inline_bytes = 0
        for group, values in (('input', inputs), ('output', outputs)):
            for name, value in sorted(values.items()):
                if not isinstance(name, str) or not name or name == '$return':
                    raise ValueError('Capture names must be nonempty and distinct from $return')
                if not isinstance(value, ctypes.Array):
                    raise ValueError('Capture buffer ' + repr(name) + ' must be a ctypes array; got ' + type(value).__name__ +
                                     '. By-value structures are captured from args, not as input/output buffers')
                registry.append((group + ':' + name, value, ctypes.addressof(value), ctypes.sizeof(value)))

        def snapshot(values):
            nonlocal inline_bytes
            result = []
            for name, value in sorted(values.items()):
                raw = ctypes.string_at(ctypes.addressof(value), ctypes.sizeof(value))
                element = value._type_
                while isinstance(element, type) and issubclass(element, ctypes.Array):
                    element = element._type_
                formats = {ctypes.c_float: 'f32', ctypes.c_double: 'f64', ctypes.c_int8: 'i8', ctypes.c_uint8: 'u8',
                           ctypes.c_int16: 'i16', ctypes.c_uint16: 'u16', ctypes.c_int32: 'i32', ctypes.c_uint32: 'u32',
                           ctypes.c_int64: 'i64', ctypes.c_uint64: 'u64'}
                dtype = formats.get(element, 'opaque')
                if dtype == 'opaque' and isinstance(element, type) and issubclass(element, ctypes.Structure):
                    fields = getattr(element, '_fields_', ())
                    if fields and all(len(field) == 2 and field[1] in (ctypes.c_float, ctypes.c_double) and field[1] is fields[0][1] for field in fields):
                        width = ctypes.sizeof(fields[0][1])
                        if ctypes.sizeof(element) == len(fields) * width and all(getattr(element, field[0]).offset == index * width for index, field in enumerate(fields)):
                            dtype = formats[fields[0][1]]
                digest = hashlib.sha256(raw).hexdigest()
                capture = {'name': name, 'dtype': dtype, 'byte_order': sys.byteorder,
                           'size': len(raw), 'sha256': digest}
                if inline_bytes + len(raw) <= 65536:
                    capture['base64'] = base64.b64encode(raw).decode('ascii')
                    inline_bytes += len(raw)
                else:
                    capture.update(self._store_precision_bytes(raw))
                result.append(capture)
            return result

        def argument(value):
            if isinstance(value, ctypes.Array) or isinstance(value, ctypes._Pointer) or isinstance(value, ctypes.c_void_p) or type(value).__name__ == 'CArgObject':
                address = ctypes.cast(value, ctypes.c_void_p).value
                if address is None:
                    return {'pointer': None}
                for name, _, base, size in registry:
                    if base <= address < base + size:
                        return {'buffer': name, 'offset': address - base}
                raise ValueError('Pointer arguments must point into a registered input/output buffer')
            if isinstance(value, ctypes.Structure):
                # Compare the by-value ABI layout and the actual bytes of each
                # scalar field, not class names or undefined structure padding.
                # Pointers and bitfields need explicit capture semantics and
                # must not be mistaken for comparable input data.
                fields = []
                address = ctypes.addressof(value)
                def collect(field_type, offset):
                    if issubclass(field_type, ctypes.Array):
                        for index in range(field_type._length_):
                            collect(field_type._type_, offset + index * ctypes.sizeof(field_type._type_))
                    elif issubclass(field_type, ctypes.Structure):
                        for field in getattr(field_type, '_fields_', ()):
                            if len(field) != 2:
                                raise ValueError('Structure bitfields require explicit precision capture semantics')
                            name, element = field
                            collect(element, offset + getattr(field_type, name).offset)
                    elif issubclass(field_type, ctypes._SimpleCData) and getattr(field_type, '_type_', None) not in ('P', 'z', 'Z', 'O'):
                        size = ctypes.sizeof(field_type)
                        fields.append({'offset': offset, 'ctype': field_type.__name__, 'size': size,
                                       'bytes': ctypes.string_at(address + offset, size).hex()})
                    else:
                        raise ValueError('Structure pointer or union fields require explicit precision capture semantics')
                collect(type(value), 0)
                return {'struct': {'size': ctypes.sizeof(value), 'fields': fields}}
            if isinstance(value, ctypes._SimpleCData):
                return {'ctype': type(value).__name__, 'value': repr(value.value)}
            if isinstance(value, (int, float, bool)):
                return {'ctype': type(value).__name__, 'value': repr(value)}
            raise ValueError('Unsupported call argument; use ctypes scalars or registered buffers')

        normalized_args = [argument(value) for value in args]
        before = snapshot({'input:' + name: value for name, value in inputs.items()})
        before += snapshot({'output-before:' + name: value for name, value in outputs.items()})
        returned = function(*args)
        after = snapshot(outputs)
        for item in after:
            if item['name'] in output_regions:
                item['comparison_region'] = dict(output_regions[item['name']])
        if returned is not None:
            restype = function.restype
            scalar_types = (ctypes.c_float, ctypes.c_double, ctypes.c_int8, ctypes.c_uint8, ctypes.c_int16,
                            ctypes.c_uint16, ctypes.c_int32, ctypes.c_uint32, ctypes.c_int64, ctypes.c_uint64)
            is_structure = isinstance(restype, type) and issubclass(restype, ctypes.Structure)
            if restype not in scalar_types and not is_structure:
                raise ValueError('Unsupported scalar return type for captured comparison')
            after += snapshot({'$return': (restype * 1)(returned)})
        self._precision_call = {'schema_version': 1, 'api': api, 'arguments': normalized_args,
                                'input_buffers': before, 'output_buffers': after,
                                'return_value': None, 'comparison_rule': comparison_rule}
        if return_kind is not None:
            self._precision_call['return_kind'] = return_kind
        if return_status_codes is not None:
            self._precision_call['return_status_codes'] = dict(return_status_codes)
        return returned

    @staticmethod
    def sha256_file(filename):
        digest = hashlib.sha256()
        with open(filename, "rb") as source:
            for chunk in iter(lambda: source.read(1048576), b""):
                digest.update(chunk)
        return digest.hexdigest()

    def emit_correctness(self, passed, diagnostics=None):
        if type(passed) is not bool:
            raise ValueError("Correctness requires a boolean reference comparison")
        self._emit("PASS" if passed else "FAIL", diagnostics)

    def emit_performance(self, seconds_per_call, diagnostics=None):
        if self.phase != "warmup":
            self._emit(seconds_per_call, diagnostics)

    def _emit(self, value, diagnostics):
        if self.correctness and _input_preflight_enabled(self.assets_root) and not getattr(self, '_shared_inputs_built', False):
            raise RuntimeError('test_inputs.py exists but ctx.build_inputs(build_inputs) was not called')
        if not hasattr(self, '_library'):
            raise RuntimeError('Test must load the artifact through ctx.load_library()')
        api = self.plan['baseline_api'] if self.role == 'BASELINE' else self.plan['candidate_api']
        if not isinstance(api, str) or not api.strip():
            raise RuntimeError('Test plan must name the API for symbol resolution')
        resolved_path = _symbol_library_path(self._library[api])
        diagnostics = _json_safe_diagnostics(diagnostics)
        if self.correctness:
            raw_diagnostics = json.dumps(diagnostics, allow_nan=False, ensure_ascii=False).encode('utf-8')
            if len(raw_diagnostics) > 65536:
                if os.environ.get('COREPILOT_PRECISION_DIAGNOSTIC_FILES') != '1':
                    raise RuntimeError('Large diagnostics require a Runner with file-backed diagnostics support')
                stored = self._store_precision_bytes(raw_diagnostics)
                summary = {key: value for key, value in diagnostics.items()
                           if isinstance(key, str) and (value is None or isinstance(value, (bool, int, float)) or
                                                       isinstance(value, str) and len(value) <= 512)} if isinstance(diagnostics, dict) else {}
                diagnostics = dict(summary, full_record_file=dict(stored, format='json-utf8'))
        payload = {"parameters": self.parameters, "input_id": self.input_id, "seed": self.seed,
            "artifact_identity": {"sha256": self.sha256_file(self.artifact_path),
                "input_path": self.artifact_path, "resolved_symbol_path": resolved_path},
            "symbol_resolution": {"api": api, "method": "ctypes_lookup_at_emit"},
            "evaluator_binary_identity" if self.correctness else "benchmark_identity": {"sha256": self.sha256_file(self.script_path)},
            "diagnostics": diagnostics}
        payload['api_resolutions'] = self._library.__dict__.get('_corepilot_api_resolutions', {})
        if self.correctness and hasattr(self, '_precision_call'):
            payload['precision_call'] = self._precision_call
        print("COREPILOT_MEASUREMENT " + json.dumps({"kind": "CORRECTNESS_CASE" if self.correctness else "PERFORMANCE_SAMPLE",
            "role": self.role, "subject_id": self.subject_id, "sample_index": self.sample_index, "value": value,
            "unit": None if self.correctness else "seconds", "validity": "VALID", "domain_payload": payload}, allow_nan=False))

def preflight_correctness_inputs(artifact, threads, runtime, selected=None):
    """Run the optional shared build_inputs(ctx) hook against the approved inventory.

    The correctness script must use the same hook for its actual inputs. This is
    cooperative validation of input construction, not isolation of arbitrary code.
    """
    root = pathlib.Path(os.environ['COREPILOT_TEST_ASSETS_ROOT'])
    hook_file = root / 'support' / 'test_inputs.py'
    if not _input_preflight_enabled(root):
        return {'schema_version': 1, 'status': 'UNSUPPORTED', 'cases': []}
    if not hook_file.is_file():
        raise ValueError('Input preflight is enabled but support/test_inputs.py is missing')
    script = root / 'support' / 'test-correctness.py'
    tree = ast.parse(script.read_text(encoding='utf-8'), filename=str(script))
    names = {alias.asname or alias.name for node in ast.walk(tree)
             if isinstance(node, ast.ImportFrom) and node.module == 'test_inputs'
             for alias in node.names if alias.name == 'build_inputs'}
    uses_hook = any(isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and
                    node.func.attr == 'build_inputs' and len(node.args) == 1 and
                    isinstance(node.args[0], ast.Name) and node.args[0].id in names for node in ast.walk(tree))
    if not uses_hook:
        raise ValueError('test-correctness.py must import build_inputs from test_inputs and call ctx.build_inputs(build_inputs)')
    manifest = json.loads((root / 'manifest.json').read_text())
    approved = manifest['correctness']['case_ids']
    entries = json.loads((root / 'correctness' / 'cases.json').read_text())['cases']
    ids = [entry['case_id'] for entry in entries]
    if (not isinstance(approved, list) or not approved or
        any(not isinstance(item, str) or not item for item in approved) or
        len(set(approved)) != len(approved) or ids != approved):
        raise ValueError('Approved correctness case inventory is empty, duplicated or does not match cases.json in order')
    if selected is not None and (not isinstance(selected, list) or not selected or
                                 len(set(selected)) != len(selected) or any(item not in approved for item in selected)):
        raise ValueError('Selected input preflight cases must be unique approved case IDs')
    hook = getattr(importlib.import_module('test_inputs'), 'build_inputs', None)
    if not callable(hook):
        raise ValueError('support/test_inputs.py must define build_inputs(ctx)')
    results = []
    for case_id, entry in zip(approved, entries):
        if selected is not None and case_id not in selected:
            continue
        try:
            case_threads = str(entry.get('threads', threads))
            ctx = TestContext(root / 'support' / 'test-correctness.py', True,
                              [case_id, artifact, case_threads, runtime], True)
            ctx.build_inputs(hook)
            results.append({'case_id': case_id, 'status': 'READY'})
        except (Exception, SystemExit) as error:
            results.append({'case_id': case_id, 'status': 'FAIL',
                            'error': type(error).__name__ + ': ' + str(error)[:1000],
                            'traceback': traceback.format_exc(limit=8)[-2200:]})
    return {'schema_version': 1, 'status': 'FAIL' if any(item['status'] == 'FAIL' for item in results) else 'READY',
            'cases': results}

if __name__ == '__main__':
    if len(sys.argv) not in (5, 6) or sys.argv[1] != '--preflight-inputs':
        raise SystemExit('Usage: corepilot_test.py --preflight-inputs ARTIFACT THREADS RUNTIME_ROOT [CASE_IDS_JSON]')
    try:
        result = preflight_correctness_inputs(*sys.argv[2:5], json.loads(sys.argv[5]) if len(sys.argv) == 6 else None)
    except Exception:
        traceback.print_exc()
        print('COREPILOT_INPUT_PREFLIGHT_ERROR: input preflight could not complete', file=sys.stderr)
        raise SystemExit(1)
    print('COREPILOT_INPUT_PREFLIGHT ' + json.dumps(result, ensure_ascii=False, allow_nan=False))
    if result['status'] == 'FAIL':
        for item in result['cases']:
            if item['status'] == 'FAIL':
                print(item['traceback'], file=sys.stderr)
        print('COREPILOT_INPUT_PREFLIGHT_ERROR: input construction failed; see structured stdout', file=sys.stderr)
        raise SystemExit(1)
`;

export function generatedTestEntrypoint(kind: 'correctness' | 'performance'): string {
  return `#!/bin/sh
set -eu
if [ "$#" -ne ${kind === 'correctness' ? 4 : 7} ]; then printf '%s\\n' 'Invalid ${kind} arguments' >&2; exit 2; fi
: "\${COREPILOT_TEST_ASSETS_ROOT:?Test assets directory is required}"
exec python3 "$COREPILOT_TEST_ASSETS_ROOT/support/test-${kind}.py" "$@"
`;
}
