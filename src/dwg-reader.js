import path from 'node:path';
import { createRequire } from 'node:module';
import { createModule } from '@mlightcad/libredwg-web';
import { findAll } from './image-detect.js';

const require = createRequire(import.meta.url);

const FIXED_TYPES = {
  OLEFRAME: 43,
  OLE2FRAME: 74,
  IMAGE_646: 646,
  IMAGEDEF_647: 647,
  IMAGE_647: 647,
  IMAGEDEF_648: 648,
};

function dynField(wasm, tio, field) {
  try {
    return wasm.dwg_dynapi_entity_value(tio, field);
  } catch {
    return undefined;
  }
}

function dynValue(wasm, tio, field) {
  const value = dynField(wasm, tio, field);
  if (!value || value.success === false) return undefined;
  return value.data;
}

function binFieldToBuffer(field) {
  if (!field) return Buffer.alloc(0);
  if (field instanceof Uint8Array) return Buffer.from(field);
  if (Buffer.isBuffer(field)) return field;
  if (field.bin instanceof Uint8Array) return Buffer.from(field.bin);
  if (Buffer.isBuffer(field.bin)) return field.bin;
  if (field.bin && typeof field.bin === 'object') {
    const keys = Object.keys(field.bin).sort((a, b) => Number(a) - Number(b));
    return Buffer.from(keys.map((key) => field.bin[key]));
  }
  if (typeof field.data === 'string') return Buffer.from(field.data, 'binary');
  return Buffer.alloc(0);
}

function getObjectsByType(wasm, data, fixedType, asEntity) {
  const count = wasm.dwg_get_num_objects(data);
  const result = [];
  for (let i = 0; i < count; i += 1) {
    const obj = wasm.dwg_get_object(data, i);
    const type = wasm.dwg_object_get_fixedtype(obj);
    if (type !== fixedType) continue;
    const tio = asEntity ? wasm.dwg_object_to_entity_tio(obj) : wasm.dwg_object_to_object_tio(obj);
    if (tio) result.push({ objectIndex: i, obj, tio, fixedType: type });
  }
  return result;
}

function fixedTypeSummary(wasm, data) {
  const count = wasm.dwg_get_num_objects(data);
  const byType = {};
  for (let i = 0; i < count; i += 1) {
    const obj = wasm.dwg_get_object(data, i);
    const type = String(wasm.dwg_object_get_fixedtype(obj));
    byType[type] = (byType[type] || 0) + 1;
  }
  return {
    byType,
    top: Object.entries(byType)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 30)
      .map(([fixedType, count]) => ({ fixedType: Number(fixedType), count })),
  };
}

