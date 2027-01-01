const { taskManager } = require('../core/task-manager.mjs');

module.exports = function registerTasks({ ipcMain, shell }) {
  ipcMain.handle('tasks:snapshot', () => ({
    active: taskManager.list({ activeOnly: true }),
    history: taskManager.history(50),
  }));
  ipcMain.handle('tasks:cancel', (_e, id) => {
    const ok = taskManager.cancel(String(id || ''));
    return ok ? { ok: true } : { ok: false, error: '任务已结束或无法取消' };
  });
  ipcMain.handle('tasks:revealFile', async (_e, id) => {
    const row = taskManager.snapshot(String(id || ''));
    if (!row || row.kind !== 'remote-dl' || row.state !== 'done' || !row.meta?.destPath) {
      return { ok: false, error: '仅可打开已完成远程下载的文件位置' };
    }
    shell.showItemInFolder(row.meta.destPath);
    return { ok: true };
  });
};
