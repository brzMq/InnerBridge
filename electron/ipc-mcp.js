module.exports = function registerMcp({ ipcMain, mcpService }) {
  ipcMain.handle('mcp:status', () => mcpService.status());
  ipcMain.handle('mcp:configure', (_event, patch = {}) => mcpService.configure(patch));
  ipcMain.handle('mcp:getToken', () => mcpService.getToken());
  ipcMain.handle('mcp:rotateToken', () => mcpService.rotateToken());
  ipcMain.handle('mcp:snippets', () => mcpService.getSnippets());
};
