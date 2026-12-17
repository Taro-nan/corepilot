import { spawn } from 'node:child_process';
import { OPT_ACTIVATE, OPT_REMAIN, OPT_REPOSITORY, OPT_ROOT } from '../config/optrun-config.js';
import { buildSshCommandArgs } from '../testpack/remote-transport.js';
import type { TargetConfig } from '../config/target-config.js';
import type { NumaInventory } from './contract.js';
import { OptRunError, type OptErrorCode } from './errors.js';
import { parseNuma } from './numa.js';
import { OPT_PROMPT_LIMIT } from './prompt-parse.js';

// Every call exchanges JSON over stdin/stdout. Key resolution and filtering are remote.
const remote = String.raw `

import base64, codecs, errno, fcntl, glob, hashlib, json, os, pty, re, selectors, signal, stat, struct, subprocess, sys, tempfile, termios, time
from pathlib import Path

class Rejected(Exception):
    pass

def reject(code):
    raise Rejected(code)

def inspect_file(file):
    try:
        s = file.stat()
        return [s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns]
    except FileNotFoundError:
        return None

def atomic(file, payload):
    with tempfile.NamedTemporaryFile(dir=file.parent, delete=False) as handle:
        name = handle.name
        try:
            handle.write(payload)
            handle.flush()
            os.replace(name, file)
        finally:
            if os.path.exists(name):
                os.unlink(name)

def write_state(folder, status, pid=None, done=0, exit=None, error=None):
    atomic(folder / "state", json.dumps(dict(status=status, pid=pid, done=done, exit=exit, error=error)).encode())

def group_alive(group):
    for proc in glob.glob('/proc/[0-9]*/stat'):
        try:
            state, parent, pgid, *_ = Path(proc).read_text().rsplit(')', 1)[1].split()
            if int(pgid) == group and state != 'Z':
                return True
        except (OSError, ValueError, IndexError):
            continue
    return False

def manual_agent_nodes():
    """返回正在运行的优化进程占用的 NUMA 节点；存在无法识别节点的 agent 时返回 None（视为整机占用）。"""
    occupied = set()
    for proc in glob.glob('/proc/[0-9]*/cmdline'):
        try:
            args = Path(proc).read_bytes().split(b'\0')
        except OSError:
            continue
        if not any(os.path.basename(arg) == b'phy-agent-optimize' for arg in args[:4]):
            continue
        node = None
        for index, arg in enumerate(args[:8]):
            if arg == b'--numa' and index + 1 < len(args):
                try:
                    node = int(args[index + 1])
                except ValueError:
                    node = None
                break
            if arg.startswith(b'--numa='):
                try:
                    node = int(arg.split(b'=', 1)[1])
                except ValueError:
                    node = None
                break
        if node is None:
            return None
        occupied.add(node)
    return sorted(occupied)

def locked_nodes(storage):
    occupied = set()
    for path in storage.glob('lease-*'):
        try:
            node = int(path.name.split('-', 1)[1])
        except (ValueError, IndexError):
            continue
        try:
            fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW)
        except OSError:
            continue
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            occupied.add(node)
        else:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)
    return occupied

def occupied_nodes(storage):
    manual = manual_agent_nodes()
    if manual is None:
        return True
    occupied = set(manual)
    if storage is not None:
        occupied.update(locked_nodes(storage))
    return sorted(occupied)

def inventory():
    r = subprocess.run(['numactl', '--hardware'], capture_output=True, text=True, timeout=4)
    if r.returncode:
        reject('NUMA_UNAVAILABLE')
    return r.stdout

def model_secret(config):
    """本次运行注入的密钥；不读取任何服务器文件或环境快照。"""
    value = (config.get('key') or '').strip()
    return value or None

class TerminalOutput:
    """Pass through line redraws and colors, with bounded state for fragmented input."""
    sequence = re.compile(r'\x1b\[[0-9;:]{0,80}[mK]')

    def __init__(self, secret):
        self.secret = secret
        self.decoding = codecs.getincrementaldecoder('utf8')('replace')
        self.escape = ''
        self.control_string = False
        self.string_escape = False
        self.tokens = []
        self.visible = ''

    def feed(self, data, final=False):
        output = []
        for char in self.decoding.decode(data, final=final):
            if self.control_string:
                if char in ('\x07', '\x9c') or (self.string_escape and char == '\\'):
                    self.control_string = False
                self.string_escape = char == '\x1b'
                continue
            if self.escape:
                self.escape += char
                if self.escape in ('\x1b]', '\x1bP', '\x1bX', '\x1b^', '\x1b_'):
                    self.control_string = True
                    self.string_escape = False
                    self.escape = ''
                elif self.escape.startswith('\x1b['):
                    if len(self.escape) > 2 and '@' <= char <= '~':
                        if self.sequence.fullmatch(self.escape):
                            self.format(self.escape, output)
                        self.escape = ''
                    elif len(self.escape) > 82:
                        # Discard the rest of an overlong control sequence.
                        self.escape = '\x1b[invalid'
                elif char == '\x1b':
                    self.escape = char
                else:
                    self.escape = ''
                continue
            if char == '\x1b':
                self.escape = char
            elif char in '\r\n\t\b':
                self.flush(output)
                output.append(char)
            elif char in ('\x90', '\x98', '\x9d', '\x9e', '\x9f'):
                self.control_string = True
                self.string_escape = False
            elif ord(char) >= 32 and not 127 <= ord(char) <= 159:
                self.printable(char, output)
        if final:
            self.flush(output)
        return ''.join(output)

    def format(self, token, output):
        if self.tokens:
            if len(self.tokens) >= len(self.secret) + 64:
                # Bound repeated styles inside a potential credential.
                self.tokens = [item for item in self.tokens if len(item) == 1]
            self.tokens.append(token)
        else:
            output.append(token)

    def printable(self, char, output):
        if not self.visible and char != self.secret[0]:
            output.append(char)
            return
        self.tokens.append(char)
        self.visible += char
        while self.visible and not self.secret.startswith(self.visible):
            while self.tokens:
                first = self.tokens.pop(0)
                output.append(first)
                if len(first) == 1:
                    break
            self.visible = self.visible[1:]
        if self.visible == self.secret:
            output.append('***')
            output.extend(token for token in self.tokens if len(token) != 1)
            self.tokens.clear()
            self.visible = ''
        elif not self.visible:
            self.flush(output)

    def flush(self, output):
        output.extend(self.tokens)
        self.tokens.clear()
        self.visible = ''

def terminal_paths(folder):
    return sorted((int(file.name[9:]), file) for file in folder.glob('terminal-*')
                  if re.fullmatch(r'terminal-\d{16}', file.name))

class TerminalJournal:
    limit = 4 * 1024 * 1024

    def __init__(self, folder):
        self.folder = folder
        self.offset = 0
        self.file = self.open()

    def open(self):
        return (self.folder / ('terminal-%016d' % self.offset)).open('ab', buffering=0)

    def write(self, content):
        if not content:
            return
        if self.file.tell() >= self.limit:
            self.offset += self.file.tell()
            self.file.close()
            self.file = self.open()
            for _, old in terminal_paths(self.folder)[:-4]:
                old.unlink(missing_ok=True)
        self.file.write(content.encode('utf8'))

    def close(self):
        self.file.close()

def read_output(folder, offset, limit=32768):
    segments = terminal_paths(folder)
    if not segments:
        segments = [(0, folder / 'output')]
    if offset < 0:
        # 只取当前输出末尾位置，不回放历史内容。
        last_start, last_file = segments[-1]
        try:
            return b'', last_start + last_file.stat().st_size, False
        except FileNotFoundError:
            return b'', last_start, False
    for index, (start, file) in enumerate(segments):
        try:
            with file.open('rb') as handle:
                size = os.fstat(handle.fileno()).st_size
                end = start + size
                if end <= offset and index < len(segments) - 1:
                    continue
                cursor = min(end, max(start, offset))
                handle.seek(cursor - start)
                data = handle.read(limit)
                _, used = codecs.utf_8_decode(data, 'replace', False)
                cursor += used
                return data[:used], cursor, cursor < end or index < len(segments) - 1
        except FileNotFoundError:
            continue
    return b'', offset, False

def worker(folder, lease, source, config):
    key = model_secret(config)
    pid = None
    done = 0
    master = slave = None
    selector = output = None
    try:
        if not key:
            write_state(folder, 'FAILED', error='SETUP_REQUIRED')
            return
        env = dict(os.environ, PHYOPT_RUN_KEY=key, TERM='xterm-256color')
        shell = ('source "$1" || exit; '
                 'export CODE_OPT_MAIN_MODEL="$3" CODE_OPT_MAIN_API_KEY="$PHYOPT_RUN_KEY" '
                 'CODE_OPT_MAIN_BASE_URL="$4" CODE_OPT_MAIN_THINKING="$5"; '
                 'unset PHYOPT_RUN_KEY; '
                 'printf "$ uv run phy-agent-optimize --numa %s < %s\n" "$2" "$6"; '
                 'exec uv run phy-agent-optimize --numa "$2"')
        command = ['bash', '-c', shell, 'phyopt', config['activate'], str(config['node']),
                   config['model'], config['base'], config['thinking'], config['path']]
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 160, 0, 0))
        agent = subprocess.Popen(command, cwd=config['repo'], stdin=source, stdout=slave,
                                 stderr=slave, start_new_session=True, env=env, pass_fds=(lease,))
        pid = agent.pid
        os.close(slave)
        slave = None
        write_state(folder, 'RUNNING', pid)
        selector = selectors.DefaultSelector()
        selector.register(master, selectors.EVENT_READ)
        deadline = None
        interrupted = False
        sent_term = False
        activity = re.compile(r'\[(\d{1,7})/(\d{1,7})\]')
        terminal = TerminalOutput(key)
        output = TerminalJournal(folder)
        trailing = ''
        while agent.poll() is None or group_alive(pid) or selector.get_map():
            if (folder / 'stop').exists() and not interrupted and group_alive(pid):
                interrupted = True
                deadline = time.monotonic() + 5
                try:
                    os.killpg(pid, signal.SIGINT)
                except ProcessLookupError:
                    pass
            if deadline is not None and time.monotonic() >= deadline and not sent_term:
                sent_term = True
                try:
                    os.killpg(pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
            for item, _ in selector.select(0.2):
                try:
                    chunk = os.read(item.fd, 8192)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    chunk = b''
                if not chunk:
                    selector.unregister(item.fd)
                text = terminal.feed(chunk, final=not chunk)
                progress_text = trailing + terminal.sequence.sub('', text)
                trailing = progress_text[-32:]
                for match in activity.finditer(progress_text):
                    if int(match[2]) == config['total']:
                        observed = min(config['total'], max(0, int(match[1]) - 1))
                        if observed > done:
                            done = observed
                            write_state(folder, 'RUNNING', pid, done)
                output.write(text)
        code = agent.wait()
        status = 'INTERRUPTED' if interrupted else 'SUCCEEDED' if code == 0 else 'FAILED'
        if status == 'INTERRUPTED':
            remaining = inspect_file(Path(config['remain']))
            if remaining is not None and remaining != config['prior']:
                atomic(folder / 'remaining', json.dumps(remaining).encode())
        write_state(folder, status, pid, config['total'] if status == 'SUCCEEDED' else done, code)
    except BaseException:
        write_state(folder, 'UNKNOWN' if pid else 'FAILED', pid, done, error='SETUP_REQUIRED')
    finally:
        if output:
            output.close()
        if selector:
            selector.close()
        for descriptor in (master, slave):
            if descriptor is not None:
                os.close(descriptor)
        os.close(source)
        os.close(lease)

def main(data):
    operation = data['op']
    if operation == 'online':
        return {'online': True}
    if operation == 'branches':
        repo = Path(data['repo'])
        if not repo.is_dir():
            reject('SOURCE_UNAVAILABLE')
        try:
            refs = subprocess.run(['git', '-C', str(repo), 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=20)
            head = subprocess.run(['git', '-C', str(repo), 'symbolic-ref', '--quiet', '--short', 'HEAD'], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=20)
        except (OSError, subprocess.SubprocessError):
            reject('SOURCE_UNAVAILABLE')
        if refs.returncode != 0:
            reject('SOURCE_UNAVAILABLE')
        return {'branches': [line for line in refs.stdout.splitlines() if line.strip()], 'current': head.stdout.strip() if head.returncode == 0 else None}
    root = Path(data['root'])
    if operation == 'numa' and not root.is_dir():
        return dict(probe=inventory(), busy=occupied_nodes(None))
    if not root.is_dir() or root.resolve() != root:
        reject('SETUP_REQUIRED')
    storage = root / '.phyopt-control'
    storage.mkdir(mode=0o700, exist_ok=True)
    if storage.is_symlink() or storage.stat().st_uid != os.getuid() or storage.stat().st_mode & 0o077:
        reject('SETUP_REQUIRED')
    if operation == 'numa':
        return dict(probe=inventory(), busy=occupied_nodes(storage))
    lease = None
    attempt = data.get('attempt', '')
    if attempt and not re.fullmatch(r'[a-f0-9-]{36}', attempt):
        reject('INVALID_ARGUMENT')
    folder = storage / attempt
    if operation == 'inspect':
        state = folder / 'state'
        if not state.is_file():
            return dict(state=None, output='', offset=0)
        observed = json.loads(state.read_bytes())
        if observed['status'] == 'RUNNING':
            supervisor = folder / 'supervisor'
            if supervisor.is_file() and not Path('/proc', supervisor.read_text()).is_dir():
                observed['status'] = 'UNKNOWN'
            elif not supervisor.is_file() and time.time() - state.stat().st_mtime > 30:
                observed['status'] = 'UNKNOWN'
        limit = data.get('output_limit', 32768)
        if not isinstance(limit, int) or limit < 1:
            limit = 32768
        out, offset, more = read_output(folder, data['offset'], min(limit, 4 * 1024 * 1024))
        return dict(state=observed, output=base64.b64encode(out).decode(), offset=offset, more=more)
    if operation == 'interrupt':
        if not (folder / 'state').is_file():
            reject('INVALID_STATE')
        atomic(folder / 'stop', b'')
        return {}
    file = Path(data['path'])
    if file.resolve() != file or root not in file.parents or not re.fullmatch(r'prompt[^/]*\.txt', file.name):
        reject('PATH_INVALID')
    if operation == 'upload':
        if file.exists() and not file.is_file():
            reject('PATH_INVALID')
        content = base64.b64decode(data['bytes'], validate=True)
        secret = model_secret(data)
        if secret and secret.encode() in content:
            reject('INVALID_ARGUMENT')
        if file.parent.exists() and not file.parent.is_dir():
            reject('PATH_INVALID')
        # 同一路径内容完全相同时不重写；同一天、同一源码仓库重复上传同一清单只保留一份文件。
        if file.is_file():
            try:
                if file.stat().st_size == len(content):
                    with open(file, 'rb') as existing:
                        if hashlib.sha256(existing.read()).hexdigest() == hashlib.sha256(content).hexdigest():
                            return {}
            except OSError:
                pass
        file.parent.mkdir(parents=True, exist_ok=True)
        atomic(file, content)
        return {}
    previous = data.get('remainFrom')
    if previous:
        if not re.fullmatch(r'[a-f0-9-]{36}', previous):
            reject('INVALID_ARGUMENT')
        marker = storage / previous / 'remaining'
        if not marker.is_file() or json.loads(marker.read_bytes()) != inspect_file(file):
            reject('INVALID_STATE')
    with os.fdopen(os.open(file, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), 'rb') as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            reject('PATH_INVALID')
        content = handle.read(data['limit'] + 1)
        if len(content) > data['limit']:
            reject('INVALID_ARGUMENT')
        if operation == 'read':
            secret = model_secret(data)
            if secret and secret.encode() in content:
                reject('INVALID_ARGUMENT')
            return {'bytes': base64.b64encode(content).decode()}
        if hashlib.sha256(content).hexdigest() != data['sha256']:
            reject('UPLOAD_CHANGED')
        if not os.path.isfile(data['activate']) or not os.path.isdir(data['repo']):
            reject('SETUP_REQUIRED')
        if not model_secret(data):
            reject('MODEL_KEY_UNAVAILABLE')
        nodes = [(int(i), int(m)) for i, m in re.findall(r'^node (\d+) free:\s+(\d+) MB\s*$', inventory(), re.M) if int(m) > 0]
        nodes.sort(key=lambda pair: (-pair[1], pair[0]))
        occupied = occupied_nodes(storage)
        if occupied is True:
            reject('NUMA_UNAVAILABLE')
        busy = set(occupied)
        requested = data['node']
        candidates = [i for i, _ in nodes if i not in busy]
        if requested is not None:
            if requested not in [i for i, _ in nodes] or requested in busy:
                reject('NUMA_UNAVAILABLE')
            candidates = [requested]
        node = None
        lease = None
        for candidate in candidates:
            path = storage / ('lease-' + str(candidate))
            try:
                candidate_lease = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            except OSError:
                continue
            try:
                fcntl.flock(candidate_lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.close(candidate_lease)
                continue
            except OSError:
                os.close(candidate_lease)
                continue
            node = candidate
            lease = candidate_lease
            break
        if node is None:
            reject('NUMA_UNAVAILABLE')
        if folder.exists():
            reject('INVALID_STATE')
        branch = str(data.get('branch') or '').strip()
        if branch:
            if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._/-]{0,199}', branch) or '..' in branch or branch.endswith('/') or branch.endswith('.lock') or branch.endswith('.'):
                reject('BRANCH_UNAVAILABLE')
            try:
                checkout = subprocess.run(['git', '-C', data['repo'], 'checkout', '--quiet', branch], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60)
            except (OSError, subprocess.SubprocessError):
                reject('BRANCH_UNAVAILABLE')
            if checkout.returncode != 0:
                reject('BRANCH_UNAVAILABLE')
        folder.mkdir(mode=0o700)
        write_state(folder, 'RUNNING')
        data.update(node=node, prior=inspect_file(Path(data['remain'])))
        try:
            with tempfile.TemporaryFile(dir=storage) as frozen:
                frozen.write(content)
                frozen.seek(0)
                worker_command = [sys.executable, '-c', data['script'], 'worker', str(folder), str(lease),
                                  str(frozen.fileno()), json.dumps({k:v for k,v in data.items() if k != 'script'})]
                supervisor = subprocess.Popen(worker_command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                              stderr=subprocess.DEVNULL, pass_fds=(lease, frozen.fileno()), start_new_session=True)
        except OSError:
            write_state(folder, 'FAILED', error='SETUP_REQUIRED')
            reject('SETUP_REQUIRED')
        try:
            atomic(folder / 'supervisor', str(supervisor.pid).encode())
        except OSError:
            # A spawned worker may already own the workspace and run the job.
            return {'node': node}
        return {'node': node}

if len(sys.argv) > 1 and sys.argv[1] == 'worker':
    folder, lease, source, configuration = sys.argv[2:]
    worker(Path(folder), int(lease), int(source), json.loads(configuration))
else:
    os.umask(0o077)
    try:
        data = json.load(sys.stdin)
        print(json.dumps(main(data)))
    except Rejected as error:
        print(json.dumps({'error': str(error)}))
    except (OSError, ValueError, subprocess.SubprocessError):
        print(json.dumps({'error': 'SETUP_REQUIRED'}))
`;


