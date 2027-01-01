const { createTlsAwareServer } = require('./tls-server'); const fs = require('fs'); const path = require('path');
const { cacheFiles } = require('./chat-cache');
const { SESSION_TTL } = require('./transfer-journal');
const { hashFile, markChunk } = require('../core/transfer');
const { taskManager, createTaskId } = require('../core/task-manager.mjs');
const OFFER_TTL_MS = 10 * 60 * 1000;
const SAFE_ID = /^transfer_[a-f0-9]{24}$/;
function jsonResponse(res, status, body) { if (res.headersSent || res.destroyed) return; res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); }
const { readJson } = require('./http-json');
function safeFileName(value) { return path.basename(String(value || '')).replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 180) || 'received.bin'; }
function validManifest(manifest) {
  if (!manifest || !SAFE_ID.test(String(manifest.transferId || '')) || !manifest.senderId || !manifest.receiverId) return false;
  if (!Number.isSafeInteger(manifest.size) || manifest.size < 0) return false;
  if (!Number.isSafeInteger(manifest.chunkSize) || manifest.chunkSize < 64 * 1024 || manifest.chunkSize > 64 * 1024 * 1024) return false;
  if (manifest.chunkCount !== Math.max(1, Math.ceil(manifest.size / manifest.chunkSize))) return false;
  return /^[a-f0-9]{64}$/i.test(String(manifest.sha256 || ''));
}
function availableTarget(dir, name) {
  const parsed = path.parse(safeFileName(name));
  let candidate = path.join(dir, parsed.base);
  for (let index = 1; fs.lstatSync(candidate, { throwIfNoEntry: false }); index += 1) {
    candidate = path.join(dir, `${parsed.name} (${index})${parsed.ext}`);
  }
  return candidate;
}

function renameReceivedFile(source, dir, name) {
  // Reserve the name so simultaneous transfers and pre-existing files are kept separate.
  while (true) {
    const target = availableTarget(dir, name);
    let fd;
    try { fd = fs.openSync(target, 'wx'); }
    catch (error) { if (error.code === 'EEXIST') continue; throw error; }
    try {
      fs.closeSync(fd);
      fs.renameSync(source, target);
      return target;
    } catch (error) {
      fs.rmSync(target, { force: true });
      throw error;
    }
  }
}

