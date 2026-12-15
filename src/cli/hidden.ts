export interface HiddenStream {
  isTTY?: boolean;
  setRawMode(mode: boolean): void;
  resume(): void;
  pause(): void;
  setEncoding(encoding: BufferEncoding): void;
  on(event: 'data', handler: (chunk: string) => void): void;
  off(event: 'data', handler: (chunk: string) => void): void;
}

export class HiddenInputAborted extends Error {
  constructor() {
    super('Entrada cancelada.');
    this.name = 'HiddenInputAborted';
  }
}

export function readHidden(stdin: HiddenStream, write: (text: string) => void, prompt: string): Promise<string> {
  if (!stdin.isTTY) {
    return Promise.reject(new Error('El token solo se puede introducir en una terminal interactiva.'));
  }
  write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = '';
    const onData = (chunk: string): void => {
      if (chunk === '\u0003') {
        cleanup();
        write('\n');
        reject(new HiddenInputAborted());
        return;
      }
      if (chunk === '\r' || chunk === '\n' || chunk === '\u0004') {
        cleanup();
        write('\n');
        resolve(value);
        return;
      }
      if (chunk === '\u007f' || chunk === '\b') {
        value = value.slice(0, -1);
        return;
      }
      if (chunk.includes('\u001b') || /[\u0000-\u001f]/.test(chunk)) {
        return;
      }
      value += chunk;
    };
    const cleanup = (): void => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
    };
    stdin.on('data', onData);
  });
}
