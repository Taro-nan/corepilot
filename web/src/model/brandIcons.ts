import deepseek from './deepseek.svg';
import qwen from './qwen.svg';
import glm from './glm.png';
import kimi from './kimi.svg';
import doubao from './doubao.png';
import mimo from './mimo.png';
import openai from './openai.svg';
import custom from './custom.svg';

const BRAND_ICONS: Record<string, string> = { deepseek, qwen, glm, kimi, doubao, mimo, openai, custom };

/** 按 model-sources 的来源 id 取厂商标志；未知来源统一用通用标志。 */
export function brandIcon(id: string | undefined): string {
  return (id && BRAND_ICONS[id]) || custom;
}
