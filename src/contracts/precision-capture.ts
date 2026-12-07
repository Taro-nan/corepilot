/** Extract only explicit content-addressed precision records from an untrusted measurement. */
export function precisionCaptureReferences(payload: Record<string, unknown>): Array<{ sha256: string; size: number }> {
  const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const call = object(payload.precision_call), diagnostics = object(payload.diagnostics);
  const candidates = [...(Array.isArray(call.input_buffers) ? call.input_buffers : []), ...(Array.isArray(call.output_buffers) ? call.output_buffers : []), diagnostics.full_record_file];
  return candidates.flatMap(raw => {
    const item = object(raw);
    if (typeof item.file_sha256 !== 'string' || item.file_sha256 !== item.sha256 || !/^[a-f0-9]{64}$/.test(item.file_sha256) ||
        !Number.isSafeInteger(item.size) || Number(item.size) < 0) return [];
    return [{ sha256: item.file_sha256, size: Number(item.size) }];
  });
}
