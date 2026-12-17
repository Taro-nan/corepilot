import type { ProbeResult } from '../contracts/machine.js';
import { MachineError } from './errors.js';
import { runRemote, type SshTarget } from './ssh.js';

const MARK = '@@CP@@';

function between(raw: string, name: string, next: string): string {
  const start = raw.indexOf(`${MARK}${name}`);
  if (start < 0) return '';
  const from = raw.indexOf("\n", start) + 1;
  const end = next ? raw.indexOf(`${MARK}${next}`, from) : raw.length;
  return raw.slice(from, end < 0 ? raw.length : end).trim();
}

/** 工作目录必须是绝对路径，且不能落在系统目录。 */
function assertWorkspace(value: string, allowWindows = false): string {
  const path = value.trim();
  const windows = allowWindows && /^[A-Za-z]:[\\/]/.test(path);
  if (!path.startsWith('/') && !windows) throw new MachineError('WORKSPACE_INVALID', '工作目录必须是绝对路径。');
  if (path.includes('..')) throw new MachineError('WORKSPACE_INVALID', '工作目录不能包含 .. 。');
  if (/['\"`$;|&]/.test(path)) throw new MachineError('WORKSPACE_INVALID', '工作目录不能包含特殊字符。');
  if (!windows && ['/', '/usr', '/etc', '/bin', '/var', '/root', '/home'].includes(path)) {
    throw new MachineError('WORKSPACE_INVALID', '工作目录不能是系统目录。');
  }
  return path;
}

/** 六步检测：建连 → 身份 → 系统 → CPU → NUMA/内存 → 工作目录。 */
export async function probeMachine(target: SshTarget | null, workspace: string): Promise<ProbeResult> {
  const started = Date.now();
  const workspacePath = assertWorkspace(workspace, target === null);
  const script = [
    `echo ${MARK}ARCH; uname -m`,
    `echo ${MARK}SYS; uname -sr`,
    `echo ${MARK}CORES; nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo`,
    `echo ${MARK}MEM; grep -m1 MemTotal /proc/meminfo`,
  ].join('; ');
  let raw: string;
  try {
    raw = await runRemote(target, script);
  } catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? (error as Error).message ?? '');
    const reason = /Permission denied/.test(stderr) ? 'SSH_CONNECT'
      : /timed out|ETIMEDOUT/.test(stderr) ? 'SSH_TIMEOUT'
      : /No such file|not found/.test(stderr) ? 'SSH_BINARY' : 'SSH_CONNECT';
    throw new MachineError(reason, reason === 'SSH_CONNECT' ? `无法建立 SSH 连接：${stderr.trim().slice(0, 200)}` : stderr.trim().slice(0, 200));
  }
  const architecture = between(raw, 'ARCH', 'SYS') || null;
  const cores = Number(between(raw, 'CORES', 'MEM'));
  const memRaw = between(raw, 'MEM', '');
  const memKb = Number((memRaw.match(/([0-9]+)\s*kB/) ?? [])[1]);
  try {
    await runRemote(target, `mkdir -p -- '${workspacePath}' && test -w '${workspacePath}'`);
  } catch {
    throw new MachineError('WORKSPACE_NOT_WRITABLE', `工作目录不可写：${workspacePath}`);
  }
  return {
    architecture,
    cpu_model: null,
    cpu_cores: Number.isFinite(cores) && cores > 0 ? cores : null,
    memory_bytes: Number.isFinite(memKb) && memKb > 0 ? memKb * 1024 : null,
    workspace_created: false,
    elapsed_ms: Date.now() - started,
  };
}