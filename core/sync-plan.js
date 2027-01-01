/* global module, require */
const crypto = require('crypto');
const { computePlan, fullSyncPlan } = require('./sync-engine');

function taskConfigDigest(task) {
  const config = { ...task };
  delete config.enabled;
  delete config.peerLinkedAt;
  delete config.batchReview;
  return crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex');
}

function diffPreviewSnapshots(prev, next) {
  if (!prev || !next) return { files: [], configChanged: false };
  const changed = new Map();
  const record = (side, filePath, reason) => {
    const key = `${side}:${filePath}`;
    if (!changed.has(key)) changed.set(key, { path: filePath, side, reason });
  };
  const compareMaps = (side, beforeMap, afterMap, beforeHashes, afterHashes) => {
    for (const [rel, meta] of beforeMap) {
      const current = afterMap.get(rel);
      if (!current) {
        record(side, rel, 'missing');
      } else if (
        current.size !== meta.size ||
        current.mtimeMs !== meta.mtimeMs ||
        (beforeHashes && afterHashes && beforeHashes.has(rel) && afterHashes.has(rel) && beforeHashes.get(rel) !== afterHashes.get(rel))
      ) {
        record(side, rel, 'modified');
      }
    }
    for (const rel of afterMap.keys()) {
      if (!beforeMap.has(rel)) record(side, rel, 'added');
    }
  };
  const toRemoteMap = (list) => new Map((list || []).map((file) => [file.path, file]));
  compareMaps('local', prev.current, next.current, prev.hashes, next.hashes);
  compareMaps('remote', toRemoteMap(prev.remote), toRemoteMap(next.remote), null, null);
  const files = [...changed.values()]
    .sort((a, b) => a.side === b.side ? a.path.localeCompare(b.path) : a.side.localeCompare(b.side))
    .slice(0, 200);
  return { files, configChanged: prev.configDigest !== next.configDigest };
}

function planFingerprint(task, index, current, remote, hashes) {
  const config = { ...task };
  delete config.enabled;
  delete config.peerLinkedAt;
  delete config.batchReview;
  return crypto.createHash('sha256').update(JSON.stringify({
    task: config,
    index,
    hashes: hashes && [...hashes],
    current: [...current].sort(),
    remote: [...remote].sort((a, b) => a.path.localeCompare(b.path)),
  })).digest('hex');
}

function computePlanForFile(peer, meta, prev) {
  return !prev || prev.size !== meta.size || prev.mtimeMs !== meta.mtimeMs ||
    peer.size !== meta.size || Math.abs(peer.mtimeMs - meta.mtimeMs) > 2000;
}

function buildTargetPlan(current, index, response, ignore, full = true, { backup = false } = {}) {
  const remote = response.files;
  const existing = new Set(remote.map((file) => file.path));
  const plan = full ? fullSyncPlan(current, index, remote, ignore, true) : computePlan(current, index, ignore, true);
  const push = new Set(plan.toPush);
  const renamed = new Set();
  for (const file of remote) {
    if (!file.alias || !current.has(file.alias)) continue;
    existing.add(file.alias);
    renamed.add(file.path);
    // A volume may always return decomposed names. Avoid rewriting them every poll.
    if (file.path.normalize() === file.alias.normalize() && !computePlanForFile(file, current.get(file.alias), index[file.alias])) {
      push.delete(file.alias);
    } else push.add(file.alias);
  }
  const trash = backup ? [] : plan.toTrash.filter((rel) => existing.has(rel) && !renamed.has(rel));
  if (!response.checkedAliases && trash.length) throw new Error('请升级从端后再执行回收');
  return { toPush: [...push].sort(), toTrash: trash, existing };
}

function evaluateDeletionGuard({
  approved = false,
  plan,
  index = {},
  currentSize = 0,
  limit = 20,
} = {}) {
  if (approved) return null;
  const toTrash = plan?.toTrash || [];
  const toPush = plan?.toPush || [];
  const existing = plan?.existing || new Set();
  const previousCount = Object.keys(index || {}).length;
  const overwrites = toPush.filter((rel) => existing.has(rel)).length;

  if (toTrash.length > 0 && currentSize === 0) {
    return {
      reason: 'EMPTY_SOURCE',
      reviewReason: 'EMPTY_SOURCE',
      review: { reason: 'EMPTY_SOURCE', overwrites, trash: toTrash.length, previousCount, limit },
      historyMessage: `空目录保护暂停：主端目录为空（上次 ${previousCount} 项），拦截回收 ${toTrash.length} 项`,
      error: '主端目录变为空目录，疑似磁盘未挂载或被清空，已暂停等待确认',
    };
  }
  // 只统计曾同步过的路径。从端独有文件仍计入批量回收阈值。
  const deleted = toTrash.filter((rel) => Object.hasOwn(index, rel)).length;
  if (deleted >= 5 && deleted > previousCount / 2) {
    const deleteRatio = Math.round((deleted / previousCount) * 1000) / 10;
    return {
      reason: 'HIGH_DELETE_RATIO',
      reviewReason: 'HIGH_DELETE_RATIO',
      review: { reason: 'HIGH_DELETE_RATIO', deleted, overwrites, trash: toTrash.length, previousCount, deleteRatio, limit },
      historyMessage: `高比例删除保护暂停：主端删除 ${deleted}/${previousCount} 项（${deleteRatio}%）`,
      error: `高比例删除保护触发：主端删除 ${deleted} 项（占比 ${deleteRatio}%），共待回收 ${toTrash.length} 项，已暂停等待确认`,
    };
  }
  if (limit > 0 && toPush.length + toTrash.length >= limit && overwrites + toTrash.length >= limit) {
    return {
      reason: 'BATCH_LIMIT',
      reviewReason: '',
      review: { overwrites, trash: toTrash.length, limit },
      historyMessage: `批量变更待确认：覆盖 ${overwrites}，回收 ${toTrash.length}`,
      error: '批量同步变更待确认',
    };
  }
  return null;
}

module.exports = {
  taskConfigDigest,
  diffPreviewSnapshots,
  planFingerprint,
  computePlanForFile,
  buildTargetPlan,
  evaluateDeletionGuard,
};
