module.exports = function registerDiagnostics({ ipcMain, diagnosticsService }) {
  ipcMain.handle('diagnostics:device', (_event, device = {}) => diagnosticsService.diagnoseDevice(device));
};
