import path from 'node:path';
import { extractCadImages } from './extract.js';
import { TOOL_NAME, TOOL_VERSION, VERSION_TEXT } from './constants.js';

export { TOOL_NAME, TOOL_VERSION, VERSION_TEXT };

export class CliError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

function usage() {
  return [
    `${VERSION_TEXT}`,
    '',
    'Usage:',
    '  cad-image-extractor --version',
    '  cad-image-extractor extract --input <dwg|dxf> --out <dir> [--manifest <path>] [--valid-only] [--magick <path>]',
  ].join('\n');
}

export function parseArgs(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    return { command: 'help' };
  }
  if (args.includes('--version') || args.includes('-V')) {
    return { command: 'version' };
  }
  const command = args[0];
  if (command !== 'extract') {
    throw new CliError(`Unknown command: ${command}\n\n${usage()}`);
  }

  const options = {
    command,
    validOnly: false,
  };
  for (let i = 1; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--valid-only') {
      options.validOnly = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new CliError(`Unexpected argument: ${token}`);
    }
    const key = token.slice(2);
    const value = args[i + 1];
    if (!value || value.startsWith('--')) {
      throw new CliError(`Missing value for ${token}`);
    }
    i += 1;
    if (key === 'input') options.inputPath = value;
    else if (key === 'out') options.outputDir = value;
    else if (key === 'manifest') options.manifestPath = value;
    else if (key === 'magick') options.magickPath = value;
    else throw new CliError(`Unknown option: ${token}`);
  }

  if (!options.inputPath) throw new CliError('Missing required option: --input');
  if (!options.outputDir) throw new CliError('Missing required option: --out');
  if (!options.manifestPath) {
    options.manifestPath = path.join(options.outputDir, 'manifest.json');
  }
  return options;
}

export async function runCli(argv, io) {
  const parsed = parseArgs(argv);
  if (parsed.command === 'help') {
    io.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (parsed.command === 'version') {
    io.stdout.write(`${VERSION_TEXT}\n`);
    return 0;
  }

  const result = await extractCadImages({
    inputPath: parsed.inputPath,
    outputDir: parsed.outputDir,
    manifestPath: parsed.manifestPath,
    validOnly: parsed.validOnly,
    magickPath: parsed.magickPath,
  });

  io.stdout.write(`${JSON.stringify({
    tool: TOOL_NAME,
    version: TOOL_VERSION,
    inputPath: result.input.path,
    parseErrorCode: result.parser.parseErrorCode,
    numObjects: result.stats.numObjects,
    counts: result.stats.counts,
    outputs: result.outputs.length,
    failures: result.failures.length,
    manifestPath: result.manifestPath,
  })}\n`);
  return 0;
}
