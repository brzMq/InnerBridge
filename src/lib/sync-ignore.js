export function formatIpcError(error) {
  const raw = String(error?.message || error || '');
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim() || raw;
}

export function normalizeSyncPath(relPath) {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '');
}

export function parentDirOf(relPath) {
  const normalized = normalizeSyncPath(relPath);
  const slash = normalized.lastIndexOf('/');
  return slash > 0 ? normalized.slice(0, slash) : '';
}

export function ignoreRuleForFile(relPath, mode = 'file') {
  const normalized = normalizeSyncPath(relPath);
  if (!normalized) return '';
  if (mode === 'dir') {
    const parent = parentDirOf(normalized);
    if (parent) return `${parent}/`;
  }
  return normalized;
}

export function mergeIgnoreRules(existingText, newRules = []) {
  const merged = String(existingText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let added = 0;
  for (const raw of newRules) {
    const rule = String(raw || '').trim();
    if (!rule || merged.includes(rule)) continue;
    merged.push(rule);
    added += 1;
  }
  return { text: merged.join('\n'), added, rules: merged };
}
