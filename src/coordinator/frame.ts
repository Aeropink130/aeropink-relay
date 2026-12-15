export function encodeMessage(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

export function createFrameParser(onMessage: (value: unknown) => void, onInvalid: () => void): (chunk: string) => void {
  let buffer = '';
  return (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 1_000_000) {
      buffer = '';
      onInvalid();
      return;
    }
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (line.trim().length > 0) {
        try {
          onMessage(JSON.parse(line) as unknown);
        } catch {
          onInvalid();
        }
      }
      newline = buffer.indexOf('\n');
    }
  };
}
