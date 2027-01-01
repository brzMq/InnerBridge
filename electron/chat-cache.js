const fs = require('fs');
const path = require('path');
const { referencedNames } = require('./chat-storage');

const DAY = 24 * 60 * 60 * 1000;
const SAVED_NAME = /^\d+-[a-f0-9]{6,16}(?:\.[a-z0-9]{1,12})?$/i;
const PART_NAME = /^[a-f0-9-]{36}\.part$/i;

function cacheFiles(dir) {
  if (!dir || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isFile()) return [];
    const file = path.join(dir, entry.name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    return stat?.isFile() ? [{ file, name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs }] : [];
  });
}

function createChatCache({ imagesDir, filesDir, messages, quotaBytes, now = Date.now }) {
  const roots = [...new Set([imagesDir, filesDir].filter(Boolean))];
  const staging = roots.length ? path.join(filesDir || imagesDir, '.incoming') : null;
  const active = new Map();
  const attachments = () => roots.flatMap(cacheFiles);
  function usage() {
    const refs = referencedNames(messages);
    let used = 0;
    let orphaned = 0;
    for (const file of attachments()) {
      used += file.size;
      if (SAVED_NAME.test(file.name) && !refs.has(file.name)) orphaned += file.size;
    }
    const reserved = [...active.values()].reduce((sum, bytes) => sum + bytes, 0);
    return { used, orphaned, reserved, limit: quotaBytes(), ttlHours: 24 };
  }
  function sweep() {
    const expires = now() - DAY;
    const refs = referencedNames(messages);
    const remove = (file) => { try { fs.unlinkSync(file); } catch { /* retry later */ } };
    for (const file of attachments()) {
      if (file.mtimeMs <= expires && SAVED_NAME.test(file.name) && !refs.has(file.name)) remove(file.file);
    }
    for (const part of cacheFiles(staging)) {
      if (part.mtimeMs <= expires && PART_NAME.test(part.name) && !active.has(part.file)) remove(part.file);
    }
  }
  return {
    staging, usage, sweep,
    reserve(file, bytes) {
      if (quotaBytes() > 0) {
        let current = usage();
        if (current.used + current.reserved + bytes > current.limit) { sweep(); current = usage(); }
        if (current.used + current.reserved + bytes > current.limit) return false;
      }
      active.set(file, bytes);
      return true;
    },
    release(file) { active.delete(file); },
  };
}

module.exports = { createChatCache, cacheFiles, DAY };
