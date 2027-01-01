module.exports = function registerCache(context) {
  const {
    syncService, ipcMain, sweepCaches, CACHE_DEFAULTS, saveSettings, loadSettings,
  } = context;
  const cacheStats = async () => ({
    limits: context.cacheLimits, chat: context.chatInfo?.cacheStats() || null, transfer: context.transferServer?.cacheStats() || null,
    versions: await syncService.cacheStats(),
  });
  ipcMain.handle('cache:stats', cacheStats);
  ipcMain.handle('cache:sweep', async () => { await sweepCaches(); return cacheStats(); });
  ipcMain.handle('cache:limits', async (_event, values) => {
    const next = {};
    for (const key of Object.keys(CACHE_DEFAULTS)) {
      const value = values?.[key];
      if (!Number.isSafeInteger(value) || value < 0 || value > 1048576) throw new Error('配额须为 0 到 1048576 MiB 的整数');
      next[key] = value;
    }
    saveSettings({ ...loadSettings(), cacheLimits: next });
    context.cacheLimits = next;
    return cacheStats();
  });
};
