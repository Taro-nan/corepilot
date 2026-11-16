import path from 'node:path';

export interface PrecisionArmAsset { path: string; sha256: string }
export interface PrecisionArmAssets {
  driver: PrecisionArmAsset; ft: PrecisionArmAsset; hmppi: PrecisionArmAsset; loader: PrecisionArmAsset;
  runtime_dir: string; preloads: string[]; dependencies: PrecisionArmAsset[];
}

/** Parse an explicit target-machine manifest; declarations are not execution proof. */
export function parsePrecisionArmAssets(value: unknown): PrecisionArmAssets {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ARM 资产清单必须是对象');
  const input = value as Record<string, unknown>;
  const linuxPath = (raw: unknown): string => {
    if (typeof raw !== 'string' || raw.length > 4096 || !path.posix.isAbsolute(raw) || raw.includes('\0') ||
        raw.includes('\\') || raw.includes(':') || raw.split('/').includes('..') || path.posix.normalize(raw) !== raw || raw === '/') throw new Error('ARM 资产路径必须是规范化的 Linux 绝对路径，且不能包含冒号');
    return raw;
  };
  const asset = (raw: unknown): PrecisionArmAsset => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('ARM 资产需要路径和 SHA-256');
    const item = raw as Record<string, unknown>;
    if (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) throw new Error('ARM 资产 SHA-256 无效');
    return { path: linuxPath(item.path), sha256: item.sha256 };
  };
  if (!Array.isArray(input.dependencies) || input.dependencies.length < 1 || input.dependencies.length > 256 ||
      !Array.isArray(input.preloads) || input.preloads.length < 1 || input.preloads.length > 256) throw new Error('ARM 运行时依赖清单无效');
  const runtime = linuxPath(input.runtime_dir), dependencies = input.dependencies.map(asset);
  const preloads = input.preloads.map(name => {
    if (typeof name !== 'string' || !/^[A-Za-z0-9_.+-]{1,255}$/.test(name) || name === '.' || name === '..') throw new Error('ARM 预加载库名称无效');
    return name;
  });
  if (new Set(preloads).size !== preloads.length) throw new Error('ARM 预加载库重复');
  const result = { driver: asset(input.driver), ft: asset(input.ft), hmppi: asset(input.hmppi), loader: asset(input.loader), runtime_dir: runtime, preloads, dependencies };
  const digests = new Map<string, string>();
  for (const item of [result.driver, result.ft, result.hmppi, result.loader, ...dependencies]) {
    if (digests.has(item.path) && digests.get(item.path) !== item.sha256) throw new Error('同一 ARM 资产路径声明了不同摘要');
    digests.set(item.path, item.sha256);
  }
  for (const name of preloads) if (!digests.has(path.posix.join(runtime, name))) throw new Error(`ARM 预加载库缺少固定身份: ${name}`);
  return result;
}
