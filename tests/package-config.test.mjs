import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

test('Windows package script and desktop source copy script are declared', async () => {
  const pkg = JSON.parse(await fsp.readFile(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['package:win'], "pwsh -NoLogo -NoProfile -ExecutionPolicy Bypass -File ./scripts/package-windows.ps1");
  assert.equal(pkg.scripts['copy:desktop'], "pwsh -NoLogo -NoProfile -ExecutionPolicy Bypass -File ./scripts/copy-source-to-desktop.ps1");

  const packageScript = await fsp.readFile(path.join(root, 'scripts', 'package-windows.ps1'), 'utf8');
  assert.match(packageScript, /cad-image-extractor\.exe/);
  assert.match(packageScript, /launcher/);
  assert.match(packageScript, /runtime\\node\.exe/);
  assert.match(packageScript, /app\\bin\\cad-image-extractor\.js/);

  const launcher = await fsp.readFile(path.join(root, 'launcher', 'cad-image-extractor-launcher.rs'), 'utf8');
  assert.match(launcher, /runtime/);
  assert.match(launcher, /node\.exe/);
  assert.match(launcher, /cad-image-extractor\.js/);

  const copyScript = await fsp.readFile(path.join(root, 'scripts', 'copy-source-to-desktop.ps1'), 'utf8');
  assert.match(copyScript, /cad-image-extractor-source/);
  assert.match(copyScript, /node_modules/);
  assert.match(copyScript, /dist/);
});