const messages: Record<string, string> = {
  SETUP_REQUIRED: '服务器缺少工作目录、清单、Python、虚拟环境、项目仓库或模型密钥，请检查部署。',
  NUMA_UNAVAILABLE: '没有可用的 NUMA 节点，或该节点已被其他批量优化占用。',
  INVALID_STATE: '服务器上的运行或剩余清单无法确认。请先核对原运行。',
  PATH_INVALID: '服务器拒绝了清单路径。',
  UPLOAD_CHANGED: '服务器上的清单已变化，请重新上传或读取后再启动。',
  INVALID_ARGUMENT: '服务器上的清单大小或内容不符合要求。',
  MODEL_KEY_UNAVAILABLE: '服务器未提供模型密钥。请配置 CODE_OPT_MAIN_API_KEY 或服务器私有的 optrun.env。',
  SOURCE_UNAVAILABLE: '所选源码仓库在服务器上不存在，请检查源码仓库路径。',
  BRANCH_UNAVAILABLE: '服务器上找不到所选分支，或工作区有未提交改动无法切换分支。',
};

export interface RemoteInspection { state: { status: string; pid?: number | null; done?: number; exit?: number | null; error?: string | null } | null; output: string; offset: number; more: boolean }
export type OptExecutor = Pick<SshOptExecutor, 'online' | 'probe' | 'read' | 'upload' | 'launch' | 'inspect' | 'interrupt'> & {
  branches?: (target: TargetConfig, repo: string) => Promise<{ branches: string[]; current: string | null }>;
};

