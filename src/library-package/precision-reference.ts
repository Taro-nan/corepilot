import { precisionReferenceProfiles } from './precision-reference-profiles.js';

/** All identities below must come from the fixed work/inventory and verified header read. */
export interface PrecisionReferenceMatchInput {
  source: { commit: string; header_path: string; symbol: string; signature: string };
  comparison: { asset_digest: string; header_sha256: string; symbol: string; signature: string };
}

export interface PrecisionReferenceEvidence {
  source: string;
  path: string;
  line?: number;
  detail: string;
}

/** An example belongs only to the stated API variant and ROI, not another vendor's namesake. */
export interface PrecisionReferenceExample {
  name: string;
  symbol: string;
  roi: { width: number; height: number };
  src_step_bytes: number;
  dst_step_bytes: number;
  src_bytes: number[];
  expected_roi_rows: number[][];
}

/** Reviewed reference proposal; it is neither a qualified evaluator nor an execution result. */
export interface PrecisionReferenceRule {
  id: string;
  revision: string;
  scope: string;
  criterion_origin: 'LOCAL' | 'LIBRARY_DOCUMENT';
  criterion_scope: string;
  summary: { operation: string; reference: string; pass: string };
  reference_rule: string;
  outputs: string[];
  pass_criteria: string[];
  evidence: PrecisionReferenceEvidence[];
  unresolved: string[];
  examples?: PrecisionReferenceExample[];
}

/** Profile data pins both sides; adding a library means adding data, not matcher branches. */
export interface PrecisionReferenceProfile {
  match: {
    source: Omit<PrecisionReferenceMatchInput['source'], 'commit'>;
    comparison: PrecisionReferenceMatchInput['comparison'];
  };
  rule: PrecisionReferenceRule;
}

// Tokenize rather than removing whitespace: `const uint8_t` must not match `constuint8_t`.
// Only a simple, complete declaration is allowed; comments, attributes and extra code fail closed.
function signatureTokens(signature: unknown): string | undefined {
  if (typeof signature !== 'string' || signature.length > 2048) return undefined;
  const tokens = signature.match(/[A-Za-z_][A-Za-z_0-9]*|[(),;*]|\S/g);
  if (!tokens?.length || tokens.some(token => !/^(?:[A-Za-z_][A-Za-z_0-9]*|[(),;*])$/.test(token))) return undefined;
  if (tokens.at(-1) === ';') tokens.pop();
  if (tokens.includes(';')) return undefined;
  return tokens.join('\0');
}

/** Match only fully verified identity and exact API declarations, ignoring whitespace only. */
export function matchPrecisionReferenceRule(input: PrecisionReferenceMatchInput): PrecisionReferenceRule | undefined {
  if (!input?.source || !input.comparison) return undefined;
  // The exact source revision is an audit pin, not a statement that its implementation is correct.
  if (typeof input.source.commit !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(input.source.commit)) return undefined;
  const sourceSignature = signatureTokens(input.source.signature);
  const comparisonSignature = signatureTokens(input.comparison.signature);
  if (!sourceSignature || !comparisonSignature) return undefined;
  const match = precisionReferenceProfiles.find(profile =>
    profile.match.source.header_path === input.source.header_path &&
    profile.match.source.symbol === input.source.symbol &&
    signatureTokens(profile.match.source.signature) === sourceSignature &&
    profile.match.comparison.asset_digest === input.comparison.asset_digest &&
    profile.match.comparison.header_sha256 === input.comparison.header_sha256 &&
    profile.match.comparison.symbol === input.comparison.symbol &&
    signatureTokens(profile.match.comparison.signature) === comparisonSignature);
  // Do not let a caller mutate the shared reviewed data for later requests.
  if (!match) return undefined;
  const rule = structuredClone(match.rule);
  rule.scope += ` 本次源码固定提交：${input.source.commit}；固定库包 SHA-256：${input.comparison.asset_digest}；hmppi.h SHA-256：${input.comparison.header_sha256}。`;
  return rule;
}
