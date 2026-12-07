import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { PrecisionGenerationSelection, PrecisionInventory, PrecisionMapping } from '../contracts/precision-agent.js';
import { TestingStore } from '../storage/testing-store.js';
import { TestingAssetService } from './testing-assets.js';
import { ApiError } from '../core/api-error.js';

const invalid = (message: string): never => { throw new ApiError(400, 'INVALID_PRECISION_SELECTION', message); };
const id = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9-]{1,64}$/.test(value);

export function parsePrecisionGenerationSelection(value: unknown): PrecisionGenerationSelection | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('精度选择无效，请重新选择接口和库包。');
  const input = value as Record<string, unknown>;
  const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(id) && new Set(v).size === v.length;
  if (!id(input.inventory_id) || !id(input.mapping_id) || !ids(input.asset_ids) || !ids(input.baseline_asset_ids) ||
      (input.candidate_asset_id !== undefined && !id(input.candidate_asset_id))) return invalid('精度选择无效，请重新选择接口和库包。');
  return { inventory_id: input.inventory_id, mapping_id: input.mapping_id, asset_ids: input.asset_ids,
    baseline_asset_ids: input.baseline_asset_ids, ...(input.candidate_asset_id ? { candidate_asset_id: input.candidate_asset_id as string } : {}) };
}

