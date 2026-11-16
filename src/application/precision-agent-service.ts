import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import type { ProjectService } from './project-service.js';
import type { TestingService } from './testing-service.js';
import type { ControlIdentity } from '../contracts/control-identity.js';
import type { TestingAsset, TestingTaskDetails } from '../contracts/testing.js';
import type { PrecisionApiEntry, PrecisionApiEvidence, PrecisionBatchTask, PrecisionInventory, PrecisionMapping, PrecisionMappingMember, PrecisionReport, CreatePrecisionBatchInput, PrecisionSemanticContract } from '../contracts/precision-agent.js';
import { RepositoryInspector } from '../onboarding/repository-inspector.js';
import { loadOptimizationConfig } from '../config/optimization-config.js';
import { isRegisteredRunner } from '../config/runner-config.js';
import { PRECISION_APIS } from '../contracts/precision-api.js';

const HEADER = /\.(?:h|hh|hpp|hxx)$/i;
const LIBRARY = /\.(?:so(?:\.[A-Za-z0-9_.+-]+)?|dll|a|lib)$/i;
const PROTOTYPE = /(?:^|[;{}\n])\s*(?:(?:extern|static|inline|const|volatile|unsigned|signed|struct|class|enum)\s+|[A-Za-z_][\w\s:*&<>]*?\s+)([A-Za-z_]\w*)\s*\(([^;{}]*)\)\s*;/gm;
const SYMBOL = /(?:^|\s)([A-Za-z_][A-Za-z0-9_@.]*)$/;

function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function writeJson(filename: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filename + '.tmp', JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(filename + '.tmp', filename);
}
function readJson<T>(filename: string): T {
  return JSON.parse(fs.readFileSync(filename, 'utf8')) as T;
}
function canonicalFunction(value: string): string {
  return value.trim().replace(/^(?:HMPPI_|KML_|IPP(?:I|M)?_|MKL_|VML_)/i, '').replace(/[^A-Za-z0-9]+/g, '_').toLowerCase();
}
function lineOf(text: string, offset: number): number { return text.slice(0, offset).split(/\r?\n/).length; }
function semantic(functionName: string, signatures: string[]): PrecisionSemanticContract {
  const values = [functionName, ...signatures].join(' ');
  const types = [...new Set(values.match(/(?:8u|8s|16u|16s|32u|32s|64u|64s|16f|32f|64f|float|double|int|short|char|uint|size_t)/gi) ?? [])];
  const modes = [...new Set((functionName.match(/C\d+[A-Z]*|CMR|R$/gi) ?? []).map(item => item.toUpperCase()))];
  const boundaries = [
    ...( /(?:CMR|mask)/i.test(functionName) ? ['mask/channel layout must be verified'] : []),
    ...( /(?:ROI|3x3|dilate|distance)/i.test(functionName) ? ['ROI and neighborhood boundary must be verified'] : []),
    ...( types.some(type => /f/i.test(type)) ? ['rounding, NaN and infinity behavior must be verified'] : []),
  ];
  return { input_types: types.slice(0, 16), output_types: types.slice(-4), boundary_rules: boundaries, computation_mode: modes, status: types.length ? 'NEEDS_REVIEW' : 'UNKNOWN' };
}
function evidence(source: PrecisionApiEvidence['source'], file: string, detail?: string, line?: number): PrecisionApiEvidence {
  return { source, path: file, ...(line === undefined ? {} : { line }), ...(detail ? { detail } : {}) };
}
function parseHeader(text: string, file: string, sourceKind: PrecisionApiEntry['source_kind'], libraryName: string, assetId?: string): PrecisionApiEntry[] {
  const entries: PrecisionApiEntry[] = [];
  for (const match of text.matchAll(PROTOTYPE)) {
    const functionName = match[1];
    if (!functionName || /^(?:if|for|while|switch|return|typedef)$/.test(functionName)) continue;
    const signature = match[0].trim().replace(/^[;{}]+/, '');
    entries.push({ entry_id: digest({ sourceKind, assetId, file, functionName }).slice(0, 32), library_name: libraryName,
      ...(assetId ? { asset_id: assetId } : {}), source_kind: sourceKind, function_name: functionName, public_api: functionName,
      signature, header: file, state: 'PARSED', evidence: [evidence('HEADER', file, signature, lineOf(text, match.index ?? 0))] });
  }
  return entries;
}
function binarySymbols(filename: string): Array<{ symbol: string; detail: string }> {
  const command = process.platform === 'win32' ? 'dumpbin' : 'nm';
  const args = process.platform === 'win32' ? ['/exports', filename] : ['-D', '--defined-only', filename];
  let result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 });
  if (process.platform !== 'win32' && (!result.stdout || result.status !== 0)) result = spawnSync(command, ['--defined-only', filename], { encoding: 'utf8', windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 });
  if (result.status !== 0 || typeof result.stdout !== 'string') return [];
  const output: Array<{ symbol: string; detail: string }> = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    const match = process.platform === 'win32' ? trimmed.match(/\d+\s+[0-9A-F]+\s+(.+)$/i) : trimmed.match(SYMBOL);
    const symbol = match?.[1]?.trim();
    if (symbol && /^[A-Za-z_][A-Za-z0-9_@.]*$/.test(symbol)) output.push({ symbol, detail: trimmed });
  }
  return [...new Map(output.map(item => [item.symbol, item])).values()].slice(0, 20_000);
}

