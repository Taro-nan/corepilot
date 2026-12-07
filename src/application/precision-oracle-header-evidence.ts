import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { TestingAsset, TestingAssetFile } from '../contracts/testing.js';
import { pinnedLibraryFiles } from '../core/pinned-library-identity.js';
import type { TestingAssetService } from './testing-assets.js';

export interface OracleHeaderEvidence {
  asset_id: string;
  mapping_id: string;
  path: string;
  symbol: string;
  /** SHA-256 of the bytes actually read and checked against the fixed manifest. */
  sha256?: string;
  declaration?: { line: number; text: string };
  documentation?: { line: number; text: string; scope: 'declaration' | 'overload_family'; truncated?: boolean };
  limitation?: string;
}

const MAX_DECLARATIONS = 128;
const MAX_HEADER_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_HEADER_BYTES = 16 * 1024 * 1024;
const MAX_DECLARATION_BYTES = 2048;
const MAX_DOCUMENT_BYTES = 6144;
const TOTAL_DOCUMENT_BYTES = 128 * 1024;

function manifest(asset: TestingAsset, id: string, expected: string): string {
  if (!/^[a-f0-9]{64}$/.test(expected) || asset.asset_id !== id || asset.state !== 'READY' || asset.sha256 !== expected) {
    throw new Error(`固定库包 ${id} 的身份已变化或尚未就绪。`);
  }
  pinnedLibraryFiles(asset.files);
  const entry = asset.entry_path;
  const preloads = asset.preload_paths ?? [];
  if (!entry || !Array.isArray(asset.entries) || !asset.entries.includes(entry) || !asset.files.some(file => file.path === entry) ||
      !Array.isArray(preloads) || new Set(preloads).size !== preloads.length ||
      preloads.some(item => typeof item !== 'string' || item === entry || !asset.entries.includes(item) || !asset.files.some(file => file.path === item))) {
    throw new Error(`固定库包 ${id} 的清单无效。`);
  }
  // Keep the same ordering and identity algorithm as TestingAssetService.finalize.
  const hash = createHash('sha256').update(entry).update('\0');
  for (const file of asset.files) hash.update(file.path).update('\0').update(file.sha256).update('\0');
  if (preloads.length) for (const item of ['corepilot-preload-paths-v1', ...preloads]) hash.update(item).update('\0');
  if (hash.digest('hex') !== expected) throw new Error(`固定库包 ${id} 的清单摘要已变化。`);
  return JSON.stringify([asset.asset_id, asset.state, asset.sha256, asset.entry_path, asset.entries, preloads, asset.files]);
}

function validRelativePath(value: string): boolean {
  return typeof value === 'string' && value.length <= 4096 && /^[A-Za-z0-9_./+-]+$/.test(value) &&
    !value.startsWith('/') && !value.split('/').some(part => !part || part === '.' || part === '..' || part === '.git');
}

async function checkPath(root: string, relative: string): Promise<string> {
  const rootStat = await fs.promises.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('固定库包目录不是普通目录。');
  const realRoot = await fs.promises.realpath(root);
  let current = root;
  const parts = relative.split('/');
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = await fs.promises.lstat(current);
    if (stat.isSymbolicLink() || (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())) {
      throw new Error(`固定库包路径不是普通文件或目录：${relative}`);
    }
  }
  const resolved = await fs.promises.realpath(current);
  const inside = path.relative(realRoot, resolved);
  if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
    throw new Error(`固定库包路径越界：${relative}`);
  }
  return current;
}

async function checkedHeader(root: string, file: TestingAssetFile, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const filename = await checkPath(root, file.path);
  const handle = await fs.promises.open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size !== file.bytes) throw new Error(`固定头文件大小已变化：${file.path}`);
    const bytes = Buffer.alloc(file.bytes);
    for (let offset = 0; offset < bytes.length;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, Math.min(64 * 1024, bytes.length - offset), offset);
      if (!bytesRead) throw new Error(`固定头文件读取不完整：${file.path}`);
      offset += bytesRead;
    }
    signal?.throwIfAborted();
    const after = await handle.stat();
    const current = await checkPath(root, file.path);
    const currentStat = await fs.promises.lstat(current);
    if (after.size !== file.bytes || before.dev !== after.dev || before.ino !== after.ino ||
        currentStat.dev !== after.dev || currentStat.ino !== after.ino ||
        createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
      throw new Error(`固定头文件内容已变化：${file.path}`);
    }
    // Invalid UTF-8 cannot be presented as faithful source evidence.
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error(`固定头文件不是有效 UTF-8：${file.path}`); }
  } finally { await handle.close(); }
}

