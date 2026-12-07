import type { TestingSummary } from '../contracts/testing.js';

export type UlpEvidence = { task_id: string; case_id: string; max_distance: string | null };

/** Use only the deterministic comparison, never a model's analysis or diagnostic prose. */
export function ulpEvidence(taskId: string, summary: TestingSummary): UlpEvidence[] {
  return (summary.cross_library_correctness?.cases ?? []).map(item =>
    ({ task_id: taskId, case_id: item.case_id, max_distance: item.ulp?.status === 'AVAILABLE' ? item.ulp.max_distance : null }));
}

function containsId(text: string, id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_.-])`).test(text);
}

/** Reject unsupported numerical ULP claims and return actionable feedback to the submitting model. */
export function validateUlpClaims(text: string, evidence: UlpEvidence[], requireTask: boolean): string | null {
  const lines = text.normalize('NFKC').split(/[\n。！？；;]+/);
  for (const rawLine of lines) {
    // Markdown/list section numbers are not ULP quantities (e.g. "6. ULP 未测").
    const line = rawLine.replace(/^\s*(?:#{1,6}\s*)?(?:[-*+]\s*)?(?:\d+[.)、]\s*)/, '');
    if (!/(?<![a-z])ulps?(?![a-z0-9_])/i.test(line)) continue;
    const cited = evidence.filter(item => containsId(line, item.case_id) && (!requireTask || containsId(line, item.task_id)));
    // Strip identifiers and type labels before looking for a quantity, so case-1 and f32 are not ULP claims.
    let claim = line;
    for (const id of [...new Set(evidence.flatMap(item => [item.task_id, item.case_id]))].sort((a, b) => b.length - a.length)) claim = claim.split(id).join(' ');
    claim = claim.replace(/testing:[a-z0-9-]+/gi, ' ').replace(/\bcase[-_][a-z0-9_.-]+/gi, ' ');
    claim = claim.replace(/\b(?:f32|f64|float32|float64|32f|64f)\b/gi, ' ');
    claim = claim.replace(/\b(?=[a-z_][a-z0-9_]*\d)[a-z_][a-z0-9_]*\b/gi, ' ');
    // A heading such as "ULP: 19 例 ... 未测" gives a case count, not an ULP distance.
    claim = claim.replace(/(?<![a-z])ulps?(?![a-z0-9_])\s*[:：]\s*(?:\d+|[零〇一二两三四五六七八九十百千万]+)\s*(?:个)?\s*(?:任务|用例|例|组|项|cases?\b|tests?\b)/gi, 'ULP: ');
    const chineseQuantity = /[零〇一二两三四五六七八九十百千万]+\s*(?:个|倍)?\s*ulps?(?![a-z0-9_])|(?<![a-z])ulps?(?![a-z0-9_])[^\d\n]{0,24}?[零〇一二两三四五六七八九十百千万]+(?=\s*(?:个|步|倍|左右|多|单位)?(?:$|[，,.:：)）]))/i.test(claim);
    const englishQuantity = /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|hundred|thousand)\b/i.test(claim);
    const numbers = claim.match(/[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi) ?? [];
    // Other metrics and case counts may share a sentence with "ULP 未测".
    // They are not ULP values unless a quantity is explicitly attached to ULP.
    const explicitlyUnmeasured = /(?<![a-z])ulps?(?![a-z0-9_])\s*(?:(?:均|全部|均为|为|是|状态为)\s*)?(?:未测|未记录|不可用|未知|无记录)/i.test(claim);
    const explicitUlpQuantity = /(?:[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?|[零〇一二两三四五六七八九十百千万]+|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten)\b)\s*(?:个|步|倍)?\s*ulps?(?![a-z0-9_])|(?<![a-z])ulps?(?![a-z0-9_])\s*(?:(?:值|距离|误差|最大|max(?:imum)?)\s*)*(?:为|是|=|:|：)?\s*(?:[+-]?\d|[零〇一二两三四五六七八九十百千万]|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten)\b)/i.test(claim);
    if (explicitlyUnmeasured && !explicitUlpQuantity) continue;
    if (!numbers.length && !chineseQuantity && !englishQuantity) continue;
    if (chineseQuantity || englishQuantity || numbers.length !== 1 || !/^\d+$/.test(numbers[0]) ||
        !/(?:最大|maximum|max\b)/i.test(claim) || /(?:约|近似|小于|大于|少于|超过|至少|低于|高于|不足|<|>|≤|≥|~|±|\d\s*[-–—~～]\s*\d)/i.test(claim) ||
        cited.length !== 1 || numbers[0] !== cited[0].max_distance) {
      const relevant = cited.length ? cited : evidence;
      const facts = relevant.slice(0, 8).map(item => `${requireTask ? item.task_id + ' ' : ''}${item.case_id}: ${item.max_distance === null ? 'ULP 未测' : '最大 ULP ' + item.max_distance}`).join('；');
      return '量化 ULP 只能引用对应任务和用例的确定性最大 ULP 距离；请核对记录，以阿拉伯整数明确写出最大值及用例 ID' +
        (requireTask ? '和任务 ID' : '') + '。请将每条 ULP 数值单独写成一句，不要把绝对误差等其他数字写在同一句中；没有可信记录时写“ULP 未测”。' +
        `未通过的句子：${line.slice(0, 500)}。可核验记录：${facts || '无'}${relevant.length > 8 ? '；其余记录请通过原始记录工具查阅' : ''}。`;
    }
  }
  return null;
}