export class PrecisionAgentService {
  private readonly root: string;
  constructor(dataDir: string, private readonly projects: ProjectService, private readonly testing: TestingService) {
    this.root = path.join(dataDir, 'precision-agent');
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }
  private projectRoot(projectId: string): string { return path.join(this.root, projectId); }
  private inventoryPath(projectId: string): string { return path.join(this.projectRoot(projectId), 'inventory.json'); }
  private mappingsPath(projectId: string): string { return path.join(this.projectRoot(projectId), 'mappings.json'); }
  private batchPath(projectId: string, batchId: string): string { return path.join(this.projectRoot(projectId), `batch-${batchId}.json`); }

  async inventory(projectId: string, assetIds: string[] = []): Promise<PrecisionInventory> {
    const project = this.projects.get(projectId);
    const inspector = new RepositoryInspector(project.repository_root);
    const inspection = inspector.inspect();
    const entries: PrecisionApiEntry[] = inspection.functions.map(item => ({ entry_id: digest({ projectId, symbol: item.symbol, header: item.header }).slice(0, 32), library_name: project.name,
      source_kind: 'PROJECT_SOURCE', function_name: item.symbol, public_api: item.public_api, header: item.header, state: item.public_api === 'UNKNOWN' ? 'NEEDS_REVIEW' : 'DISCOVERED',
      evidence: [evidence('REPOSITORY_INSPECTION', item.header ?? project.repository_root, item.implementation_files.join(', '))] }));
    const assets: TestingAsset[] = assetIds.map(id => this.testing.assets.get(id));
    for (const asset of assets) {
      if (asset.state !== 'READY') throw new Error(`Library package ${asset.name} is not finalized; cannot inventory its APIs.`);
      const root = this.testing.assets.filesRoot(asset.asset_id);
      for (const file of asset.files.filter(item => HEADER.test(item.path))) {
        const filename = path.join(root, ...file.path.split('/'));
        const text = fs.readFileSync(filename, 'utf8');
        entries.push(...parseHeader(text, file.path, 'LIBRARY_ASSET', asset.name, asset.asset_id));
      }
      for (const file of asset.files.filter(item => LIBRARY.test(item.path))) {
        const filename = path.join(root, ...file.path.split('/'));
        for (const item of binarySymbols(filename)) entries.push({ entry_id: digest({ assetId: asset.asset_id, file: file.path, symbol: item.symbol }).slice(0, 32), library_name: asset.name, asset_id: asset.asset_id,
          source_kind: 'LIBRARY_ASSET', function_name: item.symbol, public_api: item.symbol, binary_path: file.path, state: 'DISCOVERED', evidence: [evidence('SYMBOL', file.path, item.detail)] });
      }
      if (!asset.files.some(item => HEADER.test(item.path) || LIBRARY.test(item.path))) entries.push({ entry_id: digest({ assetId: asset.asset_id, empty: true }).slice(0, 32), library_name: asset.name, asset_id: asset.asset_id,
        source_kind: 'LIBRARY_ASSET', function_name: 'UNKNOWN', public_api: 'UNKNOWN', state: 'NEEDS_REVIEW', evidence: [evidence('SYMBOL', asset.entry_path ?? asset.asset_id, 'No parseable header or exported symbol was found.')] });
    }
    const unique = [...new Map(entries.map(item => [item.entry_id, item])).values()].sort((a, b) => `${a.library_name}:${a.function_name}`.localeCompare(`${b.library_name}:${b.function_name}`));
    const inventory: PrecisionInventory = { schema_version: 1, inventory_id: randomUUID(), project_id: projectId, created_at: new Date().toISOString(), source_commit: inspection.repository.git_commit,
      asset_ids: assets.map(item => item.asset_id), entries: unique, unknowns: [...inspection.unknowns, ...(unique.some(item => item.source_kind === 'LIBRARY_ASSET' && item.function_name === 'UNKNOWN') ? ['No API evidence was found in the uploaded library package.'] : [])], digest: '' };
    inventory.digest = digest({ ...inventory, digest: undefined });
    writeJson(this.inventoryPath(projectId), inventory);
    const mappings = this.buildMappings(inventory);
    writeJson(this.mappingsPath(projectId), mappings);
    return inventory;
  }

