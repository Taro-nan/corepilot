const LOCATION_LINE = /^([ \t]*项目位置[ \t]*[:：][ \t]*)([^\r\n]*)(\r?)$/m;

/** 读取 prompt.txt 中声明的项目位置；没有该行时返回 null。 */
export function readPromptProjectLocation(text: string): string | null {
  const match = LOCATION_LINE.exec(text);
  const value = match?.[2]?.trim();
  return value || null;
}

/** 将 prompt.txt 的项目位置改为指定路径；没有该行时补在文件开头。 */
export function setPromptProjectLocation(text: string, location: string): string {
  if (LOCATION_LINE.test(text)) {
    return text.replace(LOCATION_LINE, (_line, prefix: string, _old: string, cr: string) => prefix + location + cr);
  }
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  return '项目位置: ' + location + newline + text;
}