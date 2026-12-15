import { mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

function files(directory: string): string[] {
  try {
    return readdirSync(directory)
      .filter((name) => name.endsWith('.json'))
      .map((name) => path.join(directory, name))
      .sort();
  } catch {
    return [];
  }
}

export function discardPending(inbox: string, discarded: string): number {
  mkdirSync(discarded, { recursive: true });
  let count = 0;
  for (const file of files(inbox)) {
    if (path.dirname(file) !== inbox) {
      continue;
    }
    renameSync(file, path.join(discarded, `${Date.now()}-${path.basename(file)}`));
    count += 1;
  }
  return count;
}

export function consumeInbox(inbox: string, discarded: string, apply: (raw: string) => void): number {
  mkdirSync(discarded, { recursive: true });
  let count = 0;
  for (const file of files(inbox)) {
    if (path.dirname(file) !== path.resolve(inbox) && path.dirname(file) !== inbox) {
      continue;
    }
    let raw = '';
    try {
      if (statSync(file).size > 65_536) {
        throw new Error('too_large');
      }
      raw = readFileSync(file, 'utf8');
      apply(raw);
    } catch {
      raw = '';
    }
    const target = path.join(discarded, `${Date.now()}-${path.basename(file)}`);
    try {
      renameSync(file, target);
    } catch {
      // The file was already removed.
    }
    if (raw.length > 0) {
      count += 1;
    }
  }
  return count;
}