/** Resolve only mapped declarations from frozen packages, never a client-supplied header or a whole inventory. */
export async function precisionGenerationEvidence(dataDir: string, projectId: string, functionName: string, sourceCommit: string | null,
  selection: PrecisionGenerationSelection) {
  const root = path.join(dataDir, 'precision-agent', projectId);
  if (!id(selection.inventory_id)) return invalid('精度接口清单标识无效。');
  const activeInventory = JSON.parse(fs.readFileSync(path.join(root, 'inventory.json'), 'utf8')) as PrecisionInventory;
  const selectedRoot = activeInventory.inventory_id === selection.inventory_id ? root : path.join(root, 'inventories', selection.inventory_id);
  if (!fs.existsSync(path.join(selectedRoot, 'inventory.json')) || !fs.existsSync(path.join(selectedRoot, 'mappings.json'))) return invalid('接口清单已变化且原清单未保存，请重新扫描并确认。');
  const read = () => ({ inventory: JSON.parse(fs.readFileSync(path.join(selectedRoot, 'inventory.json'), 'utf8')) as PrecisionInventory,
    mappings: JSON.parse(fs.readFileSync(path.join(selectedRoot, 'mappings.json'), 'utf8')) as PrecisionMapping[] });
  const { inventory, mappings } = read();
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  if (inventory.project_id !== projectId || inventory.inventory_id !== selection.inventory_id ||
      inventory.digest !== hash({ ...inventory, digest: undefined })) return invalid('接口清单已变化，请重新扫描并确认。');
  const mapping = mappings.find(item => item.mapping_id === selection.mapping_id);
  if (!mapping || mapping.inventory_id !== inventory.inventory_id || mapping.state !== 'CONFIRMED' ||
      mapping.mapping_id !== hash({ inventory: inventory.digest, normalizedKey: mapping.normalized_key }).slice(0, 32)) return invalid('接口映射已变化或尚未确认，请重新选择。');
  const selected = selection.asset_ids, baselines = selection.baseline_asset_ids, candidate = selection.candidate_asset_id;
  if (inventory.asset_ids.length !== selected.length || selected.some(asset => !inventory.asset_ids.includes(asset)) ||
      baselines.some(asset => !selected.includes(asset) || asset === candidate) ||
      (candidate && !selected.includes(candidate)) || selected.some(asset => asset !== candidate && !baselines.includes(asset))) {
    return invalid('选中的库包与固定接口清单或比较对象不一致，请重新选择。');
  }
  const candidateMembers = mapping.members.filter(member => candidate ? member.asset_id === candidate : !member.asset_id);
  const candidateMember = candidateMembers[0];
  const candidateEntry = inventory.entries.find(entry => entry.entry_id === candidateMember?.entry_id);
  if (!candidateMember || candidateMember.function_name !== functionName || !candidateEntry ||
      candidateEntry.function_name !== functionName || candidateEntry.asset_id !== candidateMember.asset_id ||
      candidateEntry.source_kind !== (candidate ? 'LIBRARY_ASSET' : 'PROJECT_SOURCE')) return invalid('测试方案函数与选中的待测接口不一致。');
  if (!candidate && (!sourceCommit || inventory.source_commit !== sourceCommit)) return invalid('源码版本与接口清单不一致，请重新扫描。');
  const assets = new TestingAssetService(new TestingStore(dataDir));
  const declarations = [];
  let declarationBytes = 0;
  for (const assetId of selected) {
    const asset = await assets.verify(assetId);
    if (asset.state !== 'READY' || !asset.sha256 || !asset.entry_path) return invalid('所选库包尚未固定，请先固定库包。');
    const members = mapping.members.filter(member => member.asset_id === assetId);
    if (!members.length) return invalid('所选库包没有对应的接口记录，请重新选择或扫描。');
    const selectedName = members[0]?.function_name;
    const entries = members.filter(member => member.function_name === selectedName).map(member => {
      const entry = inventory.entries.find(item => item.entry_id === member.entry_id);
      if (!entry || entry.asset_id !== assetId || entry.function_name !== member.function_name || entry.source_kind !== 'LIBRARY_ASSET') return invalid('接口映射与清单不一致，请重新扫描。');
      return entry;
    });
    const headers = entries.filter(entry => entry.signature && entry.header);
    const signatures = headers.slice(0, 4).flatMap(entry => {
      const file = asset.files.find(item => item.path === entry.header);
      if (!file) return invalid('接口声明文件不属于固定库包。');
      if (file.bytes > 8 * 1024 * 1024 || entry.signature!.length > 2000) return [];
      const bytes = fs.readFileSync(path.join(assets.filesRoot(assetId), ...file.path.split('/')));
      if (bytes.length !== file.bytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256) return invalid('接口声明文件已变化，请重新上传。');
      const text = bytes.toString('utf8');
      if (!text.includes(entry.signature!)) return invalid('接口声明与固定库包不一致，请重新扫描。');
      const length = Buffer.byteLength(entry.signature!, 'utf8');
      if (declarationBytes + length > 12000) return [];
      declarationBytes += length;
      return [{ function_name: entry.function_name, header: file.path, evidence_id: `package:${assetId}/${file.path}`,
        declaration: entry.signature, header_sha256: file.sha256 }];
    });
    declarations.push({ role: assetId === candidate ? 'candidate' : 'baseline', asset_id: assetId, package_sha256: asset.sha256,
      function_name: selectedName, declarations: signatures, omitted_declarations: headers.length - signatures.length,
      declaration_status: !headers.length ? 'NOT_FOUND' : signatures.length < headers.length ? 'PARTIAL' : 'AVAILABLE' });
  }
  const current = read();
  if (JSON.stringify(current.inventory) !== JSON.stringify(inventory) || JSON.stringify(current.mappings.find(item => item.mapping_id === mapping.mapping_id)) !== JSON.stringify(mapping)) return invalid('接口清单或映射在准备期间发生变化，请重试。');
  const source_locations = candidate ? undefined : { header: candidateEntry.header,
    implementation_files: candidateEntry.evidence.filter(item => item.source === 'REPOSITORY_INSPECTION')
      .flatMap(item => item.detail?.split(', ').filter(Boolean) ?? []).slice(0, 12) };
  return { inventory_id: inventory.inventory_id, inventory_digest: inventory.digest, mapping_id: mapping.mapping_id,
    logical_api: mapping.logical_api, selected_function: functionName, source_locations, packages: declarations };
}
