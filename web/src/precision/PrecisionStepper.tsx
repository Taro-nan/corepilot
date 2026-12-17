import React from 'react';
import { Icon } from '../components';
import './precision-v2.css';

const steps = ['选择库包', '选择接口', '检查映射', '精度对比方案', '查看结果'];

export function PrecisionStepper({ current }: { current: 1 | 2 | 3 | 4 | 5 }) {
  return <ol className="steps" aria-label="精度对比步骤">
    {steps.map((label, index) => {
      const number = index + 1;
      const state = number < current ? 'done' : number === current ? 'current' : '';
      return <li key={label} className={'precision-step ' + state} aria-current={number === current ? 'step' : undefined}>
        <b>{number < current ? <Icon name="check" size={16} /> : number}</b><span>{label}</span>
      </li>;
    })}
  </ol>;
}
