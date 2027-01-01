const { peerFetch } = require('./peer-transport');
const { createRateLimiter } = require('../core/rate-limiter');

module.exports = function registerFiles(context) {
  const {
    ipcMain, transferSettings, path, fs, loadSettings, saveSettings, dialog,
    transferJournal, loadJSON, TRANSFER_HISTORY_FILE, logEvent, saveJSON,
    trustedDevicePublicKey, loadOrCreateIdentity, DATA_DIR, crypto, fileJob, IS_WIN,
    fingerprint, notifications, shell,
  } = context;
  const rateLimiter = createRateLimiter({ bytesPerSecond: Math.round((transferSettings().speedLimitMBps || 0) * 1024 * 1024) });
  ipcMain.handle('transfer:info', () => ({ port: context.transferServer?.port || null, localOnly: false, host: context.transferServer?.host || '0.0.0.0', root: context.transferServer?.root || transferSettings().cacheDir }));
  ipcMain.handle('transfer:getSettings', () => transferSettings());
  ipcMain.handle('transfer:setSettings', (_e, patch = {}) => {
    const current = transferSettings();
    const rawSpeed = patch.speedLimitMBps === undefined ? current.speedLimitMBps : Number(patch.speedLimitMBps);
    const speedLimitMBps = Number.isFinite(rawSpeed) && rawSpeed > 0 ? Math.min(1000, rawSpeed) : 0;
    const next = {
      compressFolders: patch.compressFolders === undefined ? current.compressFolders : Boolean(patch.compressFolders),
      cacheDir: patch.cacheDir ? path.resolve(String(patch.cacheDir)) : current.cacheDir,
      speedLimitMBps,
      autoResume: patch.autoResume === undefined ? current.autoResume : Boolean(patch.autoResume),
    };
    fs.mkdirSync(next.cacheDir, { recursive: true });
    const settings = loadSettings();
    settings.transferCompressFolders = next.compressFolders;
    settings.transferCacheDir = next.cacheDir;
    settings.transferSpeedLimitMBps = next.speedLimitMBps;
    settings.transferAutoResume = next.autoResume;
    saveSettings(settings);
    rateLimiter.setLimit(Math.round(next.speedLimitMBps * 1024 * 1024));
    return { ok: true, ...next, restartRequired: next.cacheDir !== (context.transferServer?.root || current.cacheDir) };
  });
  ipcMain.handle('transfer:selectCacheDir', async () => {
    const picked = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: '选择 P2P 传输缓存目录', defaultPath: transferSettings().cacheDir });
    return picked.canceled ? null : picked.filePaths[0] || null;
  });
  ipcMain.handle('transfer:selectReceiveDir', async (_e, defaultPath = '') => {
    const picked = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: '选择默认自动接收目录',
      defaultPath: defaultPath || undefined,
    });
    return picked.canceled ? null : picked.filePaths[0] || null;
  });
  ipcMain.handle('transfer:setAutoReceive', (_e, { deviceId, enabled, dir, maxSizeMB, remove = false } = {}) => {
    const id = String(deviceId || '').trim();
    if (!id) return { ok: false, error: '设备 ID 无效' };
    const settings = loadSettings();
    const map = { ...(settings.transferAutoReceive || {}) };
    if (remove) {
      delete map[id];
      settings.transferAutoReceive = map;
      saveSettings(settings);
      logEvent('info', 'transfer', `已移除设备 ${id} 的自动接收规则`);
      return { ok: true, ...transferSettings() };
    }
    const existing = map[id] || {};
    const targetDir = dir !== undefined ? (dir ? path.resolve(String(dir)) : '') : (existing.dir || '');
    const wantEnabled = enabled === undefined ? Boolean(existing.enabled) : Boolean(enabled);
    if (wantEnabled) {
      if (!trustedDevicePublicKey(id)) return { ok: false, error: '仅可对已配对的信任设备开启自动接收' };
      if (!targetDir) return { ok: false, error: '请先选择默认接收目录' };
      try {
        fs.mkdirSync(targetDir, { recursive: true });
      } catch (err) {
        return { ok: false, error: `无法创建接收目录：${err.message}` };
      }
    }
    let nextMaxMB = existing.maxSizeMB === undefined ? 500 : existing.maxSizeMB;
    if (maxSizeMB !== undefined) {
      const parsed = Math.floor(Number(maxSizeMB));
      nextMaxMB = Number.isFinite(parsed) ? Math.max(0, Math.min(102400, parsed)) : 500;
    }
    map[id] = {
      enabled: wantEnabled,
      dir: targetDir,
      maxSizeMB: nextMaxMB,
    };
    settings.transferAutoReceive = map;
    saveSettings(settings);
    logEvent('info', 'transfer', wantEnabled
      ? `已开启设备 ${id} 自动接收 → ${targetDir}（上限 ${nextMaxMB > 0 ? `${nextMaxMB} MB` : '不限'}）`
      : `已更新设备 ${id} 自动接收规则（未启用）`);
    return { ok: true, ...transferSettings() };
  });
  ipcMain.handle('transfer:selectFile', async (_e, kind = '') => {
    const folderOnly = kind === 'folder';
    const picked = await dialog.showOpenDialog({ properties: [folderOnly ? 'openDirectory' : 'openFile'], title: folderOnly ? '选择要传输的文件夹' : '选择要传输的文件' });
    if (picked.canceled || !picked.filePaths[0]) return null;
    const file = picked.filePaths[0];
    const stat = await fs.promises.stat(file);
    if (stat.isDirectory()) return { path: file, name: path.basename(file), kind: 'folder', size: 0, sha256: null };
    const sha256 = await fileJob('hashFile', { file });
    return { path: file, name: path.basename(file), kind: 'file', size: stat.size, sha256 };
  });

  // ---- P2P 传输：发送 / 接收 / 状态（仅可信设备，无文件大小限制，分块流式） ----
  const transferSends = new Map(); // transferId -> 发送进度
  const sendJournal = transferJournal('send');
  const finishedSendStates = new Set(['done', 'error', 'cancelled', 'unconfirmed']);
  for (const item of loadJSON(TRANSFER_HISTORY_FILE, [])) {
    if (item?.transferId && item?.name && finishedSendStates.has(item.state)) {
      transferSends.set(item.transferId, { ...item, file: { name: item.name }, sent: Number(item.sent) || 0, total: Number(item.total) || 0 });
    }
  }
  for (const saved of sendJournal?.load() || []) {
    if (!saved?.file?.path || !saved.token || !saved.peerKey || !saved.transferId) continue;
    const existing = transferSends.get(saved.transferId);
    if (existing && ['done', 'cancelled'].includes(existing.state)) continue;
    transferSends.set(saved.transferId, require('./transfer-runner').recoverSend(saved));
  }
  function checkpointSend(info) {
    try {
      if (['done', 'cancelled'].includes(info.state) || (info.state === 'error' && !info.retryInput)) sendJournal?.remove(info.transferId);
      else {
        const { controller: _controller, retrying: _retrying, ...data } = info;
        sendJournal?.save(info.transferId, data);
      }
    } catch (error) { logEvent('warn', 'transfer', `无法保存续传状态：${error.message}`); }
  }
  const saveTransferHistory = () => saveJSON(TRANSFER_HISTORY_FILE, [...transferSends.values()]
    .filter((item) => finishedSendStates.has(item.state))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 100)
    .map((item) => ({ transferId: item.transferId, name: item.file.name, peerDeviceId: item.peerDeviceId, peerName: item.peerName, state: item.state, sent: item.sent, total: item.total, error: item.error, createdAt: item.createdAt, encrypted: typeof item.encrypted === 'boolean' ? item.encrypted : null })));
  const TRANSFER_CHUNK = 5 * 1024 * 1024;
  // 发起传输：取挑战 → 构造 manifest → 提交 offer（含 token）
  async function offerTransfer({ targetAddress, targetPort = 49152, pairingPort = 7891, targetDeviceId, targetDeviceName, file } = {}) {
    if (!targetAddress || !targetDeviceId || !file?.path) return { ok: false, reasonCode: 'PARAMS_INVALID' };
    const peerKey = trustedDevicePublicKey(targetDeviceId);
    if (!peerKey) return { ok: false, reasonCode: 'UNTRUSTED', error: '目标设备未获信任' };
    const identity = loadOrCreateIdentity(path.join(DATA_DIR, 'device.json'), {});
    const transferId = `transfer_${crypto.randomBytes(12).toString('hex')}`;
    let real = file;
    try {
      // 文件夹默认用无压缩 tar 容器流式传输，接收端校验后还原目录；可在设置中改为 ZIP。
      if (file.kind === 'folder') {
        const { compressFolders, cacheDir } = transferSettings();
        const extension = compressFolders ? 'zip' : 'tar';
        const bundlePath = path.join(cacheDir, 'tmp', `${transferId}.${extension}`);
        await fs.promises.mkdir(path.dirname(bundlePath), { recursive: true });
        if (compressFolders) {
          await fileJob('command', { command: IS_WIN ? 'tar' : '/usr/bin/zip',
            args: IS_WIN ? ['-a', '-c', '-f', bundlePath, file.path] : ['-r', '-q', bundlePath, file.path], timeout: 600000 });
        } else {
          await fileJob('command', { command: IS_WIN ? 'tar' : '/usr/bin/tar', args: ['-cf', bundlePath, '-C', file.path, '.'], timeout: 600000 });
        }
        const st = await fs.promises.stat(bundlePath);
        real = { path: bundlePath, name: compressFolders ? `${file.name}.zip` : file.name, kind: 'folder', folderMode: compressFolders ? 'zip' : 'raw', temporary: true, size: st.size, sha256: await fileJob('hashFile', { file: bundlePath }) };
      }
      if (file.kind !== 'folder') {
        const stat = await fs.promises.stat(file.path);
        if (!stat.isFile()) throw new Error('源文件不存在或不是普通文件');
        real = { ...file, size: stat.size, sha256: await fileJob('hashFile', { file: file.path }) };
      }
      // 1) 挑战：对端只对已配对（可信公钥）设备签发
      const chResp = await peerFetch(`http://${targetAddress}:${Number(pairingPort)}/api/pair/transfer-challenge`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderId: identity.deviceId, transferId }),
      });
      const ch = await chResp.json();
      if (!chResp.ok || !ch.challenge) {
        if (real?.temporary) { try { fs.unlinkSync(real.path); } catch { /* ignore */ } }
        return { ok: false, reasonCode: chResp.status === 403 ? 'UNTRUSTED' : 'CHALLENGE_FAILED', error: ch.error };
      }
      // 2) manifest + offer（token 供分块/状态鉴权）
      const manifest = {
        transferId, senderId: identity.deviceId, receiverId: String(targetDeviceId),
        senderPublicKey: identity.identity?.publicKey || '',
        name: real.name, kind: real.kind, size: real.size,
        chunkSize: TRANSFER_CHUNK, chunkCount: Math.max(1, Math.ceil(real.size / TRANSFER_CHUNK)),
        sha256: real.sha256, folderMode: real.folderMode || '',
      };
      const token = crypto.randomBytes(24).toString('hex');
      const signedChallenge = require('../core/transfer').signTransferChallenge(
        ch.challenge,
        fs.readFileSync(path.join(DATA_DIR, 'device.json.private.pem'), 'utf8')
      );
      const offResp = await peerFetch(`http://${targetAddress}:${targetPort}/api/transfer/offer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ manifest, signedChallenge, senderName: identity.deviceName || identity.deviceId }),
      });
      const off = await offResp.json();
      if (!offResp.ok) {
        if (real?.temporary) { try { fs.unlinkSync(real.path); } catch { /* ignore */ } }
        return { ok: false, reasonCode: 'OFFER_REJECTED', error: off.error };
      }
      transferSends.set(transferId, { transferId, file: real, peerKey, peerFingerprint: fingerprint(peerKey), peerDeviceId: targetDeviceId, peerName: String(targetDeviceName || targetAddress).slice(0, 80), retryInput: { targetAddress, targetPort, pairingPort, targetDeviceId, targetDeviceName, file }, host: targetAddress, port: targetPort, token, state: 'queued', sent: 0, total: real.size, chunkCount: manifest.chunkCount, error: '', encrypted: typeof offResp.encrypted === 'boolean' ? offResp.encrypted : null, createdAt: Date.now() });
      // 3) 后台分块推送
      checkpointSend(transferSends.get(transferId));
      transferRunner.start(transferSends.get(transferId));
      return { ok: true, transferId, name: real.name, size: real.size, kind: real.kind };
    } catch (error) {
      if (real?.temporary) { try { fs.unlinkSync(real.path); } catch { /* ignore */ } }
      return { ok: false, reasonCode: 'FAILED', error: String(error?.message || error) };
    }
  }
  const transferRunner = require('./transfer-runner').createTransferRunner({
    chunkSize: TRANSFER_CHUNK,
    checkpoint: checkpointSend,
    rateLimiter,
    onFinish: (info) => {
      if (info.state === 'paused' && info.pauseReason !== 'manual') {
        const attempts = Number(info.autoResumeAttempts) || 0;
        const delayMs = Math.min(60000, 10000 * (2 ** Math.min(attempts, 3)));
        info.nextAutoResumeAt = Date.now() + delayMs;
      } else if (['done', 'error', 'cancelled'].includes(info.state)) {
        info.autoResumeAttempts = 0;
        info.nextAutoResumeAt = 0;
      }
      checkpointSend(info);
      if (info.state === 'done' || info.state === 'error') notifications.transferResult('send', info.transferId, info.file.name, info.error);
      saveTransferHistory();
    },
    onEvent: (level, message) => logEvent(level, 'transfer', message),
  });
  const autoResumeTimer = setInterval(() => {
    if (!transferSettings().autoResume) return;
    const now = Date.now();
    const peers = context.discoveryService?.list?.() || [];
    for (const item of transferSends.values()) {
      if (item.state !== 'paused' || item.pauseReason === 'manual' || item.controller || !item.token) continue;
      if ((Number(item.autoResumeAttempts) || 0) >= 8 || now < (item.nextAutoResumeAt || 0)) continue;
      if (!item.peerKey || trustedDevicePublicKey(item.peerDeviceId) !== item.peerKey) continue;
      if (!item.file?.path || !fs.existsSync(item.file.path)) continue;
      const peer = peers.find((device) => device.deviceId === item.peerDeviceId);
      if (!peer?.presence?.online || !peer.network?.preferredAddress) continue;
      if (peer.identity?.fingerprint && peer.identity.fingerprint !== item.peerFingerprint) continue;
      item.host = peer.network.preferredAddress;
      if (peer.services?.transfer?.port) item.port = peer.services.transfer.port;
      item.autoResumeAttempts = (Number(item.autoResumeAttempts) || 0) + 1;
      item.nextAutoResumeAt = now + 15000;
      logEvent('info', 'transfer', `检测到「${item.peerName || item.peerDeviceId}」在线，自动续传 ${item.file.name}（第 ${item.autoResumeAttempts} 次）`);
      checkpointSend(item);
      transferRunner.start(item, true);
    }
  }, 10000);
  autoResumeTimer.unref?.();
  require('./ipc-transfer')({
    ipcMain, offerTransfer, transferRunner, transferSends, trustedDevicePublicKey,
    getDiscovery: () => context.discoveryService, getServer: () => context.transferServer, checkpointSend,
  });
  ipcMain.handle('transfer:removeSend', (_e, transferId) => {
    const item = transferSends.get(String(transferId || ''));
    if (!item) return { ok: false, reasonCode: 'NOT_FOUND' };
    if (!finishedSendStates.has(item.state)) return { ok: false, reasonCode: 'TRANSFER_ACTIVE' };
    try { sendJournal?.remove(item.transferId); } catch { /* stale record expires automatically */ }
    transferSends.delete(item.transferId);
    saveTransferHistory();
    notifications?.dismissTransferFailure?.('send', item.transferId);
    return { ok: true };
  });
  // 接收端：待接收提议列表
  ipcMain.handle('transfer:listOffers', () => {
    if (!context.transferServer) return [];
    return [...context.transferServer.sessions.entries()]
      .map(([id]) => [id, context.transferServer.getSession(id)])
      .filter(([, st]) => !['cancelled', 'expired'].includes(st.state))
      .map(([id, st]) => ({ transferId: id, senderId: st.manifest.senderId, senderName: st.senderName, name: st.manifest.name, kind: st.manifest.kind, size: st.manifest.size, received: st.receivedBytes || 0, state: st.state, error: st.error || '', encrypted: typeof st.encrypted === 'boolean' ? st.encrypted : null }));
  });
  ipcMain.handle('transfer:openReceiveFolder', async (_event, id) => {
    const state = context.transferServer?.getSession(id);
    if (state?.state !== 'completed' || !state.targetDir) return { ok: false, error: '仅可打开已完成任务的接收目录' };
    const error = await shell.openPath(state.targetDir);
    return error ? { ok: false, error: `无法打开接收目录：${error}` } : { ok: true };
  });
  // 接收端：接受（选目录）/ 拒绝
  ipcMain.handle('transfer:decide', async (_e, { transferId, accept = false } = {}) => {
    if (!context.transferServer) return { ok: false, reasonCode: 'NO_SERVER' };
    const st = context.transferServer.getSession(transferId);
    if (!st) return { ok: false, reasonCode: 'SESSION_NOT_FOUND' };
    if (st.state === 'expired') return { ok: false, reasonCode: 'OFFER_EXPIRED', error: '接收请求已过期' };
    if (st.state !== 'offered') return { ok: false, reasonCode: 'SESSION_ALREADY_DECIDED', error: '请求已处理' };
    if (accept && !context.transferServer.canAccept(transferId)) return { ok: false, error: '设备信任已变化' };
    let dir = '';
    if (accept) {
      const picked = await dialog.showOpenDialog({ properties: ['openDirectory'], title: '选择接收目录' });
      if (picked.canceled || !picked.filePaths[0]) return { ok: false, reasonCode: 'CANCELLED' };
      dir = picked.filePaths[0];
    }
    const result = context.transferServer.decide(String(transferId), accept, dir, st.offerToken);
    if (result.ok && accept) logEvent('info', 'transfer', `已接受 ${st.senderName} 的传输「${st.manifest.name}」→ ${dir}`);
    if (result.ok && !accept) logEvent('info', 'transfer', `已拒绝 ${st.senderName} 的传输「${st.manifest.name}」`);
    return result;
  });
  // 任意一端查询状态
  ipcMain.handle('transfer:status', (_e, transferId) => {
    const id = String(transferId || '');
    const st = context.transferServer?.sessions?.get(id);
    const sd = transferSends.get(id);
    return {
      server: st ? { state: st.state, targetDir: st.state === 'completed' ? st.targetDir : undefined, targetFile: st.state === 'completed' ? st.targetFile : undefined, error: st.error || '', encrypted: typeof st.encrypted === 'boolean' ? st.encrypted : null } : null,
      send: sd ? { state: sd.state, sent: sd.sent, total: sd.total, error: sd.error, encrypted: typeof sd.encrypted === 'boolean' ? sd.encrypted : null } : null,
    };
  });

  return { offerTransfer };
};
