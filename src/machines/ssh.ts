import { execFile } from 'node:child_process';

export interface SshTarget { host: string; port: number; username: string; identityFile: string | null }

/** 在目标机上执行一条 shell 命令；本机模式直接本地执行。 */
export function runRemote(target: SshTarget | null, command: string, timeoutMs = 15000, maxBuffer = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const callback = (error: Error | null, stdout: string, stderr: string) => {
      if (error) { reject(Object.assign(error, { stderr })); return; }
      resolve(stdout);
    };
    if (!target) { execFile('sh', ['-c', command], { timeout: timeoutMs, maxBuffer }, callback); return; }
    const args = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', `ConnectTimeout=${Math.ceil(timeoutMs / 1000)}`,
      '-p', String(target.port)];
    if (target.identityFile) args.push('-i', target.identityFile);
    args.push(`${target.username}@${target.host}`, command);
    execFile('ssh', args, { timeout: timeoutMs, maxBuffer }, callback);
  });
}