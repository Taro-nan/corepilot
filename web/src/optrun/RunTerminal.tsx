import React, { useEffect, useRef } from 'react';
import { Icon } from '../components';

interface TerminalSpan { text: string; style: React.CSSProperties }
interface TerminalLine { spans: TerminalSpan[]; size: number }
export interface TerminalFrame { lines: TerminalLine[]; current: TerminalLine }

const defaultStyle: React.CSSProperties = {};
const emptyLine: TerminalLine = { spans: [], size: 0 };
export const emptyTerminal: TerminalFrame = { lines: [], current: emptyLine };

const colors = [
  '#101010', '#cd0000', '#00cd00', '#cdcd00', '#4f81e9', '#cd00cd', '#00cdcd', '#e5e5e5',
  '#7f7f7f', '#ff0000', '#00ff00', '#ffff00', '#5c9cff', '#ff00ff', '#00ffff', '#fff',
];

function indexedColor(index: number): string | undefined {
  if (!Number.isInteger(index) || index < 0 || index > 255) return undefined;
  if (index < 16) return colors[index];
  if (index >= 232) {
    const level = (index - 232) * 10 + 8;
    return `rgb(${level}, ${level}, ${level})`;
  }
  const cube = [0, 95, 135, 175, 215, 255];
  const value = index - 16;
  return `rgb(${cube[Math.floor(value / 36)]}, ${cube[Math.floor(value / 6) % 6]}, ${cube[value % 6]})`;
}

function graphicStyle(previous: React.CSSProperties, codes: number[]): React.CSSProperties {
  let style = { ...previous };
  for (let index = 0; index < codes.length; index++) {
    const code = codes[index];
    if (code === 0) style = {};
    else if (code === 1) style.fontWeight = 700;
    else if (code === 2) style.opacity = .75;
    else if (code === 22) { delete style.fontWeight; delete style.opacity; }
    else if (code === 3 || code === 23) style.fontStyle = code === 3 ? 'italic' : undefined;
    else if (code === 4 || code === 24) style.textDecoration = code === 4 ? 'underline' : undefined;
    else if (code >= 30 && code <= 37) style.color = colors[code - 30];
    else if (code >= 90 && code <= 97) style.color = colors[code - 82];
    else if (code >= 40 && code <= 47) style.backgroundColor = colors[code - 40];
    else if (code >= 100 && code <= 107) style.backgroundColor = colors[code - 92];
    else if (code === 39) delete style.color;
    else if (code === 49) delete style.backgroundColor;
    else if (code === 38 || code === 48) {
      const property = code === 38 ? 'color' : 'backgroundColor';
      const kind = codes[++index];
      if (kind === 5) {
        const color = indexedColor(codes[++index]);
        if (color) style[property] = color;
      } else if (kind === 2) {
        const rgb = codes.slice(index + 1, index + 4);
        index += 3;
        if (rgb.length === 3 && rgb.every(level => level >= 0 && level <= 255)) {
          style[property] = `rgb(${rgb.join(', ')})`;
        }
      }
    }
  }
  return style;
}

const terminalSequence = /^\x1b\[([0-9;:]{0,80})([mK])/;
const partialSequence = /^\x1b(?:\[[0-9;:]{0,80})?$/;

/** The phy_agent terminal display uses SGR, carriage returns and erase-line. */
export class TerminalBuffer {
  private lines: TerminalLine[] = [];
  private retainedSize = 0;
  private row: TerminalSpan[] = [];
  private column = 0;
  private style = defaultStyle;
  private pending = '';

  write(chunk: string): TerminalFrame {
    const input = this.pending + chunk;
    this.pending = '';
    for (let index = 0; index < input.length;) {
      const character = String.fromCodePoint(input.codePointAt(index)!);
      if (character === '\x1b') {
        const tail = input.slice(index, index + 84);
        const sequence = terminalSequence.exec(tail);
        if (sequence) {
          this.control(sequence[1], sequence[2]);
          index += sequence[0].length;
          continue;
        }
        if (partialSequence.test(tail)) {
          this.pending = tail;
          break;
        }
      } else if (character === '\r') this.column = 0;
      else if (character === '\n') this.newline();
      else if (character === '\b') this.column = Math.max(0, this.column - 1);
      else if (character >= ' ' || character === '\t') {
        if (this.column < 24_000) {
          while (this.row.length < this.column) this.row.push({ text: ' ', style: defaultStyle });
          this.row[this.column++] = { text: character, style: this.style };
        }
      }
      index += character.length;
    }
    return { lines: [...this.lines], current: this.currentLine() };
  }

  private control(parameters: string, command: string) {
    if (command === 'm') {
      this.style = graphicStyle(this.style, parameters.split(';').flatMap(field => field
        .replace(/^(38|48):2::/, '$1:2:').split(':').map(Number)));
    } else if (parameters === '2') this.row = [];
    else if (parameters === '1') {
      const end = Math.min(this.column + 1, this.row.length);
      for (let index = 0; index < end; index++) this.row[index] = { text: ' ', style: defaultStyle };
    } else if (parameters === '' || parameters === '0') this.row.length = Math.min(this.row.length, this.column);
  }

  private currentLine(): TerminalLine {
    const spans: TerminalSpan[] = [];
    for (const cell of this.row) {
      const last = spans.at(-1);
      if (last && last.style === cell.style) last.text += cell.text;
      else spans.push({ ...cell });
    }
    return { spans, size: this.row.length };
  }

  private newline() {
    const line = this.currentLine();
    this.lines.push(line);
    this.retainedSize += line.size;
    while (this.lines.length > 1200 || this.retainedSize > 160_000) {
      this.retainedSize -= this.lines.shift()!.size;
    }
    this.column = 0;
    this.row = [];
  }
}

export function RunTerminal({ output, status, id, reconnecting, running, title = '运行输出', empty }: {
  output: TerminalFrame; status: string; id?: string; reconnecting: boolean; running: boolean; title?: string; empty?: string;
}) {
  const terminal = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  useEffect(() => { if (follow.current && terminal.current) terminal.current.scrollTop = terminal.current.scrollHeight; }, [output]);
  return <section className="optrun-terminal">
    <div><h2><Icon name="terminal" />{title}</h2><span>{id && <code title={id}>{id.slice(0, 8)} </code>}
      <i className={running ? 'running' : ''} />{reconnecting ? '日志连接中断，正在重连' : status}</span></div>
    <pre role="log" aria-live="off" aria-label="phy_agent 输出" tabIndex={0} ref={terminal} onScroll={event => {
      const node = event.currentTarget; follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 12;
    }}>{output.lines.length || output.current.size ? <>
      {output.lines.map((line, index) => <React.Fragment key={index}>{line.spans.map((span, part) =>
        <span key={part} style={span.style}>{span.text}</span>)}{'\n'}</React.Fragment>)}
      {output.current.spans.map((span, index) => <span key={index} style={span.style}>{span.text}</span>)}
      {running && <span className="optrun-terminal-cursor" aria-hidden="true" />}
    </> : empty ?? (id ? '等待服务器输出…' : '等待启动 phy_agent…')}</pre>
  </section>;
}
