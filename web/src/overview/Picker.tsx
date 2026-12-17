import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../components';

export interface PickerOption {
  value: string;
  label: string;
  hint?: string;
  disabled?: boolean;
  /** 厂商标志等图片图标；提供时代替左侧的矢量图标。 */
  iconSrc?: string;
}

/** 高级感下拉：支持键盘、点击外部关闭、选中态高亮、分组禁用。 */
export function Picker({ icon, iconSrc, label, value, options, placeholder, onChange, showLabel = true, disabled = false }: {
  icon: string;
  /** 优先于 icon 的图片图标，用于展示厂商标志。 */
  iconSrc?: string;
  label: string;
  value: string;
  options: PickerOption[];
  placeholder: string;
  onChange: (value: string) => void;
  showLabel?: boolean;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [scrollable, setScrollable] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const current = options.find(option => option.value === value);
  const shown = current?.label ?? placeholder;

  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);

  useLayoutEffect(() => {
    if (!open) return;
    const selected = options.findIndex(option => option.value === value && !option.disabled);
    const first = options.findIndex(option => !option.disabled);
    setActive(selected >= 0 ? selected : Math.max(0, first));
  }, [open, options, value]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !list.current) return;
    const container = list.current;
    const node = container.children[active] as HTMLElement | undefined;
    if (node) {
      // 只滚动菜单自身，不能调用 scrollIntoView，否则会连带把整个页面滚走。
      const box = container.getBoundingClientRect();
      const item = node.getBoundingClientRect();
      if (item.top < box.top) container.scrollTop -= box.top - item.top;
      else if (item.bottom > box.bottom) container.scrollTop += item.bottom - box.bottom;
    }
    setScrollable(container.scrollHeight > container.clientHeight + 1);
  }, [open, active]);

  const choose = (next: string) => {
    const option = options.find(item => item.value === next);
    if (!option || option.disabled) return;
    onChange(next);
    setOpen(false);
  };

  const move = (delta: number) => {
    if (!options.length) return;
    let index = active;
    for (let step = 0; step < options.length; step += 1) {
      index = (index + delta + options.length) % options.length;
      if (!options[index]?.disabled) { setActive(index); return; }
    }
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (disabled) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) { setOpen(true); return; }
      move(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (!open) { setOpen(true); return; }
      const target = options[active];
      if (target) choose(target.value);
      return;
    }
    if (event.key === 'Tab') setOpen(false);
  };

  return <div className={'picker' + (open ? ' is-open' : '') + (disabled ? ' is-disabled' : '')} ref={root}>
    <button type="button" className="picker-trigger" aria-haspopup="listbox" aria-expanded={open} disabled={disabled}
      aria-label={label + '：' + shown} onClick={() => { if (!disabled) setOpen(next => !next); }} onKeyDown={onKeyDown}>
      <span className="picker-icon" aria-hidden="true">
        {iconSrc ? <img src={iconSrc} alt="" /> : <Icon name={icon === 'git' ? 'branch' : icon} size={13} />}
      </span>
      <span className="picker-text">
        {showLabel && <span className="picker-label">{label}</span>}
        <span className={'picker-value' + (current ? '' : ' is-placeholder')}>{shown}</span>
      </span>
      <span className="picker-caret" aria-hidden="true">
        <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m3 4.8 3 3 3-3" /></svg>
      </span>
    </button>
    {open && <div className={'picker-menu' + (scrollable ? ' is-scrollable' : '')} role="listbox" aria-label={label} ref={list}>
      {options.map((option, index) => {
        const selected = option.value === value;
        return <div key={option.value || 'auto'} role="option" aria-selected={selected} aria-disabled={option.disabled || undefined}
          className={'picker-option' + (selected ? ' is-selected' : '') + (index === active ? ' is-active' : '') + (option.disabled ? ' is-disabled' : '')}
          onMouseEnter={() => { if (!option.disabled) setActive(index); }}
          onClick={() => choose(option.value)}>
          {option.iconSrc && <img className="picker-option-icon" src={option.iconSrc} alt="" />}
          <span className="picker-option-label">{option.label}</span>
          {option.hint && <span className="picker-option-hint">{option.hint}</span>}
          {selected && <span className="picker-tick" aria-hidden="true">
            <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m2.5 6.2 2.4 2.4 4.6-4.8" /></svg>
          </span>}
        </div>;
      })}
      {options.length === 0 && <div className="picker-empty">没有可选项</div>}
    </div>}
  </div>;
}
