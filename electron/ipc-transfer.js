const { taskManager } = require('../core/task-manager.mjs');

module.exports = function registerTransfer({
  ipcMain, offerTransfer, transferRunner, transferSends, trustedDevicePublicKey,
  getDiscovery, getServer, checkpointSend,
}) {
  ipcMain.handle('transfer:pause', (_e, id) => transferRunner.pause(transferSends.get(String(id))));
  ipcMain.handle('transfer:offer', (_e, input) => offerTransfer(input));
  ipcMain.handle('transfer:cancel', (_e, id) => transferRunner.cancel(transferSends.get(String(id))));
  const sameTrustedPeer = (item) => Boolean(item?.peerKey && trustedDevicePublicKey(item.peerDeviceId) === item.peerKey);
  ipcMain.handle('transfer:checkResult', (_e, id) => {
    const item = transferSends.get(String(id));
    return sameTrustedPeer(item) ? transferRunner.checkResult(item) : { ok: false, error: '设备信任已变化，请核对接收端' };
  });
  ipcMain.handle('transfer:resume', (_e, id) => {
    const item = transferSends.get(String(id));
    if (!item || item.state !== 'paused' || item.controller || !sameTrustedPeer(item)) return { ok: false, error: '续传授权已失效，请重新配对或发起传输' };
    const peer = getDiscovery()?.list().find((device) => device.deviceId === item.peerDeviceId);
    if (peer?.identity?.fingerprint && peer.identity.fingerprint !== item.peerFingerprint) {
      return { ok: false, error: '设备身份已变化，请重新核对并配对' };
    }
    if (peer?.presence?.online && peer.network?.preferredAddress && peer.services?.transfer?.port) {
      item.host = peer.network.preferredAddress;
      item.port = peer.services.transfer.port;
    }
    item.pauseReason = '';
    item.autoResumeAttempts = 0;
    item.nextAutoResumeAt = 0;
    checkpointSend(item);
    transferRunner.start(item, true);
    return { ok: true };
  });
  ipcMain.handle('transfer:cancelReceive', (_e, id) => getServer()?.cancel(String(id)) || { ok: false, error: '服务未启动' });
  ipcMain.handle('transfer:retry', async (_e, id) => {
    const item = transferSends.get(String(id));
    if (!item || !['error', 'cancelled'].includes(item.state) || !item.retryInput || item.controller || item.retrying) return { ok: false, error: '请重新选择文件后发送' };
    if (!sameTrustedPeer(item)) return { ok: false, error: '设备信任已变化，请重新选择设备' };
    item.retrying = true;
    try {
      const peer = getDiscovery()?.list().find(device => device.deviceId === item.peerDeviceId);
      if (peer?.identity?.fingerprint && peer.identity.fingerprint !== item.peerFingerprint) {
        return { ok: false, error: '设备身份已变化，请重新核对并配对' };
      }
      const input = { ...item.retryInput };
      if (peer?.presence?.online && peer.network?.preferredAddress) {
        input.targetAddress = peer.network.preferredAddress;
        input.targetPort = peer.services?.transfer?.port || input.targetPort;
        input.pairingPort = peer.services?.pairing?.port || input.pairingPort;
      }
      const result = await offerTransfer(input);
      if (result.ok) {
        item.retryInput = null;
        checkpointSend(item);
      }
      return result;
    } finally { item.retrying = false; }
  });
  // 本机发送任务进度
  ipcMain.handle('transfer:sends', () => [...transferSends.entries()].map(([id, s]) => ({ transferId: id, name: s.file.name, peerDeviceId: s.peerDeviceId, peerName: s.peerName, state: s.state, pauseReason: s.pauseReason || '', sent: s.sent, total: s.total, error: s.error, createdAt: s.createdAt, bytesPerSecond: s.bytesPerSecond || 0, remainingSeconds: s.remainingSeconds || 0, canRetry: !!s.retryInput && !s.controller, canResume: s.state === 'paused' && !!s.token, canCheckResult: !!s.token && s.state === 'unconfirmed' })).sort((a, b) => b.createdAt - a.createdAt));
  // 统一任务管理器快照（只读）
  ipcMain.handle('tasks:snapshot', () => ({
    active: taskManager.list({ activeOnly: true }),
    history: taskManager.history(50),
  }));
};
