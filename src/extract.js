import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { TOOL_NAME, TOOL_VERSION } from './constants.js';
import { createDwgReader } from './dwg-reader.js';
import { discoverRasterImages, detectSuspiciousFormats, findAll, sha256 } from './image-detect.js';
import { OLE_COMPOUND_HEADER, readOleCompound } from './ole.js';
import { resolveImageReference, sanitizeFilePart } from './path-utils.js';

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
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
    schemaVersion: 1,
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

function imageRank(image) {
  const width = Number(image.meta?.width || 0);
  const height = Number(image.meta?.height || 0);
  const area = width * height;
  const extRank = { png: 4, jpg: 3, jpeg: 3, bmp: 2, webp: 2, gif: 1 }[image.ext] || 0;
  return area * 1000000000 + extRank * 1000000 + image.bytes.length;
}

function selectBestImagesForOle(images, limit = 1) {
  const seenContent = new Set();
  return images
    .filter((image) => {
      const key = image.sha256 || sha256(image.bytes);
      if (seenContent.has(key)) return false;
      seenContent.add(key);
      return true;
    })
    .sort((a, b) => imageRank(b) - imageRank(a))
    .slice(0, limit);
}

async function extractFromOlePayload(candidate, ole) {
  const directImages = discoverRasterImages(candidate.data, `${ole.type}:${ole.objectIndex}:${candidate.source}`);
  const images = [...directImages];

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
      images.push(...discoverRasterImages(stream.data, `${ole.type}:${ole.objectIndex}:${stream.path}`));
    }
  }

  return {
    images,
    oleHeaderOffsets: oleOffsets,
    compounds,
    suspiciousFormats: detectSuspiciousFormats(candidate.data),
  };
}

async function handleOleObjects(result, reader, extractedDir, seenHashes) {
  for (const ole of reader.oleObjects || []) {
    const publicOle = {
      type: ole.type,
      objectIndex: ole.objectIndex,
      fixedType: ole.fixedType,
      handle: ole.handle,
      dataSize: ole.dataSize,
      oleClient: ole.oleClient,
      oleObjectType: ole.oleObjectType,
      prefixLengths: ole.prefixLengths,
      candidates: [],
      extractedBefore: result.outputs.length,
    };
    const collectedImages = [];

    for (const candidate of ole.binaryCandidates || []) {
      const report = await extractFromOlePayload(candidate, ole);
      collectedImages.push(...report.images);
      publicOle.candidates.push({
        source: candidate.source,
        heapOffset: candidate.heapOffset,
        dataLength: candidate.dataLength,
        rasterCandidateCount: report.images.length,
        oleHeaderOffsets: report.oleHeaderOffsets,
        compounds: report.compounds,
        suspiciousFormats: report.suspiciousFormats,
      });
    }

    const bestImages = selectBestImagesForOle(collectedImages, 1);
    for (const image of bestImages) {
      await saveRasterImage(result, extractedDir, image, {
        objectType: ole.type,
        objectIndex: ole.objectIndex,
        handle: ole.handle,
      }, seenHashes);
    }

    publicOle.extractedAfter = result.outputs.length;
    publicOle.extractedCount = publicOle.extractedAfter - publicOle.extractedBefore;
    publicOle.rasterCandidateCount = collectedImages.length;
    publicOle.suppressedRasterCandidates = Math.max(0, collectedImages.length - bestImages.length);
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
  const extractedDir = path.join(outputDir, 'extracted');
  await ensureDir(extractedDir);

  const inputBytes = await fsp.readFile(inputPath);
  const result = makeBaseResult(inputPath, inputBytes, outputDir, manifestPath, options.validOnly);
  const readerFactory = options.readerFactory || createDwgReader;
  const seenHashes = new Set();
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
      await handleOleObjects(result, reader, extractedDir, seenHashes);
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
      failures: result.failures,
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
    }), null, 2), 'utf8');
    await fsp.writeFile(path.join(outputDir, 'dwg-objects-report.json'), JSON.stringify(jsonSafe(result), null, 2), 'utf8');
    await fsp.writeFile(path.join(outputDir, 'failures.json'), JSON.stringify(jsonSafe(result.failures), null, 2), 'utf8');
  }

  return result;
}
