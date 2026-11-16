import { createHash } from 'node:crypto';
import type { ValidationTestPlan } from './validation-assets.js';

/** Preserve legacy metadata while binding randomized order to its own seed. */
export function samplingInterleaveSeed(plan: ValidationTestPlan): number {
  if (plan.sampling.order !== 'balanced-random-v1') return plan.seed;
  const seed = plan.sampling.order_seed;
  if (typeof seed !== 'number' || !Number.isSafeInteger(seed) || seed < 0 || seed > 2 ** 32 - 1) throw new Error('平衡随机顺序缺少有效种子');
  return seed;
}

export function performanceRoles(order: ValidationTestPlan['sampling']['order'], index: number,
  context?: { seed: number; workloadId: string; phase: 'warmup' | 'sample' }): readonly ['BASELINE', 'CANDIDATE'] | readonly ['CANDIDATE', 'BASELINE'] {
  if (order === 'balanced-random-v1') {
    if (!context || !Number.isSafeInteger(context.seed) || context.seed < 0 || context.seed > 2 ** 32 - 1 ||
        !Number.isSafeInteger(index) || index < 0 || !context.workloadId || !['warmup', 'sample'].includes(context.phase)) {
      throw new Error('平衡随机顺序需要固定种子、负载、阶段和有效的样本序号');
    }
    const block = Math.floor(index / 2);
    const digest = createHash('sha256').update(JSON.stringify(['balanced-random-v1', context.seed, context.workloadId, context.phase, block])).digest();
    const reverse = (digest[0] & 1) !== (index % 2);
    return reverse ? ['CANDIDATE', 'BASELINE'] : ['BASELINE', 'CANDIDATE'];
  }
  return order === 'alternating' && index % 2 === 1 ? ['CANDIDATE', 'BASELINE'] : ['BASELINE', 'CANDIDATE'];
}
