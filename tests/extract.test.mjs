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

function makeJpeg(width = 24, height = 20) {
  const sof = Buffer.from([
    0xff, 0xc0,
    0x00, 0x11,
    0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03,
    0x01, 0x11, 0x00,
    0x02, 0x11, 0x00,
    0x03, 0x11, 0x00,
  ]);
  const entropy = Buffer.alloc(Math.max(8, width * height), 0x11);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02]),
    sof,
    Buffer.from([0xff, 0xda, 0x00, 0x02]),
    entropy,
    Buffer.from([0xff, 0xd9]),
  ]);
}

function makeBmp(width = 10, height = 8) {
  const rowStride = Math.floor((width * 24 + 31) / 32) * 4;
  const pixelBytes = rowStride * height;
  const fileSize = 54 + pixelBytes;
  const bmp = Buffer.alloc(fileSize);
  bmp.write('BM', 0, 'ascii');
  bmp.writeUInt32LE(fileSize, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.writeUInt32LE(pixelBytes, 34);
  return bmp;
}

function makePlaceableWmf(payload = Buffer.alloc(16, 0)) {
  return Buffer.concat([Buffer.from('d7cdc69a', 'hex'), payload]);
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
  assert.equal(manifestJson.schemaVersion, 2);
  assert.equal(manifestJson.outputs.length, 1);
  assert.equal(manifestJson.outputs[0].ext, 'png');
  assert.equal(manifestJson.oleObjects.length, 1);
  assert.equal(manifestJson.oleObjects[0].imageCandidates.length, 1);
  assert.equal(manifestJson.oleObjects[0].imageCandidates[0].ext, 'png');
  await fsp.access(manifestJson.outputs[0].path);
});

test('extractCadImages refuses to write outputs over the input drawing', async () => {
  const temp = await makeTempDir('cad-extractor-readonly-guard-test');
  const input = path.join(temp, 'sample.dwg');
  const originalBytes = Buffer.concat([Buffer.from('AC1018'), Buffer.from('read-only-source')]);
  await fsp.writeFile(input, originalBytes);

  await assert.rejects(
    extractCadImages({
      inputPath: input,
      outputDir: input,
      validOnly: true,
      readerFactory: async () => {
        throw new Error('reader should not run when output path is unsafe');
      },
    }),
    /Refusing to write CAD extraction output over the input file/,
  );

  const afterBytes = await fsp.readFile(input);
  assert.deepEqual(afterBytes, originalBytes);
});