export type OptLaunch = LaunchPlan;

export interface OptPaths { root: string; activate: string; repo: string; remain: string }

export interface LaunchPlan {
  attempt: string;
  /** 本次运行的源码仓库目录；缺省用固定工作目录。 */
  repo?: string;
  /** 启动前在目标机器上检出的本地分支；不传则保持当前检出。 */
  branch?: string;
  path: string;
  sha256: string;
  /** 本次运行对应的 prompt_remain.txt 路径；agent 会写到这里，续跑前也按它核对。 */
  remain: string;
  remainFrom?: string;
  model: { name: string; apiKey: string; baseUrl: string };
  thinking: string;
  node: number | null;
  total: number;
}

type RemoteResult = Record<string, unknown> & { error?: string };
type SshRunner = (target: TargetConfig, argv: string[], input: string) => Promise<string>;

export class SshOptExecutor {
  constructor(
    private readonly ssh: SshRunner = executeSsh,
    private readonly paths: OptPaths = { root: OPT_ROOT, activate: OPT_ACTIVATE, repo: OPT_REPOSITORY, remain: OPT_REMAIN },
  ) {}

  private async call<T = RemoteResult>(target: TargetConfig, operation: Record<string, unknown>): Promise<T> {
    const input = JSON.stringify({ ...this.paths, ...operation, limit: OPT_PROMPT_LIMIT,
      ...(operation.op === 'launch' ? { script: remote } : {}) });
    let result: T;
    try { result = JSON.parse(await this.ssh(target, ['python3', '-c', remote], input)) as T; }
    catch { throw new OptRunError('MACHINE_OFFLINE', 'SSH 调用未返回可核验结果。'); }
    if ((result as RemoteResult).error) throw new OptRunError((result as RemoteResult).error as OptErrorCode, messages[(result as RemoteResult).error as string] ?? '服务器未能执行请求。');
    return result;
  }

