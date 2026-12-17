import { randomUUID } from 'node:crypto';
import { discoverOpenAIModels } from '../model/model-discovery.js';
import { MODEL_SOURCES, type ModelCredential, type ModelInput, type ModelSource } from './contract.js';
import type { ModelCredentialRecord, ModelCredentialStore } from '../storage/model-credential-store.js';

export class ModelRegistryError extends Error {
  constructor(readonly code: 'INVALID_ARGUMENT' | 'NOT_FOUND' | 'DISCOVERY_FAILED', message: string) { super(message); }
}

const now = () => new Date().toISOString();

function clean(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ModelRegistryError('INVALID_ARGUMENT', label + '不能为空。');
  return value.trim();
}

function publicModel(record: ModelCredentialRecord): ModelCredential {
  return { id: record.id, endpoint: record.endpoint, model_id: record.model_id, api_key: record.api_key, updated_at: record.updated_at };
}

/** 模型凭据的唯一入口：网页、优化任务都从这里取，不再读项目配置。 */
export class ModelRegistryService {
  constructor(private readonly store: ModelCredentialStore) {}

  sources(): readonly ModelSource[] { return MODEL_SOURCES; }

  list(userId: string): ModelCredential[] {
    return this.store.list(userId).map(publicModel);
  }

  resolve(userId: string, id: string): ModelCredential {
    const record = this.store.byId(userId, id);
    if (!record) throw new ModelRegistryError('NOT_FOUND', '模型配置不存在或已被删除。');
    return publicModel(record);
  }

  save(userId: string, input: ModelInput): ModelCredential {
    const endpoint = clean(input.endpoint, '服务商地址').replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s]+$/.test(endpoint)) throw new ModelRegistryError('INVALID_ARGUMENT', '服务商地址必须是 http 或 https 地址。');
    const modelId = clean(input.model_id, '模型 ID');
    const apiKey = clean(input.api_key, 'API Key');
    const record: ModelCredentialRecord = { id: randomUUID(), user_id: userId, endpoint, model_id: modelId, api_key: apiKey, updated_at: now() };
    this.store.insert(record);
    return publicModel(record);
  }

  update(userId: string, id: string, change: { endpoint?: string; model_id?: string; api_key?: string }): ModelCredential {
    const current = this.store.byId(userId, id);
    if (!current) throw new ModelRegistryError('NOT_FOUND', '模型配置不存在或已被删除。');
    const next: ModelCredentialRecord = { ...current,
      endpoint: change.endpoint === undefined ? current.endpoint : clean(change.endpoint, '服务商地址').replace(/\/+$/, ''),
      model_id: change.model_id === undefined ? current.model_id : clean(change.model_id, '模型 ID'),
      api_key: change.api_key === undefined ? current.api_key : clean(change.api_key, 'API Key'),
      updated_at: now() };
    this.store.update(next);
    return publicModel(next);
  }

  remove(userId: string, id: string): void {
    if (!this.store.remove(userId, id)) throw new ModelRegistryError('NOT_FOUND', '模型配置不存在或已被删除。');
  }

  async discover(input: { endpoint: string; api_key: string }): Promise<string[]> {
    const endpoint = clean(input.endpoint, '服务商地址').replace(/\/+$/, '');
    try {
      const models = await discoverOpenAIModels(endpoint, clean(input.api_key, 'API Key'));
      return models.map(model => model.id);
    } catch (error) {
      throw new ModelRegistryError('DISCOVERY_FAILED', (error as Error).message || '无法读取模型列表。');
    }
  }
}