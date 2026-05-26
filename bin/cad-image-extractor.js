#!/usr/bin/env node
import { runCli } from '../src/cli.js';

try {
  const exitCode = await runCli(process.argv, {
    stdout: process.stdout,
    stderr: process.stderr,
  });
  process.exitCode = exitCode;
} catch (error) {
  process.stderr.write(`${error?.message || String(error)}\n`);
  if (error?.stack && process.env.CAD_IMAGE_EXTRACTOR_DEBUG === '1') {
    process.stderr.write(`${error.stack}\n`);
  }
  process.exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : 1;
}
