import React from 'react';
import type { ExecutionMachineSummary } from '../../src/contracts/execution-machine';
import { Feedback, time } from './components';
import './execution-machines.css';

const names = { ONLINE: '在线', OFFLINE: '离线', UNKNOWN: '待检测', STALE: '状态待刷新', DISABLED: '已停用' };
export function MachineStatus({ machine }: { machine: ExecutionMachineSummary }) {
  return <span className={`machine-status ${machine.status.toLowerCase()}`}><i />{names[machine.status]}</span>;
}
export function MachineCheckFeedback({ machine }: { machine: ExecutionMachineSummary }) {
  const success = machine.status === 'ONLINE';
  const result = success ? '连接成功，Runner RPC 可访问。'
    : machine.status === 'OFFLINE' ? `连接失败：${machine.error ?? 'Runner 未连接，请检查服务与网络。'}`
    : machine.status === 'DISABLED' ? '未执行检测：机器已停用，请先启用机器。'
    : '未获得当前配置的检测结果，请重新检测。';
  return <Feedback text={`${machine.name}：${result}${machine.last_checked_at ? ` 检测时间：${time(machine.last_checked_at)}` : ''}`} bad={!success} />;
}
export function MachineFacts({ machine }: { machine: ExecutionMachineSummary }) {
  const arm = machine.hardware && ['arm64', 'aarch64'].includes(machine.hardware.architecture.toLowerCase());
  const features = machine.hardware?.runtime_cpu_features;
  const feature = (value: 'YES' | 'NO' | 'UNKNOWN' | undefined) => value === 'YES' ? '可用' : value === 'NO' ? '不可用' : '未知';
  return <><dl className="definition"><dt>硬件</dt><dd>{machine.hardware ? `${machine.hardware.architecture} · ${machine.hardware.cpu_count} CPU${machine.hardware.numa_summary ? ` · ${machine.hardware.numa_summary.node_count} NUMA` : ''}` : '检测连接后识别'}</dd><dt>系统</dt><dd>{machine.hardware ? `${machine.hardware.platform} / ${machine.hardware.os}` : '尚未识别'}</dd><dt>部署环境</dt><dd>{machine.setup_complete ? '已登记' : '待维护者准备'}</dd><dt>实验资源</dt><dd>{machine.health?.resource_enforcement === 'REQUIRED' ? 'Runner 声明已开启资源约束' : machine.health ? 'Runner 声明未启用资源约束' : '尚未检测'}</dd><dt>Runner 协调</dt><dd>{machine.health?.machine_coordination ? <>协作式整机通道 · <code>{machine.health.machine_coordination.coordinator_id}</code></> : machine.health ? '未提供协调信息' : '尚未检测'}</dd><dt>最近检测</dt><dd>{time(machine.last_checked_at ?? undefined)}</dd></dl>
    {machine.health?.machine_coordination && <p className="hint">仅协调使用同一协调文件的 Runner，不能证明外部程序或共享资源已隔离。</p>}
    {arm && <details><summary>指令集能力</summary><p className="hint">Runner 进程的系统检测结果；不代表逐核心检测。</p><dl className="definition"><dt>ASIMD / NEON</dt><dd>{feature(features?.asimd)}</dd><dt>SVE</dt><dd>{feature(features?.sve)}</dd><dt>SVE2</dt><dd>{feature(features?.sve2)}</dd></dl></details>}
    {machine.status !== 'ONLINE' && machine.hardware && <p className="hint">硬件和 Runner 信息来自最近一次成功检测：{time(machine.last_online_at ?? undefined)}。</p>}
    {machine.error && <p className="machine-error">{machine.error}</p>}</>;
}
