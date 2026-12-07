import type { PrecisionMapping } from '../contracts/precision-agent.js';

/**
 * How the library under test must actually be called.
 *
 * The frozen reference program only says what the answer is; it never says how many arguments
 * the API takes or which of them are outputs. Guessing that produced a script that called
 * `function(src, dst)` for every interface. This module reads the recorded header declaration
 * and turns it into an explicit, reviewable call description.
 */

export type PrecisionCType = 'uint8' | 'int8' | 'uint16' | 'int16' | 'int32' | 'float' | 'double';
export type PrecisionCallRole = 'src' | 'src_step' | 'dst' | 'dst_step' | 'roi' | 'axis' | 'out';

export interface PrecisionCallParam {
  name: string;
  role: PrecisionCallRole;
  ctype: PrecisionCType;
  /** Reference-program key this parameter carries. Required for `dst` and `out`.**/
  out_key?: string;
  /** Elements the callee writes for an `out` parameter. */
  out_elements?: number;
}

export interface PrecisionCallSpec {
  /** Never silently treated as approved: a human still has to accept the ABI before a run. */
  state: 'UNREVIEWED';
  source: 'HEADER';
  declaration: string;
  function_name: string;
  /** Struct passed by value for the ROI; both vendors use {int32 width; int32 height}. */
  roi_struct: string;
  params: PrecisionCallParam[];
}

const CTYPES: Array<[RegExp, PrecisionCType]> = [
  [/\b(?:uint8_t|unsigned char|Ipp8u|Ipp8u\b)/, 'uint8'],
  [/\b(?:int8_t|signed char|Ipp8s)\b/, 'int8'],
  [/\b(?:uint16_t|unsigned short|Ipp16u|Ipp16u)\b/, 'uint16'],
  [/\b(?:int16_t|short|Ipp16s|Ipp16s)\b/, 'int16'],
  [/\b(?:int32_t|Ipp32s|int|long)\b/, 'int32'],
  [/\b(?:float|Ipp32f)\b/, 'float'],
  [/\b(?:double|Ipp64f)\b/, 'double'],
];

function ctypeOf(type: string): PrecisionCType {
  for (const [pattern, value] of CTYPES) if (pattern.test(type)) return value;
  throw new Error(`无法确定参数类型：${type.trim()}。`);
}

function normalizeKey(value: string): string {
  return value.toLowerCase().replace(/^p(?=[a-z])/, '');
}

/** Splits a C parameter list, ignoring commas inside brackets. */
function splitParams(text: string): string[] {
  const parts: string[] = [];
  let depth = 0, current = '';
  for (const char of text) {
    if ('(['.includes(char)) depth++;
    else if (')]'.includes(char)) depth--;
    if (char === ',' && depth === 0) { parts.push(current); current = ''; continue; }
    current += char;
  }
  if (current.trim()) parts.push(current);
  return parts.map(part => part.trim()).filter(Boolean);
}

/**
 * Reads one recorded declaration. Only the shapes the library actually uses are accepted;
 * anything else fails loudly instead of producing a call that could run on the wrong ABI.
 */
export function buildCallSpec(declaration: string, outputKeys: string[]): PrecisionCallSpec {
  const trimmed = declaration.trim();
  const head = trimmed.match(/([A-Za-z_]\w*)\s*\(([\s\S]*)\)\s*;?$/);
  if (!head) throw new Error(`无法解析函数声明：${trimmed}。`);
  const [, functionName, paramsText] = head;
  const keys = outputKeys.filter(key => key && key !== 'status');
  let roiStruct = '';
  const params: PrecisionCallParam[] = splitParams(paramsText).map(part => {
    const array = part.match(/^(.*?)([A-Za-z_]\w*)\s*\[(\d+)\]$/);
    const name = (array ? array[2] : part.match(/([A-Za-z_]\w*)\s*$/)?.[1]) ?? '';
    const type = array ? array[1] : part.slice(0, part.length - name.length);
    if (!name || !type.trim()) throw new Error(`无法解析参数：${part}。`);
    const elements = array ? Number(array[3]) : 1;
    const pointer = /\*/.test(type);
    // Hungarian prefixes are noise here: pSrc, src and pDst all mean the same role.
    const bare = name.replace(/^p(?=[A-Z])/, '');
    const lower = bare.toLowerCase();
    if (/Size$/.test(type.trim())) { roiStruct = type.trim(); return { name, role: 'roi' as const, ctype: 'int32' as const }; }
    if (/step$/i.test(lower) && !pointer) {
      if (!/^src/i.test(lower) && !/^dst/i.test(lower)) throw new Error(`无法判断步长参数属于哪一侧：${part}。`);
      return { name, role: (/^src/i.test(lower) ? 'src_step' : 'dst_step') as PrecisionCallParam['role'], ctype: 'int32' as const };
    }
    const matched = keys.filter(key => normalizeKey(key) === normalizeKey(name));
    if (/^(src|srcimg|source)$/i.test(bare) && pointer) return { name, role: 'src' as const, ctype: ctypeOf(type) };
    if (/^(dst|dstimg|dest|destination)$/i.test(bare) && pointer) {
      const key = matched[0];
      if (!key) throw new Error(`${name} 在参考程序里没有对应的输出键；可用键：${keys.join('、') || '无'}。`);
      return { name, role: 'dst' as const, ctype: ctypeOf(type), out_key: key };
    }
    // An axis enum crosses the ABI as a plain int on both sides.
    if (/(axis|flip)/i.test(bare)) return { name, role: 'axis' as const, ctype: 'int32' as const };
    if (pointer || array) {
      const key = matched[0];
      if (!key) throw new Error(`输出参数 ${name} 在参考程序里没有对应的输出键；可用键：${keys.join('、') || '无'}。`);
      return { name, role: 'out' as const, ctype: ctypeOf(type), out_key: key, out_elements: elements };
    }
    throw new Error(`暂不支持的参数形态：${part}；需要人工补充调用规格。`);
  });
  if (!params.some(param => param.role === 'src')) throw new Error('调用规格缺少源图像指针。');
  if (!roiStruct) throw new Error('调用规格缺少 ROI 尺寸参数。');
  return { state: 'UNREVIEWED', source: 'HEADER', declaration: trimmed, function_name: functionName, roi_struct: roiStruct, params };
}

/** The declaration recorded for one member of the mapping, if a header provided one. */
export function declarationFor(mapping: PrecisionMapping | undefined, functionName: string): string | undefined {
  return (mapping?.evidence ?? [])
    .filter(entry => entry.source === 'HEADER' && typeof entry.detail === 'string' && entry.detail.includes(functionName))
    .map(entry => entry.detail!.trim())
    .find(text => text.includes('(') && text.includes(')'));
}