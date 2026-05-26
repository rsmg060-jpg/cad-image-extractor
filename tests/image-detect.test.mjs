import test from 'node:test';
import assert from 'node:assert/strict';
import {
  carveBmpFile,
  carveJpeg,
  carvePng,
  discoverRasterImages,
  makeBmpFromDib,
} from '../src/image-detect.js';

function chunk(type, data = Buffer.alloc(0)) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(0, 8 + data.length);
  return out;
}

function makePng(width = 3, height = 2) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00])),
    chunk('IEND'),
  ]);
}

function makeJpeg(width = 4, height = 3) {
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
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02]),
    sof,
    Buffer.from([0xff, 0xda, 0x00, 0x02, 0x01, 0x02, 0xff, 0xd9]),
  ]);
}

function makeBmp(width = 2, height = 2) {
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

test('carves PNG with exact IEND boundary', () => {
  const png = makePng();
  const wrapped = Buffer.concat([Buffer.from('head'), png, Buffer.from('tail')]);
  const carved = carvePng(wrapped, 4);
  assert.equal(carved.bytes.length, png.length);
  assert.equal(carved.width, 3);
  assert.equal(carved.height, 2);
});

test('carves JPEG only when dimensions and EOI are present', () => {
  const jpeg = makeJpeg();
  const carved = carveJpeg(jpeg, 0);
  assert.equal(carved.bytes.length, jpeg.length);
  assert.equal(carved.width, 4);
  assert.equal(carved.height, 3);
  assert.equal(carveJpeg(Buffer.from([0xff, 0xd8, 0xff, 0x00]), 0), null);
});

test('slices BMP files by declared file size and drops trailing bytes', () => {
  const bmp = makeBmp();
  const withTrailing = Buffer.concat([bmp, Buffer.alloc(32, 0xaa)]);
  const carved = carveBmpFile(withTrailing, 0);
  assert.equal(carved.bytes.length, bmp.length);
  assert.equal(carved.width, 2);
  assert.equal(carved.height, 2);
});

test('converts DIB streams into valid BMP files', () => {
  const bmp = makeBmp(3, 2);
  const dib = bmp.subarray(14);
  const converted = makeBmpFromDib(dib, 0);
  assert.equal(converted.bytes.subarray(0, 2).toString('ascii'), 'BM');
  assert.equal(converted.width, 3);
  assert.equal(converted.height, 2);
});

test('discovers multiple valid raster images and ignores broken headers', () => {
  const png = makePng();
  const jpeg = makeJpeg();
  const broken = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x00]);
  const images = discoverRasterImages(Buffer.concat([broken, Buffer.from('x'), png, jpeg]), 'test');
  assert.equal(images.length, 2);
  assert.deepEqual(images.map((item) => item.ext).sort(), ['jpg', 'png']);
});