test('extractCadImages preserves OLE source application and print quality diagnostics', async () => {
  const temp = await makeTempDir('cad-extractor-ole-diagnostics-test');
  const input = path.join(temp, 'sample.dwg');
  const out = path.join(temp, 'out');
  const png = makePng();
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
        objectIndex: 15,
        handle: 'OLEQUALITY',
        dataSize: png.length,
        oleClient: 'Picture (Metafile)',
        oleObjectType: 'static',
        olePrintQuality: 'high_quality_photo',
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
  assert.equal(result.oleObjects[0].oleClient, 'Picture (Metafile)');
  assert.equal(result.oleObjects[0].olePrintQuality, 'high_quality_photo');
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

test('extractCadImages chooses largest raster candidate when no Picture hint is available', async () => {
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
  assert.deepEqual(
    result.oleObjects[0].imageCandidates.map((item) => item.meta.width).sort((a, b) => a - b),
    [8],
  );
  assert.equal(result.oleObjects[0].suppressedRasterCandidates, 1);
  assert.equal(result.oleObjects[0].validRasterCandidateCount, 2);
});

test('extractCadImages writes one representative image for each Picture OLE object', async () => {
  const temp = await makeTempDir('cad-extractor-picture-representative-test');
  const input = path.join(temp, 'sample.dwg');
  const out = path.join(temp, 'out');
  const jpeg = makeJpeg(160, 160);
  const bmp = makeBmp(40, 32);
  const renderedPng = makePng(240, 180);
  await fsp.writeFile(input, Buffer.concat([Buffer.from('AC1018'), Buffer.alloc(8)]));

  const result = await extractCadImages({
    inputPath: input,
    outputDir: out,
    validOnly: true,
    imageValidator: () => ({ ok: true }),
    metafileRenderer: async () => ({
      ext: 'png',
      kind: 'metafile_rendered_png',
      bytes: renderedPng,
      meta: { width: 240, height: 180 },
    }),
    readerFactory: async () => ({
      parser: 'fake-reader',
      parseErrorCode: 0,
      numObjects: 2,
      counts: { OLE2FRAME: 2 },
      fixedTypesTop: [],
      oleObjects: [{
        type: 'OLE2FRAME',
        objectIndex: 21,
        handle: 'PIC1',
        dataSize: jpeg.length + bmp.length,
        oleClient: 'Picture (Metafile)',
        binaryCandidates: [{
          source: 'multi',
          heapOffset: 0,
          dataLength: jpeg.length + bmp.length,
          data: Buffer.concat([makePlaceableWmf(), jpeg, bmp]),
        }],
      }, {
        type: 'OLE2FRAME',
        objectIndex: 22,
        handle: 'PIC2',
        dataSize: bmp.length,
        oleClient: 'Picture (Device Independent Bitmap)',
        binaryCandidates: [{
          source: 'dib',
          heapOffset: 0,
          dataLength: bmp.length,
          data: bmp,
        }],
      }],
      imageDefs: [],
      dispose() {},
    }),
  });

  assert.equal(result.outputs.length, 2);
  assert.equal(result.oleObjects[0].imageCandidates.length, 1);
  assert.equal(result.oleObjects[0].imageCandidates[0].kind, 'metafile_rendered_png');
  assert.equal(result.oleObjects[0].suppressedRasterCandidates, 2);
  assert.equal(result.oleObjects[1].imageCandidates.length, 1);
  assert.equal(result.oleObjects[1].imageCandidates[0].kind, 'bmp_file');
});

test('extractCadImages keeps BMP candidate when a JPEG candidate is rejected', async () => {
  const temp = await makeTempDir('cad-extractor-jpeg-fallback-test');
  const input = path.join(temp, 'sample.dwg');
  const out = path.join(temp, 'out');
  const jpeg = makeJpeg(40, 40);
  const bmp = makeBmp(12, 10);
  await fsp.writeFile(input, Buffer.concat([Buffer.from('AC1018'), Buffer.alloc(8)]));

  const result = await extractCadImages({
    inputPath: input,
    outputDir: out,
    validOnly: true,
    imageValidator: (image) => (image.kind === 'jpeg_embedded'
      ? { ok: false, reason: 'jpeg_decoder_warning', detail: 'Corrupt JPEG data' }
      : { ok: true }),
    readerFactory: async () => ({
      parser: 'fake-reader',
      parseErrorCode: 0,
      numObjects: 1,
      counts: { OLE2FRAME: 1 },
      fixedTypesTop: [],
      oleObjects: [{
        type: 'OLE2FRAME',
        objectIndex: 11,
        handle: 'JPEGBAD',
        dataSize: jpeg.length + bmp.length,
        binaryCandidates: [{
          source: 'multi',
          heapOffset: 0,
          dataLength: jpeg.length + bmp.length,
          data: Buffer.concat([jpeg, bmp]),
        }],
      }],
      imageDefs: [],
      dispose() {},
    }),
  });

  assert.equal(result.outputs.length, 1);
  assert.equal(result.outputs[0].kind, 'bmp_file');
  assert.equal(result.outputs[0].ext, 'bmp');
  assert.equal(result.outputs[0].meta.width, 12);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].stage, 'ole-image-validation');
  assert.equal(result.oleObjects[0].imageCandidates.length, 1);
  assert.equal(result.oleObjects[0].imageCandidates[0].kind, 'bmp_file');
});

