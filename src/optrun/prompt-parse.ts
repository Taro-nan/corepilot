import { createHash } from 'node:crypto';
import type { OptPrompt } from './contract.js';
import { OptRunError } from './errors.js';

export const OPT_PROMPT_LIMIT = 128 * 1024;

function namesFromPrompt(text: string): string[] {
  const section = /函数列表\s*[：:]\s*\n(.*?)(?:\n\n|\n(?!\s*-)|$)/s.exec(text);
  if (section) {
    const names = [...section[1].matchAll(/^\s*-?\s*([A-Za-z_]\w*)\s*[：:]/gm)].map(match => match[1]);
    if (names.length) return names;
  }
  const numbered = [...text.matchAll(/函数\d+\s*[：:]\s*([A-Za-z_]\w*)\s*[,，]\s*优化要求\s*[：:]\s*[^\n]+/g)];
  if (numbered.length) return numbered.map(match => match[1]);
  const labeled = [...text.matchAll(/函数名[ \t]*[：:][ \t]*([A-Za-z_]\w*)/g)];
  if (labeled.length) return labeled.map(match => match[1]);
  return [...new Set(text.split('\n').map(line => line.trim()).filter(line => /^ippi[A-Za-z0-9_]+$/.test(line)))];
}

export function parsePrompt(path: string, bytes: Uint8Array, allowEmpty = false): OptPrompt {
  if (bytes.length > OPT_PROMPT_LIMIT) throw new OptRunError('INVALID_ARGUMENT', '清单不能超过 128 KiB。');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new OptRunError('INVALID_ARGUMENT', '请上传 UTF-8 编码的文本清单。'); }
  const functions = namesFromPrompt(text.replaceAll('\r\n', '\n'));
  if (functions.some(name => !/^ippi[A-Za-z0-9_]+$/.test(name)) || new Set(functions).size !== functions.length) {
    throw new OptRunError('INVALID_ARGUMENT', '批量清单需要不重复的 IPPI 函数名。');
  }
  if (!allowEmpty && !functions.length) throw new OptRunError('PARSE_EMPTY', '清单中没有可解析的 IPPI 函数名。');
  return { path, text, sha256: createHash('sha256').update(bytes).digest('hex'), count: functions.length, functions };
}
