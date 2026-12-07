import type { ReasoningEffort } from '../config/optimization-config.js';

export const DEEPSEEK_EFFORTS = ['low', 'high', 'max'] as const;
export type RuntimeReasoningEffort = ReasoningEffort | typeof DEEPSEEK_EFFORTS[number];
export interface DeepSeekThinking {
  enabled: boolean;
  effort: typeof DEEPSEEK_EFFORTS[number];
}

interface ModelSettings {
  endpoint: string;
  model_id: string;
  reasoning_effort?: ReasoningEffort;
  deepseek_thinking?: Record<string, DeepSeekThinking>;
}

export function isOfficialDeepSeekEndpoint(endpoint: string): boolean {
  try { return new URL(endpoint).hostname === 'api.deepseek.com'; }
  catch { return false; }
}

// IDs advertised by the official API, including the accepted Flash aliases.
export function supportsDeepSeekThinking(endpoint: string, id: string): boolean {
  return isOfficialDeepSeekEndpoint(endpoint) &&
    ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4-pro'].includes(id.trim());
}

export function deepSeekThinking(model: ModelSettings): DeepSeekThinking {
  const id = model.model_id.trim();
  if (model.deepseek_thinking && Object.hasOwn(model.deepseek_thinking, id)) return model.deepseek_thinking[id];
  const legacy = model.reasoning_effort;
  return { enabled: !!legacy, effort: legacy === 'minimal' || legacy === 'low' ? 'low' : 'high' };
}

export function modelReasoningEffort(model: ModelSettings): RuntimeReasoningEffort | undefined {
  if (!supportsDeepSeekThinking(model.endpoint, model.model_id)) return model.reasoning_effort;
  const setting = deepSeekThinking(model);
  return setting.enabled ? setting.effort : undefined;
}
