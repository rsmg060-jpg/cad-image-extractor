import crypto from 'node:crypto';

const PNG_HEADER = Buffer.from('89504e470d0a1a0a', 'hex');
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff]);
const GIF87 = Buffer.from('GIF87a', 'ascii');
const GIF89 = Buffer.from('GIF89a', 'ascii');

export function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function findAll(buffer, needle, limit = 1000) {
  const hits = [];
  if (!Buffer.isBuffer(buffer) || !needle?.length) return hits;
  let pos = buffer.indexOf(needle);
  while (pos >= 0 && hits.length < limit) {
    hits.push(pos);
    pos = buffer.indexOf(needle, pos + 1);
  }
  return hits;
}

function plausibleDimensions(width, height) {
  return Number.isInteger(width)
    && Number.isInteger(height)
    && width > 0
    && height > 0
    && width <= 50000
    && height <= 50000;
}

export function carvePng(buffer, offset = 0) {
  if (!buffer.subarray(offset, offset + PNG_HEADER.length).equals(PNG_HEADER)) return null;
  let pos = offset + PNG_HEADER.length;
  let width = null;
  let height = null;
  while (pos + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(pos);
    const type = buffer.subarray(pos + 4, pos + 8).toString('ascii');
    const chunkStart = pos + 8;
    const chunkEnd = chunkStart + length;
    const crcEnd = chunkEnd + 4;
    if (length > 0x7fffffff || crcEnd > buffer.length) return null;
    if (type === 'IHDR') {
      if (length !== 13) return null;
      width = buffer.readUInt32BE(chunkStart);
      height = buffer.readUInt32BE(chunkStart + 4);
      if (!plausibleDimensions(width, height)) return null;
    }
    if (type === 'IEND') {
      if (!plausibleDimensions(width, height)) return null;
      return {
        bytes: buffer.subarray(offset, crcEnd),
        width,
        height,
      };
    }
    pos = crcEnd;
  }
  return null;
}

export function carveJpeg(buffer, offset = 0) {
  if (!buffer.subarray(offset, offset + 3).equals(JPEG_HEADER)) return null;
  let pos = offset + 2;
  let width = null;
  let height = null;
  while (pos + 4 < buffer.length) {
    if (buffer[pos] !== 0xff) {
      pos += 1;
      continue;
    }
    while (buffer[pos] === 0xff) pos += 1;
    const marker = buffer[pos];
    pos += 1;
    if (marker === 0xd9) {
      if (!plausibleDimensions(width, height)) return null;
      return {
        bytes: buffer.subarray(offset, pos),
        width,
        height,
      };
    }
    if (marker === 0xda) {
      const end = buffer.indexOf(Buffer.from([0xff, 0xd9]), pos);
      if (end < 0 || !plausibleDimensions(width, height)) return null;
      return {
        bytes: buffer.subarray(offset, end + 2),
        width,
        height,
      };
    }
    if (pos + 2 > buffer.length) return null;
    const segmentLength = buffer.readUInt16BE(pos);
    if (segmentLength < 2 || pos + segmentLength > buffer.length) return null;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      if (segmentLength < 7) return null;
      height = buffer.readUInt16BE(pos + 3);
      width = buffer.readUInt16BE(pos + 5);
      if (!plausibleDimensions(width, height)) return null;
    }
    pos += segmentLength;
  }
  return null;
}

export function carveBmpFile(buffer, offset = 0) {
  if (offset + 54 > buffer.length) return null;
  if (buffer.subarray(offset, offset + 2).toString('ascii') !== 'BM') return null;
  const declaredSize = buffer.readUInt32LE(offset + 2);
  const pixelOffset = buffer.readUInt32LE(offset + 10);
  const dibHeaderSize = buffer.readUInt32LE(offset + 14);
  const width = buffer.readInt32LE(offset + 18);
  const rawHeight = buffer.readInt32LE(offset + 22);
  const planes = buffer.readUInt16LE(offset + 26);
  const bpp = buffer.readUInt16LE(offset + 28);
  const compression = buffer.readUInt32LE(offset + 30);
  const height = Math.abs(rawHeight);

  if (!plausibleDimensions(width, height)) return null;
  if (planes !== 1) return null;
  if (![1, 4, 8, 16, 24, 32].includes(bpp)) return null;
  if (![12, 40, 52, 56, 108, 124].includes(dibHeaderSize)) return null;
  if (compression > 6) return null;
  if (declaredSize < pixelOffset || declaredSize < 54) return null;
  if (offset + declaredSize > buffer.length) return null;

  return {
    bytes: buffer.subarray(offset, offset + declaredSize),
    width,
    height,
    bpp,
  };
}