test('extractCadImages exports rendered metafile candidate when embedded JPEG cache is rejected', async () => {
  const temp = await makeTempDir('cad-extractor-metafile-fallback-test');
  const input = path.join(temp, 'sample.dwg');
  const out = path.join(temp, 'out');
  const jpeg = makeJpeg(40, 40);
  const bmp = makeBmp(12, 10);
  const renderedPng = makePng(80, 72);
  await fsp.writeFile(input, Buffer.concat([Buffer.from('AC1018'), Buffer.alloc(8)]));

  const result = await extractCadImages({
    inputPath: input,
    outputDir: out,
    validOnly: true,
    imageValidator: (image) => (image.kind === 'jpeg_embedded'
      ? { ok: false, reason: 'jpeg_decoder_warning', detail: 'Corrupt JPEG data' }
      : { ok: true }),
    metafileRenderer: async () => ({
      ext: 'png',
      kind: 'metafile_rendered_png',
      bytes: renderedPng,
      meta: { width: 80, height: 72 },
    }),
    readerFactory: async () => ({
      parser: 'fake-reader',
      parseErrorCode: 0,
      numObjects: 1,
      counts: { OLE2FRAME: 1 },
      fixedTypesTop: [],
      oleObjects: [{
        type: 'OLE2FRAME',
        objectIndex: 12,
        handle: 'WMF',
        dataSize: jpeg.length + bmp.length,
        binaryCandidates: [{
          source: 'multi',
          heapOffset: 0,
          dataLength: jpeg.length + bmp.length,
          data: Buffer.concat([makePlaceableWmf(), jpeg, bmp]),
        }],
      }],
      imageDefs: [],
      dispose() {},
    }),
  });

  assert.equal(result.outputs.length, 1);
  assert.deepEqual(
    result.oleObjects[0].imageCandidates.map((item) => item.kind).sort(),
    ['metafile_rendered_png'],
  );
  assert.equal(result.oleObjects[0].suppressedRasterCandidates, 2);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].stage, 'ole-image-validation');
});

test('extractCadImages records Picture Metafile source application as presentation hint', async () => {
  const temp = await makeTempDir('cad-extractor-metafile-source-hint-test');
  const input = path.join(temp, 'sample.dwg');
  const out = path.join(temp, 'out');
  const jpeg = makeJpeg(160, 160);
  const renderedPng = makePng(80, 72);
  await fsp.writeFile(input, Buffer.concat([Buffer.from('AC1018'), Buffer.alloc(8)]));

  const result = await extractCadImages({
    inputPath: input,
    outputDir: out,
    validOnly: true,
    imageValidator: () => ({ ok: true }),
    metafileRenderer: async () => ({
      ext: 'png',
      kind: 'metafile_rendered_png',
      bytes: renderedPng,
      meta: { width: 80, height: 72 },
    }),
    readerFactory: async () => ({
      parser: 'fake-reader',
      parseErrorCode: 0,
      numObjects: 1,
      counts: { OLE2FRAME: 1 },
      fixedTypesTop: [],
      oleObjects: [{
        type: 'OLE2FRAME',
        objectIndex: 14,
        handle: 'WMFHINT',
        dataSize: jpeg.length,
        oleClient: 'Picture (Metafile)',
        olePrintQuality: '高质量图形（例如照片）',
        binaryCandidates: [{
          source: 'multi',
          heapOffset: 0,
          dataLength: jpeg.length,
          data: Buffer.concat([makePlaceableWmf(), jpeg]),
        }],
      }],
      imageDefs: [],
      dispose() {},
    }),
  });

  assert.equal(result.outputs.length, 1);
  assert.deepEqual(
    result.oleObjects[0].imageCandidates.map((item) => item.kind).sort(),
    ['metafile_rendered_png'],
  );
  assert.equal(result.oleObjects[0].presentationHint, 'metafile');
});

