/**
 * InnerBridge 主进程（应用协调层）
 * Windows 端：SMB 共享管理（electron/windows-share-service.js）
 * macOS 端：聚合挂载管理（electron/mac-mount-service.js）
 */
const { app, BrowserWindow, ipcMain, dialog, nativeTheme, Menu, safeStorage, shell, session, net: electronNet, Notification, clipboard, ClipboardItem, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const dgram = require('dgram');
const crypto = require('crypto');

const { loadOrCreateIdentity, fingerprint } = require('../core/device-identity');
const { signChallenge } = require('../core/light-auth');
const { createRevocation, signRevocation } = require('../core/revocation');
const { resolveAdvertisedCapabilities } = require('../core/capability-resolver');
const { startDiscovery } = require('./discovery-service');
const { fileJob } = require('./file-jobs');
const { hashFile } = require('../core/transfer');
const { DEFAULT_PORTS, RANGES, normalizeServicePorts, describePort } = require('../core/service-health');
const { isMountPointMounted } = require('./smb-mount');
const { storageStats, storageStatsAsync, clearChatStorage, clearChatStorageAsync } = require('./chat-storage');
const { createAppStorage } = require('./app-storage');
const { wrapIpcHandle } = require('./ipc-error-logger');
const {
  createWindowsShareService,
  genPassword,
  cleanShareName,
  toShareName,
  assertLocalPath,
} = require('./windows-share-service');
const { createMacMountService } = require('./mac-mount-service');
const {
  createServiceBootstrap,
  getLocalIPs,
  listPhysicalNics,
} = require('./service-bootstrap');

const PLATFORM = process.platform; // win32 | darwin
const IS_WIN = PLATFORM === 'win32';
const IS_MAC = PLATFORM === 'darwin';

const storage = createAppStorage({ app, BrowserWindow, safeStorage, IS_WIN });
const winShares = createWindowsShareService({
  IS_WIN,
  runCmd: storage.runCmd,
  loadSettings: storage.loadSettings,
  saveSettings: storage.saveSettings,
  loadShares: storage.loadShares,
  logEvent: storage.logEvent,
});
const macMounts = createMacMountService({
  IS_MAC,
  DATA_DIR: storage.DATA_DIR,
  runCmd: storage.runCmd,
  loadMounts: storage.loadMounts,
});

let mainWindow = null;
let notifications = null;
let notificationTimer = null;
let cacheTimer = null;

const services = createServiceBootstrap({
  app,
  safeStorage,
  session,
  electronNet,
  PLATFORM,
  IS_WIN,
  IS_MAC,
  storage,
  winShares,
  getMainWindow: () => mainWindow,
  getNotifications: () => notifications,
});

// ---------- 单实例锁（防止多开导致聊天端口/配置竞争） ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
}
process.on('uncaughtException', (err) => {
  storage.logEvent('error', 'app', `主进程未捕获异常：${err?.stack || err?.message || err}`);
});
process.on('unhandledRejection', (reason) => {
  storage.logEvent('error', 'app', `主进程未处理的 Promise 拒绝：${reason?.stack || reason?.message || reason}`);
});
app.on('second-instance', () => {
  storage.logEvent('warn', 'app', '检测到第二实例，聚焦已有窗口');
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

// ---------- IPC 注册 ----------
function registerIpc() {
  const {
    DATA_DIR, LOG_DIR, LOG_FILE, CHAT_MESSAGES_FILE, CHAT_IMAGES_DIR, CHAT_FILES_DIR, TRANSFER_HISTORY_FILE,
    CACHE_DEFAULTS, logBuffer, logEvent, runCmd, loadJSON, saveJSON, loadShares, saveShares,
    loadMounts, saveMounts, loadSettings, saveSettings, transferSettings, transferJournal,
  } = storage;

  wrapIpcHandle(ipcMain, { logEvent, recentLogs: () => logBuffer });

  services.initCoreServices();

  require('./ipc-easytier')({
    ipcMain,
    easytierService: services.easytierService,
    dialog,
    shell,
  });

  require('./ipc-diagnostics')({
    ipcMain,
    diagnosticsService: services.diagnosticsService,
  });

  require('./ipc-remote-fs')({
    ipcMain,
    remoteFsService: services.remoteFsService,
    dialog,
    getDiscovery: () => services.discoveryService,
    trustedDevicePublicKey: services.trustedDevicePublicKey,
  });

  require('./ipc-mcp')({
    ipcMain,
    mcpService: services.mcpService,
  });

  require('./ipc-tasks')({
    ipcMain,
    shell,
  });

  notifications = require('./ipc-notifications')({
    loadSettings, Notification, ipcMain, saveSettings, path, DATA_DIR, logEvent,
    trustedDevicePublicKey: services.trustedDevicePublicKey,
    get mainWindow() { return mainWindow; },
    get pairingServer() { return services.pairingServer; },
    get transferServer() { return services.transferServer; },
  });
  notificationTimer = setInterval(() => notifications.sweep(), 2000);
  notificationTimer.unref();

  require('./ipc-cache')({
    syncService: services.syncService,
    ipcMain,
    sweepCaches: services.sweepCaches,
    CACHE_DEFAULTS,
    saveSettings,
    loadSettings,
    get cacheLimits() { return storage.getCacheLimits(); },
    set cacheLimits(value) { storage.setCacheLimits(value); },
    get chatInfo() { return services.chatInfo; },
    get transferServer() { return services.transferServer; },
  });

  const filesApi = require('./ipc-files')({
    ipcMain, transferSettings, path, fs, loadSettings, saveSettings, dialog, hashFile,
    transferJournal, loadJSON, TRANSFER_HISTORY_FILE, logEvent, saveJSON,
    trustedDevicePublicKey: services.trustedDevicePublicKey,
    loadOrCreateIdentity, DATA_DIR, crypto, fileJob, IS_WIN,
    fingerprint, notifications, shell,
    get transferServer() { return services.transferServer; },
    get discoveryService() { return services.discoveryService; },
  });
  services.setOfferTransfer(filesApi?.offerTransfer);

  require('./ipc-devices')({
    ipcMain, normalizeServicePorts, loadSettings, saveSettings, DEFAULT_PORTS, net, dgram,
    RANGES, syncService: services.syncService, describePort,
    credentialStore: services.trustedCredentialStore,
    notifications,
    revokeTrustLocal: services.revokeTrustLocal,
    loadOrCreateIdentity, path, DATA_DIR, signRevocation, createRevocation, os, fs, PLATFORM,
    buildRuntimeLocalDevice: services.buildRuntimeLocalDevice,
    startDiscovery, resolveAdvertisedCapabilities,
    getLocalIPs, isAdmin: winShares.isAdmin, dialog, logEvent,
    get transferServer() { return services.transferServer; },
    get discoveryService() { return services.discoveryService; },
    set discoveryService(value) { services.discoveryService = value; },
    get chatInfo() { return services.chatInfo; },
    get pairingServer() { return services.pairingServer; },
    get tlsIdentity() { return services.tlsIdentity; },
  });

  const pullSharesFromHost = require('./ipc-shares')({
    ipcMain, loadShares, IS_WIN, isAdmin: winShares.isAdmin, logEvent, fs,
    assertLocalPath, cleanShareName, toShareName,
    verifyUserCredentials: winShares.verifyUserCredentials,
    grantDir: winShares.grantDir,
    createShare: winShares.createShare,
    runCmd, crypto, saveShares,
    diagnoseShareAccess: winShares.diagnoseShareAccess,
    removeShare: winShares.removeShare,
    removeUser: winShares.removeUser,
    genPassword, os,
    loadOrCreateIdentity, path, DATA_DIR, normalizeServicePorts,
    demoteUntrusted: services.demoteUntrusted,
    deviceIdByHost: services.deviceIdByHost,
    signChallenge,
  });

  require('./ipc-mounts')({
    ipcMain, logBuffer, LOG_DIR, LOG_FILE, shell,
    mountsWithRuntimeStatus: macMounts.mountsWithRuntimeStatus,
    saveMounts, path, os, fs, loadMounts,
    resolveMountPassword: services.resolveMountPassword,
    applyAutofs: macMounts.applyAutofs,
    runCmd, isMountPointMounted, logEvent,
    mountOne: macMounts.mountOne,
    unmountPoint: macMounts.unmountPoint,
    IS_WIN, loadOrCreateIdentity, DATA_DIR, pullSharesFromHost,
    getOverlay: () => services.easytierService?.status(),
    trustedDevicePublicKey: services.trustedDevicePublicKey,
    hostCredentialStore: services.hostCredentialStore,
    IS_MAC,
    get discoveryService() { return services.discoveryService; },
    get autoMountTimer() { return services.autoMountTimer; },
    set autoMountTimer(value) { services.autoMountTimer = value; },
  });

  require('./ipc-sync')({ ipcMain, syncService: services.syncService, notifications, dialog });

  require('./ipc-wol')({
    ipcMain, DATA_DIR, listPhysicalNics, logEvent,
    getDiscovery: () => services.discoveryService,
    chatPort: () => normalizeServicePorts(loadSettings().servicePorts || {}).chat,
  });

  require('./ipc-chat')({
    journal: transferJournal('chat'),
    ipcMain, app, clipboard, ClipboardItem, nativeImage,
    accessLog: services.accessLog,
    loadOrCreateIdentity, signChallenge, notifications,
    getLocalIPs, IS_WIN, saveSettings, loadSettings, path, os,
    chatAttachmentSelections: services.chatAttachmentSelections,
    dialog, shell, DATA_DIR, storageStats, storageStatsAsync, CHAT_MESSAGES_FILE,
    CHAT_IMAGES_DIR, CHAT_FILES_DIR, clearChatStorage, clearChatStorageAsync, logEvent,
    getEasyTierAddress: () => services.easytierService?.status?.()?.address || '',
    get chatStartup() { return services.chatStartup; },
    get chatInfo() { return services.chatInfo; },
    get mobilePortal() { return services.mobilePortal; },
    get mobileTrust() { return services.mobileTrust; },
  });
}

// ---------- 窗口 ----------
function createWindow() {
  const win = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 860,
    minHeight: 560,
    title: 'InnerBridge',
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f1419' : '#f5f7fa',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow = win;

  win.webContents.on('console-message', (event, legacyLevel, legacyMessage, legacyLine, legacySourceId) => {
    const isObj = event && typeof event === 'object' && ('message' in event || 'level' in event);
    const rawLevel = isObj ? event.level : legacyLevel;
    const msg = String(isObj ? (event.message ?? '') : (legacyMessage ?? ''));
    const line = isObj ? (event.lineNumber ?? 0) : (legacyLine ?? 0);
    const sourceId = String(isObj ? (event.sourceId ?? '') : (legacySourceId ?? ''));
    const level = (rawLevel === 'error' || rawLevel === 3)
      ? 'error'
      : (rawLevel === 'warning' || rawLevel === 2)
        ? 'warn'
        : '';
    if (!level || !msg) return;
    if (level === 'warn' && /Electron Security Warning/i.test(msg)) return;
    const loc = sourceId ? ` (${path.basename(sourceId)}${line ? `:${line}` : ''})` : '';
    storage.logEvent(level, 'renderer', `${msg}${loc}`);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    storage.logEvent('error', 'app', `渲染进程异常退出：${details?.reason || 'unknown'}（退出码 ${details?.exitCode ?? '-'}）`);
  });
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    storage.logEvent('error', 'app', `页面加载失败（${errorCode}）：${errorDescription} ${validatedURL || ''}`);
  });

  // Electron 44 的渲染进程不一定提供系统右键菜单；为所有可编辑控件补齐剪切/复制/粘贴。
  win.webContents.on('context-menu', (event, params) => {
    if (!params.isEditable && params.selectionText) {
      event.preventDefault();
      Menu.buildFromTemplate([{ label: '复制选中内容', role: 'copy' }]).popup({ window: win });
      return;
    }
    if (!params.isEditable) return;
    event.preventDefault();
    Menu.buildFromTemplate([
      { label: '撤销', role: 'undo', enabled: params.editFlags.canUndo },
      { label: '重做', role: 'redo', enabled: params.editFlags.canRedo },
      { type: 'separator' },
      { label: '剪切', role: 'cut', enabled: params.editFlags.canCut },
      { label: '复制', role: 'copy', enabled: params.editFlags.canCopy },
      { label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste },
      { label: '全选', role: 'selectAll', enabled: params.editFlags.canSelectAll },
    ]).popup({ window: win });
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    win.loadURL(devUrl);
  } else {
    win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
}

// ---------- 启动 ----------
app.whenReady().then(() => {
  storage.migrateLegacyCredentials();
  storage.logEvent('info', 'app', `应用启动 (平台=${PLATFORM}${IS_WIN ? (winShares.isAdmin() ? '，管理员' : '，普通权限') : ''})`);
  if (IS_WIN && !winShares.isAdmin()) storage.logEvent('warn', 'app', '当前普通权限运行，高权限共享功能受限');
  registerIpc();
  services.discoveryService = startDiscovery(services.buildRuntimeLocalDevice(), {
    port: normalizeServicePorts(storage.loadSettings().servicePorts || {}).discovery,
    getLocalDevice: services.buildRuntimeLocalDevice,
    onError: err => storage.logEvent('warn', 'discovery', '设备发现异常，请检查 UDP 端口和防火墙：' + err.message),
  });
  services.easytierService.setEnabled(storage.loadSettings().easytier?.enabled === true, { startup: true }).catch((err) => {
    storage.logEvent('warn', 'easytier', `异地连接启动失败: ${err.message}`);
  });
  const refreshAnnouncement = () => services.discoveryService?.updateLocal(services.buildRuntimeLocalDevice());
  const chatStartup = Promise.resolve(services.startChat()).then(refreshAnnouncement);
  services.startPairing().then(refreshAnnouncement).catch((err) => storage.logEvent('warn', 'pairing', '配对服务启动失败: ' + err.message));
  const transferStartup = services.startTransfer().then(refreshAnnouncement).catch((err) => storage.logEvent('warn', 'transfer', '原生传输服务启动失败: ' + err.message));
  Promise.allSettled([chatStartup, transferStartup]).then(services.sweepCaches);
  cacheTimer = setInterval(services.sweepCaches, 10 * 60 * 1000);
  cacheTimer.unref();
  createWindow();
  storage.logEvent('info', 'app', '主窗口已创建');
  services.syncService?.apply().then(refreshAnnouncement).catch((err) => storage.logEvent('warn', 'sync', `同步服务启动失败: ${err.message}`));
  if (storage.loadSettings().mcp?.enabled === true) {
    services.mcpService?.start().catch((err) => storage.logEvent('warn', 'mcp', `MCP 服务启动失败: ${err.message}`));
  }

  // 启动自愈：修复历史遗留的共享目录 ACL 损坏（一次性，延迟执行不阻塞 UI）
  setTimeout(() => {
    try {
      winShares.healExistingShareAcls();
    } catch (e) {
      storage.logEvent('error', 'share', `启动自愈调用异常: ${e.message}`);
    }
  }, 2000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (!IS_MAC) app.quit();
});

app.on('before-quit', () => {
  if (notificationTimer) clearInterval(notificationTimer);
  if (cacheTimer) clearInterval(cacheTimer);
  services.dispose();
});
