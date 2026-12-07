export interface ModelTokenUsage {
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  cache_hit_tokens?: number | null;
  cache_miss_tokens?: number | null;
}

export interface ModelRequestObservation {
  index: number;
  started_at: string;
  sent_model?: string;
  thinking_mode?: 'enabled' | 'disabled';
  reasoning_effort?: 'minimal' | 'low' | 'medium' | 'high' | 'max';
  response_model?: string;
  request_id?: string;
  usage?: ModelTokenUsage;
}

export interface ModelUsageObservation {
  request_count: number;
  sent_model?: string;
  response_model?: string;
  request_id?: string;
  usage?: ModelTokenUsage;
  requests?: ModelRequestObservation[];
}

/** A partial sum is a lower bound, never a substitute for the final total. */
export function reportedModelTokens(observation: Partial<ModelUsageObservation>): { tokens: number; complete: boolean } | null {
  if (typeof observation.usage?.total_tokens === 'number') return { tokens: observation.usage.total_tokens, complete: true };
  const known = (observation.requests ?? []).map(request => request.usage?.total_tokens)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  return known.length ? { tokens: known.reduce((total, value) => total + value, 0), complete: false } : null;
}
