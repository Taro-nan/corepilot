import type { NumaInventory, NumaNode } from './contract.js';
import { OptRunError } from './errors.js';

export function parseNuma(probe: string, occupiedNodes: readonly number[] | boolean = []): NumaInventory {
  const nodes: NumaNode[] = [];
  for (const match of probe.matchAll(/^node (\d+) free:\s+(\d+) MB\s*$/gm)) {
    const id = Number(match[1]);
    nodes.push({ id, freeMem: Number(match[2]) * 1024 * 1024, busy: occupiedNodes === true ? true : Array.isArray(occupiedNodes) && occupiedNodes.includes(id) });
  }
  const free = nodes.filter(node => !node.busy && node.freeMem > 0)
    .sort((a, b) => b.freeMem - a.freeMem || a.id - b.id);
  return { online: true, nodes, recommended: free[0]?.id ?? null };
}

export function selectNuma(inventory: NumaInventory, requested: number | null): number {
  if (!inventory.online) throw new OptRunError('MACHINE_OFFLINE', '无法通过 SSH 连接执行服务器。');
  const id = requested ?? inventory.recommended;
  if (!inventory.nodes.some(node => node.id === id && !node.busy && node.freeMem > 0)) {
    throw new OptRunError('NUMA_UNAVAILABLE', '所选 NUMA 节点不可用，或自动分配未找到空闲节点。');
  }
  return id!;
}
