import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const CFB = require('cfb');

export const OLE_COMPOUND_HEADER = Buffer.from('d0cf11e0a1b11ae1', 'hex');

export async function readOleCompound(buffer, _scratchDir, _tag) {
  try {
    const cfb = CFB.read(buffer, { type: 'buffer' });
    const streams = [];
    for (let index = 0; index < cfb.FileIndex.length; index += 1) {
      const entry = cfb.FileIndex[index];
      if (entry.type !== 2 || !entry.content) continue;
      const data = Buffer.from(entry.content);
      streams.push({
        path: cfb.FullPaths[index] || entry.name,
        declaredSize: entry.size ?? data.length,
        dataLength: data.length,
        complete: data.length >= (entry.size ?? data.length),
        data,
      });
    }
    return { ok: true, streams };
  } catch (error) {
    return { ok: false, error: error?.message || String(error), streams: [] };
  }
}
