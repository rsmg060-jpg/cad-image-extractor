import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractCadImages } from '../src/extract.js';

function chunk(type, data = Buffer.alloc(0)) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(0, 8 + data.length);
  return out;
}

function makePng(width = 5, height = 4) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IEND'),
  ]);
}

async function makeTempDir(name) {
  return fsp.mkdtemp(path.join(os.tmpdir(), `${name}-`));
}

test('extractCadImages writes manifest outputs from injected OLE object reader', async () => {
  const temp = await makeTempDir('cad-extractor-test');
  const input = path.join(temp, 'sample.dwg');
  const out = path.join(temp, 'out');
  const manifest = path.join(out, 'manifest.json');
  const png = makePng();
  await fsp.writeFile(input, Buffer.concat([Buffer.from('AC1018'), Buffer.alloc(8)]));

  const result = await extractCadImages({
    inputPath: input,
    outputDir: out,
    manifestPath: manifest,
    validOnly: true,
    readerFactory: async () => ({
      parser: 'fake-reader',
      parseErrorCode: 0,
      numObjects: 1,
      counts: { OLE2FRAME: 1 },
      fixedTypesTop: [{ fixedType: 74, count: 1 }],
      oleObjects: [{
        type: 'OLE2FRAME',
        objectIndex: 7,
        handle: 'ABC',
        dataSize: png.length,
        binaryCandidates: [{
          source: 'test',
          heapOffset: 0,
          dataLength: png.length,
          data: png,
        }],
      }],
      imageDefs: [],
      dispose() {},
    }),
  });

  assert.equal(result.outputs.length, 1);
  assert.equal(result.failures.length, 0);
  const manifestJson = JSON.parse(await fsp.readFile(manifest, 'utf8'));
  assert.equal(manifestJson.outputs.length, 1);
  assert.equal(manifestJson.outputs[0].ext, 'png');
  await fsp.access(manifestJson.outputs[0].path);
});

test('extractCadImages records OLE failure instead of writing invalid image files', async () => {
  const temp = await makeTempDir('cad-extractor-invalid-test');
  const input = path.join(temp, 'sample.dwg');
  const out = path.join(temp, 'out');
  await fsp.writeFile(input, Buffer.concat([Buffer.from('AC1018'), Buffer.alloc(8)]));

  const result = await extractCadImages({
    inputPath: input,
    outputDir: out,
    validOnly: true,
    readerFactory: async () => ({
      parser: 'fake-reader',
      parseErrorCode: 0,
      numObjects: 1,
      counts: { OLE2FRAME: 1 },
      fixedTypesTop: [],
      oleObjects: [{
        type: 'OLE2FRAME',
        objectIndex: 9,
        handle: 'BAD',
        dataSize: 5,
        binaryCandidates: [{
          source: 'broken',
          heapOffset: 0,
          dataLength: 5,
          data: Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x00]),
        }],
      }],
      imageDefs: [],
      dispose() {},
    }),
  });

  assert.equal(result.outputs.length, 0);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].stage, 'ole-extract');
});

test('extractCadImages keeps one best raster image per OLE object', async () => {
  const temp = await makeTempDir('cad-extractor-best-test');
  const input = path.join(temp, 'sample.dwg');
  const out = path.join(temp, 'out');
  const small = makePng(2, 2);
  const large = makePng(8, 8);
  await fsp.writeFile(input, Buffer.concat([Buffer.from('AC1018'), Buffer.alloc(8)]));

  const result = await extractCadImages({
    inputPath: input,
    outputDir: out,
    validOnly: true,
    readerFactory: async () => ({
      parser: 'fake-reader',
      parseErrorCode: 0,
      numObjects: 1,
      counts: { OLE2FRAME: 1 },
      fixedTypesTop: [],
      oleObjects: [{
        type: 'OLE2FRAME',
        objectIndex: 10,
        handle: 'ONE',
        dataSize: small.length + large.length,
        binaryCandidates: [{
          source: 'multi',
          heapOffset: 0,
          dataLength: small.length + large.length,
          data: Buffer.concat([small, large]),
        }],
      }],
      imageDefs: [],
      dispose() {},
    }),
  });

  assert.equal(result.outputs.length, 1);
  assert.equal(result.outputs[0].meta.width, 8);
  assert.equal(result.oleObjects[0].suppressedRasterCandidates, 1);
});
