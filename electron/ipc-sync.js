const fs = require('fs');

async function runWithChangeInfo(fn) {
  try {
    return await fn();
  } catch (error) {
    if (error?.code === 'SYNC_SOURCE_CHANGED') {
      return {
        ok: false,
        code: error.code,
        error: error.message,
        changedFiles: Array.isArray(error.changedFiles) ? error.changedFiles : [],
        configChanged: Boolean(error.configChanged),
      };
    }
    throw error;
  }
}

module.exports = function registerSync({ ipcMain, syncService, notifications, dialog }) {
  ipcMain.handle('sync:state', () => syncService?.getState() || null);
  ipcMain.handle('sync:task:add', async (_e, patch = {}, invitationId) => {
    if (invitationId) {
      const invite = notifications.activeInvitation(invitationId);
      if (!invite) throw new Error('同步邀请已失效，请对端重新发送');
      if (!String(patch.localRoot || '').trim()) throw new Error('请选择本机从端目录');
      const task = syncService.listTasks().find((item) => item.role === 'slave' && item.peerDeviceId === invite.peerDeviceId && item.pairKey === invite.pairKey)
        || syncService.addTask({ ...patch, role: 'slave', pairKey: invite.pairKey, peerDeviceId: invite.peerDeviceId, peerAddress: invite.peerAddress, peerPort: invite.peerPort });
      notifications.completeInvitation(invitationId);
      return task;
    }
    const task = syncService.addTask(patch);
    if (task.role !== 'master' || !task.peerDeviceId || !task.peerAddress) return task;
    const invitation = await syncService.inviteTask(task.id);
    return { ...task, invitation };
  });
  ipcMain.handle('sync:task:invite', (_e, id) => syncService.inviteTask(id));
  ipcMain.handle('sync:task:update', (_e, { id, patch = {} } = {}) => syncService.updateTask(id, patch));
  ipcMain.handle('sync:task:appendIgnore', (_e, { id, rules = [] } = {}) => syncService.appendIgnoreRules(id, rules));
  ipcMain.handle('sync:task:remove', (_e, id) => syncService.removeTask(id));
  ipcMain.handle('sync:task:start', (_e, { id, token } = {}) => runWithChangeInfo(() => syncService.startReviewed(id, token)));
  ipcMain.handle('sync:task:stop', (_e, id) => syncService.stopTask(id));
  ipcMain.handle('sync:task:swapRoles', (_e, id) => syncService.swapRoles(id));
  ipcMain.handle('sync:task:runNow', (_e, { id, token } = {}) => runWithChangeInfo(() => syncService.runReviewed(id, token)));
  ipcMain.handle('sync:task:checkIntegrity', (_e, id) => syncService.checkIntegrity(id));
  ipcMain.handle('sync:task:cancelIntegrity', (_e, id) => syncService.cancelIntegrity(id));
  ipcMain.handle('sync:task:cancelPreview', (_e, id) => syncService.cancelPreview(id));
  ipcMain.handle('sync:task:preview', (_e, id) => runWithChangeInfo(() => syncService.previewTask(id)));
  ipcMain.handle('sync:task:versions', (_e, id) => syncService.versions(id));
  ipcMain.handle('sync:task:restoreVersion', (_e, { id, version, path: rel } = {}) => syncService.restoreVersion(id, version, rel));
  ipcMain.handle('sync:task:resetIndex', (_e, id) => syncService.resetIndex(id));
  ipcMain.handle('sync:task:trash', (_e, id) => syncService.trash(id));
  ipcMain.handle('sync:task:restore', (_e, { id, stamp, path: rel } = {}) => syncService.restore(id, { stamp, path: rel }));
  ipcMain.handle('sync:task:purgeTrash', (_e, { id, ...opts } = {}) => syncService.purgeTrash(id, opts));
  ipcMain.handle('sync:pickDir', async () => {
    const picked = await dialog.showOpenDialog({ properties: ['openDirectory'], title: '选择同步目录' });
    return picked.canceled || !picked.filePaths[0] ? null : picked.filePaths[0];
  });
  // 列出目录一级条目（供忽略规则可视化选择；只读，不进入子目录）
  ipcMain.handle('sync:listDir', async (_e, dir = '') => {
    try {
      const entries = await fs.promises.readdir(String(dir || ''), { withFileTypes: true });
      return entries.map((e) => ({ name: e.name, isDir: e.isDirectory() }));
    } catch {
      return [];
    }
  });
};
