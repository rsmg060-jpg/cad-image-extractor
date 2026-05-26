import path from 'node:path';

export function sanitizeFilePart(value, fallback = 'item') {
  const clean = String(value ?? '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+$/, '')
    .slice(0, 96);
  return clean || fallback;
}

export function normalizeOutputPath(filePath) {
  return path.resolve(filePath);
}

export function resolveImageReference(fileName, sourceDir) {
  if (!fileName || typeof fileName !== 'string') return [];
  const trimmed = fileName.trim();
  if (!trimmed) return [];
  const candidates = [trimmed];
  if (!path.isAbsolute(trimmed)) {
    candidates.push(path.resolve(sourceDir, trimmed));
  }
  return [...new Set(candidates)];
}
