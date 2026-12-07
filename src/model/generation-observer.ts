import type { ModelUsageObservation, ModelRequestObservation } from '../contracts/model-usage.js';

type ModelObservation = Partial<ModelUsageObservation>;
type RequestObservation = ModelRequestObservation;

/** Accept only explicit, consistent cache counts; a missing count is not zero. */
function cacheCount(values: unknown[], promptTokens: unknown): number | null | undefined {
  const reported = values.filter(value => value !== undefined);
  if (!reported.length) return undefined;
  const valid = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  if (!reported.every(valid) || reported.some(value => value !== reported[0]) ||
      (valid(promptTokens) && (reported[0] as number) > promptTokens)) return null;
  return reported[0] as number;
}

/** Observe individual HTTP requests without changing the model stream or storing credentials. */
export function observeGenerationModel(fetcher: typeof fetch, observe: (patch: ModelObservation) => void): typeof fetch {
  const requests: RequestObservation[] = [];
  const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  const publish = (request: RequestObservation) => {
    const sum = (key: 'input_tokens' | 'output_tokens' | 'total_tokens') =>
      requests.every(item => item.usage?.[key] != null) ? requests.reduce((total, item) => total + item.usage![key]!, 0) : null;
    observe({
      request_count: requests.length,
      ...(request.sent_model ? { sent_model: request.sent_model } : {}),
      ...(request.response_model ? { response_model: request.response_model } : {}),
      ...(request.request_id ? { request_id: request.request_id } : {}),
      requests: structuredClone(requests),
      usage: { input_tokens: sum('input_tokens'), output_tokens: sum('output_tokens'), total_tokens: sum('total_tokens') },
    });
  };
  return async (input, init) => {
    let sentModel: string | undefined;
    let thinkingMode: RequestObservation['thinking_mode'];
    let reasoningEffort: RequestObservation['reasoning_effort'];
    try {
      if (typeof init?.body === 'string') {
        const body = JSON.parse(init.body);
        if (typeof body.model === 'string') sentModel = body.model.slice(0, 200);
        if (body.thinking?.type === 'enabled' || body.thinking?.type === 'disabled') thinkingMode = body.thinking.type;
        if (['minimal', 'low', 'medium', 'high', 'max'].includes(body.reasoning_effort)) reasoningEffort = body.reasoning_effort;
      }
    } catch { /* The underlying client handles invalid request bodies. */ }
    const request: RequestObservation = { index: requests.length + 1, started_at: new Date().toISOString(),
      ...(sentModel ? { sent_model: sentModel } : {}), ...(thinkingMode ? { thinking_mode: thinkingMode } : {}),
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}) };
    requests.push(request);
    publish(request);
    const response = await fetcher(input, init);
    const requestId = response.headers.get('x-request-id') ?? response.headers.get('request-id');
    if (requestId) { request.request_id = requestId.slice(0, 200); publish(request); }
    if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response;
    const decoder = new TextDecoder();
    let buffer = '';
    const inspect = (line: string) => {
      if (!line.startsWith('data:')) return;
      try {
        const value = JSON.parse(line.slice(5));
        let changed = false;
        if (typeof value.model === 'string' && request.response_model !== value.model.slice(0, 200)) {
          request.response_model = value.model.slice(0, 200); changed = true;
        }
        if (!requestId && typeof value.id === 'string' && request.request_id !== value.id.slice(0, 200)) {
          request.request_id = value.id.slice(0, 200); changed = true;
        }
        if (value.usage && typeof value.usage === 'object') {
          const usage = value.usage;
          const hit = cacheCount([usage.prompt_tokens_details?.cached_tokens, usage.prompt_cache_hit_tokens, usage.cached_tokens], usage.prompt_tokens);
          const miss = cacheCount([usage.prompt_cache_miss_tokens], usage.prompt_tokens);
          const inconsistent = hit != null && miss != null && Number.isSafeInteger(usage.prompt_tokens) &&
            usage.prompt_tokens >= 0 && hit + miss > usage.prompt_tokens;
          request.usage = {
            input_tokens: number(usage.prompt_tokens), output_tokens: number(usage.completion_tokens), total_tokens: number(usage.total_tokens),
            ...(hit !== undefined ? { cache_hit_tokens: inconsistent ? null : hit } : {}),
            ...(miss !== undefined ? { cache_miss_tokens: inconsistent ? null : miss } : {}),
          };
          changed = true;
        }
        if (changed) publish(request);
      } catch { /* Non-JSON events remain the model client's responsibility. */ }
    };
    const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk); buffer += decoder.decode(chunk, { stream: true });
        let end: number;
        while ((end = buffer.indexOf('\n')) >= 0) { inspect(buffer.slice(0, end)); buffer = buffer.slice(end + 1); }
        if (buffer.length > 2 * 1024 * 1024) buffer = '';
      },
      flush() { buffer += decoder.decode(); if (buffer) inspect(buffer); },
    }));
    return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}