function getFirstValue(wasm, tio, fields) {
  for (const field of fields) {
    const value = dynValue(wasm, tio, field);
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

function oleObjectReport(wasm, item, label, heap) {
  const dataSize = Number(getFirstValue(wasm, item.tio, ['data_size', 'dataSize']) || 0);
  const handle = getFirstValue(wasm, item.tio, ['handle', 'entity_handle', 'objid']);
  const oleClient = getFirstValue(wasm, item.tio, [
    'oleclient',
    'ole_client',
    'oleClient',
    'source_application',
    'sourceApplication',
    'ole_source_application',
    'oleSourceApplication',
  ]);
  const oleObjectType = getFirstValue(wasm, item.tio, ['ole_object_type', 'oleObjectType', 'type']);
  const olePrintQuality = getFirstValue(wasm, item.tio, [
    'print_quality',
    'printQuality',
    'ole_print_quality',
    'olePrintQuality',
    'ole_quality',
    'oleQuality',
    'quality',
  ]);
  const dataFields = ['data', 'binaryData', 'binary_data', 'ole_data'];
  const prefixes = dataFields
    .map((field) => ({ field, prefix: binFieldToBuffer(dynField(wasm, item.tio, field)) }))
    .filter((entry) => entry.prefix.length > 0);

  const candidates = [];
  const seenOffsets = new Set();
  for (const { field, prefix } of prefixes) {
    const maxMatches = prefix.length < 4 ? 0 : 30;
    const matches = maxMatches ? findAll(heap, prefix, maxMatches) : [];
    for (const heapOffset of matches) {
      if (seenOffsets.has(heapOffset)) continue;
      seenOffsets.add(heapOffset);
      const available = dataSize > 0 ? Math.min(dataSize, heap.length - heapOffset) : Math.min(heap.length - heapOffset, 16 * 1024 * 1024);
      candidates.push({
        source: `heap:${field}`,
        heapOffset,
        dataLength: available,
        data: heap.subarray(heapOffset, heapOffset + available),
      });
    }
    if (matches.length === 0 && prefix.length >= 64) {
      candidates.push({
        source: `dynapi:${field}`,
        heapOffset: null,
        dataLength: prefix.length,
        data: prefix,
      });
    }
  }

  return {
    type: label,
    objectIndex: item.objectIndex,
    fixedType: item.fixedType,
    handle,
    dataSize,
    oleClient,
    oleObjectType,
    olePrintQuality,
    prefixLengths: prefixes.map((entry) => ({ field: entry.field, length: entry.prefix.length })),
    binaryCandidates: candidates,
  };
}

function imageDefReport(wasm, item) {
  return {
    type: 'IMAGEDEF',
    objectIndex: item.objectIndex,
    fixedType: item.fixedType,
    handle: getFirstValue(wasm, item.tio, ['handle', 'objid']),
    fileName: getFirstValue(wasm, item.tio, ['file_path', 'fileName', 'filename']),
    imageSize: getFirstValue(wasm, item.tio, ['image_size', 'size']),
    isLoaded: getFirstValue(wasm, item.tio, ['is_loaded', 'isLoaded']),
  };
}

export async function createDwgReader(inputBytes, inputPath = 'input.dwg') {
  const packageMain = require.resolve('@mlightcad/libredwg-web');
  const packageRoot = path.dirname(path.dirname(packageMain));
  const wasmPath = path.join(packageRoot, 'wasm', 'libredwg-web.wasm');
  const wasm = await createModule({
    locateFile: (filename) => (filename === 'libredwg-web.wasm' ? wasmPath : filename),
  });
  const virtualName = `input-${Date.now()}-${Math.random().toString(16).slice(2)}${path.extname(inputPath) || '.dwg'}`;
  wasm.FS.writeFile(virtualName, new Uint8Array(inputBytes));
  const opened = wasm.dwg_read_file(virtualName);
  try {
    wasm.FS.unlink(virtualName);
  } catch {}

  const data = opened?.data || 0;
  const parseErrorCode = opened?.error ?? null;
  if (!data) {
    return {
      parser: '@mlightcad/libredwg-web 0.7.1 raw wasm',
      parseErrorCode,
      numObjects: 0,
      fixedTypesTop: [],
      fixedTypesByType: {},
      oleObjects: [],
      imageDefs: [],
      dispose() {},
    };
  }

  const fixed = fixedTypeSummary(wasm, data);
  const heap = Buffer.from(wasm.HEAPU8);
  const ole2 = getObjectsByType(wasm, data, FIXED_TYPES.OLE2FRAME, true).map((item) => oleObjectReport(wasm, item, 'OLE2FRAME', heap));
  const ole = getObjectsByType(wasm, data, FIXED_TYPES.OLEFRAME, true).map((item) => oleObjectReport(wasm, item, 'OLEFRAME', heap));
  const imageDefA = getObjectsByType(wasm, data, FIXED_TYPES.IMAGEDEF_647, false).map((item) => imageDefReport(wasm, item));
  const imageDefB = getObjectsByType(wasm, data, FIXED_TYPES.IMAGEDEF_648, false).map((item) => imageDefReport(wasm, item));
  const imageDefs = [...imageDefA, ...imageDefB.filter((b) => !imageDefA.some((a) => a.objectIndex === b.objectIndex))];

  return {
    parser: '@mlightcad/libredwg-web 0.7.1 raw wasm',
    parseErrorCode,
    numObjects: wasm.dwg_get_num_objects(data),
    fixedTypesTop: fixed.top,
    fixedTypesByType: fixed.byType,
    counts: {
      OLE2FRAME: ole2.length,
      OLEFRAME: ole.length,
      IMAGE_646: getObjectsByType(wasm, data, FIXED_TYPES.IMAGE_646, true).length,
      IMAGEDEF_647: imageDefA.length,
      IMAGE_647_alt: getObjectsByType(wasm, data, FIXED_TYPES.IMAGE_647, true).length,
      IMAGEDEF_648_alt: imageDefB.length,
    },
    oleObjects: [...ole2, ...ole],
    imageDefs,
    dispose() {
      try {
        wasm.dwg_free(data);
      } catch {}
    },
  };
}