  /** 探活只用于列表展示：超时按离线处理，避免不可达主机拖住页面。 */
  async online(target: TargetConfig, timeoutMs = 4000): Promise<boolean> {
    try {
      const timeout = new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
        timer.unref?.();
      });
      const result = await Promise.race([this.call<{ online?: boolean }>(target, { op: 'online' }), timeout]);
      return Boolean(result.online);
    } catch { return false; }
  }

  async probe(target: TargetConfig): Promise<NumaInventory> {
    try {
      const result = await this.call<{ probe: string; busy: boolean | number[] }>(target, { op: 'numa' });
      const occupied = result.busy === true ? true : Array.isArray(result.busy) ? result.busy : [];
      return parseNuma(result.probe, occupied);
    } catch (error) {
      if (error instanceof OptRunError && error.code === 'MACHINE_OFFLINE') return { online: false, nodes: [], recommended: null };
      throw error;
    }
  }

  async read(target: TargetConfig, path: string, remainFrom?: string): Promise<Buffer> {
    const { bytes } = await this.call<{ bytes: string }>(target, { op: 'read', path, remainFrom });
    return Buffer.from(bytes, 'base64');
  }

  async upload(target: TargetConfig, path: string, bytes: Buffer): Promise<void> {
    await this.call(target, { op: 'upload', path, bytes: bytes.toString('base64') });
  }

  launch(target: TargetConfig, plan: LaunchPlan): Promise<{ node: number }> {
    const { model, ...input } = plan;
    return this.call<{ node: number }>(target, {
      ...input, op: 'launch', model: model.name, key: model.apiKey, base: model.baseUrl,
      ...(plan.repo ? { repo: plan.repo } : {}),
    });
  }

  async branches(target: TargetConfig, repo: string): Promise<{ branches: string[]; current: string | null }> {
    const result = await this.call<{ branches?: unknown; current?: unknown }>(target, { op: 'branches', repo });
    return {
      branches: Array.isArray(result.branches) ? result.branches.filter((item): item is string => typeof item === 'string') : [],
      current: typeof result.current === 'string' ? result.current : null,
    };
  }

  async inspect(target: TargetConfig, attempt: string, offset: number, limit = 32768): Promise<RemoteInspection> {
    const result = await this.call<RemoteInspection & { output: string }>(
      target, { op: 'inspect', attempt, offset, output_limit: limit });
    return { ...result, output: Buffer.from(result.output, 'base64').toString('utf8') };
  }

  async interrupt(target: TargetConfig, attempt: string): Promise<void> {
    await this.call(target, { op: 'interrupt', attempt });
  }
}