async function saveReceivedFile(tmp, state) {
  const dir = state.targetDir;
  const name = state.manifest.name;
  try {
    return renameReceivedFile(tmp, dir, name);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
  }

  // Cross-volume copies finish in a private staging directory before publishing the final name.
  const staging = await fs.promises.mkdtemp(path.join(dir, '.innerbridge-receive-'));
  try {
    const stagedFile = path.join(staging, 'file.part');
    await fs.promises.copyFile(tmp, stagedFile);
    const target = renameReceivedFile(stagedFile, dir, name);
    await fs.promises.unlink(tmp).catch(() => {}); // A cleanup failure must not invalidate the published file.
    return target;
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}
function missingChunks(state) {
  return [...Array(state.manifest.chunkCount).keys()].filter((index) => !state.received.has(index));
}
function startTransferServer({ port = 49152, host = '0.0.0.0', root, sessions = new Map(), authorize = () => false, authorizeOffer = authorize, authorizeStatus = authorize, verifyOfferChallenge = null, finalizeReceived = null, resolveAutoAccept = null, onOffer, onOfferResolved, onResult, journal, quotaBytes = () => 0, tls = null, requireTls = () => false } = {}) {
  if (!root) return Promise.reject(new Error('传输目录未配置')); fs.mkdirSync(root, { recursive: true });
  const partFile = (id) => path.join(root, `${id}.part`);
  const receiveTaskId = (id) => createTaskId('receive', id);
  function finishReceive(id, outcome, error = '') {
    taskManager.get(receiveTaskId(id))?.finish(outcome, error);
  }
  function trackReceive(state) {
    const id = state.manifest.transferId;
    const taskId = receiveTaskId(id);
    const existing = taskManager.get(taskId);
    if (existing) existing.finish('replaced');
    taskManager.begin(taskId, {
      state: state.state,
      kind: 'receive',
      name: state.manifest.name,
      done: state.receivedBytes || 0,
      total: state.manifest.size,
    });
  }
  function checkpoint(state) {
    if (!journal) return;
    const { manifest, targetDir, offerToken, senderName, targetFile, error, receivedBytes, state: stage, received, encrypted } = state;
    journal.save(manifest.transferId, {
      manifest, targetDir, offerToken, senderName, targetFile, error, receivedBytes, state: stage, received: [...received],
      encrypted: typeof encrypted === 'boolean' ? encrypted : null,
      updatedAt: Date.now(),
    });
  }
  for (const saved of journal?.load() || []) {
    if (!validManifest(saved.manifest) || !['accepted', 'verifying', 'indeterminate', 'completed'].includes(saved.state) ||
        !saved.targetDir || !path.isAbsolute(saved.targetDir) || typeof saved.offerToken !== 'string') continue;
    const id = saved.manifest.transferId;
    if (saved.state === 'verifying') saved.state = 'indeterminate';
    if (saved.state === 'accepted' && saved.received.length) {
      const stat = fs.lstatSync(partFile(id), { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size !== saved.manifest.size) continue;
    }
    saved.received = new Set(saved.received);
    sessions.set(id, saved);
    if (saved.state === 'accepted') trackReceive(saved);
  }

  function sweep() {
    const now = Date.now();
    for (const [id, state] of sessions) {
      if (state.activeWrites?.size || state.state === 'verifying') continue;
      if (state.state === 'offered' && state.expiresAt <= now) getSession(id);
      if ((state.updatedAt ?? now) + SESSION_TTL > now) continue;
      sessions.delete(id);
      try { journal?.remove(id); } catch { /* stale journal is still subject to expiry */ }
    }
    for (const file of cacheFiles(root)) {
      const id = path.basename(file.name, '.part');
      if (!file.name.endsWith('.part') || !SAFE_ID.test(id) || sessions.has(id)) continue;
      try { if (file.mtimeMs + SESSION_TTL <= now) fs.unlinkSync(file.file); } catch { /* retry at the next sweep */ }
    }
  }

  function cacheStats() {
    const parts = cacheFiles(root).filter((file) => file.name.endsWith('.part') && SAFE_ID.test(path.basename(file.name, '.part')));
    const byPath = new Map(parts.map((file) => [file.file, file.size]));
    const used = parts.reduce((total, file) => total + file.size, 0);
    const reserved = [...sessions.values()].reduce((total, session) => {
      if (!['accepted', 'verifying', 'indeterminate'].includes(session.state)) return total;
      return total + Math.max(0, session.manifest.size - (byPath.get(partFile(session.manifest.transferId)) || 0));
    }, 0);
    return { used, reserved, limit: quotaBytes(), ttlHours: 24 };
  }

  function getSession(id) {
    const state = sessions.get(String(id || ''));
    if (state?.state === 'offered' && state.expiresAt <= Date.now()) {
      state.state = 'expired';
      finishReceive(id, 'expired');
      try { onOfferResolved?.(id, 'expired'); } catch { /* 通知失败不影响会话 */ }
    }
    if (state?.state === 'accepted' && !state.activeWrites?.size && Number.isFinite(state.updatedAt) &&
        state.updatedAt + SESSION_TTL <= Date.now()) {
      state.state = 'expired';
      finishReceive(id, 'expired');
      try { fs.rmSync(partFile(id), { force: true }); } catch { /* retry cleanup later */ }
      try { journal?.remove(id); } catch { /* journal expires independently */ }
    }
    return state;
  }
  function cancel(transferId) {
    const state = getSession(transferId);
    if (!state) return { ok: false, error: '会话不存在' };
    if (['verifying', 'completed', 'indeterminate'].includes(state.state)) return { ok: false, error: '正在校验或已完成' };
    if (state.state === 'expired') return { ok: false, error: '接收请求已过期' };
    const wasOffered = state.state === 'offered';
    state.state = 'cancelled';
    state.updatedAt = Date.now();
    finishReceive(transferId, 'cancelled');
    try { journal?.remove(transferId); } catch { checkpoint(state); }
    if (wasOffered) { try { onOfferResolved?.(transferId, 'handled'); } catch { /* 通知失败不影响会话 */ } }
    for (const out of state.activeWrites || []) out.destroy();
    try { fs.unlinkSync(path.join(root, `${transferId}.part`)); } catch { /* 写入句柄关闭后清理 */ }
    return { ok: true };
  }
  const server = createTlsAwareServer({ tls, requireTls }, async (req, res) => {
    const url = new URL(req.url, 'http://localhost'); const parts = url.pathname.split('/').filter(Boolean); const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    try {
      if (req.method === 'POST' && url.pathname === '/api/transfer/offer') {
        const body = await readJson(req);
        const manifest = body.manifest;
        if (!validManifest(manifest) || !bearer || !authorizeOffer(manifest, bearer, req)
            || (verifyOfferChallenge && (!body.signedChallenge || !verifyOfferChallenge(body.signedChallenge, manifest)))) {
          return jsonResponse(res, 403, { error: '传输提议未获授权' });
        }
        const id = manifest.transferId;
        const previous = getSession(id);
        if (previous) {
          if (bearer && bearer === previous.offerToken && manifest.senderId === previous.manifest.senderId) {
            return jsonResponse(res, 200, { ok: true, transferId: id, state: previous.state });
          }
          return jsonResponse(res, 409, { error: '传输请求已存在' });
        }
        manifest.name = safeFileName(manifest.name);
        const state = { manifest, state: 'offered', received: new Set(), targetDir: '', offerToken: bearer,
          encrypted: Boolean(req.socket?.encrypted),
          senderName: String(body.senderName || manifest.senderId).slice(0, 80), expiresAt: Date.now() + OFFER_TTL_MS, updatedAt: Date.now() };
        sessions.set(id, state);
        if (typeof resolveAutoAccept === 'function') {
          let auto = null;
          try {
            auto = resolveAutoAccept({ transferId: id, manifest, senderName: state.senderName });
          } catch {
            auto = null;
          }
          if (auto?.dir) {
            const decided = decide(id, true, auto.dir, bearer);
            if (decided.ok) {
              state.autoAccepted = true;
              return jsonResponse(res, 200, { ok: true, transferId: id, state: state.state, autoAccepted: true });
            }
          }
        }
        try { onOffer?.({ transferId: id, manifest, senderName: state.senderName, expiresAt: state.expiresAt }); } catch { /* 通知失败不影响会话 */ }
        return jsonResponse(res, 200, { ok: true, transferId: id, state: state.state });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/transfer/status/')) {
        const state = getSession(decodeURIComponent(url.pathname.slice('/api/transfer/status/'.length)));
        if (!state || !authorizeStatus(state.manifest, bearer, req)) return jsonResponse(res, 403, { error: '传输状态未获授权或会话已失效' });
        return jsonResponse(res, 200, {
          ok: true, transferId: state.manifest.transferId, state: state.state, error: state.error || '',
          received: state.state === 'accepted' ? [...state.received] : undefined,
          targetDir: state.state === 'completed' ? state.targetDir : undefined,
        });
      }
      if (req.method === 'POST' && url.pathname.startsWith('/api/transfer/cancel/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/transfer/cancel/'.length));
        const state = sessions.get(id);
        if (!state || !authorize(state.manifest, bearer, req)) return jsonResponse(res, 403, { error: '取消未获授权' });
        const result = cancel(id);
        return jsonResponse(res, result.ok ? 200 : 409, result);
      }
      if (req.method === 'POST' && url.pathname === '/api/transfer/decision') return jsonResponse(res, 403, { error: '接收决定必须在接收端本机确认' });
      if (req.method === 'POST' && parts[0] === 'transfer' && parts[2] === 'chunk') {
        const id = parts[1];
        const state = getSession(id);
        const index = Number(req.headers['x-chunk-index']);
        if (!SAFE_ID.test(id) || !state || !authorize(state.manifest, bearer, req) || !Number.isInteger(index) || index < 0 || index >= state.manifest.chunkCount) {
          return jsonResponse(res, 403, { error: '分块未获授权' });
        }
        if (state.state !== 'accepted') {
          req.resume();
          if (state.state === 'completed') return jsonResponse(res, 200, { ok: true, missing: [], completed: true });
          return jsonResponse(res, state.state === 'cancelled' ? 403 : 409, { error: '接收会话状态已变化', cancelled: state.state === 'cancelled' });
        }
        const size = Math.min(state.manifest.chunkSize, state.manifest.size - index * state.manifest.chunkSize);
        if (Number(req.headers['content-length']) !== size) return jsonResponse(res, 400, { error: '分块大小无效' });
        if (state.received.has(index)) {
          req.resume();
          return jsonResponse(res, 200, { ok: true, missing: missingChunks(state) });
        }
        if (state.activeWrites?.size || state.preparingWrite) {
          req.resume();
          return jsonResponse(res, 409, { error: '正在写入上一个分块' });
        }
        state.preparingWrite = true;
        state.updatedAt = Date.now();
        state.encrypted = state.encrypted !== false && Boolean(req.socket?.encrypted);
        const tmp = partFile(id);
        let out;
        try {
          const stored = await fs.promises.lstat(tmp).catch((error) => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          if (stored && (!stored.isFile() || stored.size !== state.manifest.size)) {
            req.resume();
            return jsonResponse(res, 409, { error: '接收暂存已变化' });
          }
          if (!stored) {
            const fd = await fs.promises.open(tmp, 'wx');
            try { await fd.truncate(state.manifest.size); } finally { await fd.close(); }
          }
          if (state.state !== 'accepted') {
            req.resume();
            if (state.state === 'cancelled') {
              await fs.promises.unlink(tmp).catch(() => {});
              return jsonResponse(res, 409, { error: '传输已取消', cancelled: true });
            }
            return jsonResponse(res, 409, { error: '接收会话状态已变化' });
          }
          out = fs.createWriteStream(tmp, { flags: 'r+', start: index * state.manifest.chunkSize });
          state.activeWrites ||= new Set();
          state.activeWrites.add(out);
        } finally {
          state.preparingWrite = false;
        }
        out.on('close', () => { state.activeWrites.delete(out); if (state.state === 'cancelled') { try { fs.unlinkSync(tmp); } catch { /* ignore */ } jsonResponse(res, 409, { error: '传输已取消', cancelled: true }); } });
        req.on('aborted', () => out.destroy());
        req.pipe(out);
        out.on('finish', async () => {
          try {
            if (state.state === 'cancelled') return jsonResponse(res, 409, { error: '传输已取消', cancelled: true });
            if (!state.received.has(index)) state.receivedBytes = (state.receivedBytes || 0) + size;
            markChunk(state, index);
            state.activeWrites.delete(out);
            state.updatedAt = Date.now();
            const missing = missingChunks(state);
            if (!missing.length) state.state = 'verifying';
            taskManager.get(receiveTaskId(id))?.update({ state: state.state, done: state.receivedBytes || 0, total: state.manifest.size });
            checkpoint(state);
            if (missing.length) return jsonResponse(res, 200, { ok: true, missing });
            const digest = await hashFile(tmp);
            if (digest !== String(state.manifest.sha256 || '').toLowerCase()) throw new Error('文件校验失败');
            await fs.promises.mkdir(state.targetDir, { recursive: true });
            const targetFile = await finalizeReceived?.({ tmp, state, availableTarget }) ?? await saveReceivedFile(tmp, state);
            state.state = 'completed';
            state.targetFile = targetFile;
            finishReceive(id, 'completed');
            try { checkpoint(state); } catch { /* The file was saved. Never mark a completed write as failed. */ }
            try { onResult?.(state); } catch { /* 通知失败不影响会话 */ }
            return jsonResponse(res, 200, { ok: true, missing: [], completed: true, targetFile });
          } catch (error) {
            state.state = 'failed';
            state.error = String(error.message || error);
            finishReceive(id, 'failed', state.error);
            try { journal?.remove(id); } catch { /* stale journal is still subject to expiry */ }
            try { onResult?.(state); } catch { /* 通知失败不影响会话 */ }
            try { fs.unlinkSync(tmp); } catch { /* 暂存文件已清理 */ }
            return jsonResponse(res, 400, { error: state.error });
          }
        });
        out.on('error', () => jsonResponse(res, 500, { error: '写入失败' }));
        return;
      }
      return jsonResponse(res, 404, { error: 'not found' });
    } catch (error) { return jsonResponse(res, 400, { error: String(error.message || error) }); }
  });
  function canAccept(id) {
    const state = getSession(id);
    return state?.state === 'offered' && authorize(state.manifest, state.offerToken, null);
  }
  function decide(transferId, accepted, targetDir, token) {
    const state = getSession(transferId);
    if (!state) return { ok: false, reasonCode: 'SESSION_NOT_FOUND' };
    if (state.state === 'expired') return { ok: false, reasonCode: 'OFFER_EXPIRED' };
    if (state.state !== 'offered') return { ok: false, reasonCode: 'SESSION_ALREADY_DECIDED' };
    if (!accepted) { cancel(transferId); return { ok: true, state: state.state }; }
    if (!targetDir || !authorize(state.manifest, token, null)) return { ok: false, reasonCode: 'DECISION_NOT_AUTHORIZED' };
    if (quotaBytes() > 0) {
      sweep();
      const { used, reserved, limit } = cacheStats();
      if (used + reserved + state.manifest.size > limit) return { ok: false, error: 'P2P 接收缓存配额不足' };
    }
    state.state = 'accepted';
    state.updatedAt = Date.now();
    state.targetDir = path.resolve(String(targetDir));
    state.token = String(token);
    try { checkpoint(state); }
    catch (error) {
      state.state = 'offered';
      state.targetDir = '';
      return { ok: false, error: `无法保存接收会话：${error.message}` };
    }
    trackReceive(state);
    try { onOfferResolved?.(transferId, 'handled'); } catch { /* 通知失败不影响会话 */ }
    return { ok: true, state: state.state };
  }
  return new Promise((resolve, reject) => {
    const listen = (candidate) => {
      const onError = (error) => { if (error.code === 'EADDRINUSE' && candidate < port + 10) return listen(candidate + 1); reject(error); };
      server.once('error', onError);
      server.listen(candidate, host, () => resolve({
        server,
        port: server.address().port,
        host,
        root,
        sessions,
        getSession,
        canAccept,
        decide,
        cancel,
        sweep,
        cacheStats,
        close: () => new Promise((done) => {
          for (const id of sessions.keys()) finishReceive(id, 'closed');
          server.close(done);
        }),
      }));
    };
    listen(port);
  });
}
module.exports = { startTransferServer, SAFE_ID, validManifest };
