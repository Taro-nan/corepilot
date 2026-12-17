export { MODEL_SOURCES, modelSource, type ModelSource, type ModelSourceId } from '../model/model-sources.js';

export interface ModelCredential {
  id: string;
  endpoint: string;
  model_id: string;
  api_key: string;
  updated_at: string;
}

export interface ModelInput { endpoint: string; model_id: string; api_key: string }
