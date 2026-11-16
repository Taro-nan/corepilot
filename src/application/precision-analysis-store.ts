import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export interface PrecisionAnalysis {
  interpretation: string; possible_causes: string; next_checks: string; model: string;
  input_sha256: string; output_sha256: string; created_at: string;
}

/** Missing is normal; corrupt or mismatched saved analysis must remain visible as an error. */
export async function readPrecisionAnalysis(filename: string, inputHash: string, outputHash: string): Promise<PrecisionAnalysis | null> {
  let raw: string;
  try { raw = await fs.promises.readFile(filename, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('已有精度分析记录损坏，请保留原文件并由维护者核对'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('已有精度分析记录格式无效，请由维护者核对');
  const record = value as Record<string, unknown>;
  const fields = ['interpretation', 'possible_causes', 'next_checks', 'model', 'created_at'] as const;
  if (!fields.every(key => typeof record[key] === 'string' && (record[key] as string).trim().length > 0 && (record[key] as string).length <= 2500) ||
      !Number.isFinite(Date.parse(record.created_at as string))) throw new Error('已有精度分析记录格式无效，请由维护者核对');
  if (record.input_sha256 !== inputHash || record.output_sha256 !== outputHash) throw new Error('已有精度分析记录与原始结果身份不一致，请由维护者核对');
  return record as unknown as PrecisionAnalysis;
}

/** Publish a complete analysis without replacing an existing record. */
export async function publishPrecisionAnalysis(filename: string, value: unknown): Promise<boolean> {
  const temporary = path.join(path.dirname(filename), `.analysis-${randomUUID()}.tmp`);
  let created = false;
  try {
    const file = await fs.promises.open(temporary, 'wx', 0o600);
    created = true;
    try { await file.writeFile(JSON.stringify(value, null, 2) + '\n'); await file.sync(); }
    finally { await file.close(); }
    try { await fs.promises.link(temporary, filename); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    if (created) await fs.promises.unlink(temporary).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }
}
