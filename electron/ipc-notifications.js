module.exports = function registerNotifications(context) {
  const {
    loadSettings, Notification, ipcMain, saveSettings, path, DATA_DIR, logEvent,
    trustedDevicePublicKey,
  } = context;
  const { createDesktopNotifications, normalizeNotificationPreferences } = require('./desktop-notifications');
  let notificationPreferences = normalizeNotificationPreferences(loadSettings().notificationPreferences);
  const nativeNotifications = new Set();
  const desktopNotify = createDesktopNotifications({
    preferences: () => notificationPreferences,
    show(item) {
      if (!Notification.isSupported() || !context.mainWindow || context.mainWindow.isDestroyed() || context.mainWindow.isFocused()) return false;
      const notification = new Notification({ title: item.title, body: '打开 InnerBridge 查看详情' });
      nativeNotifications.add(notification);
      const release = () => nativeNotifications.delete(notification);
      notification.once('close', release);
      notification.once('failed', release);
      notification.once('click', () => {
        release();
        if (!context.mainWindow || context.mainWindow.isDestroyed()) return;
        if (context.mainWindow.isMinimized()) context.mainWindow.restore();
        context.mainWindow.show();
        context.mainWindow.focus();
        context.mainWindow.webContents.send('notifications:activate', item.id);
      });
      notification.show();
      return true;
    },
  });
  ipcMain.handle('notifications:preferences', () => notificationPreferences);
  ipcMain.handle('notifications:setPreferences', (_event, patch) => {
    const settings = loadSettings();
    settings.notificationPreferences = normalizeNotificationPreferences(patch);
    saveSettings(settings);
    notificationPreferences = settings.notificationPreferences;
    return notificationPreferences;
  });
  ipcMain.handle('notifications:chatUnread', () => desktopNotify({ id: 'chat:unread', type: 'chat.unread', title: '局域网群聊有新消息' }));
  const notifications = require('./notification-bridge').registerNotifications({
    ipcMain, file: path.join(DATA_DIR, 'notifications.json'),
    onChange: (snapshot) => { if (context.mainWindow && !context.mainWindow.isDestroyed()) context.mainWindow.webContents.send('notifications:change', snapshot); },
    onPublish: desktopNotify,
    onError: (error) => logEvent('warn', 'notifications', `消息历史保存或读取失败：${error.message}`),
    pairing: () => context.pairingServer, transfer: () => context.transferServer, trustedKey: trustedDevicePublicKey,
  });
  ipcMain.handle('notifications:chatAttachmentState', (_event, state) => notifications.chatAttachmentState(state));
  return notifications;
};
