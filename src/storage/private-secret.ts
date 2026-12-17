import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const secretPattern = /^[a-f0-9]{64}$/;

export function readPrivateSecret(filename: string): string | undefined {
  const invalid = () => new Error('本地认证密钥不可用，请检查密钥文件及访问权限。');
  let stat: fs.Stats;
  try { stat = fs.lstatSync(filename); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw invalid();
  }
  if (!stat.isFile() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) throw invalid();
  let contents: string;
  try { contents = fs.readFileSync(filename, 'ascii'); } catch { throw invalid(); }
  if (!secretPattern.test(contents)) throw invalid();
  return contents;
}

function restrictWindowsFile(filename: string): void {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$user = [Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl = New-Object Security.AccessControl.FileSecurity',
    '$acl.SetOwner($user)',
    '$acl.SetAccessRuleProtection($true, $false)',
    '$rule = New-Object Security.AccessControl.FileSystemAccessRule($user, "FullControl", "Allow")',
    '$acl.AddAccessRule($rule)',
    'Set-Acl -LiteralPath $env:PHYOPT_PRIVATE_SECRET_FILE -AclObject $acl'
  ].join('; ');
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, PHYOPT_PRIVATE_SECRET_FILE: filename },
      stdio: 'ignore', windowsHide: true, timeout: 10_000,
    });
  } catch {
    throw new Error('无法将本地认证密钥文件设为仅当前 Windows 用户可访问。');
  }
}

export function loadOrCreatePrivateSecret(filename: string): string {
  const existing = readPrivateSecret(filename);
  if (existing) return existing;
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = filename + '.' + randomUUID() + '.tmp';
  const descriptor = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      if (process.platform === 'win32') restrictWindowsFile(temporary);
      fs.writeFileSync(descriptor, randomBytes(32).toString('hex'), 'ascii');
      fs.fsyncSync(descriptor);
    } finally { fs.closeSync(descriptor); }
    try { fs.linkSync(temporary, filename); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const published = readPrivateSecret(filename);
    if (!published) throw new Error('无法读取已发布的本地认证密钥。');
    return published;
  } finally { fs.unlinkSync(temporary); }
}
