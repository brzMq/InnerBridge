const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { safeTarget } = require('../core/sync-path');
const { normalizeRelPath, isInternalPath } = require('../core/sync-engine');
const { parseDeviceLabel } = require('./mobile-trust');

const MAX_MOBILE_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
const MAX_MOBILE_TEXT_BYTES = 100 * 1024; // 100 KB
const MAX_PREVIEW_TEXT = 64 * 1024;
const MAX_PREVIEW_IMAGE = 5 * 1024 * 1024;
const MAX_RECENT_ITEMS = 50;
const MOBILE_CLIENT_TTL_MS = 10 * 60 * 1000;

const MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
};

const PREVIEW_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx',
  '.css', '.scss', '.less', '.html', '.htm', '.xml', '.yaml', '.yml', '.toml',
  '.ini', '.cfg', '.conf', '.env', '.sh', '.bash', '.zsh', '.bat', '.cmd', '.ps1',
  '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.hpp', '.sql', '.csv', '.log',
]);

function sendJson(res, status, obj) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req, maxBytes = MAX_MOBILE_TEXT_BYTES + 4096) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > maxBytes) {
        reject(new Error('请求内容超过限制'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(data || '{}'));
      } catch {
        reject(new Error('JSON 格式无效'));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeUploadFileName(rawName, fallback = 'file') {
  const base = path.basename(String(rawName || '').replace(/\\/g, '/'));
  const cleaned = base
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

function resolveUniqueDest(dir, fileName) {
  const parsed = path.parse(fileName);
  const stem = parsed.name || 'file';
  const ext = parsed.ext || '';
  let candidate = fileName;
  let index = 1;
  while (fs.existsSync(path.join(dir, candidate))) {
    candidate = `${stem} (${index})${ext}`;
    index += 1;
    if (index > 9999) {
      candidate = `${stem}-${Date.now()}${ext}`;
      break;
    }
  }
  return { fileName: candidate, fullPath: path.join(dir, candidate) };
}

function isLikelyText(filePath, sample) {
  const ext = path.extname(filePath).toLowerCase();
  const base = path.basename(filePath).toLowerCase();
  if (TEXT_EXTS.has(ext) || base === 'readme' || base === 'license' || base === 'dockerfile' || base === 'makefile') {
    return true;
  }
  if (!sample || sample.length === 0) return true;
  const checkLen = Math.min(sample.length, 4096);
  for (let i = 0; i < checkLen; i += 1) {
    if (sample[i] === 0) return false;
  }
  return true;
}

function defaultReceiveDir() {
  return path.join(os.homedir(), 'Downloads', 'InnerBridge');
}

function normalizeMobileSettings(raw = {}) {
  const receiveDir = typeof raw?.receiveDir === 'string' && raw.receiveDir.trim()
    ? path.resolve(raw.receiveDir.trim())
    : defaultReceiveDir();
  return {
    allowFiles: raw?.allowFiles !== false,
    allowUpload: raw?.allowUpload !== false,
    receiveDir,
  };
}

function contentDisposition(disposition, fileName) {
  const safeName = String(fileName || 'file');
  if (/^[\x20-\x7e]+$/.test(safeName) && !/["\\]/.test(safeName)) {
    return `${disposition}; filename="${safeName}"`;
  }
  const encoded = encodeURIComponent(safeName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename*=UTF-8''${encoded}`;
}

function createMobilePortal({
  deviceName = os.hostname(),
  platform = process.platform,
  getRoots = () => [],
  loadConfig = () => ({}),
  saveConfig = () => {},
  logEvent = () => {},
  onAccess = () => {},
  onUploadReceived = () => {},
  onTextReceived = () => {},
  onOutboundChange = () => {},
  mobileTrust = null,
  maxUploadBytes = MAX_MOBILE_UPLOAD_BYTES,
} = {}) {
  let settings = normalizeMobileSettings(loadConfig());
  const recentUploads = [];
  const recentTexts = [];
  const outboundItems = [];
  const clients = new Map();

  function formatOutbound(item) {
    if (item.kind === 'file') {
      return {
        id: item.id,
        kind: 'file',
        name: item.name,
        size: item.size,
        at: item.at,
        downloadCount: item.downloadCount || 0,
        lastDownloadedAt: item.lastDownloadedAt || 0,
        url: `/api/mobile/outbound/${encodeURIComponent(item.id)}/${encodeURIComponent(item.name)}`,
      };
    }
    return { id: item.id, kind: 'text', text: item.text, at: item.at };
  }

  function pushFileToMobile(filePath) {
    const resolved = path.resolve(String(filePath || ''));
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) throw new Error('只能发送普通文件');
    const item = {
      id: crypto.randomUUID(),
      kind: 'file',
      name: path.basename(resolved),
      size: stat.size,
      fullPath: resolved,
      at: Date.now(),
      downloadCount: 0,
      lastDownloadedAt: 0,
    };
    outboundItems.unshift(item);
    if (outboundItems.length > MAX_RECENT_ITEMS) outboundItems.length = MAX_RECENT_ITEMS;
    logEvent('info', 'mobile', `已推送文件到手机快传：${item.name}（${item.size} 字节）`);
    try { onOutboundChange(); } catch { /* ignore */ }
    return formatOutbound(item);
  }

  function pushTextToMobile(rawText) {
    const text = String(rawText || '').trim();
    if (!text) throw new Error('文本内容不能为空');
    if (Buffer.byteLength(text, 'utf8') > MAX_MOBILE_TEXT_BYTES) throw new Error('文本长度超出上限（100 KB）');
    const item = {
      id: crypto.randomUUID(),
      kind: 'text',
      text,
      at: Date.now(),
    };
    outboundItems.unshift(item);
    if (outboundItems.length > MAX_RECENT_ITEMS) outboundItems.length = MAX_RECENT_ITEMS;
    logEvent('info', 'mobile', `已推送文本到手机快传：${text.length > 60 ? `${text.slice(0, 60)}…` : text}`);
    try { onOutboundChange(); } catch { /* ignore */ }
    return formatOutbound(item);
  }

  function removeOutbound(id) {
    const idx = outboundItems.findIndex((item) => item.id === String(id || ''));
    if (idx < 0) return false;
    outboundItems.splice(idx, 1);
    try { onOutboundChange(); } catch { /* ignore */ }
    return true;
  }

  function getOutbound() {
    return outboundItems.map(formatOutbound);
  }

  function pruneClients(now = Date.now()) {
    for (const [id, entry] of clients) {
      if (entry.streams.size === 0 && now - entry.lastSeenAt > MOBILE_CLIENT_TTL_MS) {
        clients.delete(id);
      }
    }
  }

  function touchClient({ clientId, nick = '', ip = '', userAgent = '', action = '', token = '', streamRes = null } = {}) {
    const cleanIp = String(ip || '').replace(/^::ffff:/, '');
    const rawId = String(clientId || '').trim().slice(0, 80);
    const label = parseDeviceLabel(userAgent);
    let id = rawId || (cleanIp ? `ip:${cleanIp}` : '');
    if (!id) return null;
    const now = Date.now();
    pruneClients(now);

    if (!rawId && cleanIp) {
      let existingMatch = null;
      for (const [k, v] of clients) {
        if (v.ip !== cleanIp) continue;
        if (v.streams.size > 0) { existingMatch = k; break; }
        if (!existingMatch && v.deviceLabel === label) existingMatch = k;
      }
      if (existingMatch) id = existingMatch;
    }

    let entry = clients.get(id);
    if (!entry && rawId && cleanIp) {
      const fallbackKey = `ip:${cleanIp}`;
      const fallback = clients.get(fallbackKey);
      if (fallback) {
        clients.delete(fallbackKey);
        entry = {
          ...fallback,
          clientId: id,
          name: String(nick || '').trim().slice(0, 32) || fallback.name,
          deviceLabel: userAgent ? label : fallback.deviceLabel,
          lastSeenAt: now,
          lastAction: action || fallback.lastAction,
        };
        clients.set(id, entry);
      }
    }

    if (rawId && cleanIp) {
      for (const [k, v] of clients) {
        if (k === id) continue;
        if (v.ip === cleanIp && v.streams.size === 0 && (k === `ip:${cleanIp}` || v.deviceLabel === label)) {
          if (entry) entry.connectedAt = Math.min(entry.connectedAt, v.connectedAt);
          clients.delete(k);
        }
      }
    }

    if (!entry) {
      if (clients.size >= 128) {
        const oldest = [...clients.entries()].sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt)[0];
        if (oldest) clients.delete(oldest[0]);
      }
      entry = {
        clientId: id,
        name: String(nick || '').trim().slice(0, 32) || '',
        deviceLabel: label,
        ip: cleanIp,
        connectedAt: now,
        lastSeenAt: now,
        lastAction: action || '已打开移动工作台',
        streams: new Set(),
        tokens: new Set(),
      };
      clients.set(id, entry);
    } else {
      entry.lastSeenAt = now;
      if (nick && String(nick).trim()) entry.name = String(nick).trim().slice(0, 32);
      if (userAgent) entry.deviceLabel = label;
      if (cleanIp) entry.ip = cleanIp;
      if (action) entry.lastAction = action;
    }
    if (token) entry.tokens.add(token);
    if (streamRes) entry.streams.add(streamRes);
    return entry;
  }

  function detachStream(clientId, streamRes) {
    const id = String(clientId || '').trim();
    const entry = clients.get(id);
    if (!entry) return;
    if (streamRes) entry.streams.delete(streamRes);
    entry.lastSeenAt = Date.now();
    if (entry.streams.size === 0) entry.lastAction = '已离开页面';
  }

  function listClients() {
    const now = Date.now();
    pruneClients(now);
    return [...clients.values()]
      .map((entry) => ({
        clientId: entry.clientId,
        name: entry.name || entry.deviceLabel,
        deviceLabel: entry.deviceLabel,
        ip: entry.ip,
        online: entry.streams.size > 0,
        connectedAt: entry.connectedAt,
        lastSeenAt: entry.lastSeenAt,
        lastAction: entry.lastAction,
      }))
      .sort((a, b) => (Number(b.online) - Number(a.online)) || (b.lastSeenAt - a.lastSeenAt));
  }

  function listDevices() {
    if (!mobileTrust) return listClients();
    const now = Date.now();
    pruneClients(now);
    return mobileTrust.listDevices()
      .map((device) => {
        const live = clients.get(device.deviceId);
        const online = Boolean(live && live.streams.size > 0);
        return {
          clientId: device.deviceId,
          deviceId: device.deviceId,
          name: live?.name || device.name || device.deviceLabel,
          deviceLabel: live?.deviceLabel || device.deviceLabel,
          ip: live?.ip || device.lastIp,
          online,
          trusted: true,
          expiresAt: device.expiresAt || 0,
          createdAt: device.createdAt,
          connectedAt: live?.connectedAt || 0,
          lastSeenAt: Math.max(device.lastSeenAt || 0, live?.lastSeenAt || 0),
          lastAction: live?.lastAction || (online ? '在线 · 移动工作台' : '已信任设备'),
        };
      })
      .sort((a, b) => (Number(b.online) - Number(a.online)) || (b.lastSeenAt - a.lastSeenAt));
  }

  function kickClient(clientId, revokeTokenFn) {
    const id = String(clientId || '').trim();
    const entry = clients.get(id);
    if (!entry) return false;
    for (const res of entry.streams) {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.write('event: kicked\ndata: {}\n\n');
          res.end();
        } catch { /* ignore */ }
      }
    }
    entry.streams.clear();
    if (typeof revokeTokenFn === 'function') {
      for (const t of entry.tokens) {
        try { revokeTokenFn(t); } catch { /* ignore */ }
      }
    }
    entry.tokens.clear();
    entry.lastSeenAt = Date.now();
    entry.lastAction = '已被桌面端断开';
    logEvent('info', 'mobile', `已断开移动设备会话：${entry.name || entry.deviceLabel}（${entry.ip || '未知 IP'}）`);
    return true;
  }

  function getSettings() {
    return { ...settings };
  }

  function updateSettings(patch = {}) {
    settings = normalizeMobileSettings({ ...settings, ...patch });
    saveConfig(settings);
    return getSettings();
  }

  function getRecent() {
    return {
      uploads: recentUploads.slice(0, MAX_RECENT_ITEMS),
      texts: recentTexts.slice(0, MAX_RECENT_ITEMS),
    };
  }

  function findRoot(rootId) {
    const list = getRoots() || [];
    return list.find((r) => r && String(r.id) === String(rootId || '')) || null;
  }

  function resolveSafe(root, relPath = '') {
    const clean = String(relPath || '').trim().replace(/^[/\\]+/, '');
    if (!clean || clean === '.') return fs.realpathSync(root.path);
    return safeTarget(root.path, clean, { internal: false });
  }

  async function handleRoute(req, res, url) {
    if (!url.pathname.startsWith('/api/mobile/')) return false;

    const clientIp = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
    const clientId = req.mobileDevice?.deviceId || String(url.searchParams.get('clientId') || req.headers['x-client-id'] || '').trim().slice(0, 80);
    const userAgent = String(req.headers['user-agent'] || '');

    if (req.method === 'GET' && url.pathname === '/api/mobile/info') {
      const roots = getRoots() || [];
      const nick = String(url.searchParams.get('nick') || '').trim().slice(0, 32);
      touchClient({ clientId, nick, ip: clientIp, userAgent, action: '已打开移动工作台' });
      if (req.mobileDevice) {
        mobileTrust?.touchDevice?.(req.mobileDevice.deviceId, { ip: clientIp, userAgent, name: nick || undefined });
      }
      sendJson(res, 200, {
        ok: true,
        deviceName,
        platform,
        allowFiles: settings.allowFiles,
        allowUpload: settings.allowUpload,
        maxUploadBytes,
        rootCount: roots.length,
        receiveDirName: path.basename(settings.receiveDir) || 'InnerBridge',
        trustExpiresAt: req.mobileDevice?.expiresAt || 0,
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/mobile/recent') {
      sendJson(res, 200, { ok: true, ...getRecent() });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/mobile/outbound') {
      sendJson(res, 200, { ok: true, items: getOutbound() });
      return true;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/mobile/outbound/')) {
      const rest = url.pathname.slice('/api/mobile/outbound/'.length);
      const id = decodeURIComponent(rest.split('/')[0] || '');
      const item = outboundItems.find((entry) => entry.kind === 'file' && entry.id === id);
      if (!item) {
        sendJson(res, 404, { error: '文件已撤回或不存在' });
        return true;
      }
      try {
        const stat = await fs.promises.lstat(item.fullPath);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          sendJson(res, 404, { error: '源文件不可用' });
          return true;
        }
        const ext = path.extname(item.name).toLowerCase();
        const mime = MIME_MAP[ext] || 'application/octet-stream';
        const rangeHeader = String(req.headers.range || '');
        const headers = {
          'Content-Type': mime,
          'Accept-Ranges': 'bytes',
          'Content-Disposition': contentDisposition('attachment', item.name),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        };
        let completedRange = true;
        if (rangeHeader.startsWith('bytes=')) {
          const [startStr, endStr] = rangeHeader.slice(6).split('-');
          const start = startStr ? Number(startStr) : Math.max(0, stat.size - Number(endStr));
          const end = endStr ? Math.min(stat.size - 1, Number(endStr)) : stat.size - 1;
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= stat.size) {
            res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
            res.end();
            return true;
          }
          completedRange = end >= stat.size - 1;
          res.writeHead(206, {
            ...headers,
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Content-Length': String(end - start + 1),
          });
          fs.createReadStream(item.fullPath, { start, end }).on('error', () => res.destroy()).pipe(res);
        } else {
          res.writeHead(200, {
            ...headers,
            'Content-Length': String(stat.size),
          });
          fs.createReadStream(item.fullPath).on('error', () => res.destroy()).pipe(res);
        }
        if (completedRange) {
          let counted = false;
          res.on('finish', () => {
            if (counted) return;
            counted = true;
            item.downloadCount = (item.downloadCount || 0) + 1;
            item.lastDownloadedAt = Date.now();
            try { onOutboundChange(); } catch { /* ignore */ }
          });
        }
        touchClient({ clientId, ip: clientIp, userAgent, action: `接收文件：${item.name}` });
        logEvent('info', 'mobile', `手机已下载推送文件：${item.name}（${stat.size} 字节，来源 ${clientIp || '局域网'}）`);
      } catch (err) {
        sendJson(res, err.code === 'ENOENT' ? 404 : 500, { error: String(err.message || err) });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/mobile/roots') {
      if (!settings.allowFiles) {
        sendJson(res, 403, { error: '本机已关闭手机浏览开放目录功能' });
        return true;
      }
      const roots = (getRoots() || []).map(({ id, name, readOnly }) => ({
        id,
        name,
        readOnly: Boolean(readOnly),
      }));
      sendJson(res, 200, { ok: true, roots });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/mobile/list') {
      if (!settings.allowFiles) {
        sendJson(res, 403, { error: '本机已关闭手机浏览开放目录功能' });
        return true;
      }
      const rootId = url.searchParams.get('rootId') || '';
      const relPath = url.searchParams.get('relPath') || '';
      const root = findRoot(rootId);
      if (!root) {
        sendJson(res, 404, { error: '开放目录不存在' });
        return true;
      }
      let absPath;
      try {
        absPath = resolveSafe(root, relPath);
      } catch (err) {
        sendJson(res, 400, { error: String(err.message || err) });
        return true;
      }
      if (!absPath) {
        sendJson(res, 403, { error: '非法路径或符号链接已拒绝' });
        return true;
      }
      try {
        const stat = await fs.promises.lstat(absPath);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          sendJson(res, 400, { error: '目标不是目录' });
          return true;
        }
        const cleanRel = relPath ? normalizeRelPath(String(relPath)) : '';
        const dirents = await fs.promises.readdir(absPath, { withFileTypes: true });
        const entries = [];
        for (const dirent of dirents) {
          if (dirent.isSymbolicLink()) continue;
          const childRel = cleanRel ? `${cleanRel}/${dirent.name}` : dirent.name;
          if (isInternalPath(childRel)) continue;
          const childAbs = path.join(absPath, dirent.name);
          const st = await fs.promises.lstat(childAbs).catch(() => null);
          if (!st || st.isSymbolicLink()) continue;
          entries.push({
            name: dirent.name,
            relPath: childRel,
            type: st.isDirectory() ? 'dir' : 'file',
            size: st.isDirectory() ? 0 : st.size,
            mtime: Math.round(st.mtimeMs),
            ext: st.isDirectory() ? '' : path.extname(dirent.name).toLowerCase(),
          });
        }
        entries.sort((a, b) => {
          if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
          return a.name.localeCompare(b.name, 'zh-CN');
        });
        touchClient({ clientId, ip: clientIp, userAgent, action: `浏览目录：${root.name}${cleanRel ? '/' + cleanRel : ''}` });
        onAccess({ requesterId: 'mobile-web', ip: clientIp, kind: 'mobile' });
        sendJson(res, 200, {
          ok: true,
          rootId: root.id,
          rootName: root.name,
          relPath: cleanRel,
          entries,
        });
      } catch (err) {
        sendJson(res, err.code === 'ENOENT' ? 404 : 500, { error: String(err.message || err) });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/mobile/preview') {
      if (!settings.allowFiles) {
        sendJson(res, 403, { error: '本机已关闭手机浏览开放目录功能' });
        return true;
      }
      const rootId = url.searchParams.get('rootId') || '';
      const relPath = url.searchParams.get('relPath') || '';
      const root = findRoot(rootId);
      if (!root) {
        sendJson(res, 404, { error: '开放目录不存在' });
        return true;
      }
      let absPath;
      try {
        absPath = resolveSafe(root, relPath);
      } catch (err) {
        sendJson(res, 400, { error: String(err.message || err) });
        return true;
      }
      if (!absPath) {
        sendJson(res, 403, { error: '非法路径或符号链接已拒绝' });
        return true;
      }
      try {
        const stat = await fs.promises.lstat(absPath);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          sendJson(res, 400, { error: '仅支持预览普通文件' });
          return true;
        }
        const ext = path.extname(absPath).toLowerCase();
        if (PREVIEW_IMAGE_EXTS.has(ext) && stat.size <= MAX_PREVIEW_IMAGE) {
          sendJson(res, 200, {
            ok: true,
            previewable: true,
            kind: 'image',
            size: stat.size,
            url: `/api/mobile/download?rootId=${encodeURIComponent(root.id)}&relPath=${encodeURIComponent(relPath)}&inline=1`,
          });
          return true;
        }
        const readLen = Math.min(stat.size, MAX_PREVIEW_TEXT);
        const fd = await fs.promises.open(absPath, 'r');
        let buf;
        try {
          buf = Buffer.alloc(readLen);
          const { bytesRead } = await fd.read(buf, 0, readLen, 0);
          buf = buf.subarray(0, bytesRead);
        } finally {
          await fd.close();
        }
        if (isLikelyText(absPath, buf)) {
          sendJson(res, 200, {
            ok: true,
            previewable: true,
            kind: 'text',
            size: stat.size,
            truncated: stat.size > MAX_PREVIEW_TEXT,
            text: buf.toString('utf8'),
          });
          return true;
        }
        sendJson(res, 200, {
          ok: true,
          previewable: false,
          size: stat.size,
          reason: '该文件类型暂不支持在线预览，请点击下载查看。',
        });
      } catch (err) {
        sendJson(res, err.code === 'ENOENT' ? 404 : 500, { error: String(err.message || err) });
      }
      return true;
    }

    if (req.method === 'GET' && (url.pathname === '/api/mobile/download' || url.pathname.startsWith('/api/mobile/download/'))) {
      if (!settings.allowFiles) {
        sendJson(res, 403, { error: '本机已关闭手机浏览开放目录功能' });
        return true;
      }
      const rootId = url.searchParams.get('rootId') || '';
      const relPath = url.searchParams.get('relPath') || '';
      const inline = url.searchParams.get('inline') === '1';
      const root = findRoot(rootId);
      if (!root) {
        sendJson(res, 404, { error: '开放目录不存在' });
        return true;
      }
      let absPath;
      try {
        absPath = resolveSafe(root, relPath);
      } catch (err) {
        sendJson(res, 400, { error: String(err.message || err) });
        return true;
      }
      if (!absPath) {
        sendJson(res, 403, { error: '非法路径或符号链接已拒绝' });
        return true;
      }
      try {
        const stat = await fs.promises.lstat(absPath);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          sendJson(res, 400, { error: '仅支持下载普通文件' });
          return true;
        }
        const fileName = path.basename(absPath);
        const ext = path.extname(fileName).toLowerCase();
        const mime = MIME_MAP[ext] || 'application/octet-stream';
        const safeInline = inline && (PREVIEW_IMAGE_EXTS.has(ext) || ext === '.pdf' || ext === '.mp4' || ext === '.mp3' || ext === '.m4a' || ext === '.wav' || ext === '.webm');
        const rangeHeader = String(req.headers.range || '');
        const headers = {
          'Content-Type': mime,
          'Accept-Ranges': 'bytes',
          'Content-Disposition': contentDisposition(safeInline ? 'inline' : 'attachment', fileName),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        };
        if (rangeHeader.startsWith('bytes=')) {
          const [startStr, endStr] = rangeHeader.slice(6).split('-');
          const start = startStr ? Number(startStr) : Math.max(0, stat.size - Number(endStr));
          const end = endStr ? Math.min(stat.size - 1, Number(endStr)) : stat.size - 1;
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= stat.size) {
            res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
            res.end();
            return true;
          }
          res.writeHead(206, {
            ...headers,
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Content-Length': String(end - start + 1),
          });
          fs.createReadStream(absPath, { start, end }).on('error', () => res.destroy()).pipe(res);
        } else {
          res.writeHead(200, {
            ...headers,
            'Content-Length': String(stat.size),
          });
          fs.createReadStream(absPath).on('error', () => res.destroy()).pipe(res);
        }
        if (!inline) {
          touchClient({ clientId, ip: clientIp, userAgent, action: `下载文件：${fileName}` });
          logEvent('info', 'mobile', `手机下载文件：${root.name}/${normalizeRelPath(relPath)}（${stat.size} 字节，来源 ${clientIp || '局域网'}）`);
        }
        onAccess({ requesterId: 'mobile-web', ip: clientIp, kind: 'mobile' });
      } catch (err) {
        sendJson(res, err.code === 'ENOENT' ? 404 : 500, { error: String(err.message || err) });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/mobile/upload') {
      if (!settings.allowUpload) {
        sendJson(res, 403, { error: '本机已关闭手机快传上传功能' });
        return true;
      }
      const rawName = url.searchParams.get('name') || '';
      const sender = String(url.searchParams.get('sender') || '手机').trim().slice(0, 32) || '手机';
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxUploadBytes) {
        sendJson(res, 413, { error: '文件超出单文件大小上限' });
        return true;
      }
      const cleanName = sanitizeUploadFileName(rawName, `upload-${Date.now()}`);
      const receiveDir = settings.receiveDir;
      let tmpPath = '';
      try {
        await fs.promises.mkdir(receiveDir, { recursive: true });
        const dirStat = await fs.promises.lstat(receiveDir);
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
          throw new Error('本机接收目录无效');
        }
        tmpPath = path.join(receiveDir, `.ib-mobile-${crypto.randomBytes(8).toString('hex')}.part`);
        let received = 0;
        const limiter = new Transform({
          transform(chunk, _encoding, callback) {
            received += chunk.length;
            if (received > maxUploadBytes) return callback(new Error('文件超出单文件大小上限'));
            callback(null, chunk);
          },
        });
        await pipeline(req, limiter, fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 }));
        const { fileName, fullPath } = resolveUniqueDest(receiveDir, cleanName);
        await fs.promises.rename(tmpPath, fullPath);
        tmpPath = '';
        const item = {
          id: crypto.randomUUID(),
          name: fileName,
          size: received,
          sender,
          at: Date.now(),
        };
        recentUploads.unshift(item);
        if (recentUploads.length > MAX_RECENT_ITEMS) recentUploads.length = MAX_RECENT_ITEMS;
        touchClient({ clientId, nick: sender, ip: clientIp, userAgent, action: `快传文件：${fileName}` });
        if (req.mobileDevice) {
          mobileTrust?.touchDevice?.(req.mobileDevice.deviceId, { ip: clientIp, userAgent, name: sender !== '手机' ? sender : undefined });
        }
        logEvent('info', 'mobile', `收到手机快传文件：${fileName}（${received} 字节，来自 ${sender} / ${clientIp || '局域网'}）`);
        onAccess({ requesterId: 'mobile-web', ip: clientIp, kind: 'mobile', name: sender });
        onUploadReceived({ ...item, destPath: fullPath, deviceId: req.mobileDevice?.deviceId || '' });
        sendJson(res, 200, { ok: true, file: item });
      } catch (err) {
        if (tmpPath) await fs.promises.unlink(tmpPath).catch(() => {});
        logEvent('warn', 'mobile', `手机快传上传失败：${err.message || err}`);
        if (!res.destroyed) sendJson(res, 400, { error: String(err.message || err) });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/mobile/text') {
      if (!settings.allowUpload) {
        sendJson(res, 403, { error: '本机已关闭手机快传功能' });
        return true;
      }
      try {
        const body = await readJsonBody(req);
        const text = String(body.text || '').trim();
        const sender = String(body.sender || '手机').trim().slice(0, 32) || '手机';
        if (!text) {
          sendJson(res, 400, { error: '文本内容不能为空' });
          return true;
        }
        if (Buffer.byteLength(text, 'utf8') > MAX_MOBILE_TEXT_BYTES) {
          sendJson(res, 413, { error: '文本长度超出上限（100 KB）' });
          return true;
        }
        const item = {
          id: crypto.randomUUID(),
          text,
          sender,
          at: Date.now(),
        };
        recentTexts.unshift(item);
        if (recentTexts.length > MAX_RECENT_ITEMS) recentTexts.length = MAX_RECENT_ITEMS;
        const preview = text.length > 80 ? `${text.slice(0, 80)}…` : text;
        touchClient({ clientId, nick: sender, ip: clientIp, userAgent, action: '发送快捷文本' });
        if (req.mobileDevice) {
          mobileTrust?.touchDevice?.(req.mobileDevice.deviceId, { ip: clientIp, userAgent, name: sender !== '手机' ? sender : undefined });
        }
        logEvent('info', 'mobile', `收到手机快捷文本（${sender}）：${preview}`);
        onAccess({ requesterId: 'mobile-web', ip: clientIp, kind: 'mobile', name: sender });
        onTextReceived({ ...item, deviceId: req.mobileDevice?.deviceId || '' });
        sendJson(res, 200, { ok: true, item });
      } catch (err) {
        sendJson(res, 400, { error: String(err.message || err) });
      }
      return true;
    }

    sendJson(res, 404, { error: 'not found' });
    return true;
  }

  return {
    getSettings,
    updateSettings,
    getRecent,
    getOutbound,
    pushFileToMobile,
    pushTextToMobile,
    removeOutbound,
    touchClient,
    detachStream,
    listClients,
    listDevices,
    kickClient,
    handleRoute,
  };
}

module.exports = {
  createMobilePortal,
  normalizeMobileSettings,
  sanitizeUploadFileName,
  resolveUniqueDest,
  defaultReceiveDir,
  parseDeviceLabel,
};
