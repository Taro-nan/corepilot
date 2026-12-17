import os from 'node:os';
import path from 'node:path';
import { loadOrCreatePrivateSecret, readPrivateSecret } from '../storage/private-secret.js';

export function isLoopback(hostname: string): boolean {
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname);
}

function credentialFile(): string {
  return path.join(os.homedir(), '.phyopt', 'local-server-token');
}

export function listenerToken(): string {
  return process.env.PHYOPT_SERVER_TOKEN || loadOrCreatePrivateSecret(credentialFile());
}

export function localServerToken(url: string): string | undefined {
  const address = new URL(url);
  if (!['http:', 'https:'].includes(address.protocol) || !isLoopback(address.hostname)) return undefined;
  return readPrivateSecret(credentialFile());
}

export function cliServerToken(url: string): string | undefined {
  return process.env.PHYOPT_SERVER_TOKEN || localServerToken(url);
}
