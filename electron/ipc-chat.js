const fs = require('fs');
const { taskManager } = require('../core/task-manager.mjs');
const { peerFetch } = require('./peer-transport');
module.exports = function registerChat(context) {
  const {
    ipcMain, app, clipboard, ClipboardItem, nativeImage, accessLog, getLocalIPs, IS_WIN, saveSettings, loadSettings, path, os,
    chatAttachmentSelections, dialog, shell, DATA_DIR, storageStatsAsync, CHAT_MESSAGES_FILE,
    CHAT_IMAGES_DIR, CHAT_FILES_DIR, clearChatStorageAsync, logEvent, getEasyTierAddress,
    loadOrCreateIdentity, signChallenge,
  } = context;
  const MAX_CHAT_IMAGE_BYTES = 25 * 1024 * 1024;
  const fetchChatImageBuffer = async (rawUrl) => {
    const parsed = new globalThis.URL(String(rawUrl || ''));
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.pathname.startsWith('/img/')) {
      throw new Error('图片地址无效');
    }
    const res = await peerFetch(parsed.toString(), { signal: globalThis.AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`读取图片失败（HTTP ${res.status}）`);
    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > MAX_CHAT_IMAGE_BYTES) throw new Error('图片超过 25 MB，暂不支持此操作');
    const arrayBuf = await res.arrayBuffer();
    if (arrayBuf.byteLength > MAX_CHAT_IMAGE_BYTES) throw new Error('图片超过 25 MB，暂不支持此操作');
    return {
      buffer: Buffer.from(arrayBuf),
      contentType: String(res.headers.get('content-type') || ''),
      pathname: parsed.pathname,
    };
  };
  const inferImageExt = (pathname, contentType) => {
    const ext = path.extname(path.basename(String(pathname || ''))).replace(/[^a-z0-9.]/gi, '').toLowerCase();
    if (ext && ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.ico', '.avif', '.heic', '.heif'].includes(ext)) return ext;
    if (/jpeg/i.test(contentType)) return '.jpg';
    if (/webp/i.test(contentType)) return '.webp';
    if (/gif/i.test(contentType)) return '.gif';
    if (/bmp/i.test(contentType)) return '.bmp';
    return '.png';
  };
  const listAccessUrls = () => {
    const port = context.chatInfo?.port || 0;
    if (!port) return [];
    const seen = new Set();
    const out = [];
    const push = (entry) => {
      if (!entry.url || seen.has(entry.url)) return;
      seen.add(entry.url);
      out.push(entry);
    };
    for (const ni of getLocalIPs() || []) {
      if (ni?.ip) push({ label: `局域网（${ni.iface}）`, url: `http://${ni.ip}:${port}/`, kind: 'lan' });
    }
    const host = String(os?.hostname?.() || '').replace(/\.local$/i, '').trim();
    if (!IS_WIN && host && /^[a-z0-9-]+$/i.test(host)) {
      push({ label: '局域网域名（IP 变更可用）', url: `http://${host}.local:${port}/`, kind: 'mdns' });
    }
    const etIp = typeof getEasyTierAddress === 'function' ? String(getEasyTierAddress() || '').trim() : '';
    if (etIp) {
      push({ label: 'EasyTier 异地虚拟 IP', url: `http://${etIp}:${port}/`, kind: 'easytier' });
    }
    return out;
  };
  const mobileSnapshot = async () => {
    await context.chatStartup;
    const accessUrls = listAccessUrls();
    const port = context.chatInfo?.port || 0;
    return {
      supported: Boolean(context.chatInfo && context.mobilePortal),
      port,
      url: context.chatInfo?.url || '',
      lanUrl: accessUrls[0]?.url || (port ? `http://局域网IP:${port}/` : ''),
      accessUrls,
      ...(context.chatInfo?.accessInfo?.() || { mode: 'open', code: '' }),
      ...(context.mobilePortal?.getSettings?.() || {}),
      recent: context.mobilePortal?.getRecent?.() || { uploads: [], texts: [] },
      outbound: context.mobilePortal?.getOutbound?.() || [],
      trustedRequired: Boolean(context.mobileTrust),
      onlineClients: context.mobilePortal?.listDevices?.() || context.mobilePortal?.listClients?.() || [],
      pendingRequests: context.mobileTrust?.listPendingRequests?.() || [],
    };
  };

  // ---- 访问过本机的设备（群聊/共享清单/同步等入口记录，不再扫描 ARP） ----
  ipcMain.handle('access:list', () => accessLog.list());
  ipcMain.handle('access:clear', () => { accessLog.clear(); return { ok: true }; });

  // ---- 群聊与移动工作台 ----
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
  ipcMain.handle('chat:getAccessSettings', async () => {
    await context.chatStartup;
    return { supported: Boolean(context.chatInfo), ...context.chatInfo?.accessInfo() };
  });
  ipcMain.handle('chat:setAccessSettings', (_event, { mode, rotate = false } = {}) => {
    if (!context.chatInfo || !['open', 'restricted'].includes(mode)) return { ok: false, error: '移动端服务未启动或模式无效' };
    saveSettings({ ...loadSettings(), chatAccessMode: mode });
    context.chatInfo.setAccessMode(mode, rotate === true);
    return { ok: true, supported: true, ...context.chatInfo.accessInfo() };
  });
  ipcMain.handle('chat:inviteCodeImage', async (_event, opts = {}) => {
    await context.chatStartup;
    if (!context.chatInfo) return '';
    const accessUrls = listAccessUrls();
    if (!accessUrls.length) return '';
    const wanted = typeof opts?.url === 'string' ? opts.url : '';
    const chosen = accessUrls.find((item) => item.url === wanted)?.url || accessUrls[0].url;
    if (context.mobileTrust) {
      const invite = context.mobileTrust.createInvite();
      return require('qrcode').toDataURL(`${chosen}#pair=${invite.pairToken}`, { width: 192, margin: 2 });
    }
    const access = context.chatInfo?.accessInfo?.() || {};
    const target = opts?.includeCode && access.mode === 'restricted' && access.code
      ? `${chosen}#code=${access.code}`
      : chosen;
    return require('qrcode').toDataURL(target, { width: 192, margin: 2 });
  });
  ipcMain.handle('chat:authDesktop', async (_event, origin) => {
    const raw = String(origin || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^/\s]+$/i.test(raw)) return { ok: false, error: '地址无效' };
    try {
      const identity = loadOrCreateIdentity(path.join(DATA_DIR, 'device.json'), {});
      const privateKey = fs.readFileSync(path.join(DATA_DIR, 'device.json.private.pem'), 'utf8');
      const challengeRes = await peerFetch(`${raw}/api/chat/desktop-challenge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requesterId: identity.deviceId }),
        signal: globalThis.AbortSignal.timeout(8000),
      });
      const challengeBody = await challengeRes.json().catch(() => ({}));
      if (!challengeRes.ok || !challengeBody.challengeId) {
        return { ok: false, error: challengeBody.error || '对端未信任本机，请先在设备中心配对' };
      }
      const signed = signChallenge(challengeBody, privateKey);
      const authRes = await peerFetch(`${raw}/api/chat/desktop-auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requesterId: identity.deviceId, signed }),
        signal: globalThis.AbortSignal.timeout(8000),
      });
      const authBody = await authRes.json().catch(() => ({}));
      if (!authRes.ok || !authBody.ok || !authBody.token) {
        return { ok: false, error: authBody.error || '身份校验失败' };
      }
      return { ok: true, token: authBody.token };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });
  ipcMain.handle('mobile:createInvite', async (_event, opts = {}) => {
    await context.chatStartup;
    if (!context.chatInfo || !context.mobileTrust) {
      return { ok: false, error: '移动工作台服务未启动' };
    }
    const accessUrls = listAccessUrls();
    const wanted = typeof opts?.url === 'string' ? opts.url : '';
    const chosen = accessUrls.find((item) => item.url === wanted)?.url || accessUrls[0]?.url || '';
    const invite = context.mobileTrust.createInvite({ trustTtlMs: opts?.trustTtlMs });
    const qr = chosen
      ? await require('qrcode').toDataURL(`${chosen}#pair=${invite.pairToken}`, { width: 192, margin: 2 })
      : '';
    return {
      ok: true,
      url: chosen,
      accessUrls,
      qr,
      pairCode: invite.pairCode,
      expiresAt: invite.expiresAt,
      trustTtlMs: invite.trustTtlMs,
    };
  });
  ipcMain.handle('mobile:pendingRequests', () => context.mobileTrust?.listPendingRequests?.() || []);
  ipcMain.handle('mobile:approveRequest', (_event, payload) => {
    if (!context.mobileTrust) throw new Error('移动信任服务未启动');
    const requestId = typeof payload === 'string' ? payload : payload?.requestId;
    const trustTtlMs = typeof payload === 'object' ? payload?.trustTtlMs : 0;
    const result = context.mobileTrust.approveRequest(requestId, { trustTtlMs });
    if (!result.ok) throw new Error(result.error || '批准失败');
    return mobileSnapshot();
  });
  ipcMain.handle('mobile:rejectRequest', (_event, requestId) => {
    if (!context.mobileTrust) throw new Error('移动信任服务未启动');
    context.mobileTrust.rejectRequest(requestId);
    return mobileSnapshot();
  });
  ipcMain.handle('mobile:revokeDevice', (_event, deviceId) => {
    if (!context.mobileTrust) throw new Error('移动信任服务未启动');
    if (context.chatInfo?.revokeMobileDevice) {
      context.chatInfo.revokeMobileDevice(deviceId);
    } else {
      context.mobileTrust.revokeDevice(deviceId);
    }
    return mobileSnapshot();
  });
  ipcMain.handle('mobile:kickClient', (_event, clientId) => {
    context.chatInfo?.kickMobileClient?.(clientId);
    return mobileSnapshot();
  });
  ipcMain.handle('mobile:pushFiles', async () => {
    if (!context.mobilePortal) throw new Error('移动工作台服务未启动');
    const picked = await dialog.showOpenDialog({
      title: '选择要发送到手机的文件',
      properties: ['openFile', 'multiSelections'],
    });
    if (!picked.canceled) {
      for (const filePath of picked.filePaths || []) {
        context.mobilePortal.pushFileToMobile(filePath);
      }
    }
    return mobileSnapshot();
  });
  ipcMain.handle('mobile:pushFilePath', (_event, filePath) => {
    if (!context.mobilePortal) throw new Error('移动工作台服务未启动');
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw new Error('文件路径无效');
    context.mobilePortal.pushFileToMobile(filePath);
    return mobileSnapshot();
  });
  ipcMain.handle('mobile:pushText', (_event, text) => {
    if (!context.mobilePortal) throw new Error('移动工作台服务未启动');
    context.mobilePortal.pushTextToMobile(text);
    return mobileSnapshot();
  });
  ipcMain.handle('mobile:removeOutbound', (_event, id) => {
    if (!context.mobilePortal) throw new Error('移动工作台服务未启动');
    context.mobilePortal.removeOutbound(id);
    return mobileSnapshot();
  });
  ipcMain.handle('mobile:getSettings', () => mobileSnapshot());
  ipcMain.handle('mobile:setSettings', async (_event, patch = {}) => {
    if (!context.mobilePortal) throw new Error('移动工作台服务未启动');
    const next = {};
    if (typeof patch.allowFiles === 'boolean') next.allowFiles = patch.allowFiles;
    if (typeof patch.allowUpload === 'boolean') next.allowUpload = patch.allowUpload;
    if (typeof patch.receiveDir === 'string' && patch.receiveDir.trim()) next.receiveDir = patch.receiveDir.trim();
    context.mobilePortal.updateSettings(next);
    return mobileSnapshot();
  });
  ipcMain.handle('mobile:selectReceiveDir', async () => {
    if (!context.mobilePortal) throw new Error('移动工作台服务未启动');
    const current = context.mobilePortal.getSettings()?.receiveDir || '';
    const picked = await dialog.showOpenDialog({
      title: '选择手机快传保存目录',
      defaultPath: current || undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (!picked.canceled && picked.filePaths[0]) {
      context.mobilePortal.updateSettings({ receiveDir: picked.filePaths[0] });
    }
    return mobileSnapshot();
  });
  ipcMain.handle('mobile:openReceiveDir', async () => {
    if (!context.mobilePortal) return { ok: false, error: '移动工作台服务未启动' };
    const dir = context.mobilePortal.getSettings()?.receiveDir;
    if (!dir) return { ok: false, error: '未配置保存目录' };
    fs.mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    return err ? { ok: false, error: err } : { ok: true };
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
    if (!context.chatInfo) throw new Error('本机群聊服务未启动');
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
    if (!context.chatInfo) throw new Error('本机群聊服务未启动');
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
  const writeImageToClipboard = async (img) => {
    if (typeof clipboard?.writeImage === 'function') {
      clipboard.writeImage(img);
      return;
    }
    const ItemCtor = ClipboardItem || globalThis.ClipboardItem;
    if (typeof clipboard?.write === 'function' && ItemCtor) {
      const pngBuffer = img.toPNG();
      const blob = new globalThis.Blob([pngBuffer], { type: 'image/png' });
      await clipboard.write([new ItemCtor({ 'image/png': blob })]);
      return;
    }
    throw new Error('当前环境不支持写入图片到系统剪贴板');
  };
  ipcMain.handle('chat:copyImage', async (_event, { url, pngDataUrl } = {}) => {
    if (!clipboard || !nativeImage) return { ok: false, error: '当前环境不支持系统剪贴板' };
    try {
      if (typeof pngDataUrl === 'string' && pngDataUrl.startsWith('data:image/png;base64,')) {
        const img = nativeImage.createFromDataURL(pngDataUrl);
        if (img.isEmpty()) return { ok: false, error: '图片解码失败' };
        await writeImageToClipboard(img);
        return { ok: true };
      }
      const { buffer } = await fetchChatImageBuffer(url);
      const img = nativeImage.createFromBuffer(buffer);
      if (img.isEmpty()) return { ok: false, needsPngFallback: true };
      await writeImageToClipboard(img);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });
  ipcMain.handle('chat:saveImage', async (_event, { url, defaultName } = {}) => {
    try {
      const { buffer, contentType, pathname } = await fetchChatImageBuffer(url);
      const ext = inferImageExt(pathname, contentType);
      const baseRaw = String(defaultName || path.basename(pathname) || `InnerBridge-图片-${Date.now()}${ext}`)
        .replace(/[\\/:*?"<>|]/g, '_')
        .trim();
      const fileName = path.extname(baseRaw) ? baseRaw : `${baseRaw}${ext}`;
      const downloadsDir = app?.getPath?.('downloads') || os.homedir();
      const result = await dialog.showSaveDialog({
        title: '保存图片',
        defaultPath: path.join(downloadsDir, fileName),
        filters: [
          { name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tiff', 'heic', 'avif'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (result.canceled || !result.filePath) return { ok: false, canceled: true };
      await fs.promises.writeFile(result.filePath, buffer);
      return { ok: true, filePath: result.filePath };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });
  ipcMain.handle('chat:export', (_e, options = {}) => {
    if (!context.chatInfo) throw new Error('本机群聊服务未启动');
    const from = Number(options.from) || 0; const to = Number(options.to) || Infinity;
    const list = (context.chatInfo?.messages || []).filter((m) => m.ts >= from && m.ts <= to);
    if (options.format === 'md') return `# 群聊记录\n\n${list.map((m) => `- ${new Date(m.ts).toLocaleString('zh-CN')} **${m.nick}**：${m.text || (m.file ? `[文件] ${m.file.name}` : '[图片]')}`).join('\n')}`;
    return JSON.stringify(list, null, 2);
  });
  ipcMain.handle('chat:deleteMessages', (_e, ids) => {
    if (!context.chatInfo || !Array.isArray(ids)) throw new Error('参数无效');
    return { count: context.chatInfo?.deleteMessages?.(ids) || 0 };
  });
};