test('extractCadImages selects rendered metafile representative instead of writing all candidates', async () => {
  const temp = await makeTempDir('cad-extractor-all-candidates-test');
  const input = path.join(temp, 'sample.dwg');
  const out = path.join(temp, 'out');
  const jpeg = makeJpeg(160, 160);
  const renderedPng = makePng(80, 72);
  await fsp.writeFile(input, Buffer.concat([Buffer.from('AC1018'), Buffer.alloc(8)]));

  const result = await extractCadImages({
    inputPath: input,
    outputDir: out,
    validOnly: true,
    imageValidator: () => ({ ok: true }),
    metafileRenderer: async () => ({
      ext: 'png',
      kind: 'metafile_rendered_png',
      bytes: renderedPng,
      meta: { width: 80, height: 72 },
    }),
    readerFactory: async () => ({
      parser: 'fake-reader',
      parseErrorCode: 0,
      numObjects: 1,
      counts: { OLE2FRAME: 1 },
      fixedTypesTop: [],
      oleObjects: [{
        type: 'OLE2FRAME',
        objectIndex: 19,
        handle: 'ALLCANDIDATES',
        dataSize: jpeg.length,
        oleClient: 'Picture (Metafile)',
        binaryCandidates: [{
          source: 'multi',
          heapOffset: 0,
          dataLength: jpeg.length,
          data: Buffer.concat([makePlaceableWmf(), jpeg]),
        }],
      }],
      imageDefs: [],
      dispose() {},
    }),
  });

  assert.equal(result.oleObjects[0].presentationHint, 'metafile');
  assert.deepEqual(
    result.oleObjects[0].imageCandidates.map((item) => item.kind).sort(),
    ['metafile_rendered_png'],
  );
  assert.equal(result.outputs.length, 1);
  assert.equal(result.oleObjects[0].validRasterCandidateCount, 2);
});

test('extractCadImages can infer Picture Metafile hint from OLE payload strings', async () => {
  const temp = await makeTempDir('cad-extractor-metafile-payload-hint-test');
  const input = path.join(temp, 'sample.dwg');
  const out = path.join(temp, 'out');
  const jpeg = makeJpeg(160, 160);
  const renderedPng = makePng(82, 74);
  await fsp.writeFile(input, Buffer.concat([Buffer.from('AC1018'), Buffer.alloc(8)]));

  const result = await extractCadImages({
    inputPath: input,
    outputDir: out,
    validOnly: true,
    imageValidator: () => ({ ok: true }),
    metafileRenderer: async () => ({
      ext: 'png',
      kind: 'metafile_rendered_png',
      bytes: renderedPng,
      meta: { width: 82, height: 74 },
    }),
    readerFactory: async () => ({
      parser: 'fake-reader',
      parseErrorCode: 0,
      numObjects: 1,
      counts: { OLE2FRAME: 1 },
      fixedTypesTop: [],
      oleObjects: [{
        type: 'OLE2FRAME',
        objectIndex: 17,
        handle: 'PAYLOADHINT',
        dataSize: jpeg.length,
        oleClient: 'OLE',
        binaryCandidates: [{
          source: 'multi',
          heapOffset: 0,
          dataLength: jpeg.length,
          data: Buffer.concat([Buffer.from('Picture (Metafile)\0'), makePlaceableWmf(), jpeg]),
        }],
      }],
      imageDefs: [],
      dispose() {},
    }),
  });

  assert.equal(result.outputs.length, 1);
  assert.deepEqual(
    result.oleObjects[0].imageCandidates.map((item) => item.kind).sort(),
    ['metafile_rendered_png'],
  );
  assert.equal(result.oleObjects[0].presentationHint, 'metafile');
});

test('extractCadImages records Picture DIB source application as presentation hint', async () => {
  const temp = await makeTempDir('cad-extractor-dib-source-hint-test');
  const input = path.join(temp, 'sample.dwg');
  const out = path.join(temp, 'out');
  const jpeg = makeJpeg(160, 160);
  const bmp = makeBmp(40, 32);
  await fsp.writeFile(input, Buffer.concat([Buffer.from('AC1018'), Buffer.alloc(8)]));

  const result = await extractCadImages({
    inputPath: input,
    outputDir: out,
    validOnly: true,
    imageValidator: () => ({ ok: true }),
    readerFactory: async () => ({
      parser: 'fake-reader',
      parseErrorCode: 0,
      numObjects: 1,
      counts: { OLE2FRAME: 1 },
      fixedTypesTop: [],
      oleObjects: [{
        type: 'OLE2FRAME',
        objectIndex: 16,
        handle: 'DIBHINT',
        dataSize: jpeg.length + bmp.length,
        oleClient: 'Picture (Device Independent Bitmap)',
        binaryCandidates: [{
          source: 'multi',
          heapOffset: 0,
          dataLength: jpeg.length + bmp.length,
          data: Buffer.concat([jpeg, bmp]),
        }],
      }],
      imageDefs: [],
      dispose() {},
    }),
  });

  assert.equal(result.outputs.length, 1);
  assert.deepEqual(
    result.oleObjects[0].imageCandidates.map((item) => item.kind).sort(),
    ['bmp_file'],
  );
  assert.equal(result.oleObjects[0].presentationHint, 'bitmap');
});

