import React from 'react';

export type ArtTone = 'blue' | 'violet' | 'mint' | 'gold' | 'slate';
export type ArtKind = 'box' | 'folder' | 'file' | 'rack';

const TONES: ArtTone[] = ['blue', 'violet', 'mint', 'gold'];

/** 按序号固定取色，保证同一库包换勾选顺序时颜色不变。 */
export function toneAt(index: number): ArtTone {
  return TONES[((index % TONES.length) + TONES.length) % TONES.length];
}

/** 按标识稳定取色：同一个库包在任何列表顺序下都是同一颜色。 */
export function toneOf(id: string): ArtTone {
  let sum = 0;
  for (let index = 0; index < id.length; index += 1) sum = (sum * 31 + id.charCodeAt(index)) % 100003;
  return TONES[sum % TONES.length];
}

const GLYPH: Record<ArtKind, React.ReactNode> = {
  box: <>
    <path d="m9 30 45-23 45 23v48L54 101 9 78Z" fill="var(--dark)" />
    <path d="m9 30 45 23v48L9 78Z" fill="var(--mid)" />
    <path d="M9 30 54 7l45 23-45 23z" fill="var(--light)" />
    <path d="m33 18 45 23v18" fill="none" stroke="white" strokeWidth="8" opacity=".85" />
    <path d="m18 63 19 10" stroke="white" strokeWidth="5" />
  </>,
  folder: <>
    <path d="m10 14 27-6 14 9 45-7 1 63-83 20z" fill="var(--dark)" />
    <path d="M20 24h75v58H20z" fill="var(--light)" />
    <path d="M24 29h70v50H24z" fill="white" />
    <path d="m10 28 90 10-6 57-78-9z" fill="var(--mid)" />
    <path d="m10 28 90 10-3 20-84 2z" fill="white" opacity=".17" />
    <path d="m42 52-11 9 11 10m27-17 11 10-11 9m-9-25-9 29" fill="none" stroke="white" strokeWidth="5" />
  </>,
  file: <>
    <path d="m15 23 48-17 18 9 6 64-60 16z" fill="var(--light)" stroke="var(--mid)" />
    <path d="M29 13 78 8l17 19-4 62-64 5Z" fill="white" stroke="var(--light)" strokeWidth="3" />
    <path d="M35 9h40l17 18v60a5 5 0 0 1-5 5H35a5 5 0 0 1-5-5V14a5 5 0 0 1 5-5" fill="var(--mid)" />
    <path d="m75 9 17 18H75Z" fill="var(--light)" />
    <path d="M42 30h21M42 40h36M42 50h27" stroke="#fff" strokeWidth="4" />
  </>,
  rack: <>
    {[0, 1, 2].map(level => <g key={level} transform={`translate(0 ${33 - level * 17})`}>
      <path d="M9 31 54 10l45 21v12L54 65 9 43Z" fill="var(--dark)" />
      <path d="m9 31 45 22v12L9 43Z" fill="var(--mid)" />
      <path d="m9 31 45-22 45 22-45 22Z" fill="var(--light)" stroke="white" />
      <path d="m16 39 19 9m7 3 5 2" stroke="white" strokeWidth="2.3" />
      <path d="m70 50 21-10" stroke="var(--mid)" strokeWidth="5" strokeDasharray="1 2" />
      <circle cx="62" cy="54" r="2.4" fill="#54f5c2" />
    </g>)}
    <path fill="var(--mid)" d="m36 30 18-9 18 9-18 9z" />
    <path fill="white" d="m46 30 8-4 8 4-8 4z" />
  </>,
};

/** 设计稿同款 3D 插画图标，用于库包、源码仓库和执行机器。 */
export function Art({ kind, tone = 'blue', className = '' }: { kind: ArtKind; tone?: ArtTone; className?: string }) {
  return <svg className={`art ${tone} ${kind} ${className}`.trim()} viewBox="0 0 108 108" fill="none" aria-hidden="true">
    <ellipse cx="54" cy="97" rx="41" ry="6" fill="currentColor" opacity=".09" />
    {GLYPH[kind]}
  </svg>;
}
