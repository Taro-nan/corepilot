import path from 'node:path';
import { bundleRelativePath } from '../runner/baseline-bundle-inspector.js';

/** A package can explicitly declare ordered global dependencies for its entry. */
export interface TestingRuntimeAsset {
  entry_path: string | null;
  files: Array<{ path: string }>;
  preload_paths?: string[];
}

/** Resolve only declared, uploaded files; never substitute machine-local libraries. */
export function resolveTestingPreloads(asset: TestingRuntimeAsset, stagedRoot: string): string[] {
  const configured = asset.preload_paths ?? [];
  if (!Array.isArray(configured)) throw new Error('库包的预加载配置无效。');
  if (!path.posix.isAbsolute(stagedRoot)) throw new Error('库包运行目录必须是绝对路径。');
  const files = new Set(asset.files.map(file => file.path));
  const seen = new Set<string>();
  return configured.map(item => {
    if (typeof item !== 'string') throw new Error('预加载文件路径无效。');
    const relative = bundleRelativePath(item);
    if (relative !== item || !/\.so(?:\.[A-Za-z0-9_.+-]+)?$/i.test(relative) ||
        !files.has(relative) || relative === asset.entry_path || seen.has(relative)) {
      throw new Error(`预加载文件未包含在库包中、重复或无效：${item}`);
    }
    seen.add(relative);
    const absolute = path.posix.join(stagedRoot, relative);
    // The ELF loader separates LD_PRELOAD entries on spaces and colons and has
    // no portable escape for either character.
    if (/[\s:]/.test(absolute)) throw new Error('预加载库的完整路径不能包含空格或冒号。');
    return absolute;
  });
}

/** Apply preloads after Runner has imposed CPU/NUMA resources on the command. */
export function commandWithTestingPreloads(executable: string, args: string[], preloads: string[]): { executable: string; args: string[] } {
  if (new Set(preloads).size !== preloads.length || preloads.some(item => !path.posix.isAbsolute(item) || /[\s:]/.test(item))) {
    throw new Error('测试预加载路径无效或重复。');
  }
  return preloads.length
    ? { executable: 'env', args: [`LD_PRELOAD=${preloads.join(':')}`, executable, ...args] }
    : { executable, args };
}

/** Preserve each subject's own pinned preloads, and keep the outer resource wrapper clean. */
export function commandForTestingSubject<T extends { executable: string; args: string[]; environment: Record<string, string> }>(
  command: T, subject: { preload_paths?: string[]; dependencies: Array<{ path: string; sha256: string }> },
): T {
  const preloads = subject.preload_paths ?? [];
  if (preloads.some(item => !subject.dependencies.some(dependency => dependency.path === item))) {
    throw new Error('测试预加载依赖不在已固定的库包中。');
  }
  if (!preloads.length) return command;
  return { ...command, ...commandWithTestingPreloads(command.executable, command.args, preloads),
    environment: { ...command.environment, LD_PRELOAD: '', COREPILOT_EXPECTED_PRELOADS: JSON.stringify(preloads) } };
}

/** Verify that the loader actually mapped each explicitly required dependency. */
export const VERIFY_TESTING_PRELOADS_PYTHON = `def _corepilot_verify_preloads():
    expected = json.loads(os.environ.get('COREPILOT_EXPECTED_PRELOADS', '[]'))
    if not expected:
        return
    with open('/proc/self/maps', encoding='utf-8') as maps:
        parts = (line.split(None, 5) for line in maps)
        loaded = {os.path.realpath(p[5].strip()) for p in parts if len(p) == 6 and p[5].startswith('/')}
    missing = [name for name in expected if os.path.realpath(name) not in loaded]
    if missing:
        raise RuntimeError('required preloads were not loaded: ' + ', '.join(missing))
`;