test('extractCadImages can infer bitmap hint from OLE StaticDib payload strings', async () => {
  const temp = await makeTempDir('cad-extractor-staticdib-payload-hint-test');
  const input = path.join(temp, 'sample.dwg');
  const out = path.join(temp, 'out');
  const jpeg = makeJpeg(160, 160);
  const bmp = makeBmp(42, 34);
  await fsp.writeFile(input, Buffer.concat([Buffer.from('AC1018'), Buffer.alloc(8)]));

  const result = await extractCadImages({
    inputPath: input,
    outputDir: out,
    validOnly: true,
    imageValidator: () => ({ ok: true }),
    readerFactory: async () => ({
      parser: 'fake-reader',
      parseErrorCode: 0,
      numObjects: 1,
      counts: { OLE2FRAME: 1 },
      fixedTypesTop: [],
      oleObjects: [{
        type: 'OLE2FRAME',
        objectIndex: 18,
        handle: 'STATICDIB',
        dataSize: jpeg.length + bmp.length,
        oleClient: 'OLE',
        binaryCandidates: [{
          source: 'multi',
          heapOffset: 0,
          dataLength: jpeg.length + bmp.length,
          data: Buffer.concat([Buffer.from('StaticDib\0'), jpeg, bmp]),
        }],
      }],
      imageDefs: [],
      dispose() {},
    }),
  });

  assert.equal(result.outputs.length, 1);
  assert.deepEqual(
    result.oleObjects[0].imageCandidates.map((item) => item.kind).sort(),
    ['bmp_file'],
  );
  assert.equal(result.oleObjects[0].presentationHint, 'bitmap');
});

test('extractCadImages renders metafile payload when it is not at stream offset zero', async () => {
  const temp = await makeTempDir('cad-extractor-prefixed-metafile-test');
  const input = path.join(temp, 'sample.dwg');
  const out = path.join(temp, 'out');
  const jpeg = makeJpeg(40, 40);
  const bmp = makeBmp(12, 10);
  const renderedPng = makePng(96, 64);
  await fsp.writeFile(input, Buffer.concat([Buffer.from('AC1018'), Buffer.alloc(8)]));

  const result = await extractCadImages({
    inputPath: input,
    outputDir: out,
    validOnly: true,
    imageValidator: (image) => (image.kind === 'jpeg_embedded'
      ? { ok: false, reason: 'jpeg_decoder_warning', detail: 'Corrupt JPEG data' }
      : { ok: true }),
    metafileRenderer: async (data) => {
      assert.ok(data.subarray(0, 4).equals(Buffer.from('d7cdc69a', 'hex')));
      return {
        ext: 'png',
        kind: 'metafile_rendered_png',
        bytes: renderedPng,
        meta: { width: 96, height: 64 },
      };
    },
    readerFactory: async () => ({
      parser: 'fake-reader',
      parseErrorCode: 0,
      numObjects: 1,
      counts: { OLE2FRAME: 1 },
      fixedTypesTop: [],
      oleObjects: [{
        type: 'OLE2FRAME',
        objectIndex: 13,
        handle: 'WMFPREFIX',
        dataSize: jpeg.length + bmp.length,
        binaryCandidates: [{
          source: 'multi',
          heapOffset: 0,
          dataLength: jpeg.length + bmp.length,
          data: Buffer.concat([Buffer.from('OLEPREFIX'), makePlaceableWmf(), jpeg, bmp]),
        }],
      }],
      imageDefs: [],
      dispose() {},
    }),
  });

  assert.equal(result.outputs.length, 1);
  assert.deepEqual(
    result.oleObjects[0].imageCandidates.map((item) => item.kind).sort(),
    ['metafile_rendered_png'],
  );
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].stage, 'ole-image-validation');
});
