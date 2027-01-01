/**
 * 文件同步的从端服务（多任务版）。
 *
 * 与 P2P 传输（transfer-server）的区别：那边是「提议 → 接收端弹窗确认 → 分块」，
 * 需要人工点一次；同步要求无人值守，所以这里是一组免确认端点，
 * 鉴权改为复用配对时交换的 Ed25519 公钥验签（与共享清单接口同一套机制）。
 *
 * 多任务：本机可同时配置多条从端同步任务，共享同一个监听端口。
 * 每个请求体携带 taskId，由 getTask(taskId) 解析出对应目录；
 * 任务不存在返回 404，任务存在但已停止返回 409（主端据此提示「对端已停止」）。
 */
const { createTlsAwareServer } = require('./tls-server');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { safeTarget } = require('../core/sync-path');
const { fileJob } = require('./file-jobs');
const { hashFile } = require('../core/transfer');
const { verifyRequest, createChallengeLedger } = require('../core/light-auth');
const { readJson: parseJson } = require('./http-json');
const {
  INCOMING_DIR, chunkPlan, isInternalPath, normalizeRelPath, portableKey, trashDestination,
} = require('../core/sync-engine');

function json(res, status, body) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

const readJson = (req) => parseJson(req, 64 * 1024 * 1024);

/** 把主端给的相对路径限制在 root 内，挡住 ../ 穿越和绝对路径 */
function makeAuthorized({ deviceId, lookupTrustedPublicKey, ledger }) {
  return function authorized(body, route) {
    const { signed, ...payload } = body;
    const rid = String(body.requesterId || '');
    if (!rid || !signed) return false;
    const stored = typeof lookupTrustedPublicKey === 'function' ? lookupTrustedPublicKey(rid) : null;
    if (!stored) return false;
    try {
      const key = typeof stored === 'string' ? crypto.createPublicKey(stored) : stored;
      return verifyRequest(signed, key, { deviceId, requesterId: rid }, 'POST', route, payload) && ledger.consume(signed.challenge);
    } catch {
      return false;
    }
  };
}

/**
 * 解析请求中的任务：优先 pairKey（跨端配对码），兜底 taskId。
 * 任务不存在 404；已停止 409。返回 null 时已经写完响应。
 */
function resolveTask(res, getTask, body) {
  const key = String((body && (body.pairKey || body.taskId)) || '');
  if (!key) { json(res, 400, { error: '缺少任务标识' }); return null; }
  const task = typeof getTask === 'function' ? getTask(key) : null;
  if (!task) { json(res, 404, { error: '同步任务不存在或已删除' }); return null; }
  if (!task.peerDeviceId || task.peerDeviceId !== body.requesterId) { json(res, 403, { error: '该设备不是任务指定的对端，请检查任务配置' }); return null; }
  if (!task.localRoot) { json(res, 409, { error: '该同步任务已在从端停止' }); return null; }
  return task;
}

