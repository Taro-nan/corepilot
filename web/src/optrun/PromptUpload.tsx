import React, { useRef, useState } from 'react';
import { Icon } from '../components';

/** 函数清单上传区：拖拽或选择 prompt.txt。 */
export function PromptUpload({ disabled, busy, uploaded, pending, mismatch, fileName, count, hint, choose }: {
  disabled: boolean; busy: boolean; uploaded: boolean; pending?: boolean; mismatch?: boolean;
  fileName: string; count: number; hint?: string; choose: (file: File) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const status = busy ? '正在上传清单…'
    : uploaded ? `已解析 · ${count} 个函数`
    : pending ? '已选择文件，请确认项目位置后上传'
    : mismatch ? '清单与当前服务器或源码仓库不一致，请重新上传'
    : hint || '选择或拖入 UTF-8 清单';
  const icon = busy ? 'reload' : uploaded ? 'check' : pending ? 'file' : mismatch ? 'report' : 'upload';
  return <div>
    <input ref={input} type="file" accept=".txt,text/plain" aria-label="上传 prompt.txt" className="sr-only" tabIndex={-1}
      disabled={disabled}
      onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) choose(file); }} />
    <button type="button" className={'drop' + (dragging ? ' over' : '')} disabled={disabled}
      onClick={() => input.current?.click()}
      onDragOver={event => { event.preventDefault(); if (!disabled) setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={event => { event.preventDefault(); setDragging(false); const file = event.dataTransfer.files[0]; if (!disabled && file) choose(file); }}>
      <span className="art" aria-hidden="true"><Icon name="file" size={38} /></span>
      <span className="grow">
        <b>{fileName}</b>
        <small className={mismatch ? 'bad' : uploaded ? 'good' : ''}><Icon name={icon} size={15} />{status}</small>
      </span>
      <span className="upload"><Icon name="upload" size={16} />{uploaded ? '更换文件' : pending ? '重新选择' : mismatch ? '重新上传' : '选择文件'}</span>
    </button>
  </div>;
}