  getInventory(projectId: string): PrecisionInventory {
    const filename = this.inventoryPath(projectId);
    if (!fs.existsSync(filename)) throw new Error('API inventory does not exist; scan the project and library packages first.');
    return readJson<PrecisionInventory>(filename);
  }
  private buildMappings(inventory: PrecisionInventory): PrecisionMapping[] {
    const groups = new Map<string, PrecisionApiEntry[]>();
    for (const entry of inventory.entries.filter(item => item.function_name !== 'UNKNOWN')) groups.set(canonicalFunction(entry.function_name), [...(groups.get(canonicalFunction(entry.function_name)) ?? []), entry]);
    return [...groups.entries()].map(([normalizedKey, members]) => {
      const known = PRECISION_APIS.find(item => canonicalFunction(item.logical_api) === normalizedKey);
      const signatures = members.map(item => item.signature ?? '');
      const semanticContract = semantic(members[0].function_name, signatures);
      const mappingMembers: PrecisionMappingMember[] = members.map(item => ({ entry_id: item.entry_id, library_name: item.library_name, function_name: item.function_name, ...(item.asset_id ? { asset_id: item.asset_id } : {}), ...(item.platform ? { platform: item.platform } : {}) }));
      const distinctLibraries = new Set(members.map(item => item.library_name));
      const blockers = distinctLibraries.size < 2 ? ['At least two library implementations are required for a cross-library comparison.'] : semanticContract.status !== 'DECLARED' ? ['Input, output and boundary semantics still require review.'] : [];
      return { mapping_id: digest({ inventory: inventory.digest, normalizedKey }).slice(0, 32), inventory_id: inventory.inventory_id,
        logical_api: known?.logical_api ?? members[0].function_name, label: known?.name ?? members[0].function_name, normalized_key: normalizedKey,
        state: blockers.length ? 'NEEDS_REVIEW' : 'CANDIDATE', confidence: members.length > 1 ? 'MEDIUM' : 'LOW', members: mappingMembers,
        semantic: semanticContract, evidence: members.flatMap(item => item.evidence), blockers } satisfies PrecisionMapping;
    }).sort((a, b) => a.label.localeCompare(b.label));
  }
  mappings(projectId: string): PrecisionMapping[] {
    const filename = this.mappingsPath(projectId);
    if (!fs.existsSync(filename)) this.buildAndPersistMappings(projectId);
    return readJson<PrecisionMapping[]>(this.mappingsPath(projectId));
  }
  private buildAndPersistMappings(projectId: string): void { const inventory = this.getInventory(projectId); writeJson(this.mappingsPath(projectId), this.buildMappings(inventory)); }
  confirmMapping(projectId: string, mappingId: string): PrecisionMapping {
    const mappings = this.mappings(projectId), mapping = mappings.find(item => item.mapping_id === mappingId);
    if (!mapping) throw new Error('Function mapping does not exist.');
    if (mapping.members.length < 2) throw new Error('At least two library implementations are required to confirm a mapping.');
    if (mapping.semantic.status === 'UNKNOWN') throw new Error('The mapping semantics are unknown and cannot be confirmed.');
    mapping.semantic.status = 'DECLARED'; mapping.state = 'CONFIRMED'; mapping.blockers = []; mapping.evidence = [...mapping.evidence, evidence('MODEL', 'human-review', 'The user confirmed the cross-library mapping and semantic review.')];
    writeJson(this.mappingsPath(projectId), mappings); return mapping;
  }

