import path from 'node:path';
import type { TestingTaskDetails } from '../contracts/testing.js';

export function isLoadableLinuxSharedLibrary(artifact: string): boolean {
  return /\.so(?:\.\d+)*$/i.test(artifact);
}

/** Runner hashes the real path, which may be the versioned target of a .so symlink. */
export function verifiedBuildArtifact(details: TestingTaskDetails): string | undefined {
  const { task, commands } = details;
  const subject = task.subjects?.candidate;
  if (task.input.mode !== 'build' || task.execution.status !== 'SUCCEEDED' || !subject?.source) return;
  const succeeded = (c: typeof commands[number]) => c.experiment_id === task.task_id && c.exit_code === 0 && !c.timed_out && !c.cancelled;
  if (!commands.some(c => c.step === 'BUILD' && succeeded(c))) return;
  const check = commands.find(c => c.step === 'EVALUATOR_SETUP' && succeeded(c));
  if (!check || check.stdout_truncated) return;
  const line = check.stdout.trimEnd().split(/\r?\n/).at(-1);
  const match = line?.match(/^([a-f\d]{64})  (\/.+)$/i);
  if (!match) return;
  const [, hash, resolved] = match;
  if (check.args?.[5] === 'artifact-check') {
    if (check.args[6] !== subject.artifact_path || ![subject.source.workspace, subject.source.build_root].some(root =>
      path.posix.normalize(resolved).startsWith(root + '/'))) return;
  } else if (resolved !== subject.artifact_path) return;
  if (subject.artifact_sha256 && subject.artifact_sha256.toLowerCase() !== hash.toLowerCase()) return;
  return hash.toLowerCase();
}

/** Only touch a named, non-symlink helper in the staged cwd after confirming its CRLF shebang there. */
export function repairCrlfBuildHelpers(command: string, diagnostic: string): string | undefined {
  const helpers = new Set<string>();
  for (const match of diagnostic.matchAll(/(?:^|[:：]\s*)(\.\/[\w./+-]+)\s*[:：]\s*\/[\w./+-]+(?:\^M|\r|\\r)[:：]/gm)) {
    const file = match[1];
    if (file.slice(2).split('/').every(part => part && part !== '.' && part !== '..')) helpers.add(file);
  }
  const edits: string[] = [];
  for (const file of helpers) {
    const parts = file.slice(2).split('/');
    const guards = parts.map((_, i) => '! -L ./' + parts.slice(0, i + 1).join('/'));
    const repair = `if [[ -f ${file} && ${guards.join(' && ')} ]] && IFS= read -r corepilot_header < ${file} && [[ $corepilot_header == '#!'*$'\\r' ]]; then\n  sed -i 's/\\r$//' -- ${file}\nfi`;
    if (!command.includes(repair)) edits.push(repair);
  }
  if (edits.length) return [...edits, command].join('\n');
}

/** Diagnose a shell word-splitting pattern that silently changes GNU make's load limit. */

export function suspiciousMakeArgumentExpansion(script: string): string | null {
  const assignments = /(?:^|\n)\s*([A-Za-z_][A-Za-z0-9_]*)=(['"])([\s\S]*?)\2/g;
  for (const match of script.matchAll(assignments)) {
    const [, variable, , content] = match;
    // An assignment value followed by -lname is split into two make arguments
    // when the enclosing variable is expanded without quotes; make sees -l.
    const misplaced = content.match(/(?:^|\s)([A-Za-z_][A-Za-z0-9_]*=\S+)\s+(-l[A-Za-z_][A-Za-z0-9_+.-]*)/);
    if (!misplaced) continue;
    const escaped = variable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const expansion = new RegExp(`(?:^|[^\\w"'])\\$(?:${escaped}\\b|\\{${escaped}\\})`);
    const makeLine = script.split(/\r?\n/).find(line => /\b(?:make|gmake)\b/.test(line) && expansion.test(line));
    if (makeLine) return `Unquoted $${variable} splits ${misplaced[1]} and ${misplaced[2]} into separate make arguments; GNU make can interpret -l as a load limit. Use a shell array or pass the complete variable assignment as one quoted argument.`;
  }
  return null;
}
