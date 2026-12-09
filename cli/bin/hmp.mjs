#!/usr/bin/env node
import { runtimeError } from '../src/runtime.mjs';

const error = runtimeError(process.versions);
if (error) {
  if (process.argv[2] === 'track') process.exit(0);
  console.error(error);
  process.exit(1);
}
await import('../src/main.mjs');