interface Comment { start: number; end: number; text: string }
interface Declaration { start: number; end: number; text: string }

/** Replace comments and literals without shifting offsets, and record only standalone Doxygen comments. */
function mask(text: string): { code: string; comments: Comment[] } {
  const comments: Comment[] = [];
  let code = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g, (part, offset: number) => {
    const atLineStart = /^\s*$/.test(text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset));
    const doc = (part.startsWith('/**') && !part.startsWith('/**<')) ||
      (part.startsWith('/*!') && !part.startsWith('/*!<')) ||
      (part.startsWith('///') && !part.startsWith('///<')) || (part.startsWith('//!') && !part.startsWith('//!<'));
    if (doc && atLineStart) {
      const last = comments.at(-1);
      if (part.startsWith('//') && last?.text.startsWith('//') && /^\r?\n[ \t]*$/.test(text.slice(last.end, offset))) {
        last.end = offset + part.length;
        last.text = text.slice(last.start, last.end);
      } else comments.push({ start: offset, end: offset + part.length, text: part });
    }
    return part.replace(/[^\r\n]/g, ' ');
  });
  // A directive is a boundary, never a declaration or part of an attached family.
  code = code.replace(/^[ \t]*#(?:[^\r\n\\]|\\(?:\r?\n|[^\r\n]))*/gm,
    part => ';' + part.slice(1).replace(/[^\r\n]/g, ' '));
  return { code, comments };
}

function declarations(text: string, code: string, symbol: string): Declaration[] {
  if (!/^[A-Za-z_]\w{0,255}$/.test(symbol)) return [];
  const result: Declaration[] = [];
  const name = new RegExp(`\\b${symbol}\\s*\\(`, 'g');
  for (let match: RegExpExecArray | null; (match = name.exec(code));) {
    const open = code.indexOf('(', match.index + symbol.length);
    let depth = 1, end = open + 1;
    for (; end < code.length && depth; end++) {
      if (code[end] === '(') depth++;
      else if (code[end] === ')') depth--;
    }
    if (depth) continue;
    const suffix = /^\s*(?:(?:const|noexcept)\s*)?;/.exec(code.slice(end));
    if (!suffix) continue;
    const boundary = Math.max(code.lastIndexOf(';', match.index - 1), code.lastIndexOf('{', match.index - 1),
      code.lastIndexOf('}', match.index - 1)) + 1;
    const preceding = code.slice(boundary, match.index);
    const first = preceding.search(/\S/);
    if (first < 0) continue;
    const prefix = preceding.slice(first).trim();
    if (!/^[A-Za-z_][\w\s:*&<>.,\[\]]*$/.test(prefix) || /\b(?:typedef|return|throw|goto|case|if|while|for)\b/.test(prefix)) continue;
    const start = boundary + first;
    const stop = end + suffix[0].length;
    result.push({ start, end: stop, text: text.slice(start, stop).trim() });
  }
  return result;
}

/** Families are shared only when the complete name before a numeric type/variant token matches. */
function family(name: string): string | undefined {
  const parts = name.split('_');
  const variant = parts.findIndex(part => /^\d+[a-z]{1,3}$/.test(part));
  // Unknown trailing operation words could distinguish different families. Only
  // propagate across type suffixes and compact alphanumeric layout variants.
  return variant > 0 && parts.slice(variant + 1).every(part => /^[A-Z]*\d+[A-Z0-9]*$/.test(part))
    ? parts.slice(0, variant).join('_') : undefined;
}

function familyGap(gap: string, symbol: string): boolean {
  const selected = family(symbol);
  if (!selected) return false;
  const statements = gap.split(';');
  if (!/^\s*$/.test(statements.pop() ?? '')) return false;
  return statements.length > 0 && statements.every(statement => {
    const match = /^\s*([A-Za-z_][\w\s:*&<>.,\[\]]*?[\s*&])([A-Za-z_]\w*)\s*\([^;{}]*\)\s*(?:(?:const|noexcept)\s*)?$/s.exec(statement);
    return !!match && !/\b(?:typedef|return|throw|goto|case|if|while|for)\b/.test(match[1]) && family(match[2]) === selected;
  });
}

function explicitDocMatches(comment: string, symbol: string): boolean {
  if (/(?:@|\\)(?:file|page|mainpage|defgroup|addtogroup|name|class|struct|namespace)\b/.test(comment)) return false;
  for (const match of comment.matchAll(/(?:@|\\)fn\s+([^\r\n]+)/g)) {
    const named = /\b([A-Za-z_]\w*)\s*\(/.exec(match[1])?.[1];
    if (named !== symbol) return false;
  }
  return true;
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index++) if (text.charCodeAt(index) === 10) line++;
  return line;
}

