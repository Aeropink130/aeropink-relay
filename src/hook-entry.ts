import { readFileSync } from 'node:fs';
import { ingestHookPayload } from './hooks/ingest.js';

const inbox = process.argv[2];

try {
  if (inbox) {
    ingestHookPayload(readFileSync(0, 'utf8'), inbox);
  }
} catch {
  // The hook must return immediately and must not fail Grok.
}

process.exit(0);
