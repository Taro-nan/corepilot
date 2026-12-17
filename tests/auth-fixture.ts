import { randomBytes } from 'node:crypto';
import { AuthService } from '../src/auth/service.js';
import type { SqliteTaskStore } from '../src/storage/sqlite-task-store.js';

export const TEST_ACCESS_TOKEN = 'fixture-control-api';
export const testAuthorization = { authorization: 'Bearer ' + TEST_ACCESS_TOKEN };

export function fixtureAccountService(store: SqliteTaskStore, dataDir: string) {
  return AuthService.open(store, dataDir, randomBytes(32).toString('hex'));
}
