/** Extract bounded source locations from recorded notes; text is a hint, never proof. */
export function precisionSourceReferences(text: string): Array<{ path: string; line: number }> {
  const result: Array<{ path: string; line: number }> = [];
  const seen = new Set<string>();
  const pattern = /\b((?:[A-Za-z0-9_-]+\/)+[A-Za-z0-9_.-]+\.(?:c|cc|cpp|h|hpp|f|f90|s)):(\d{1,7})(?:\/(\d{1,7}))?/gi;
  for (const match of text.matchAll(pattern)) {
    for (const raw of [match[2], match[3]]) {
      if (!raw) continue;
      const line = Number(raw), key = `${match[1]}:${line}`;
      if (line < 1 || seen.has(key)) continue;
      seen.add(key); result.push({ path: match[1], line });
      if (result.length >= 6) return result;
    }
  }
  return result;
}
/** Seed fixed-plan code generation with short passages that actually mention the selected API. */
export function fixedDraftSourceExcerpts(excerpts: Array<{ file: string; content: string }>, symbol: string) {
  if (!symbol) return [];
  const api = new RegExp('\\b' + symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b');
  return excerpts.flatMap(({ file, content }) => {
    const index = content.search(api);
    return index < 0 ? [] : [{ file, content: content.slice(Math.max(0, index - 200), index + 1200) }];
  }).slice(0, 2);
}

