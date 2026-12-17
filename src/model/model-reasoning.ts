/** 模型思考开关。推理强度参数已移除：开启即使用服务端默认强度。 */
export interface DeepSeekThinking { enabled: boolean }

export type ModelThinkingLevel = 'high';

interface ModelSettings {
  endpoint: string;
  model_id: string;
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
  return model.deepseek_thinking?.[id] ?? { enabled: false };
}

/** 思考开启时固定使用 high；关闭时为 off。不再暴露强度选择。 */
export function modelThinkingLevel(model: ModelSettings): ModelThinkingLevel | undefined {
  return supportsDeepSeekThinking(model.endpoint, model.model_id) && deepSeekThinking(model).enabled ? 'high' : undefined;
}