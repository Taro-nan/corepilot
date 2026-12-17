import React, { useState } from 'react';
import { Feedback, Icon } from '../components';
import { Picker } from '../overview/Picker';
import { brandIcon } from '../model/brandIcons';
import { MODEL_SOURCES } from '../../../src/model/model-sources';
import type { NumaInventory, NumaMode, OptModelSummary, OptServer } from './types';

const formatModel = (name: string) => name.replace(/^openai\//, '');
const hostOf = (endpoint: string) => { try { return new URL(endpoint).host; } catch { return ''; } };

/** 按接口地址反查厂商来源，决定卡片左侧显示的厂商标志。 */
function brandOf(endpoint: string | undefined): string {
  const key = (endpoint ?? '').replace(/\/+$/, '');
  if (!key) return 'custom';
  return MODEL_SOURCES.find(item => item.endpoint && item.endpoint.replace(/\/+$/, '') === key)?.id ?? 'custom';
}

export function RunConfig({ servers, server, changeServer, inventory, numaError, mode, chooseAuto, chooseNode, node,
  sources, sourcesLoading, sourceId, pickSource, branch, branches, currentBranch, branchLoading, branchError, changeBranch,
  models, model, changeModel, thinking, toggleThinking,
  locked, busy, error, action, onAction, ready, hint, count, path }: {
  servers: OptServer[]; server: string; changeServer: (id: string) => void;
  path: string;
  inventory: NumaInventory | null; numaError: string; mode: NumaMode; chooseAuto: () => void; chooseNode: (id: number) => void; node: number | null;
  sources: Array<{ source_id: string; name: string }>; sourcesLoading: boolean; sourceId: string; pickSource: (id: string) => void;
  branch: string; branches: string[]; currentBranch: string | null; branchLoading: boolean; branchError: string; changeBranch: (branch: string) => void;
  models: OptModelSummary[]; model: string; changeModel: (id: string) => void;
  thinking: 'enabled' | 'disabled'; toggleThinking: () => void;
  locked: boolean; busy: string; error: string; action: string; onAction: () => void; ready: boolean; hint: string; count: number;
}) {
  const [copied, setCopied] = useState(false);
  const disabled = locked || !!busy;
  const chosen = models.find(item => item.id === model) ?? null;
  const commandNode = mode === 'AUTO' ? inventory?.recommended ?? null : node;
  const command = 'uv run phy-agent-optimize' + (commandNode === null ? '' : ' --numa ' + commandNode) + ' < ' + path;
  const numaHint = !server ? '先选择执行服务器'
    : numaError ? numaError
    : !inventory ? '正在读取 NUMA 信息…'
    : !inventory.online ? '服务器无法连接，无法读取 NUMA 信息'
    : mode === 'AUTO' ? '按空闲资源分配' : '手动指定节点';
  async function copyCommand() {
    try { await navigator.clipboard.writeText(command); setCopied(true); window.setTimeout(() => setCopied(false), 1600); }
    catch { setCopied(false); }
  }
  const sourcePlaceholder = !server ? '先选择执行服务器'
    : sourcesLoading ? '正在读取源码仓库…'
    : sources.length === 0 ? '当前服务器没有可用源码仓库'
    : '选择源码仓库';
  const branchPlaceholder = !server ? '先选择执行服务器'
    : sourcesLoading ? '正在读取源码仓库…'
    : sources.length === 0 ? '没有可用源码仓库'
    : !sourceId ? '先选择源码仓库'
    : branchLoading ? '读取分支…'
    : branchError ? '分支不可用'
    : branches.length === 0 ? '没有可用分支'
    : '选择分支';
  return <section className="panel setup">
    <div className="heading">
      <h2><Icon name="settings" />运行配置</h2>
      {ready ? <span className="tag ok">就绪</span> : <span className="tag warn">待配置</span>}
    </div>
    <div className="pad stack optrun-config">
      <div className="field">
        <span>执行服务器</span>
        <Picker icon="server" label="执行服务器" showLabel={false} value={server} disabled={disabled}
          options={servers.map(item => ({ value: item.id, label: item.name, hint: item.online ? undefined : '离线', disabled: !item.online }))}
          placeholder="选择执行服务器" onChange={changeServer} />
      </div>
      <div className="pair">
        <div className="field">
          <span>源码仓库</span>
          <Picker icon="folder" label="源码仓库" showLabel={false} value={sourceId}
            disabled={disabled || !server || sourcesLoading || sources.length === 0}
            options={sources.map(item => ({ value: item.source_id, label: item.name }))}
            placeholder={sourcePlaceholder} onChange={pickSource} />
        </div>
        <div className="field">
          <span>分支</span>
          <Picker icon="git" label="分支" showLabel={false} value={branch}
            disabled={disabled || !sourceId || branchLoading || branches.length === 0}
            options={branches.map(name => ({ value: name, label: name, hint: name === currentBranch ? '当前检出' : undefined }))}
            placeholder={branchPlaceholder} onChange={changeBranch} />
          {branchError && <span className="field-note">{branchError}</span>}
        </div>
      </div>
      <div className="model-line">
        <div className="field">
          <span>优化模型</span>
          <Picker icon="box" label="优化模型" showLabel={false} value={model} disabled={disabled || models.length === 0}
            iconSrc={chosen ? brandIcon(brandOf(chosen.baseUrl)) : undefined}
            options={models.map(item => ({
              value: item.id, label: formatModel(item.name), hint: hostOf(item.baseUrl), iconSrc: brandIcon(brandOf(item.baseUrl)),
            }))}
            placeholder={models.length === 0 ? '尚未配置模型' : '选择优化模型'} onChange={changeModel} />
        </div>
        <div className="think">
          <Icon name="spark" size={18} />思考模式
          <button type="button" role="switch" aria-label="思考模式" aria-checked={thinking === 'enabled'}
            className="switch" disabled={disabled} onClick={toggleThinking} />
        </div>
      </div>
      <div>
        <div className="field-title">NUMA 节点 <small>{numaHint}</small></div>
        <div className="nodes" role="group" aria-label="NUMA 节点">
          <button type="button" className={mode === 'AUTO' ? 'chosen' : ''} aria-pressed={mode === 'AUTO'}
            disabled={disabled} onClick={chooseAuto}>
            <Icon name="spark" size={16} />自动分配
          </button>
          {inventory?.nodes.map(item => <button key={item.id} type="button"
            className={mode === 'MANUAL' && node === item.id ? 'chosen' : ''}
            aria-pressed={mode === 'MANUAL' && node === item.id}
            disabled={disabled || item.busy || item.freeMem === 0} onClick={() => chooseNode(item.id)}>
            节点 {item.id}{item.busy ? ' · 忙' : ''}
          </button>)}
        </div>
      </div>
      <div className="command">
        <div><Icon name="terminal" size={19} />命令预览
          <button type="button" className="square" aria-label="复制命令" title="复制命令" onClick={() => void copyCommand()}><Icon name="copy" size={16} /></button>
          {copied && <span className="copied">已复制</span>}
        </div>
        <code><em>uv run</em> phy-agent-optimize{commandNode !== null && <> <i>--numa {commandNode}</i></>} <span>&lt;</span> {path}</code>
      </div>
      {error && <Feedback text={error} bad />}
    </div>
    <footer>
      <span>{hint || `${count} 个函数 · ${mode === 'AUTO' ? '自动分配节点' : 'NUMA ' + (node ?? '—')}`}</span>
      <button type="button" className="primary large" disabled={!ready || !!busy || locked} onClick={onAction}>
        <Icon name="play" className="icon-fill" size={18} />{busy === 'run' ? '正在启动…' : action}
      </button>
    </footer>
  </section>;
}
