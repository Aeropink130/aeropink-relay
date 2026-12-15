import { brandLine } from '../core/brand.js';

export interface Io {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  stdin: NodeJS.ReadStream;
  color: boolean;
}

export function createIo(): Io {
  const color = Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined;
  return { stdout: process.stdout, stderr: process.stderr, stdin: process.stdin, color };
}

export function writeLine(stream: NodeJS.WritableStream, text: string): void {
  stream.write(`${text}\n`);
}

export function header(io: Io): void {
  writeLine(io.stdout, brandLine(io.color));
}
