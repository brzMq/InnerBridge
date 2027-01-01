const { fileJob } = require('./file-jobs');

function shouldHash(mode, reason, lastCheck, now = Date.now()) {
  if (mode === 'fast') return false;
  return mode === 'strict' || ['start', 'manual', 'reviewed'].includes(reason) ||
    !lastCheck || now - lastCheck >= 3600000 || now < lastCheck;
}

const MAX_CHANGED_FILES = 200;

function recordChangedFile(map, side, filePath, reason) {
  const key = `${side}:${filePath}`;
  if (!map.has(key)) map.set(key, { path: filePath, side, reason: reason || 'changed' });
}

// Bind the reviewed plan to both contents, skipping remote-only files that cannot be overwritten.
async function verifyPlan(task, current, remote, plan, post, signal, progress, { batchSize = 32 } = {}) {
  const localHashes = new Map();
  const changed = new Map();
  const push = new Set(plan.toPush);
  const paths = [...current.keys()].sort();
  const files = [...remote]
    .filter((f) => current.has(f.alias || f.path))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const step = Math.max(32, Math.min(256, Number(batchSize) || 32));
  const total = paths.length + files.length;
  progress?.(0, total);
  for (let i = 0; i < Math.max(paths.length, files.length); i += step) {
    signal?.throwIfAborted();
    const local = paths.slice(i, i + step);
    const batch = files.slice(i, i + step);
    const [left, right] = await Promise.all([
      local.length ? fileJob('hashes', { root: task.localRoot, paths: local }, signal) : [],
      batch.length ? post(task, '/api/sync/content-hashes', { paths: batch.map(f => f.path) }, signal) : { files: [] },
    ]);
    if (!Array.isArray(right.files) || right.files.length !== batch.length) throw new Error('对端内容校验响应无效');
    for (const entry of left) {
      if (!entry.sha256) {
        recordChangedFile(changed, 'local', entry.path, entry.reason || 'changed');
        continue;
      }
      localHashes.set(entry.path, entry.sha256);
    }
    for (const [n, file] of batch.entries()) {
      const entry = right.files[n];
      if (!entry || entry.path !== file.path || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
        recordChangedFile(changed, 'remote', file.path, entry?.reason || 'changed');
        continue;
      }
      file.sha256 = entry.sha256;
    }
    progress?.(Math.min(i + step, paths.length) + Math.min(i + step, files.length), total);
  }
  if (changed.size > 0) {
    const changedFiles = [...changed.values()]
      .sort((a, b) => a.side === b.side ? a.path.localeCompare(b.path) : a.side.localeCompare(b.side))
      .slice(0, MAX_CHANGED_FILES);
    const hasLocal = changedFiles.some((item) => item.side === 'local');
    const error = new Error(hasLocal ? '校验期间源文件已变化，请重新预览' : '对端校验失败，请重新预览');
    error.code = 'SYNC_SOURCE_CHANGED';
    error.changedFiles = changedFiles;
    throw error;
  }
  for (const file of files) {
    const rel = file.alias || file.path;
    if (localHashes.has(rel) && localHashes.get(rel) !== file.sha256) push.add(rel);
  }
  plan.toPush = [...push].sort();
  plan.hashes = localHashes;
}

module.exports = { shouldHash, verifyPlan };