function executeSsh(target: TargetConfig, argv: string[], input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = buildSshCommandArgs(target, argv);
    const remoteCommand = args.pop()!;
    // The login shell may define this variable without exporting it. Pass it
    // through the environment before executing the remote process.
    args.push('export CODE_OPT_MAIN_API_KEY; exec ' + remoteCommand);
    const askpass = process.env.PHYOPT_OPTRUN_SSH_ASKPASS;
    const configuredTarget = process.env.PHYOPT_OPTRUN_SSH_ASKPASS_TARGET;
    const identity = 'host' in target ? target.username + '@' + target.host + ':' + target.port : undefined;
    const passwordArgs = askpass && identity && identity === configuredTarget
      ? ['-o', 'BatchMode=no', '-o', 'PreferredAuthentications=password', '-o', 'NumberOfPrompts=1'] : [];
    const child = spawn('ssh', ['-o', 'StrictHostKeyChecking=yes', ...passwordArgs, ...args], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      ...(passwordArgs.length
        ? { env: { ...process.env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'phyopt' } }
        : {}),
    });
    const parts: Buffer[] = [];
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new OptRunError('MACHINE_OFFLINE', 'SSH 调用超时。')); }, 120000);
    child.stdout.on('data', (chunk: Buffer) => parts.push(chunk));
    child.stdin.on('error', () => { /* The child exit reports transport failure. */ });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(parts).toString('utf8'));
      else reject(new Error('SSH failed'));
    });
    child.stdin.end(input, 'utf8');
  });
}
