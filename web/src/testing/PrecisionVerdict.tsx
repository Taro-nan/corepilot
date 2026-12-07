import type { TestingTaskDetails } from '../../../src/contracts/testing';

/**
 * 精度对比的结论条：一句话说明过没过，每个用例一行，两侧输出并排。
 * 详细记录收在页面下方的技术明细里，这里只回答一个问题。
 */
export function PrecisionVerdict({ details }: { details: TestingTaskDetails }) {
  const cases = caseRows(details);
  if (!cases.length) return null;
  const passed = cases.filter(row => row.passed).length;
  const allPassed = passed === cases.length;
  return <section className="precision-verdict" aria-label="精度对比结论">
    <div className="precision-verdict-head">
      <strong>{allPassed ? `${cases.length} 个用例全部通过` : `${passed} / ${cases.length} 个用例通过`}</strong>
    </div>
    <table><thead><tr><th>用例</th><th>待测库输出</th><th>比较库输出</th><th>返回值</th></tr></thead>
      <tbody>{cases.map(row => <tr key={row.caseId}>
        <td className="case-name">{row.caseId}</td>
        <td><span className="value">{row.candidate}</span></td>
        <td><span className="value">{row.baseline}</span></td>
        <td>{row.same ? <span className="same">相同</span> : <span className="differ">不同</span>}</td>
      </tr>)}</tbody></table>
  </section>;
}

interface VerdictRow { caseId: string; candidate: string; baseline: string; passed: boolean; same: boolean }
interface SideFact { pass: boolean; produced: unknown }

function caseRows(details: TestingTaskDetails): VerdictRow[] {
  const grouped = new Map<string, { candidate?: SideFact; baseline?: SideFact }>();
  for (const row of details.measurements) {
    if (row.kind !== 'CORRECTNESS_CASE') continue;
    const entry = grouped.get(row.subject_id) ?? {};
    const payload = (row.domain_payload ?? {}) as Record<string, unknown>;
    const diagnostics = (payload.diagnostics ?? null) as Record<string, unknown> | null;
    const value: SideFact = { pass: row.value === 'PASS', produced: diagnostics?.produced ?? null };
    if (row.role === 'CANDIDATE') entry.candidate = value;
    if (row.role === 'BASELINE') entry.baseline = value;
    grouped.set(row.subject_id, entry);
  }
  const cross = new Map((details.summary.cross_library_correctness?.cases ?? []).map(item => [item.case_id, item]));
  return [...grouped.entries()].filter(([, entry]) => entry.candidate && entry.baseline).map(([caseId, entry]) => ({
    caseId,
    candidate: describe(entry.candidate!.produced),
    baseline: describe(entry.baseline!.produced),
    passed: entry.candidate!.pass && entry.baseline!.pass,
    same: cross.get(caseId)?.bitwise_equal === true,
  }));
}

/** 输出值压成一行：标量原样，数组截断，矩阵只说尺寸。 */
function describe(value: unknown): string {
  if (value === null || value === undefined) return '未记录';
  if (Array.isArray(value)) {
    if (value.length && Array.isArray(value[0])) return `${value.length}×${(value[0] as unknown[]).length} 矩阵`;
    if (value.every(item => typeof item === 'number' || typeof item === 'string'))
      return value.length <= 6 ? `[${value.join(', ')}]` : `[${value.slice(0, 4).join(', ')} …]`;
    return '未记录';
  }
  if (typeof value === 'object') return Object.entries(value as Record<string, unknown>)
    .filter(([key]) => key !== 'status').map(([key, item]) => `${key}=${describe(item)}`).join(' · ');
  return String(value);
}