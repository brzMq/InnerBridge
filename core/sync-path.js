/* global require, module */
const fs = require('fs');
const path = require('path');
const { normalizeRelPath, isInternalPath } = require('./sync-engine');

function safeTarget(root, rel, { internal = false } = {}) {
  const raw = String(rel || '');
  if (!raw || /^[\\/]/.test(raw) || /^[a-zA-Z]:/.test(raw) || raw.includes('\0')) return null;
  const norm = normalizeRelPath(raw);
  const parts = norm.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.includes(':'))) return null;
  if (!internal && isInternalPath(norm)) return null;
  const rootAbs = fs.realpathSync(root);
  let abs = rootAbs;
  for (const part of parts) {
    abs = path.join(abs, part);
    try { if (fs.lstatSync(abs).isSymbolicLink()) return null; } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return abs;
}

module.exports = { safeTarget };
