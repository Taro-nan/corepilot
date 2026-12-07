import fs from 'node:fs';
import path from 'node:path';
import { evaluatorContentSha256 } from '../evaluator/formal-evaluator.js';

/**
 * Registers a precision interface as a testing target of the project's own package.
 *
 * The product could already compare an interface, but only if a target and an evaluator
 * draft already existed in the catalog — which meant a human had to add that data before
 * every new interface. Nothing here is code-specific: it appends catalog records, so a new
 * interface becomes comparable without editing the repository.
 */

const DIGEST_PLACEHOLDER = '0'.repeat(64);

export interface RegisterPrecisionTargetInput {
  catalogRoot: string;
  project_id: string;
  package_id: string;
  package_version: string;
  api: string;
  /** Source files the candidate may change, taken from the frozen mapping evidence. */
  source_files: string[];
}

export interface RegisteredPrecisionTarget {
  target_id: string;
  function_id: string;
  evaluator_id: string;
  evaluator_version: string;
  /** false when the interface was already registered. */
  created: boolean;
}

interface PackageManifest {
  functions: Array<{ function_id: string; api: string }>;
  formal_evaluators: Array<{ evaluator_id: string; version: string; owner: string; digest: string; catalog_path: string }>;
  targets: Array<Record<string, unknown> & { target_id: string; function_id: string; evaluator: { evaluator_id: string; evaluator_version: string } }>;
  build_definitions: Array<{ build_id: string; definition: string }>;
  [key: string]: unknown;
}

/** One stable slug shared by the target, its function and its evaluator. */
function slugOf(api: string): string {
  return api.replace(/_/g, '-').replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
}

function readJson<T>(filename: string): T { return JSON.parse(fs.readFileSync(filename, 'utf8')) as T; }
function writeJson(filename: string, value: unknown): void {
  fs.writeFileSync(filename, JSON.stringify(value, null, 2) + '\n');
}

/** Copies one existing evaluator bundle as the template for a placeholder draft. */
function copyTemplate(source: string, destination: string): void {
  fs.cpSync(source, destination, { recursive: true });
}

export function registerPrecisionTarget(input: RegisterPrecisionTargetInput): RegisteredPrecisionTarget {
  const expected = `project-${input.project_id.slice(0, 8)}`;
  if (input.package_id !== expected) throw new Error('只能登记到本项目自己的库包。');
  const packageRoot = path.join(input.catalogRoot, 'packages', input.package_id, input.package_version);
  const manifestFile = path.join(packageRoot, 'package.json');
  if (!fs.existsSync(manifestFile)) throw new Error(`库包 ${input.package_id}/${input.package_version} 不存在。`);
  const manifest = readJson<PackageManifest>(manifestFile);
  const existingFunction = manifest.functions.find(entry => entry.api === input.api);
  const existing = existingFunction && manifest.targets.find(entry => entry.function_id === existingFunction.function_id);
  if (existing) return { target_id: existing.target_id, function_id: existing.function_id,
    evaluator_id: existing.evaluator.evaluator_id, evaluator_version: existing.evaluator.evaluator_version, created: false };

  const template = manifest.targets[0];
  if (!template) throw new Error('库包里没有任何目标，无法复用构建与产物登记。');
  const sourceFiles = [...new Set(input.source_files.filter(item => /\.(?:cpp|cc|cxx|c|h|hpp)$/i.test(item)))];
  if (!sourceFiles.length) throw new Error('没有可用于修改范围的源码证据，不能登记测试目标。');

  const slug = slugOf(input.api);
  if (manifest.targets.some(entry => entry.target_id === slug)) throw new Error(`目标 ${slug} 已存在但接口不同，请先人工核对。`);
  const evaluatorId = `${input.package_id}-${slug}`;
  const evaluatorVersion = '0.1.0';
  const buildId = manifest.build_definitions[0]?.build_id;
  if (!buildId) throw new Error('库包没有构建定义，不能登记测试目标。');

  // The evaluator draft starts as a copy of the existing placeholder: it is not a rule yet,
  // only the empty shell the reviewable draft is written into.
  const templateEvaluator = manifest.targets[0].evaluator;
  const templateRoot = path.join(input.catalogRoot, 'evaluators', templateEvaluator.evaluator_id, templateEvaluator.evaluator_version);
  if (!fs.existsSync(templateRoot)) throw new Error('找不到可复用的评测器占位草稿。');
  const evaluatorRoot = path.join(input.catalogRoot, 'evaluators', evaluatorId, evaluatorVersion);
  if (fs.existsSync(evaluatorRoot)) throw new Error(`评测器目录已存在：${evaluatorId}/${evaluatorVersion}。`);
  copyTemplate(templateRoot, evaluatorRoot);

  const evaluatorManifestFile = path.join(evaluatorRoot, 'manifest.json');
  const evaluatorManifest = readJson<Record<string, unknown>>(evaluatorManifestFile);
  const domain = evaluatorManifest.domain as Record<string, unknown>;
  evaluatorManifest.evaluator_id = evaluatorId;
  evaluatorManifest.version = evaluatorVersion;
  evaluatorManifest.owner = 'human-review-required';
  evaluatorManifest.digest = DIGEST_PLACEHOLDER;
  evaluatorManifest.domain = { ...domain, api: input.api };
  evaluatorManifest.target = { ...(evaluatorManifest.target as Record<string, unknown>), compatibility_scope: 'UNKNOWN_REVIEW_REQUIRED' };
  writeJson(evaluatorManifestFile, evaluatorManifest);
  const digest = evaluatorContentSha256(evaluatorRoot);
  writeJson(evaluatorManifestFile, { ...evaluatorManifest, digest });

  const qualificationFile = path.join(evaluatorRoot, 'qualification.json');
  if (fs.existsSync(qualificationFile)) {
    const qualification = readJson<Record<string, unknown>>(qualificationFile);
    writeJson(qualificationFile, { ...qualification, evaluator_id: evaluatorId, version: evaluatorVersion,
      subject_digest: digest, status: 'DRAFT', updated_at: new Date().toISOString() });
  }

  const scope = (template.candidate_scope ?? {}) as { exclude?: string[] };
  manifest.functions.push({ function_id: slug, api: input.api });
  manifest.formal_evaluators.push({ evaluator_id: evaluatorId, version: evaluatorVersion, owner: 'human-review-required',
    digest, catalog_path: `${evaluatorId}/${evaluatorVersion}` });
  manifest.targets.push({
    ...template,
    target_id: slug,
    function_id: slug,
    build_id: buildId,
    evaluator: { evaluator_id: evaluatorId, evaluator_version: evaluatorVersion },
    candidate_scope: { include: sourceFiles, exclude: scope.exclude ?? [] },
    development_benchmark: { evaluator: { evaluator_id: evaluatorId, evaluator_version: evaluatorVersion }, workload_ids: ['review-required'] },
    artifacts: JSON.parse(JSON.stringify(template.artifacts)),
    domain_payload: { onboarding_draft: true, registered_from: 'precision-work' },
  });
  writeJson(manifestFile, manifest);
  return { target_id: slug, function_id: slug, evaluator_id: evaluatorId, evaluator_version: evaluatorVersion, created: true };
}

/** Source files recorded for one member of the mapping, in declaration order. */
export function sourceFilesFromEvidence(evidence: Array<{ source: string; detail?: string }>): string[] {
  return evidence.filter(entry => entry.source === 'REPOSITORY_INSPECTION')
    .flatMap(entry => (entry.detail ?? '').split(','))
    .map(item => item.trim())
    .filter(Boolean);
}