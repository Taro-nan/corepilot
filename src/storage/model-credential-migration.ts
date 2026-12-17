import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import type { SqliteTaskStore } from './sqlite-task-store.js';

/** 把旧项目 YAML 里的 api_key 迁进 model_credentials，并从 YAML 删除该行（幂等）。 */
export function migrateModelCredentials(store: SqliteTaskStore, email: string): number {
  const owner = store.users.byEmail(email);
  if (!owner) return 0;
  let migrated = 0;
  for (const project of store.listProjects()) {
    let text: string;
    try { text = fs.readFileSync(project.config_path, 'utf8'); } catch { continue; }
    const parsed = parseYaml(text) as { model?: { api_key?: unknown; model_id?: unknown; endpoint?: unknown } } | null;
    const model = parsed?.model;
    const apiKey = typeof model?.api_key === 'string' ? model.api_key.trim() : '';
    const modelId = typeof model?.model_id === 'string' ? model.model_id.trim() : '';
    const endpoint = typeof model?.endpoint === 'string' ? model.endpoint.trim().replace(/\/+$/, '') : '';
    if (!apiKey || !modelId || !endpoint) continue;
    const existing = store.modelCredentials.list(owner.id).some(item => item.endpoint === endpoint && item.model_id === modelId && item.api_key === apiKey);
    if (!existing) {
      store.modelCredentials.insert({ id: randomUUID(), user_id: owner.id, endpoint, model_id: modelId,
        api_key: apiKey, updated_at: new Date().toISOString() });
      migrated += 1;
    }
    const stripped = text.split(/\r?\n/).filter(line => !/^\s*api_key\s*:/.test(line)).join('\n');
    if (stripped !== text) fs.writeFileSync(project.config_path, stripped, 'utf8');
  }
  return migrated;
}