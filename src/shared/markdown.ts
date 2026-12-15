const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][\s\S]*?(?:\u0007|\u001b\\)|[@-_])/g;

export function canonicalText(text: string): string {
  return text.replace(ANSI, '').replace(CONTROL, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function boundary(text: string, index: number): number {
  const at = Math.max(0, Math.min(index, text.length));
  if (at > 0 && at < text.length) {
    const code = text.charCodeAt(at);
    if (code >= 0xDC00 && code <= 0xDFFF) {
      return at - 1;
    }
  }
  return at;
}

function wrapProse(line: string, width: number): string {
  if (line.length <= width) {
    return line;
  }
  const parts: string[] = [];
  let rest = line;
  while (rest.length > width) {
    const window = rest.slice(0, width);
    const space = window.lastIndexOf(' ');
    const cut = boundary(rest, space > Math.floor(width / 2) ? space : width);
    const safe = cut > 0 ? cut : boundary(rest, width);
    parts.push(rest.slice(0, safe).trimEnd());
    rest = rest.slice(safe).trimStart();
  }
  if (rest.length > 0) {
    parts.push(rest);
  }
  return parts.join('\n');
}

export function renderMarkdown(text: string, width = 100): string {
  const limit = Number.isFinite(width) && width >= 20 ? Math.floor(width) : 100;
  const lines = canonicalText(text).split('\n');
  const output: string[] = [];
  let fence = false;
  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      fence = !fence;
      output.push(line);
      continue;
    }
    if (fence || line.startsWith('    ') || line.startsWith('\t')) {
      output.push(line);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading?.[2]) {
      output.push(wrapProse(heading[2], limit));
      continue;
    }
    const bullet = /^(\s*)[-*]\s+(.*)$/.exec(line);
    if (bullet?.[2] !== undefined) {
      output.push(wrapProse(`${bullet[1] ?? ''}• ${bullet[2]}`, limit));
      continue;
    }
    output.push(wrapProse(line, limit));
  }
  return output.join('\n');
}
