const { taskManager } = require('../core/task-manager.mjs');
module.exports = function registerChat(context) {
  const {
    ipcMain, accessLog, getLocalIPs, IS_WIN, saveSettings, loadSettings, path,
    chatAttachmentSelections, dialog, DATA_DIR, storageStatsAsync, CHAT_MESSAGES_FILE,
    CHAT_IMAGES_DIR, CHAT_FILES_DIR, clearChatStorageAsync, logEvent,
  } = context;
  // ---- 访问过本机的设备（群聊/共享清单/同步等入口记录，不再扫描 ARP） ----
  ipcMain.handle('access:list', () => accessLog.list());
  ipcMain.handle('access:clear', () => { accessLog.clear(); return { ok: true }; });

  // ---- 群聊 ----
  ipcMain.handle('chat:info', async () => {
    await context.chatStartup;
    return {
      port: context.chatInfo?.port || 0,
      url: context.chatInfo?.url || '',
      lanUrl: context.chatInfo ? `http://${getLocalIPs()[0]?.ip || '局域网IP'}:${context.chatInfo.port}/` : '',
      online: context.chatInfo?.online() || 0,
      accessToken: context.chatInfo?.issueLocalSession() || '',
    };
  });
  ipcMain.handle('chat:getAccessSettings', () => ({ supported: IS_WIN && !!context.chatInfo, ...context.chatInfo?.accessInfo() }));
  ipcMain.handle('chat:setAccessSettings', (_event, { mode, rotate = false } = {}) => {
    if (!IS_WIN || !context.chatInfo || !['open', 'restricted'].includes(mode)) return { ok: false, error: '仅群聊主机可修改访问模式' };
    saveSettings({ ...loadSettings(), chatAccessMode: mode });
    context.chatInfo.setAccessMode(mode, rotate === true);
    return { ok: true, supported: true, ...context.chatInfo.accessInfo() };
  });
  ipcMain.handle('chat:inviteCodeImage', async () => {
    if (!IS_WIN || !context.chatInfo) return '';
    const ip = getLocalIPs()[0]?.ip;
    if (!ip) return '';
    return require('qrcode').toDataURL(`http://${ip}:${context.chatInfo.port}/`, { width: 192, margin: 2 });
  });
  require('./chat-recovery').registerChatRecovery(ipcMain, context.journal);
  const selectChatAttachment = (filePath) => {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return null;
    try { return chatAttachmentSelections.select([filePath])[0]; }
    catch (error) { return { name: path.basename(filePath), error: String(error.message || error) }; }
  };
  ipcMain.handle('chat:selectAttachments', async (_event, kind) => {
    const properties = kind === 'folder'
      ? ['openDirectory', 'multiSelections']
      : kind === 'any' && !IS_WIN
        ? ['openFile', 'openDirectory', 'multiSelections']
        : ['openFile', 'multiSelections'];
    const title = kind === 'folder'
      ? '选择要发送的文件夹'
      : kind === 'any' && !IS_WIN
        ? '选择要发送的文件或文件夹'
        : '选择要发送的文件';
    const picked = await dialog.showOpenDialog({ title, properties });
    return picked.canceled ? [] : picked.filePaths.map(selectChatAttachment);
  });
  ipcMain.handle('chat:selectDroppedAttachments', (_event, paths) => Array.isArray(paths) ? paths.map(selectChatAttachment) : []);
  ipcMain.handle('chat:uploadSelection', async (event, { jobId, token, origin, accessToken, requesterId } = {}) => {
    if (typeof jobId !== 'string' || !/^chat-upload:[a-z0-9-]{8,64}$/i.test(jobId) || taskManager.get(jobId)) return { ok: false, error: '上传任务无效' };
    const job = taskManager.begin(jobId, { state: 'uploading', kind: 'chat-upload' });
    const { controller } = job;
    job.update({ senderId: event.sender.id });
    const stop = () => controller.abort();
    event.sender.once('destroyed', stop);
    try {
      const selection = chatAttachmentSelections.source(token);
      job.update({ name: selection.name });
      const result = await require('./chat-upload-client').uploadSelectedChatFile({
        selection, origin, requesterId, accessToken,
        cacheDir: path.join(DATA_DIR, 'chat-upload-work'),
        signal: globalThis.AbortSignal.any([controller.signal, globalThis.AbortSignal.timeout(900000)]),
        progress: (patch) => {
          job.update(patch);
          if (!event.sender.isDestroyed()) event.sender.send('chat:uploadProgress', { jobId, patch });
        },
      });
      job.finish(result.ok ? 'done' : 'error', result.error);
      return result;
    } catch (error) {
      job.finish(job.signal.aborted ? 'cancelled' : 'error', error.message);
      return { ok: false, error: String(error.message || error), code: error.code };
    } finally {
      event.sender.removeListener('destroyed', stop);
    }
  });
  ipcMain.handle('chat:cancelUpload', (event, jobId) => {
    if (taskManager.get(jobId)?.record.senderId === event.sender.id) taskManager.cancel(jobId);
  });
  ipcMain.handle('transfer:fromChatSelection', (_event, token) => chatAttachmentSelections.forTransfer(token));
  ipcMain.handle('chat:storageStats', async () => {
    if (!IS_WIN) throw new Error('聊天记录管理仅在 Windows 共享端可用');
    return {
      ...(await storageStatsAsync({
      messagesFile: CHAT_MESSAGES_FILE,
      imagesDir: CHAT_IMAGES_DIR,
      filesDir: CHAT_FILES_DIR,
      messages: context.chatInfo?.messages || [],
      })),
      locations: { dataDir: DATA_DIR, messagesFile: CHAT_MESSAGES_FILE, imagesDir: CHAT_IMAGES_DIR, filesDir: CHAT_FILES_DIR },
    };
  });
  ipcMain.handle('chat:clearStorage', async (_e, scope) => {
    if (!IS_WIN) throw new Error('聊天记录管理仅在 Windows 共享端可用');
    const result = await clearChatStorageAsync({
      scope,
      messagesFile: CHAT_MESSAGES_FILE,
      imagesDir: CHAT_IMAGES_DIR,
      filesDir: CHAT_FILES_DIR,
      messages: context.chatInfo?.messages || [],
      keepRecentMs: 24 * 60 * 60 * 1000,
    });
    if (scope === 'messages' || scope === 'all') context.chatInfo?.broadcastEvent('reset', { reason: scope });
    logEvent('info', 'chat', `聊天缓存清理完成: ${scope}，删除 ${result.removedFiles} 个文件`);
    return {
      ...result,
      stats: {
        ...result.stats,
        locations: { dataDir: DATA_DIR, messagesFile: CHAT_MESSAGES_FILE, imagesDir: CHAT_IMAGES_DIR, filesDir: CHAT_FILES_DIR },
      },
    };
  });
  ipcMain.handle('chat:export', (_e, options = {}) => {
    if (!IS_WIN) throw new Error('仅 Windows 共享端支持导出');
    const from = Number(options.from) || 0; const to = Number(options.to) || Infinity;
    const list = (context.chatInfo?.messages || []).filter((m) => m.ts >= from && m.ts <= to);
    if (options.format === 'md') return `# 群聊记录\n\n${list.map((m) => `- ${new Date(m.ts).toLocaleString('zh-CN')} **${m.nick}**：${m.text || (m.file ? `[文件] ${m.file.name}` : '[图片]')}`).join('\n')}`;
    return JSON.stringify(list, null, 2);
  });
  ipcMain.handle('chat:deleteMessages', (_e, ids) => {
    if (!IS_WIN || !Array.isArray(ids)) throw new Error('参数无效');
    return { count: context.chatInfo?.deleteMessages?.(ids) || 0 };
  });
};
