const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { safeTarget } = require('../core/sync-path');
const { VERSIONS_DIR, INCOMING_DIR, trashStamp, parseTrashStamp } = require('../core/sync-engine');
const VALID_ID = /^\d{8}-\d{6}-[a-f0-9]{16}$/;
const RETENTION_DAYS = 30;
const quotaUsage = new Map();

function requiredTarget(root, rel, internal = false) {
  const target = safeTarget(root, rel, { internal });
  if (!target) throw new Error('版本路径无效或包含符号链接');
  return target;
}
function preserveVersion(root, rel, maxBytes = 0) {
  const source = requiredTarget(root, rel);
  if (!fs.existsSync(source)) return null;
  const stat = fs.statSync(source);
  if (!stat.isFile()) throw new Error('同步目标不是普通文件');
  let usage;
  const key = path.resolve(root);
  if (maxBytes > 0) {
    usage = quotaUsage.get(key);
    if (!usage || usage.expiresAt <= Date.now() || usage.bytes + stat.size > maxBytes) {
      purgeVersions(root);
      usage = { bytes: versionBytes(root), expiresAt: Date.now() + 60000 };
      quotaUsage.set(key, usage);
    }
    if (usage.bytes + stat.size > maxBytes) throw new Error('同步历史版本配额不足，已保留原文件');
  }
  const id = `${trashStamp()}-${crypto.randomBytes(8).toString('hex')}`;
  const target = requiredTarget(root, `${VERSIONS_DIR}/${id}/${rel}`, true);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // 先保存完整旧副本。复制失败则中止覆盖，原文件仍留在原位置。
  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  if (usage) usage.bytes += fs.statSync(target).size;
  else quotaUsage.delete(key);
  return id;
}
function listVersions(root) {
  const dir = requiredTarget(root, VERSIONS_DIR, true);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const id of fs.readdirSync(dir).filter((name) => VALID_ID.test(name)).sort().reverse()) {
    const walk = (rel) => {
      const abs = requiredTarget(root, `${VERSIONS_DIR}/${id}${rel ? `/${rel}` : ''}`, true);
      for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const name = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(name);
        else if (entry.isFile()) out.push({ id, path: name, size: fs.statSync(path.join(abs, entry.name)).size, at: new Date(parseTrashStamp(id.slice(0, 15))).toISOString() });
      }
    };
    walk('');
  }
  return out;
}
function restoreVersion(root, id, rel, maxBytes = 0) {
  if (!VALID_ID.test(String(id || ''))) throw new Error('版本标识无效');
  const target = requiredTarget(root, rel);
  const source = requiredTarget(root, `${VERSIONS_DIR}/${id}/${rel}`, true);
  if (!fs.statSync(source).isFile()) throw new Error('版本文件不存在');
  const temp = requiredTarget(root, `${INCOMING_DIR}/restore_${crypto.randomBytes(12).toString('hex')}.part`, true);
  fs.mkdirSync(path.dirname(temp), { recursive: true });
  try {
    fs.copyFileSync(source, temp, fs.constants.COPYFILE_EXCL);
    preserveVersion(root, rel, maxBytes);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(temp, target);
  } finally { try { fs.unlinkSync(temp); } catch { /* 已移动 */ } }
  return { ok: true };
}
function purgeVersions(root, now = Date.now()) {
  const dir = requiredTarget(root, VERSIONS_DIR, true);
  if (!fs.existsSync(dir)) return;
  for (const id of fs.readdirSync(dir)) {
    if (VALID_ID.test(id) && parseTrashStamp(id.slice(0, 15)) < now - RETENTION_DAYS * 86400000) {
      const target = requiredTarget(root, `${VERSIONS_DIR}/${id}`, true);
      fs.rmSync(target, { recursive: true, force: true });
      quotaUsage.delete(path.resolve(root));
    }
  }
}
function versionBytes(root) {
  return listVersions(root).reduce((total, version) => total + version.size, 0);
}

module.exports = { preserveVersion, listVersions, restoreVersion, purgeVersions, versionBytes };