function limitText(value: string, limit: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= limit) return { text: value, truncated: false };
  return { text: bytes.subarray(0, limit).toString('utf8').replace(/\uFFFD$/, ''), truncated: true };
}

function extract(text: string, { code, comments }: ReturnType<typeof mask>, symbol: string, documentLimit: number): Pick<OracleHeaderEvidence, 'declaration' | 'documentation' | 'limitation'> {
  const found = declarations(text, code, symbol);
  if (found.length !== 1) return { limitation: found.length ? '同一头文件有多个同名声明，无法唯一归属文档。' : '未找到可唯一解析的精确符号声明。' };
  const selected = found[0];
  const declarationText = limitText(selected.text, MAX_DECLARATION_BYTES);
  if (declarationText.truncated) return { limitation: '所选声明超出长度上限，未作为完整声明提供。' };
  const declaration = { line: lineAt(text, selected.start), text: declarationText.text };
  const comment = comments.filter(item => item.end <= selected.start).at(-1);
  if (!comment || !explicitDocMatches(comment.text, symbol)) return { declaration, limitation: '未找到可归属该声明的 Doxygen 文档。' };
  const gap = text.slice(comment.end, selected.start);
  const scope = /^\s*$/.test(gap) ? 'declaration' : familyGap(gap, symbol) ? 'overload_family' : undefined;
  if (!scope) return { declaration, limitation: '相邻文档与所选声明之间存在其他声明或边界，无法安全归属。' };
  const bounded = limitText(comment.text, documentLimit);
  return { declaration, documentation: { line: lineAt(text, comment.start), text: bounded.text, scope,
    ...(bounded.truncated ? { truncated: true } : {}) }, ...(bounded.truncated ? { limitation: '文档超过长度上限，提供的是截断片段。' } : {}) };
}

/** Read only requested headers of a fixed uploaded package. This is local evidence, not an oracle decision. */
export async function readOracleHeaderEvidence(input: {
  assets: TestingAssetService;
  assetId: string;
  assetDigest: string;
  declarations: readonly { mapping_id: string; path: string; symbol: string }[];
  signal?: AbortSignal;
}): Promise<OracleHeaderEvidence[]> {
  input.signal?.throwIfAborted();
  if (!Array.isArray(input.declarations) || input.declarations.length > MAX_DECLARATIONS) throw new Error('所选头文件声明数量超出上限。');
  const asset = input.assets.get(input.assetId);
  const snapshot = manifest(asset, input.assetId, input.assetDigest);
  const root = input.assets.filesRoot(input.assetId);
  const files = new Map(asset.files.map(file => [file.path, file]));
  const headers = new Map<string, { text: string; parsed: ReturnType<typeof mask>; sha256: string } | { limitation: string }>();
  let totalBytes = 0;
  const documentLimit = Math.min(MAX_DOCUMENT_BYTES, Math.floor(TOTAL_DOCUMENT_BYTES / Math.max(1, input.declarations.length)));
  const result: OracleHeaderEvidence[] = [];
  for (const item of input.declarations) {
    input.signal?.throwIfAborted();
    if (!item || typeof item.mapping_id !== 'string' || !item.mapping_id || item.mapping_id.length > 256 ||
        typeof item.symbol !== 'string' || item.symbol.length > 256 || !validRelativePath(item.path)) throw new Error('无效的所选声明或头文件路径。');
    const base = { asset_id: input.assetId, mapping_id: item.mapping_id, path: item.path, symbol: item.symbol };
    const file = files.get(item.path);
    if (!file || !/\.(?:h|hh|hpp)$/i.test(item.path)) {
      result.push({ ...base, limitation: '所选路径不是固定库包中的头文件。' });
      continue;
    }
    let header = headers.get(item.path);
    if (!header) {
      if (file.bytes > MAX_HEADER_BYTES || totalBytes + file.bytes > MAX_TOTAL_HEADER_BYTES) {
        header = { limitation: '头文件读取超出本次证据提取上限，未读取或核验其内容。' };
      } else {
        totalBytes += file.bytes;
        const text = await checkedHeader(root, file, input.signal);
        header = { text, parsed: mask(text), sha256: file.sha256 };
      }
      headers.set(item.path, header);
    }
    result.push('limitation' in header ? { ...base, limitation: header.limitation } :
      { ...base, sha256: header.sha256, ...extract(header.text, header.parsed, item.symbol, documentLimit) });
  }
  input.signal?.throwIfAborted();
  if (manifest(input.assets.get(input.assetId), input.assetId, input.assetDigest) !== snapshot) throw new Error('固定库包在读取期间发生变化。');
  return result;
}