function startSyncServer({ port = 7892, host = '0.0.0.0', deviceId, lookupTrustedPublicKey, createChallenge, onEvent, onFiles, onNotify, onInvite, onRoleSwap, onAccess, getTask, getNotifyTask, getPreviewTask, quotaBytes = () => 0, tls = null, requireTls = () => false } = {}) {
  if (!deviceId) return Promise.reject(new Error('deviceId 未配置'));
  if (typeof getTask !== 'function') return Promise.reject(new Error('getTask 未配置'));

  const ledger = createChallengeLedger();
  const authorized = makeAuthorized({ deviceId, lookupTrustedPublicKey, ledger });
  const sessions = new Map(); // transferId -> 会话（跨任务共享，transferId 全局唯一）

  function discardSession(session) {
    sessions.delete(session.transferId);
    try {
      if (fs.realpathSync(session.root) === session.root && safeTarget(session.root, `${INCOMING_DIR}/${session.transferId}.part`, { internal: true }) === session.tmp) fs.unlinkSync(session.tmp);
    } catch { /* 已被清理或路径已改变 */ }
  }

  function checkSession(res, session, body) {
    if (session.requesterId !== body.requesterId) { json(res, 403, { error: '传输会话不属于该设备' }); return false; }
    const task = resolveTask(res, getTask, { ...body, pairKey: session.taskKey });
    if (!task) { discardSession(session); return false; }
    const target = safeTarget(task.localRoot, session.relPath);
    const tmp = safeTarget(task.localRoot, `${INCOMING_DIR}/${session.transferId}.part`, { internal: true });
    if (task.id !== session.taskId || fs.realpathSync(task.localRoot) !== session.root || target !== session.target || tmp !== session.tmp) {
      discardSession(session);
      json(res, 409, { error: '同步任务或目标路径已变更，请重新同步' });
      return false;
    }
    return true;
  }

  const emit = (level, message) => { try { onEvent && onEvent({ level, source: 'sync', message }); } catch { /* 日志失败不影响同步 */ } };

  const reportFiles = (id, kind, paths) => {
    if (!paths.length) return;
    try { onFiles?.(id, kind, paths); } catch { /* 任务记录失败不影响应答 */ }
  };

  const server = createTlsAwareServer({ tls, requireTls }, async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      // 挑战只对已配对设备下发，避免向未知设备泄露本机 deviceId
      if (req.method === 'POST' && url.pathname === '/api/sync/challenge') {
        const { requesterId } = await readJson(req);
        const rid = String(requesterId || '');
        const stored = typeof lookupTrustedPublicKey === 'function' ? lookupTrustedPublicKey(rid) : null;
        if (!rid || !stored) return json(res, 403, { error: '设备未获信任' });
        try { if (typeof onAccess === 'function') onAccess({ requesterId: rid, ip: req.socket.remoteAddress, kind: 'sync' }); } catch { /* 记录失败不影响业务 */ }
        return json(res, 200, ledger.issue(createChallenge({ deviceId, requesterId: rid })));
      }

      if (req.method === 'POST' && url.pathname === '/api/sync/swap-role') {
        const body = await readJson(req);
        if (!authorized(body, url.pathname)) return json(res, 403, { error: '设备未获信任' });
        if (typeof onRoleSwap !== 'function') return json(res, 404, { error: '当前版本不支持交换主从' });
        return json(res, 200, await onRoleSwap(body));
      }

      if (req.method === 'POST' && url.pathname === '/api/sync/notify') {
        const body = await readJson(req);
        const { event } = body;
        if (!authorized(body, url.pathname)) return json(res, 403, { error: '设备未获信任' });
        const key = String(body.pairKey || body.taskId || '');
        const task = typeof getNotifyTask === 'function' ? getNotifyTask(key) : typeof getTask === 'function' ? getTask(key) : null;
        if (!task) return json(res, 404, { error: '同步任务不存在或已删除' });
        if (!task.peerDeviceId || task.peerDeviceId !== body.requesterId) return json(res, 403, { error: '该设备不是任务指定的对端' });
        emit('info', `对端通知（任务「${task.name}」）：${String(event || 'unknown')}`);
        try { if (typeof onNotify === 'function') onNotify(key, String(event || 'unknown')); } catch { /* 通知落地失败不影响应答 */ }
        return json(res, 200, { ok: true });
      }

      if (req.method === 'POST' && url.pathname === '/api/sync/invite') {
        const body = await readJson(req);
        const { requesterId, invite } = body;
        if (!authorized(body, url.pathname)) return json(res, 403, { error: '设备未获信任' });
        const taskName = String(invite?.taskName || '').trim().slice(0, 120);
        const pairKey = String(invite?.pairKey || '').trim().toUpperCase();
        if (!taskName || !/^[A-HJ-NP-Z2-9]{6}$/.test(pairKey)) return json(res, 400, { error: '同步邀请参数无效' });
        const peerAddress = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
        const invitation = {
          invitationId: `sync_invite_${String(requesterId)}_${pairKey}`,
          taskName,
          pairKey,
          peerDeviceId: String(requesterId),
          peerDeviceName: String(invite?.peerDeviceName || '').slice(0, 80),
          peerAddress,
          peerPort: Number(invite?.peerPort) || port,
          receivedAt: new Date().toISOString(),
        };
        emit('info', `收到同步任务邀请「${taskName}」`);
        try { if (typeof onInvite === 'function') onInvite(invitation); } catch { /* UI 推送失败不影响应答 */ }
        return json(res, 200, { ok: true, invitationId: invitation.invitationId });
      }

      if (req.method === 'POST' && ['/api/sync/preview-list', '/api/sync/list'].includes(url.pathname)) {
        const body = await readJson(req);
        if (!authorized(body, url.pathname)) return json(res, 403, { error: '设备未获信任' });
        const preview = url.pathname.endsWith('preview-list');
        const task = resolveTask(res, preview ? getPreviewTask || getTask : getTask, body);
        if (!task) return;
        if (!preview) await fs.promises.mkdir(task.localRoot, { recursive: true });
        const controller = new globalThis.AbortController();
        res.once('close', () => controller.abort());
        const ignore = typeof body.ignore === 'string' ? body.ignore : '';
        const scan = await fileJob('scan', { root: task.localRoot, ignore }, controller.signal);
        const files = [...scan].map(([rel, meta]) => ({ path: rel, ...meta }));
        // Only inspect ambiguous spellings. The target volume decides whether they alias.
        const candidates = new Map();
        for (const rel of body.sourcePaths || []) {
          const key = portableKey(rel);
          if (candidates.has(key) && !(scan.has(rel) && scan.has(candidates.get(key)))) {
            throw new Error(`目标文件名可能冲突，请先调整大小写或 Unicode 拼写：${rel}`);
          }
          candidates.set(key, rel);
        }
        for (const file of files) {
          const rel = candidates.get(portableKey(file.path));
          if (!rel || rel === file.path || scan.has(rel)) continue;
          const target = safeTarget(task.localRoot, rel);
          const original = safeTarget(task.localRoot, file.path);
          if (!target || !original) throw new Error('同步路径无效');
          const actual = await fs.promises.stat(target, { bigint: true }).catch((error) => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          if (!actual) continue;
          const previous = await fs.promises.stat(original, { bigint: true });
          if (previous.dev === actual.dev && previous.ino === actual.ino) file.alias = rel;
        }
        return json(res, 200, { ok: true, files, checkedAliases: true, maxHashBatch: 256 });
      }

      if (req.method === 'POST' && url.pathname === '/api/sync/content-hashes') {
        const body = await readJson(req);
        if (!authorized(body, url.pathname)) return json(res, 403, { error: '设备未获信任' });
        const task = resolveTask(res, getPreviewTask || getTask, body);
        if (!task) return;
        if (!Array.isArray(body.paths) || body.paths.length > 256 ||
            body.paths.some((rel) => typeof rel !== 'string' || isInternalPath(rel) || !safeTarget(task.localRoot, rel))) {
          return json(res, 400, { error: '校验路径无效' });
        }
        const controller = new globalThis.AbortController();
        res.once('close', () => controller.abort());
        const files = await fileJob('hashes', { root: task.localRoot, paths: body.paths }, controller.signal);
        return json(res, 200, { ok: true, files });
      }

      if (req.method === 'POST' && url.pathname === '/api/sync/begin') {
        const body = await readJson(req);
        const { path: rel, size, mtimeMs, sha256, chunkSize } = body;
        if (!authorized(body, url.pathname)) return json(res, 403, { error: '设备未获信任' });
        const task = resolveTask(res, getTask, body);
        if (!task) return;
        const root = task.localRoot;
        const target = safeTarget(root, rel);
        if (!target) return json(res, 400, { error: '目标路径无效' });
        if (!/^[a-f0-9]{64}$/i.test(String(sha256 || ''))) return json(res, 400, { error: '校验和无效' });
        const plan = chunkPlan(Number(size), Number(chunkSize));
        const transferId = `sync_${crypto.randomBytes(12).toString('hex')}`;
        const incomingDir = safeTarget(root, INCOMING_DIR, { internal: true });
        if (!incomingDir) return json(res, 400, { error: '暂存目录不能是符号链接' });
        await fs.promises.mkdir(incomingDir, { recursive: true });
        const tmp = path.join(incomingDir, `${transferId}.part`);
        const fd = await fs.promises.open(tmp, 'w');
        try {
          await fd.truncate(plan.size);
        } finally {
          await fd.close();
        }
        const realRoot = await fs.promises.realpath(root);
        sessions.set(transferId, { transferId, requesterId: body.requesterId, taskKey: String(body.pairKey || body.taskId), taskId: task.id, root: realRoot, target, tmp, relPath: normalizeRelPath(rel), mtimeMs: Number.isFinite(Number(mtimeMs)) ? Number(mtimeMs) : null, sha256: String(sha256).toLowerCase(), ...plan, received: new Set() });
        return json(res, 200, { ok: true, transferId, chunkCount: plan.chunkCount, missing: [...Array(plan.chunkCount).keys()] });
      }

      if (req.method === 'POST' && url.pathname === '/api/sync/chunk') {
        const body = await readJson(req);
        const { transferId, index, data } = body;
        if (!authorized(body, url.pathname)) return json(res, 403, { error: '设备未获信任' });
        const session = sessions.get(String(transferId || ''));
        if (session && !checkSession(res, session, body)) return;
        const i = Number(index);
        if (!session || !Number.isInteger(i) || i < 0 || i >= session.chunkCount) return json(res, 400, { error: '分块序号无效' });
        const buf = Buffer.from(String(data || ''), 'base64');
        const expected = Math.min(session.chunkSize, session.size - i * session.chunkSize);
        if (buf.length !== expected) return json(res, 400, { error: '分块大小不符' });
        if (session.committing || session.writing) return json(res, 409, { error: '传输正在写入' });
        session.writing = true;
        try {
          const fd = await fs.promises.open(session.tmp, 'r+');
          try {
            let offset = 0;
            while (offset < buf.length) {
              const { bytesWritten } = await fd.write(buf, offset, buf.length - offset, i * session.chunkSize + offset);
              if (!bytesWritten) throw new Error('分块写入不完整');
              offset += bytesWritten;
            }
          } finally { await fd.close(); }
        } finally { session.writing = false; }
        if (!checkSession(res, session, body)) return;
        session.received.add(i);
        const missing = [...Array(session.chunkCount).keys()].filter((n) => !session.received.has(n));
        return json(res, 200, { ok: true, missing });
      }

      if (req.method === 'POST' && url.pathname === '/api/sync/commit') {
        const body = await readJson(req);
        const { transferId } = body;
        if (!authorized(body, url.pathname)) return json(res, 403, { error: '设备未获信任' });
        const session = sessions.get(String(transferId || ''));
        if (!session) return json(res, 400, { error: '传输会话不存在' });
        if (!checkSession(res, session, body)) return;
        const missing = [...Array(session.chunkCount).keys()].filter((n) => !session.received.has(n));
        if (missing.length) return json(res, 400, { error: '分块尚未收齐', missing });
        if (session.writing || session.committing) return json(res, 409, { error: '传输正在写入' });
        session.committing = true;
        const digest = await hashFile(session.tmp);
        if (digest !== session.sha256) {
          sessions.delete(session.transferId);
          await fs.promises.unlink(session.tmp).catch(() => {});
          return json(res, 400, { error: '校验和不匹配，已丢弃' });
        }
        // 哈希是异步操作，期间任务可能被停止或目录被替换，落盘前再核验。
        if (!checkSession(res, session, body)) return;
        try {
          await fs.promises.mkdir(path.dirname(session.target), { recursive: true });
          const targetExists = await fs.promises.access(session.target).then(() => true, () => false);
          if (targetExists) {
            await fileJob('preserveVersion', { root: session.root, rel: session.relPath, limit: quotaBytes() });
            if (!checkSession(res, session, body)) return;
          }
          // Replacing a file on APFS can retain its old directory entry spelling.
          if (await fs.promises.access(session.target).then(() => true, () => false)) {
            const name = path.basename(await fs.promises.realpath(session.target));
            const desired = path.basename(session.target);
            if (name.normalize() !== desired.normalize() && portableKey(name) === portableKey(desired)) {
              await fs.promises.rename(path.join(path.dirname(session.target), name), session.target);
            }
          }
          await fs.promises.rename(session.tmp, session.target);
          if (session.mtimeMs !== null) {
            const modified = new Date(session.mtimeMs);
            await fs.promises.utimes(session.target, modified, modified);
          }
        } finally {
          discardSession(session);
        }
        emit('info', `已同步 ${session.relPath}`);
        reportFiles(session.taskId, 'receive', [session.relPath]);
        return json(res, 200, { ok: true, path: session.relPath });
      }

      if (req.method === 'POST' && url.pathname === '/api/sync/trash') {
        const body = await readJson(req);
        const { paths } = body;
        if (!authorized(body, url.pathname)) return json(res, 403, { error: '设备未获信任' });
        const task = resolveTask(res, getTask, body);
        if (!task) return;
        const root = task.localRoot;
        if (!Array.isArray(paths)) return json(res, 400, { error: '参数无效' });
        const moved = [];
        const skipped = [];
        try {
          const protectedFiles = new Set();
          const entries = new Map();
          const identity = async (name) => {
            const stat = await fs.promises.stat(name, { bigint: true }).catch((error) => {
              if (error.code === 'ENOENT') return null;
              throw error;
            });
            return stat && `${stat.dev}:${stat.ino}`;
          };
          for (const rel of body.keep || []) {
            const target = safeTarget(root, rel);
            if (!target) throw new Error('保护路径无效');
            const key = await identity(target);
            if (key) protectedFiles.add(key);
          }
          for (const rel of paths) {
            const source = safeTarget(root, rel);
            if (!source) { skipped.push(String(rel)); continue; }
            const lstat = await fs.promises.lstat(source).catch(() => null);
            if (!lstat) { skipped.push(String(rel)); continue; }
            const parent = path.dirname(source);
            if (!entries.has(parent)) entries.set(parent, new Set(await fs.promises.readdir(parent)));
            if (!lstat.isFile() || protectedFiles.has(await identity(source)) ||
                !entries.get(parent).has(path.basename(source))) {
              skipped.push(String(rel));
              continue;
            }
            const dest = safeTarget(root, trashDestination(rel), { internal: true });
            if (!dest) throw new Error('回收目标路径无效');
            await fs.promises.mkdir(path.dirname(dest), { recursive: true });
            await fs.promises.rename(source, dest);
            moved.push(normalizeRelPath(rel));
          }
        } finally {
          reportFiles(task.id, 'trash', moved);
        }
        if (moved.length) emit('info', `已移入回收区 ${moved.length} 个文件`);
        return json(res, 200, { ok: true, moved, skipped });
      }

      if (req.method === 'POST' && url.pathname === '/api/sync/purge') {
        const body = await readJson(req);
        const { retentionDays } = body;
        if (!authorized(body, url.pathname)) return json(res, 403, { error: '设备未获信任' });
        const task = resolveTask(res, getTask, body);
        if (!task) return;
        const root = task.localRoot;
        await fileJob('purgeVersions', { root });
        const { purged } = await fileJob('purgeTrash', { dir: root, retentionDays: Number(retentionDays ?? task.trashRetentionDays) });
        if (purged.length) emit('info', `已清理 ${purged.length} 个过期回收批次`);
        return json(res, 200, { ok: true, purged });
      }

      return json(res, 404, { error: 'not found' });
    } catch (error) {
      return json(res, [403, 404, 409].includes(error.status) ? error.status : 400, { error: String(error.message || error) });
    }
  });

  return new Promise((resolve, reject) => {
    const listen = (candidate) => {
      server.once('error', (error) => {
        if (error.code === 'EADDRINUSE' && candidate < port + 10) return listen(candidate + 1);
        reject(error);
      });
      server.listen(candidate, host, () => {
        resolve({
          server,
          port: server.address().port,
          host,
          dropSession: (transferId) => { const session = sessions.get(String(transferId || '')); if (session) discardSession(session); },
          dropTaskSessions: (taskId) => { for (const session of sessions.values()) if (session.taskId === taskId) discardSession(session); },
          close: () => new Promise((done) => server.close(() => { for (const session of sessions.values()) discardSession(session); done(); })),
        });
      });
    };
    listen(port);
  });
}

module.exports = { startSyncServer, safeTarget, isInternalPath };
