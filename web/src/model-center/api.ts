import { request } from '../api';

export interface ModelRecord { id: string; endpoint: string; model_id: string; api_key: string; updated_at: string }
export type { ModelSource } from '../../../src/model/model-sources';
import type { ModelSource } from '../../../src/model/model-sources';

const root = '/v1/models';
export const modelApi = {
  list: () => request<{ models: ModelRecord[] }>(root),
  sources: () => request<{ sources: ModelSource[] }>(root + '/sources'),
  save: (input: { endpoint: string; model_id: string; api_key: string }) => request<{ model: ModelRecord }>(root, 'POST', input),
  update: (id: string, input: { endpoint?: string; model_id?: string; api_key?: string }) =>
    request<{ model: ModelRecord }>(root + '/' + encodeURIComponent(id), 'PATCH', input),
  remove: (id: string) => request<{ removed: boolean }>(root + '/' + encodeURIComponent(id), 'DELETE'),
  discover: (input: { endpoint: string; api_key: string }) => request<{ models: string[] }>(root + '/discover', 'POST', input),
};