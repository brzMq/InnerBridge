module.exports = function registerRemoteFsIpc({
  ipcMain,
  remoteFsService,
  dialog,
  getDiscovery = () => null,
  trustedDevicePublicKey = () => null,
}) {
  ipcMain.handle('remoteFs:getConfig', () => remoteFsService.getConfig());
  ipcMain.handle('remoteFs:addRoot', (_event, input) => remoteFsService.addRoot(input || {}));
  ipcMain.handle('remoteFs:updateRoot', (_event, input) => remoteFsService.updateRoot(input?.id, input?.patch || {}));
  ipcMain.handle('remoteFs:removeRoot', (_event, id) => remoteFsService.removeRoot(id));
  ipcMain.handle('remoteFs:pickRootDir', async () => {
    const res = await dialog.showOpenDialog({ properties: ['openDirectory'], title: '选择允许远程浏览的目录' });
    if (res.canceled || !res.filePaths?.[0]) return null;
    return res.filePaths[0];
  });
  ipcMain.handle('remoteFs:toggleFavorite', (_event, fav) => remoteFsService.toggleFavorite(fav || {}));
  ipcMain.handle('remoteFs:roots', (_event, device) => remoteFsService.listRemoteRoots(device));
  ipcMain.handle('remoteFs:list', (_event, input) => remoteFsService.listRemoteDir(input?.device, input?.rootId, input?.relPath || ''));
  ipcMain.handle('remoteFs:search', (_event, input) => remoteFsService.searchRemote(input?.device, input?.rootId, input || {}));
  ipcMain.handle('remoteFs:searchAll', (_event, input = {}) => {
    const discovered = getDiscovery()?.list?.() || [];
    const filterId = String(input?.deviceId || '').trim();
    const peers = discovered.filter((d) =>
      d?.presence?.online &&
      trustedDevicePublicKey(d.deviceId) &&
      (!filterId || d.deviceId === filterId));
    return remoteFsService.searchAllDevices(peers, input || {});
  });
  ipcMain.handle('remoteFs:stat', (_event, input) => remoteFsService.statRemote(input?.device, input?.rootId, input?.relPath || ''));
  ipcMain.handle('remoteFs:preview', (_event, input) => remoteFsService.previewRemote(input?.device, input?.rootId, input?.relPath || ''));
  ipcMain.handle('remoteFs:download', async (_event, input) => {
    const defaultName = String(input?.fileName || 'download').replace(/[\\/:*?"<>|]/g, '_');
    const save = await dialog.showSaveDialog({ defaultPath: defaultName, title: '保存远程文件' });
    if (save.canceled || !save.filePath) return { ok: false, canceled: true };
    return remoteFsService.downloadRemoteFile(input?.device, input?.rootId, input?.relPath || '', save.filePath, {
      fileName: defaultName,
      expectedSize: Number(input?.size) || 0,
    });
  });
  ipcMain.handle('remoteFs:upload', async (_event, input) => {
    let localPath = String(input?.localPath || '');
    if (!localPath) {
      const open = await dialog.showOpenDialog({ properties: ['openFile'], title: '选择要上传的文件' });
      if (open.canceled || !open.filePaths?.[0]) return { ok: false, canceled: true };
      localPath = open.filePaths[0];
    }
    return remoteFsService.uploadLocalFile(input?.device, input?.rootId, input?.relPath || '', localPath);
  });
};