  async createBatch(input: CreatePrecisionBatchInput, controlIdentity?: ControlIdentity): Promise<PrecisionReport> {
    const project = this.projects.get(input.project_id), inventory = this.getInventory(input.project_id), mappings = this.mappings(input.project_id);
    const mapping = mappings.find(item => item.mapping_id === input.mapping_id);
    if (!mapping || mapping.inventory_id !== inventory.inventory_id) throw new Error('Function mapping does not belong to the current API inventory.');
    if (mapping.state !== 'CONFIRMED') throw new Error('Confirm the function mapping before creating a batch comparison.');
    const config = loadOptimizationConfig(project.config_path).config;
    if (!isRegisteredRunner(config.runner)) throw new Error('The project is not bound to a Runner.');
    const machineId = input.machine_id || config.runner.machine_id;
    const branch = project.source_branch ?? (await this.projects.inspectRepository(project.repository_root)).current_branch;
    if (!branch) throw new Error('The project has no usable Git branch.');
    const selectedAssets = [...new Set(input.asset_ids ?? mapping.members.map(item => item.asset_id).filter((id): id is string => !!id))];
    if (!selectedAssets.length) throw new Error('The mapping has no uploaded library packages to execute.');
    const tasks: PrecisionBatchTask[] = [];
    for (const assetId of selectedAssets) {
      const asset = this.testing.assets.get(assetId);
      if (asset.state !== 'READY') throw new Error(`Library package ${asset.name} is not finalized.`);
      const task = await this.testing.start({ name: `${mapping.label} / ${asset.name} precision comparison`, analysis_project_id: input.project_id, machine_id: machineId, plan: input.plan,
        mode: input.mode ?? 'correctness', candidate: { kind: 'source', project_id: input.project_id, branch }, baseline: { kind: 'binary', asset_id: assetId } },
        { requestId: randomUUID(), controlIdentity });
      tasks.push({ task_id: task.task_id, asset_id: assetId, library_name: asset.name, status: task.execution.status });
    }
    const batchId = randomUUID(), now = new Date().toISOString();
    const report = this.makeReport({ schema_version: 1, batch_id: batchId, project_id: input.project_id, logical_api: mapping.logical_api, mapping_id: mapping.mapping_id, created_at: now, updated_at: now,
      status: 'PREPARING', inventory_digest: inventory.digest, plan: input.plan, tasks, facts: { completed: 0, failed: 0, unknown: tasks.length, total: tasks.length }, limitations: ['This is an independent precision comparison report, not performance evidence or delivery approval.'], markdown: '' });
    writeJson(this.batchPath(input.project_id, batchId), report);
    return report;
  }

  async refreshBatch(projectId: string, batchId: string, controlIdentity?: ControlIdentity): Promise<PrecisionReport> {
    const filename = this.batchPath(projectId, batchId); if (!fs.existsSync(filename)) throw new Error('Precision batch does not exist.');
    const report = readJson<PrecisionReport>(filename), project = this.projects.get(projectId), config = loadOptimizationConfig(project.config_path).config;
    const nextTasks: PrecisionBatchTask[] = [];
    for (const item of report.tasks) {
      try {
        const details: TestingTaskDetails = await this.testing.get(item.task_id);
        let analysis = details.analysis ?? null;
        if (['SUCCEEDED', 'FAILED'].includes(details.task.execution.status) && !analysis) {
          try { analysis = await this.testing.analyze(item.task_id, config, controlIdentity); } catch { /* Analysis remains unavailable; facts stay readable. */ }
        }
        nextTasks.push({ ...item, status: details.task.execution.status, summary: details.summary, analysis, failure: details.task.execution.failure?.message ?? null });
      } catch (error) { nextTasks.push({ ...item, status: 'UNKNOWN', failure: (error as Error).message }); }
    }
    const completed = nextTasks.filter(item => item.status === 'SUCCEEDED').length, failed = nextTasks.filter(item => item.status === 'FAILED').length;
    const updated = this.makeReport({ ...report, updated_at: new Date().toISOString(), tasks: nextTasks, facts: { completed, failed, unknown: nextTasks.length - completed - failed, total: nextTasks.length }, status: failed && completed ? 'PARTIAL' : failed === nextTasks.length ? 'FAILED' : completed === nextTasks.length ? 'SUCCEEDED' : 'RUNNING' });
    writeJson(filename, updated); return updated;
  }
  getBatch(projectId: string, batchId: string): PrecisionReport { const filename = this.batchPath(projectId, batchId); if (!fs.existsSync(filename)) throw new Error('Precision batch does not exist.'); return readJson<PrecisionReport>(filename); }
  private makeReport(report: PrecisionReport): PrecisionReport {
    const lines = [`# Precision comparison report`, '', `- Batch: ${report.batch_id}`, `- Logical API: ${report.logical_api}`, `- Test plan: ${report.plan.package_id}/${report.plan.package_version}/${report.plan.target_id}`, `- Status: ${report.status}`, '', '## Library results', '', '| Library | Status | Correctness | Model analysis |', '| --- | --- | --- | --- |'];
    for (const item of report.tasks) lines.push(`| ${item.library_name} | ${item.status} | ${item.summary?.correctness.status ?? 'PENDING'} | ${item.analysis?.interpretation?.replaceAll('|', '\\|') ?? 'PENDING'} |`);
    lines.push('', '## Scope', '', 'This report describes precision facts for the fixed packages, function mapping, test plan and execution machine. Model text is interpretation and hypotheses; it does not change test facts, approval or delivery state.', '', `Completed ${report.facts.completed}/${report.facts.total}; failed ${report.facts.failed}; unknown ${report.facts.unknown}.`);
    return { ...report, markdown: lines.join('\n') + '\n' };
  }
}
