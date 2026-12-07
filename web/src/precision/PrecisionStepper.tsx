import React from 'react';

const steps = ['选择库包', '选择接口', '检查映射', '精度对比方案', '查看结果'];

export function PrecisionStepper({ current }: { current: 1 | 2 | 3 | 4 | 5 }) {
  return <nav className="precision-stepper" aria-label="精度对比步骤">
    {steps.map((label, index) => {
      const number = index + 1;
      const state = number < current ? 'done' : number === current ? 'current' : '';
      return <div className={`precision-step ${state}`} aria-current={number === current ? 'step' : undefined} key={label}><b>{number}</b><span>{label}</span></div>;
    })}
  </nav>;
}
