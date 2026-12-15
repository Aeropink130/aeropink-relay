#!/usr/bin/env node
import { createIo } from './cli/output.js';
import { main } from './cli/main.js';

const code = await main(process.argv.slice(2), createIo());
process.exit(code);
