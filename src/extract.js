import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { TOOL_NAME, TOOL_VERSION } from './constants.js';
import { createDwgReader } from './dwg-reader.js';
import {
  carvePng,
  discoverRasterImages,
  detectSuspiciousFormats,
  findAll,
  sha256,
} from './image-detect.js';
import { OLE_COMPOUND_HEADER, readOleCompound } from './ole.js';
import { resolveImageReference, sanitizeFilePart } from './path-utils.js';

const JPEG_VALIDATION_TIMEOUT_MS = 3000;
const JPEG_VALIDATION_MAX_OUTPUT = 16 * 1024;
const PLACEABLE_WMF_HEADER = Buffer.from('d7cdc69a', 'hex');
const EMF_SIGNATURE = Buffer.from(' EMF', 'ascii');
const METAFILE_RENDER_TIMEOUT_MS = 15000;
const METAFILE_RENDER_MAX_OUTPUT = 32 * 1024;
const METAFILE_RENDER_MAX_DIMENSION = 2400;
const METAFILE_RENDER_MAX_CANDIDATES = 4;
const OLE_HINT_SCAN_BYTES = 2 * 1024 * 1024;

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

function comparablePath(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function assertSafeWriteTargets(inputPath, outputDir, manifestPath) {
  const input = comparablePath(inputPath);
  if (comparablePath(outputDir) === input || comparablePath(manifestPath) === input) {
    throw new Error('Refusing to write CAD extraction output over the input file');
  }
}

function jsonSafe(value) {
  return JSON.parse(JSON.stringify(value, (_key, item) => {
    if (typeof item === 'bigint') return item.toString();
    if (Buffer.isBuffer(item)) return { type: 'Buffer', length: item.length };
    if (item instanceof Uint8Array) return { type: 'Uint8Array', length: item.length };
    return item;
  }));
}

function makeBaseResult(inputPath, inputBytes, outputDir, manifestPath, validOnly) {
  return {
    schemaVersion: 2,
    tool: {
      name: TOOL_NAME,
      version: TOOL_VERSION,
      license: 'GPL-3.0-only',
    },
    input: {
      path: path.resolve(inputPath),
      fileName: path.basename(inputPath),
      bytes: inputBytes.length,
      dwgHeader: inputBytes.subarray(0, 6).toString('ascii'),
    },
    options: {
      outputDir: path.resolve(outputDir),
      manifestPath: path.resolve(manifestPath),
      validOnly: Boolean(validOnly),
    },
    parser: {
      name: '@mlightcad/libredwg-web',
      version: '0.7.1',
      mode: 'raw wasm',
      parseErrorCode: null,
    },
    stats: {
      numObjects: 0,
      counts: {
        OLE2FRAME: 0,
        OLEFRAME: 0,
        IMAGE_646: 0,
        IMAGEDEF_647: 0,
        IMAGE_647_alt: 0,
        IMAGEDEF_648_alt: 0,
      },
      fixedTypesTop: [],
    },
    oleObjects: [],
    imageDefs: [],
    outputs: [],
    failures: [],
    startedAt: new Date().toISOString(),
    finishedAt: null,
    manifestPath: path.resolve(manifestPath),
  };
}

async function saveRasterImage(result, extractedDir, image, source, seenHashes) {
  const hash = image.sha256 || sha256(image.bytes);
  if (seenHashes.has(hash)) return null;
  seenHashes.add(hash);

  const name = `${sanitizeFilePart(source.objectType || 'cad')}_${sanitizeFilePart(source.handle ?? source.objectIndex ?? 'object')}_${sanitizeFilePart(image.kind)}_${hash.slice(0, 12)}.${image.ext}`;
  const fullPath = path.join(extractedDir, name);
  await fsp.writeFile(fullPath, image.bytes);
  const output = {
    path: fullPath,
    fileName: name,
    bytes: image.bytes.length,
    sha256: hash,
    ext: image.ext,
    kind: image.kind,
    objectType: source.objectType,
    objectIndex: source.objectIndex,
    handle: source.handle,
    origin: image.origin,
    meta: image.meta || {},
  };
  result.outputs.push(output);
  return output;
}

function imageArea(image) {
  const width = Number(image?.meta?.width || 0);
  const height = Number(image?.meta?.height || 0);
  return width > 0 && height > 0 ? width * height : 0;
}

function kindPriority(kind, presentationHint) {
  const hint = String(presentationHint || '').toLowerCase();
  const byHint = hint === 'metafile'
    ? [
      'metafile_rendered_png',
      'png_embedded',
      'jpeg_embedded',
      'bmp_file',
      'dib_to_bmp',
      'webp_embedded',
      'gif_embedded',
    ]
    : hint === 'bitmap'
      ? [
        'bmp_file',
        'dib_to_bmp',
        'png_embedded',
        'jpeg_embedded',
        'webp_embedded',
        'gif_embedded',
        'metafile_rendered_png',
      ]
      : [
        'png_embedded',
        'jpeg_embedded',
        'bmp_file',
        'dib_to_bmp',
        'metafile_rendered_png',
        'webp_embedded',
        'gif_embedded',
      ];
  const index = byHint.indexOf(kind);
  return index >= 0 ? byHint.length - index : 0;
}

function chooseRepresentativeImage(images, presentationHint) {
  return [...images].sort((a, b) => {
    const priorityDiff = kindPriority(b.kind, presentationHint) - kindPriority(a.kind, presentationHint);
    if (priorityDiff !== 0) return priorityDiff;
    const areaDiff = imageArea(b) - imageArea(a);
    if (areaDiff !== 0) return areaDiff;
    const bytesDiff = (b.bytes?.length || 0) - (a.bytes?.length || 0);
    if (bytesDiff !== 0) return bytesDiff;
    return String(a.origin || '').localeCompare(String(b.origin || ''));
  })[0] || null;
}

function presentationHintFromText(value, options = {}) {
  const text = String(value || '').toLowerCase();
  if (/(metafile|enhanced\s+metafile)/i.test(text)) return 'metafile';
  if (options.allowShortAliases && /\b(wmf|emf)\b/i.test(text)) return 'metafile';
  if (/(device\s+independent\s+bitmap|staticdib|bitmap|位图)/i.test(text)) return 'bitmap';
  if (options.allowShortAliases && /\bdib\b/i.test(text)) return 'bitmap';
  return null;
}

function presentationHintFromOle(ole = {}) {
  return presentationHintFromText(ole.oleClient, { allowShortAliases: true });
}

function presentationHintFromBytes(data) {
  if (!data?.length) return null;
  const sample = Buffer.from(data).subarray(0, OLE_HINT_SCAN_BYTES);
  return presentationHintFromText(sample.toString('latin1'))
    || presentationHintFromText(sample.toString('utf16le'));
}

function truncateText(value, limit = 512) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function validateJpegWithMagick(image, magickPath) {
  if (!magickPath || !image?.bytes || !['jpg', 'jpeg'].includes(String(image.ext).toLowerCase())) {
    return { ok: true };
  }

  const result = spawnSync(magickPath, [
    'identify',
    '-regard-warnings',
    '-format',
    '%w|%h\n',
    'jpg:-',
  ], {
    input: image.bytes,
    encoding: 'utf8',
    timeout: JPEG_VALIDATION_TIMEOUT_MS,
    maxBuffer: JPEG_VALIDATION_MAX_OUTPUT,
    windowsHide: true,
  });

  if (result.error) {
    return { ok: true, skipped: true, reason: `jpeg_validation_unavailable: ${result.error.message}` };
  }
  if (result.status === 0) {
    return { ok: true };
  }

  const detail = truncateText(result.stderr || result.stdout || `exit status ${result.status}`);
  if (/Corrupt JPEG data|Unsupported marker|premature end|Bogus|Invalid JPEG|JPEGError|Not a JPEG/i.test(detail)) {
    return { ok: false, reason: 'jpeg_decoder_warning', detail };
  }
  return { ok: true, skipped: true, reason: `jpeg_validation_unknown_status: ${detail}` };
}

function carveEmfPayload(data, offset = 0) {
  if (!Buffer.isBuffer(data) || offset < 0 || offset + 88 > data.length) return null;
  const recordType = data.readUInt32LE(offset);
  const headerBytes = data.readUInt32LE(offset + 4);
  if (recordType !== 1 || headerBytes < 88 || headerBytes > 4096) return null;
  if (!data.subarray(offset + 40, offset + 44).equals(EMF_SIGNATURE)) return null;
  const declaredBytes = data.readUInt32LE(offset + 48);
  if (declaredBytes < headerBytes || offset + declaredBytes > data.length) return null;
  return data.subarray(offset, offset + declaredBytes);
}

function findMetafilePayloads(data) {
  if (!Buffer.isBuffer(data)) return [];
  const payloads = [];
  const seen = new Set();

  for (const offset of findAll(data, PLACEABLE_WMF_HEADER, METAFILE_RENDER_MAX_CANDIDATES)) {
    const key = `wmf:${offset}`;
    if (seen.has(key)) continue;
    seen.add(key);
    payloads.push({
      type: 'wmf',
      offset,
      data: data.subarray(offset),
    });
  }

  for (const signatureOffset of findAll(data, EMF_SIGNATURE, METAFILE_RENDER_MAX_CANDIDATES)) {
    const offset = signatureOffset - 40;
    const payload = carveEmfPayload(data, offset);
    if (!payload) continue;
    const key = `emf:${offset}`;
    if (seen.has(key)) continue;
    seen.add(key);
    payloads.push({
      type: 'emf',
      offset,
      data: payload,
    });
  }

  return payloads.slice(0, METAFILE_RENDER_MAX_CANDIDATES);
}

function makeMetafileImage(rendered, origin, context = {}) {
  if (!rendered?.bytes) return null;
  const bytes = Buffer.isBuffer(rendered.bytes) ? rendered.bytes : Buffer.from(rendered.bytes);
  const ext = String(rendered.ext || 'png').toLowerCase();
  const carved = ext === 'png' ? carvePng(bytes, 0) : null;
  const imageBytes = carved?.bytes || bytes;
  const width = Number(rendered.meta?.width || carved?.width || 0);
  const height = Number(rendered.meta?.height || carved?.height || 0);
  if (!width || !height) return null;
  return {
    ext,
    kind: rendered.kind || 'metafile_rendered_png',
    bytes: imageBytes,
    origin,
    sha256: sha256(imageBytes),
    meta: {
      ...(rendered.meta || {}),
      width,
      height,
      renderedFromMetafile: true,
      sourceBytes: context.sourceBytes,
      sourcePath: context.sourcePath,
    },
  };
}

async function renderMetafileWithMagick(data, magickPath, context = {}) {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cad-metafile-render-'));
  const inputExt = context.type === 'emf' ? 'emf' : 'wmf';
  const inputPath = path.join(tempDir, `input.${inputExt}`);
  const outputPath = path.join(tempDir, 'output.png');
  try {
    await fsp.writeFile(inputPath, data);
    const result = spawnSync(magickPath, [
      inputPath,
      '-resize',
      `${METAFILE_RENDER_MAX_DIMENSION}x${METAFILE_RENDER_MAX_DIMENSION}>`,
      `png32:${outputPath}`,
    ], {
      encoding: 'utf8',
      timeout: METAFILE_RENDER_TIMEOUT_MS,
      maxBuffer: METAFILE_RENDER_MAX_OUTPUT,
      windowsHide: true,
    });

    if (result.error) {
      throw new Error(`metafile_render_unavailable: ${result.error.message}`);
    }
    if (result.status !== 0) {
      const detail = truncateText(result.stderr || result.stdout || `exit status ${result.status}`);
      throw new Error(`metafile_render_failed: ${detail}`);
    }

    const bytes = await fsp.readFile(outputPath);
    const carved = carvePng(bytes, 0);
    if (!carved) {
      throw new Error('metafile_render_failed: renderer did not produce a valid PNG');
    }
    return {
      ext: 'png',
      kind: 'metafile_rendered_png',
      bytes: carved.bytes,
      meta: {
        width: carved.width,
        height: carved.height,
        renderer: 'imagemagick',
        sourceMetafileType: inputExt,
        maxDimension: METAFILE_RENDER_MAX_DIMENSION,
      },
    };
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function makeMetafileRenderer(options = {}) {
  if (typeof options.metafileRenderer === 'function') {
    return options.metafileRenderer;
  }
  const magickPath = options.magickPath || process.env.CAD_IMAGE_EXTRACTOR_MAGICK || process.env.MAGICK_EXE;
  if (!magickPath) return null;
  return (data, context) => renderMetafileWithMagick(data, magickPath, context);
}

function makeImageValidator(options = {}) {
  if (typeof options.imageValidator === 'function') {
    return options.imageValidator;
  }
  const magickPath = options.magickPath || process.env.CAD_IMAGE_EXTRACTOR_MAGICK || process.env.MAGICK_EXE;
  if (!magickPath) {
    return () => ({ ok: true });
  }
  return (image) => validateJpegWithMagick(image, magickPath);
}

async function renderMetafilePayloads(data, origin, renderer) {
  if (!renderer) {
    return { images: [], failures: [] };
  }

  const images = [];
  const failures = [];
  const payloads = findMetafilePayloads(data);
  for (const payload of payloads) {
    const payloadOrigin = `${origin}:${payload.type}@${payload.offset}`;
    try {
      const rendered = await renderer(payload.data, {
        origin: payloadOrigin,
        type: payload.type,
        offset: payload.offset,
      });
      const image = makeMetafileImage(rendered, payloadOrigin, {
        sourceBytes: payload.data.length,
        sourcePath: payloadOrigin,
      });
      if (!image) {
        failures.push({
          origin: payloadOrigin,
          reason: 'Metafile renderer did not return a usable image',
        });
        continue;
      }
      image.meta = {
        ...(image.meta || {}),
        sourceMetafileType: image.meta?.sourceMetafileType || payload.type,
        sourceMetafileOffset: payload.offset,
      };
      images.push(image);
    } catch (error) {
      failures.push({
        origin: payloadOrigin,
        reason: error?.message || String(error),
      });
    }
  }
  return { images, failures };
}

async function extractFromOlePayload(candidate, ole, options = {}) {
  const directImages = discoverRasterImages(candidate.data, `${ole.type}:${ole.objectIndex}:${candidate.source}`);
  const images = [...directImages];
  const metafileRenderFailures = [];
  let presentationHint = presentationHintFromBytes(candidate.data);
  const directMetafile = await renderMetafilePayloads(
    candidate.data,
    `${ole.type}:${ole.objectIndex}:${candidate.source}:metafile`,
    options.metafileRenderer,
  );
  if (directMetafile.images.length > 0) {
    presentationHint = presentationHint || 'metafile';
  }
  images.push(...directMetafile.images);
  metafileRenderFailures.push(...directMetafile.failures);

  const oleOffsets = findAll(candidate.data, OLE_COMPOUND_HEADER, 12);
  const compounds = [];
  for (let i = 0; i < oleOffsets.length; i += 1) {
    const offset = oleOffsets[i];
    const tag = `ole_${ole.objectIndex}_${candidate.source.replace(/[^a-z0-9_-]+/gi, '_')}_${offset}_${i}`;
    const compound = candidate.data.subarray(offset);
    const read = await readOleCompound(compound, null, tag);
    const compoundReport = {
      offset,
      ok: read.ok,
      error: read.error,
      streams: read.streams.map((stream) => ({
        path: stream.path,
        declaredSize: stream.declaredSize,
        dataLength: stream.dataLength,
        complete: stream.complete,
      })),
    };
    compounds.push(compoundReport);
    if (!read.ok) continue;
    for (const stream of read.streams) {
      if (!stream.complete) continue;
      presentationHint = presentationHint || presentationHintFromBytes(stream.data);
      images.push(...discoverRasterImages(stream.data, `${ole.type}:${ole.objectIndex}:${stream.path}`));
      const rendered = await renderMetafilePayloads(
        stream.data,
        `${ole.type}:${ole.objectIndex}:${stream.path}:metafile`,
        options.metafileRenderer,
      );
      if (rendered.images.length > 0) {
        presentationHint = presentationHint || 'metafile';
      }
      images.push(...rendered.images);
      metafileRenderFailures.push(...rendered.failures);
    }
  }

  return {
    images,
    oleHeaderOffsets: oleOffsets,
    compounds,
    metafileRenderFailures,
    presentationHint,
    suspiciousFormats: detectSuspiciousFormats(candidate.data),
  };
}

async function handleOleObjects(result, reader, extractedDir, seenHashes, options = {}) {
  for (const ole of reader.oleObjects || []) {
    const publicOle = {
      type: ole.type,
      objectIndex: ole.objectIndex,
      fixedType: ole.fixedType,
      handle: ole.handle,
      dataSize: ole.dataSize,
      oleClient: ole.oleClient,
      oleObjectType: ole.oleObjectType,
      olePrintQuality: ole.olePrintQuality,
      presentationHint: presentationHintFromOle(ole),
      prefixLengths: ole.prefixLengths,
      candidates: [],
      imageCandidates: [],
      extractedBefore: result.outputs.length,
    };
    const collectedImages = [];

    for (const candidate of ole.binaryCandidates || []) {
      const report = await extractFromOlePayload(candidate, ole, {
        metafileRenderer: options.metafileRenderer,
      });
      collectedImages.push(...report.images);
      publicOle.candidates.push({
        source: candidate.source,
        heapOffset: candidate.heapOffset,
        dataLength: candidate.dataLength,
        rasterCandidateCount: report.images.length,
        presentationHint: report.presentationHint,
        oleHeaderOffsets: report.oleHeaderOffsets,
        compounds: report.compounds,
        metafileRenderFailures: report.metafileRenderFailures,
        suspiciousFormats: report.suspiciousFormats,
      });
      publicOle.presentationHint = publicOle.presentationHint || report.presentationHint;
      for (const failure of report.metafileRenderFailures) {
        result.failures.push({
          stage: 'ole-metafile-render',
          objectType: ole.type,
          objectIndex: ole.objectIndex,
          handle: ole.handle,
          origin: failure.origin,
          reason: failure.reason,
        });
      }
    }

    const seenCandidateContent = new Set();
    const validImages = [];
    for (const image of collectedImages) {
      const hash = image.sha256 || sha256(image.bytes);
      if (seenCandidateContent.has(hash)) continue;
      seenCandidateContent.add(hash);

      const validation = options.imageValidator ? options.imageValidator(image) : { ok: true };
      if (validation && validation.ok === false) {
        result.failures.push({
          stage: 'ole-image-validation',
          objectType: ole.type,
          objectIndex: ole.objectIndex,
          handle: ole.handle,
          imageKind: image.kind,
          imageExt: image.ext,
          origin: image.origin,
          meta: image.meta || {},
          reason: validation?.reason || 'image candidate failed validation',
          detail: validation?.detail,
        });
        continue;
      }

      validImages.push(image);
    }

    const representative = chooseRepresentativeImage(validImages, publicOle.presentationHint);
    if (representative) {
      const output = await saveRasterImage(result, extractedDir, representative, {
        objectType: ole.type,
        objectIndex: ole.objectIndex,
        handle: ole.handle,
      }, seenHashes);
      if (output) {
        output.presentationHint = publicOle.presentationHint || null;
        publicOle.imageCandidates.push(output);
      }
    }

    publicOle.extractedAfter = result.outputs.length;
    publicOle.extractedCount = publicOle.imageCandidates.length;
    publicOle.rasterCandidateCount = collectedImages.length;
    publicOle.uniqueRasterCandidateCount = seenCandidateContent.size;
    publicOle.validRasterCandidateCount = validImages.length;
    publicOle.suppressedRasterCandidates = Math.max(0, collectedImages.length - publicOle.imageCandidates.length);
    result.oleObjects.push(publicOle);

    if (publicOle.extractedCount === 0) {
      result.failures.push({
        stage: 'ole-extract',
        objectType: ole.type,
        objectIndex: ole.objectIndex,
        handle: ole.handle,
        dataSize: ole.dataSize,
        candidateCount: (ole.binaryCandidates || []).length,
        reason: 'OLE object found, but no directly decodable raster image bytes were extracted',
        requiresRenderCropFallback: true,
      });
    }
  }
}

async function handleImageDefs(result, reader, inputPath, extractedDir, seenHashes) {
  const sourceDir = path.dirname(path.resolve(inputPath));
  for (const imageDef of reader.imageDefs || []) {
    const record = {
      ...imageDef,
      resolvedPath: null,
      copiedPath: null,
      status: 'missing_reference',
    };
    const candidates = resolveImageReference(imageDef.fileName, sourceDir);
    const found = candidates.find((candidate) => {
      try {
        return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    });

    if (!found) {
      result.imageDefs.push(record);
      if (imageDef.fileName) {
        result.failures.push({
          stage: 'imagedef-reference',
          objectType: 'IMAGEDEF',
          objectIndex: imageDef.objectIndex,
          handle: imageDef.handle,
          fileName: imageDef.fileName,
          reason: 'IMAGEDEF references an external image path that does not exist locally',
        });
      }
      continue;
    }

    record.resolvedPath = path.resolve(found);
    const data = await fsp.readFile(found);
    const images = discoverRasterImages(data, `IMAGEDEF:${imageDef.objectIndex}:${found}`, { maxPerFormat: 2 });
    if (images.length === 0) {
      record.status = 'not_raster_or_invalid';
      result.imageDefs.push(record);
      result.failures.push({
        stage: 'imagedef-copy',
        objectType: 'IMAGEDEF',
        objectIndex: imageDef.objectIndex,
        handle: imageDef.handle,
        fileName: imageDef.fileName,
        resolvedPath: record.resolvedPath,
        reason: 'Referenced IMAGEDEF file is not a directly valid raster image',
        suspiciousFormats: detectSuspiciousFormats(data),
      });
      continue;
    }

    const output = await saveRasterImage(result, extractedDir, images[0], {
      objectType: 'IMAGEDEF',
      objectIndex: imageDef.objectIndex,
      handle: imageDef.handle,
    }, seenHashes);
    record.status = output ? 'copied_external_reference' : 'duplicate_external_reference';
    record.copiedPath = output?.path || null;
    result.imageDefs.push(record);
  }
}

export async function extractCadImages(options) {
  const inputPath = path.resolve(options.inputPath);
  const outputDir = path.resolve(options.outputDir);
  const manifestPath = path.resolve(options.manifestPath || path.join(outputDir, 'manifest.json'));
  assertSafeWriteTargets(inputPath, outputDir, manifestPath);
  const extractedDir = path.join(outputDir, 'extracted');
  await ensureDir(extractedDir);

  const inputBytes = await fsp.readFile(inputPath);
  const result = makeBaseResult(inputPath, inputBytes, outputDir, manifestPath, options.validOnly);
  const readerFactory = options.readerFactory || createDwgReader;
  const seenHashes = new Set();
  const magickPath = options.magickPath || process.env.CAD_IMAGE_EXTRACTOR_MAGICK || process.env.MAGICK_EXE;
  const imageValidator = makeImageValidator({ ...options, magickPath });
  const metafileRenderer = makeMetafileRenderer({ ...options, magickPath });
  let reader = null;

  try {
    reader = await readerFactory(inputBytes, inputPath);
    result.parser.description = reader.parser || result.parser.description;
    result.parser.parseErrorCode = reader.parseErrorCode;
    result.stats.numObjects = reader.numObjects || 0;
    result.stats.counts = { ...result.stats.counts, ...(reader.counts || {}) };
    result.stats.fixedTypesTop = reader.fixedTypesTop || [];

    if (reader.parseErrorCode !== null && reader.parseErrorCode !== 0 && !reader.numObjects) {
      result.failures.push({
        stage: 'parse',
        reason: 'DWG parser returned no readable object data',
        parseErrorCode: reader.parseErrorCode,
      });
    } else {
      await handleOleObjects(result, reader, extractedDir, seenHashes, { imageValidator, metafileRenderer });
      await handleImageDefs(result, reader, inputPath, extractedDir, seenHashes);
    }
  } catch (error) {
    result.failures.push({
      stage: 'fatal',
      reason: error?.message || String(error),
      stack: process.env.CAD_IMAGE_EXTRACTOR_DEBUG === '1' ? error?.stack : undefined,
    });
  } finally {
    try {
      reader?.dispose?.();
    } catch {}
    result.finishedAt = new Date().toISOString();
    await ensureDir(path.dirname(manifestPath));
    await fsp.writeFile(manifestPath, JSON.stringify(jsonSafe({
      schemaVersion: result.schemaVersion,
      tool: result.tool,
      input: result.input,
      parser: result.parser,
      stats: result.stats,
      outputs: result.outputs,
      oleObjects: result.oleObjects,
      imageDefs: result.imageDefs,
      failures: result.failures,
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
    }), null, 2), 'utf8');
    await fsp.writeFile(path.join(outputDir, 'dwg-objects-report.json'), JSON.stringify(jsonSafe(result), null, 2), 'utf8');
    await fsp.writeFile(path.join(outputDir, 'failures.json'), JSON.stringify(jsonSafe(result.failures), null, 2), 'utf8');
  }

  return result;
}
