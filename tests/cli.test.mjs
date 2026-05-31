import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs } from '../src/cli.js';

test('parseArgs accepts optional ImageMagick path for strict JPEG validation', () => {
  const parsed = parseArgs([
    'node',
    'cad-image-extractor',
    'extract',
    '--input',
    'sample.dwg',
    '--out',
    'out',
    '--magick',
    'C:/tools/magick.exe',
  ]);

  assert.equal(parsed.inputPath, 'sample.dwg');
  assert.equal(parsed.outputDir, 'out');
  assert.equal(parsed.magickPath, 'C:/tools/magick.exe');
});
