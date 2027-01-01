const { EASYTIER_RELEASE_URL, COMMUNITY_RELAY_DEFAULT } = require('./easytier-manifest');

module.exports = function registerEasyTier({ ipcMain, easytierService, dialog, shell }) {
  ipcMain.handle('easytier:status', () => easytierService.status());
  ipcMain.handle('easytier:refresh', () => easytierService.refresh(true));
  ipcMain.handle('easytier:enable', (_event, value) => easytierService.setEnabled(value === true));
  ipcMain.handle('easytier:configure', (_event, patch = {}) => easytierService.configure(patch));
  ipcMain.handle('easytier:generateNetwork', () => easytierService.generateNetwork());
  ipcMain.handle('easytier:getSecret', () => easytierService.getSecret());
  ipcMain.handle('easytier:install', () => easytierService.install());
  ipcMain.handle('easytier:cancelInstall', () => easytierService.cancelInstall());
  ipcMain.handle('easytier:importPackage', async () => {
    const picked = await dialog.showOpenDialog({
      properties: ['openFile'],
      title: '选择官方 EasyTier 压缩包（ZIP）',
      filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }],
    });
    if (picked.canceled || !picked.filePaths[0]) return { ok: false, cancelled: true };
    return easytierService.importPackage(picked.filePaths[0]);
  });
  ipcMain.handle('easytier:releasePage', () => shell.openExternal(EASYTIER_RELEASE_URL));
  ipcMain.handle('easytier:communityRelay', () => COMMUNITY_RELAY_DEFAULT);
  ipcMain.handle('easytier:testConnectivity', () => easytierService.testConnectivity());
};
