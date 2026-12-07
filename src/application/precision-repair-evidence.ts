import { createHash } from 'node:crypto';
import type { ValidationSourceFile } from '../contracts/validation-assets.js';

export function numberedTestExcerpt(lines: string[], first: number, count: number) {
  if (!Number.isSafeInteger(first) || first < 1 || first > lines.length || !Number.isSafeInteger(count) || count < 1 || count > 600) {
    throw new Error(`Invalid test file range; the file has ${lines.length} lines, and line_count must be 1–600.`);
  }
  const limit = count > 80 ? 32000 : 12000;
  const window: string[] = [];
  let size = 0;
  for (let i = first - 1; i < Math.min(lines.length, first - 1 + count); i++) {
    const line = `${i + 1}: ${lines[i]}`;
    if (window.length && size + line.length > limit) break;
    window.push(line.length > limit ? line.slice(0, limit) + ' [line truncated]' : line);
    size += line.length + 1;
  }
  const last = first + window.length - 1;
  return { first_line: first, last_line: last, total_lines: lines.length, next_line: last < lines.length ? last + 1 : null, excerpt: window.join('\n') };
}

/** Runner line numbers refer to the executed script, even when a resumed draft has since changed. */
export function failedTestLocation(traceback: string, original: readonly ValidationSourceFile[], working: ReadonlyMap<string, ValidationSourceFile>) {
  const frames = [...traceback.matchAll(/^\s*File "([^"\n]+)", line (\d+)/gm)];
  for (const frame of frames.reverse()) {
    const filename = frame[1].replaceAll('\\', '/');
    const file = original.find(item => filename === item.path || filename.endsWith('/' + item.path));
    if (!file || file.path === 'support/corepilot_test.py') continue;
    const lines = file.content.split('\n'), line = Number(frame[2]);
    if (line < 1 || line > lines.length) continue;
    const first = Math.max(1, line - 5);
    return {
      failing_test_frame: { path: file.path, line, revision: working.get(file.path)?.content === file.content ? 'current' : 'original',
        sha256: createHash('sha256').update(file.content).digest('hex'),
        excerpt: lines.slice(first - 1, line + 5).map((text, i) => `${first + i}: ${text}`).join('\n').slice(0, 2400) },
      failed_file_outline: lines.flatMap((text, i) => /^(?:async\s+)?(?:def|class)\s+/.test(text) ? [`${i + 1}: ${text.slice(0, 120)}`] : []).slice(0, 160),
    };
  }
}

/** Verify provenance only. Matching quotations do not prove the proposed diagnosis. */
export function verifyNumericalRepairEvidence(value: unknown, inspected: ReadonlyMap<string, string>, files: ReadonlyArray<{path: string; content: string}>): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Numerical repair requires source and original test evidence.');
  const e = value as Record<string, unknown>;
  const field = (name: string, max: number): string => {
    const v = e[name];
    if (typeof v !== 'string' || v.trim().length < 8 || v.length > max) throw new Error(`Invalid repair evidence: ${name}`);
    return v;
  };
  const key = field('source_key', 600), source = field('source_quote', 2000), file = field('test_path', 500);
  const quote = field('test_quote', 2000), explanation = field('explanation', 4000);
  const sourcePath = (location: string) => location.replace(/:\d+(?:[-/]\d+)*$/, '');
  const fromInspectedFile = !key.startsWith('search:') && [...inspected].some(([location, excerpt]) =>
    !location.startsWith('search:') && sourcePath(location) === sourcePath(key) && excerpt.includes(source));
  if (!fromInspectedFile) throw new Error(`Source quotation must exactly match an inspected excerpt from the same file. Inspected keys: ${[...inspected.keys()].filter(item => !item.startsWith('search:')).slice(-12).join(', ') || '(none)'}`);
  if (!files.some(item => item.path === file && item.content.includes(quote))) throw new Error('Test quotation must come from the unchanged failed test draft.');
  return JSON.stringify({ source_key: key, source_quote: source, test_path: file, test_quote: quote, explanation,
    limitation: 'Quotes verified; diagnostic interpretation and numerical correctness still require independent validation.' });
}

/** Apply small exact edits to existing files; ambiguous or missing anchors are rejected. */
export function applyRepairEdits(files: ReadonlyArray<{path: string; content: string}>, value: unknown): Array<{path: string; content: string}> {
  if (!Array.isArray(value) || value.length < 1 || value.length > 12) throw new Error('Provide between 1 and 12 exact repair edits.');
  const result = files.map(file => ({ ...file }));
  for (const edit of value) {
    if (!edit || typeof edit !== 'object' || typeof edit.path !== 'string' || typeof edit.old_text !== 'string' || typeof edit.new_text !== 'string' ||
        edit.old_text.length < 8 || edit.old_text.length > 8000 || edit.new_text.length > 12000 || edit.old_text === edit.new_text) throw new Error('Invalid exact repair edit.');
    if (edit.path === 'support/corepilot_test.py') throw new Error('The platform protocol adapter cannot be modified.');
    const target = result.find(file => file.path === edit.path);
    if (!target) throw new Error('Repair edits must target an existing failed test file.');
    const first = target.content.indexOf(edit.old_text);
    if (first < 0 || target.content.indexOf(edit.old_text, first + 1) >= 0) throw new Error(`Repair anchor must match exactly once in ${edit.path}.`);
    target.content = target.content.slice(0, first) + edit.new_text + target.content.slice(first + edit.old_text.length);
  }
  return result;
}

/** Replace a line range only against the exact version the model inspected. */
export function replaceDraftLines(files: ReadonlyArray<{path: string; content: string}>, edit: { path: string; start_line: number; end_line: number; expected_sha256: string; replacement: string }): Array<{path: string; content: string}> {
  if (edit.path === 'support/corepilot_test.py') throw new Error('The platform protocol adapter cannot be modified.');
  const result = files.map(file => ({ ...file })), target = result.find(file => file.path === edit.path);
  if (!target) throw new Error('The generated file does not exist.');
  const digest = createHash('sha256').update(target.content).digest('hex');
  if (digest !== edit.expected_sha256) throw new Error('The file changed since it was read; read it again before editing.');
  const lines = target.content.split('\n');
  if (!Number.isInteger(edit.start_line) || !Number.isInteger(edit.end_line) || edit.start_line < 1 || edit.end_line < edit.start_line || edit.end_line > lines.length) {
    throw new Error(`The line range ${edit.start_line}-${edit.end_line} is invalid; this file has ${lines.length} lines. Read the current file before editing.`);
  }
  if (typeof edit.replacement !== 'string' || edit.replacement.length > 200_000) throw new Error('The replacement must fit the 200000-character supporting-file limit.');
  const updated = [...lines.slice(0, edit.start_line - 1), ...edit.replacement.split('\n'), ...lines.slice(edit.end_line)].join('\n');
  if (updated.length > 200_000 || result.reduce((total, file) => total + Buffer.byteLength(file === target ? updated : file.content), 0) > 500_000) {
    throw new Error('The edited files exceed the supporting-file size limit.');
  }
  target.content = updated;
  return result;
}