export function makeBmpFromDib(buffer, offset = 0) {
  if (offset < 0 || offset + 40 > buffer.length) return null;
  const headerSize = buffer.readUInt32LE(offset);
  if (![40, 52, 56, 108, 124].includes(headerSize)) return null;
  if (offset + headerSize > buffer.length) return null;

  const width = buffer.readInt32LE(offset + 4);
  const rawHeight = buffer.readInt32LE(offset + 8);
  const height = Math.abs(rawHeight);
  const planes = buffer.readUInt16LE(offset + 12);
  const bpp = buffer.readUInt16LE(offset + 14);
  const compression = buffer.readUInt32LE(offset + 16);
  const sizeImage = buffer.readUInt32LE(offset + 20);
  const colorsUsed = buffer.readUInt32LE(offset + 32);

  if (!plausibleDimensions(width, height)) return null;
  if (planes !== 1) return null;
  if (![1, 4, 8, 16, 24, 32].includes(bpp)) return null;
  if (compression > 6) return null;

  const paletteEntries = bpp <= 8 ? (colorsUsed || (1 << bpp)) : 0;
  const paletteBytes = paletteEntries * 4;
  const rowStride = Math.floor((width * bpp + 31) / 32) * 4;
  const pixelBytes = sizeImage || rowStride * height;
  const dibSize = headerSize + paletteBytes + pixelBytes;
  if (dibSize <= 0 || offset + dibSize > buffer.length) return null;

  const fileHeader = Buffer.alloc(14);
  const fileSize = 14 + dibSize;
  const pixelOffset = 14 + headerSize + paletteBytes;
  fileHeader.write('BM', 0, 'ascii');
  fileHeader.writeUInt32LE(fileSize, 2);
  fileHeader.writeUInt32LE(pixelOffset, 10);
  return {
    bytes: Buffer.concat([fileHeader, buffer.subarray(offset, offset + dibSize)]),
    width,
    height,
    bpp,
    dibOffset: offset,
    dibBytes: dibSize,
  };
}

export function carveGif(buffer, offset = 0) {
  const header = buffer.subarray(offset, offset + 6);
  if (!header.equals(GIF87) && !header.equals(GIF89)) return null;
  if (offset + 10 > buffer.length) return null;
  const width = buffer.readUInt16LE(offset + 6);
  const height = buffer.readUInt16LE(offset + 8);
  if (!plausibleDimensions(width, height)) return null;
  const end = buffer.indexOf(0x3b, offset + 10);
  if (end < 0) return null;
  return {
    bytes: buffer.subarray(offset, end + 1),
    width,
    height,
  };
}

export function carveWebp(buffer, offset = 0) {
  if (offset + 16 > buffer.length) return null;
  if (buffer.subarray(offset, offset + 4).toString('ascii') !== 'RIFF') return null;
  if (buffer.subarray(offset + 8, offset + 12).toString('ascii') !== 'WEBP') return null;
  const riffSize = buffer.readUInt32LE(offset + 4) + 8;
  if (riffSize < 16 || offset + riffSize > buffer.length) return null;
  return {
    bytes: buffer.subarray(offset, offset + riffSize),
  };
}

function pushCandidate(candidates, seen, ext, kind, carved, origin, meta = {}) {
  if (!carved?.bytes || carved.bytes.length < 16) return;
  const hash = sha256(carved.bytes);
  if (seen.has(hash)) return;
  seen.add(hash);
  candidates.push({
    ext,
    kind,
    bytes: carved.bytes,
    origin,
    sha256: hash,
    meta: {
      ...meta,
      width: carved.width,
      height: carved.height,
      bpp: carved.bpp,
    },
  });
}

export function discoverRasterImages(buffer, origin = 'buffer', options = {}) {
  const maxPerFormat = options.maxPerFormat || 40;
  const candidates = [];
  const seen = new Set();
  const source = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);

  for (const offset of findAll(source, PNG_HEADER, maxPerFormat)) {
    pushCandidate(candidates, seen, 'png', 'png_embedded', carvePng(source, offset), origin, { offset });
  }
  for (const offset of findAll(source, JPEG_HEADER, maxPerFormat)) {
    pushCandidate(candidates, seen, 'jpg', 'jpeg_embedded', carveJpeg(source, offset), origin, { offset });
  }
  for (const offset of findAll(source, Buffer.from('BM', 'ascii'), maxPerFormat)) {
    pushCandidate(candidates, seen, 'bmp', 'bmp_file', carveBmpFile(source, offset), origin, { offset });
  }
  for (const offset of findAll(source, GIF87, maxPerFormat).concat(findAll(source, GIF89, maxPerFormat))) {
    pushCandidate(candidates, seen, 'gif', 'gif_embedded', carveGif(source, offset), origin, { offset });
  }
  for (const offset of findAll(source, Buffer.from('RIFF', 'ascii'), maxPerFormat)) {
    pushCandidate(candidates, seen, 'webp', 'webp_embedded', carveWebp(source, offset), origin, { offset });
  }

  let dibs = 0;
  for (let offset = 0; offset + 40 <= source.length && dibs < maxPerFormat; offset += 2) {
    const dib = makeBmpFromDib(source, offset);
    if (!dib) continue;
    pushCandidate(candidates, seen, 'bmp', 'dib_to_bmp', dib, origin, {
      offset: dib.dibOffset,
      dibBytes: dib.dibBytes,
    });
    dibs += 1;
    offset += Math.max(0, dib.dibBytes - 2);
  }

  return candidates;
}

export function detectSuspiciousFormats(buffer) {
  const source = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const formats = [];
  const checks = [
    ['ole_compound', Buffer.from('d0cf11e0a1b11ae1', 'hex')],
    ['png', PNG_HEADER],
    ['jpeg', JPEG_HEADER],
    ['bmp', Buffer.from('BM', 'ascii')],
    ['wmf_placeable', Buffer.from('d7cdc69a', 'hex')],
    ['emf', Buffer.from(' EMF', 'ascii')],
    ['gif87a', GIF87],
    ['gif89a', GIF89],
    ['webp_riff', Buffer.from('WEBP', 'ascii')],
  ];
  for (const [name, magic] of checks) {
    const hits = findAll(source, magic, 8);
    if (hits.length) {
      formats.push({ name, offsets: hits });
    }
  }
  return formats;
}
