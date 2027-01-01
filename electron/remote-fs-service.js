const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { safeTarget } = require('../core/sync-path');
const { normalizeRelPath, isInternalPath } = require('../core/sync-engine');
const {
  createChallenge,
  signRequest,
  verifyRequest,
  createChallengeLedger,
} = require('../core/light-auth');
const { readJson } = require('./http-json');
const { peerFetch, peerTransport, socketOptions } = require('./peer-transport');
const { endpointOf: resolvePeerEndpoint } = require('./peer-directory');
const { taskManager, createTaskId } = require('../core/task-manager.mjs');

const MAX_PREVIEW_TEXT = 64 * 1024;
const MAX_PREVIEW_IMAGE = 5 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024 * 1024;
const MAX_SEARCH_RESULTS = 100;
const DEFAULT_SEARCH_RESULTS = 50;
const MAX_SEARCH_DEPTH = 16;
const DEFAULT_SEARCH_DEPTH = 8;
const MAX_SEARCH_SCANNED = 5000;
const MAX_SEARCH_CONTENT_BYTES = 256 * 1024;
const SEARCH_TIMEOUT_MS = 5000;
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx',
  '.css', '.scss', '.less', '.html', '.htm', '.xml', '.svg', '.yaml', '.yml', '.toml',
  '.ini', '.cfg', '.conf', '.env', '.sh', '.bash', '.zsh', '.bat', '.cmd', '.ps1',
  '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.hpp', '.sql', '.csv', '.log',
  '.gitignore', '.gitattributes',
]);

function sendJson(res, status, body) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function normalizeConfig(raw = {}) {
  const roots = Array.isArray(raw?.roots)
    ? raw.roots
      .filter((r) => r && r.id && r.path)
      .map((r) => ({
        id: String(r.id),
        name: String(r.name || path.basename(r.path) || '共享目录').slice(0, 60),
        path: path.resolve(String(r.path)),
        readOnly: r.readOnly !== false,
      }))
    : [];
  const favorites = Array.isArray(raw?.favorites)
    ? raw.favorites
      .filter((f) => f && f.deviceId && f.rootId)
      .map((f) => ({
        id: String(f.id || `${f.deviceId}:${f.rootId}:${f.relPath || ''}`),
        deviceId: String(f.deviceId),
        deviceName: String(f.deviceName || f.deviceId),
        rootId: String(f.rootId),
        rootName: String(f.rootName || ''),
        relPath: normalizeRelPath(String(f.relPath || '')),
        label: String(f.label || f.rootName || '/').slice(0, 80),
      }))
    : [];
  return { roots, favorites };
}

function sanitizeFileName(name) {
  const raw = String(name || '').trim();
  if (!raw || raw === '.' || raw === '..' || raw.includes('/') || raw.includes('\\') || raw.includes('\0') || raw.includes(':')) {
    return '';
  }
  return raw;
}

function resolveTarget(rootPath, relPath = '') {
  const clean = String(relPath || '').trim().replace(/^[/\\]+/, '');
  if (!clean || clean === '.') {
    return fs.realpathSync(rootPath);
  }
  return safeTarget(rootPath, clean, { internal: false });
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

async function openPeerSocket(host, port, signal) {
  return peerTransport.openPeerConnection({ host, port, signal });
}

function createRemoteFsService({
  deviceId,
  privateKeyPath = '',
  privateKey: injectedPrivateKey = null,
  lookupTrustedPublicKey = () => null,
  getPairingPort = () => 7891,
  loadConfig = () => ({}),
  saveConfig = () => {},
  logEvent = () => {},
} = {}) {
  const ledger = createChallengeLedger();
  let config = normalizeConfig(loadConfig());

  function persist() {
    saveConfig(config);
  }

  function loadPrivateKey() {
    if (injectedPrivateKey) return injectedPrivateKey;
    if (!privateKeyPath) throw new Error('未配置本机私钥路径');
    return crypto.createPrivateKey(fs.readFileSync(privateKeyPath, 'utf8'));
  }

  function resolvePublicKey(requesterId) {
    const stored = typeof lookupTrustedPublicKey === 'function' ? lookupTrustedPublicKey(requesterId) : null;
    if (!stored) return null;
    try {
      return typeof stored === 'string' ? crypto.createPublicKey(stored) : stored;
    } catch {
      return null;
    }
  }

  function authorizePayload(body, route) {
    const { signed, ...payload } = body || {};
    const requesterId = String(payload.requesterId || '');
    const publicKey = resolvePublicKey(requesterId);
    if (!requesterId || !publicKey || !signed) return { ok: false, requesterId };
    try {
      const valid = verifyRequest(
        signed,
        publicKey,
        { deviceId, requesterId },
        'POST',
        route,
        payload
      ) && ledger.consume(signed.challenge);
      return { ok: valid, requesterId, payload };
    } catch {
      return { ok: false, requesterId };
    }
  }

  function findRoot(rootId) {
    return config.roots.find((r) => r.id === String(rootId || '')) || null;
  }

  function getConfig() {
    return {
      roots: config.roots.map((r) => ({ ...r })),
      favorites: config.favorites.map((f) => ({ ...f })),
    };
  }

  function addRoot({ name, path: dirPath, readOnly = true } = {}) {
    const raw = String(dirPath || '').trim();
    if (!raw) throw new Error('请选择目录路径');
    const resolved = path.resolve(raw);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error('目录不存在或无法访问');
    }
    if (!stat.isDirectory()) throw new Error('所选路径不是文件夹');
    const exists = config.roots.find((r) => r.path === resolved);
    if (exists) return getConfig();
    const item = {
      id: `root_${crypto.randomBytes(6).toString('hex')}`,
      name: String(name || path.basename(resolved) || '共享目录').trim().slice(0, 60) || '共享目录',
      path: resolved,
      readOnly: readOnly !== false,
    };
    config.roots.push(item);
    persist();
    logEvent('info', 'remote-fs', `已添加远程浏览目录：${item.name}`);
    return getConfig();
  }

  function updateRoot(id, patch = {}) {
    const idx = config.roots.findIndex((r) => r.id === String(id || ''));
    if (idx < 0) throw new Error('目录记录不存在');
    const current = config.roots[idx];
    const next = { ...current };
    if (patch.name !== undefined) next.name = String(patch.name).trim().slice(0, 60) || current.name;
    if (patch.readOnly !== undefined) next.readOnly = patch.readOnly !== false;
    config.roots[idx] = next;
    persist();
    logEvent('info', 'remote-fs', `已更新远程浏览目录「${next.name}」权限为：${next.readOnly ? '只读' : '可上传'}`);
    return getConfig();
  }

  function removeRoot(id) {
    const removed = config.roots.find((r) => r.id === String(id || ''));
    config.roots = config.roots.filter((r) => r.id !== String(id || ''));
    persist();
    if (removed) logEvent('info', 'remote-fs', `已移除远程浏览目录：${removed.name}`);
    return getConfig();
  }

  function toggleFavorite(fav = {}) {
    const dId = String(fav.deviceId || '');
    const rId = String(fav.rootId || '');
    if (!dId || !rId) throw new Error('收藏参数无效');
    const rel = normalizeRelPath(String(fav.relPath || ''));
    const id = `${dId}:${rId}:${rel}`;
    const idx = config.favorites.findIndex((f) => f.id === id);
    if (idx >= 0) {
      config.favorites.splice(idx, 1);
    } else {
      config.favorites.unshift({
        id,
        deviceId: dId,
        deviceName: String(fav.deviceName || dId),
        rootId: rId,
        rootName: String(fav.rootName || ''),
        relPath: rel,
        label: String(fav.label || path.basename(rel) || fav.rootName || '/').slice(0, 80),
      });
    }
    persist();
    return getConfig();
  }

  async function entryStat(absPath, name, relPath) {
    const stat = await fs.promises.lstat(absPath);
    if (stat.isSymbolicLink()) return null;
    return {
      name,
      relPath,
      type: stat.isDirectory() ? 'dir' : 'file',
      size: stat.isDirectory() ? 0 : stat.size,
      mtime: Math.round(stat.mtimeMs),
      ext: stat.isDirectory() ? '' : path.extname(name).toLowerCase(),
    };
  }

  async function handleRoute(req, res, url) {
    if (req.method !== 'POST') return false;
    if (!url.pathname.startsWith('/api/remote-fs/')) return false;

    if (url.pathname === '/api/remote-fs/challenge') {
      try {
        const body = await readJson(req, 16 * 1024);
        const requesterId = String(body.requesterId || '');
        if (!requesterId || !resolvePublicKey(requesterId)) {
          sendJson(res, 403, { error: '设备未获信任' });
          return true;
        }
        const challenge = ledger.issue(createChallenge({ deviceId, requesterId }));
        sendJson(res, 200, { ok: true, challenge });
      } catch (error) {
        sendJson(res, 400, { error: String(error.message || error) });
      }
      return true;
    }

    if (url.pathname === '/api/remote-fs/upload') {
      let tmpPath = '';
      try {
        const headerRaw = req.headers['x-remote-auth'];
        if (!headerRaw) {
          sendJson(res, 400, { error: '缺少上传认证头' });
          return true;
        }
        const auth = JSON.parse(Buffer.from(String(headerRaw), 'base64url').toString('utf8'));
        const { ok, payload } = authorizePayload(auth, '/api/remote-fs/upload');
        if (!ok) {
          logEvent('warn', 'remote-fs', '拒绝未通过认证的远程上传请求');
          sendJson(res, 403, { error: '上传认证校验失败' });
          return true;
        }
        const root = findRoot(payload.rootId);
        if (!root) {
          sendJson(res, 404, { error: '共享根目录不存在' });
          return true;
        }
        if (root.readOnly) {
          logEvent('warn', 'remote-fs', `拒绝向只读目录「${root.name}」上传文件`);
          sendJson(res, 403, { error: '该目录为只读，不允许上传' });
          return true;
        }
        const fileName = sanitizeFileName(payload.fileName);
        if (!fileName) {
          sendJson(res, 400, { error: '文件名不合法' });
          return true;
        }
        const expectedSize = Number(payload.size) || 0;
        if (expectedSize < 0 || expectedSize > MAX_UPLOAD_BYTES) {
          sendJson(res, 413, { error: '文件超出允许上传大小' });
          return true;
        }
        const dirAbs = resolveTarget(root.path, payload.relPath || '');
        if (!dirAbs) {
          sendJson(res, 403, { error: '非法路径' });
          return true;
        }
        const dirStat = await fs.promises.lstat(dirAbs).catch(() => null);
        if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
          sendJson(res, 404, { error: '目标目录不存在' });
          return true;
        }
        const targetRel = payload.relPath ? `${normalizeRelPath(payload.relPath)}/${fileName}` : fileName;
        const finalAbs = safeTarget(root.path, targetRel, { internal: false });
        if (!finalAbs) {
          sendJson(res, 403, { error: '目标路径不安全' });
          return true;
        }
        tmpPath = path.join(dirAbs, `.${fileName}.${crypto.randomBytes(6).toString('hex')}.part`);
        let received = 0;
        await new Promise((resolve, reject) => {
          const out = fs.createWriteStream(tmpPath);
          let done = false;
          const fail = (err) => {
            if (done) return;
            done = true;
            out.destroy();
            reject(err);
          };
          req.on('data', (chunk) => {
            received += chunk.length;
            if (received > MAX_UPLOAD_BYTES) fail(new Error('文件超出允许上传大小'));
          });
          req.on('error', fail);
          req.on('aborted', () => fail(new Error('上传连接已中断')));
          out.on('error', fail);
          out.on('finish', () => {
            if (done) return;
            done = true;
            resolve();
          });
          req.pipe(out);
        });
        await fs.promises.rename(tmpPath, finalAbs);
        tmpPath = '';
        const entry = await entryStat(finalAbs, fileName, targetRel);
        logEvent('info', 'remote-fs', `已接收远程上传：${root.name}/${targetRel}（${received} 字节）`);
        sendJson(res, 200, { ok: true, entry });
      } catch (error) {
        if (tmpPath) {
          await fs.promises.unlink(tmpPath).catch(() => {});
        }
        logEvent('warn', 'remote-fs', `远程上传处理失败：${error.message || error}`);
        sendJson(res, 400, { error: String(error.message || error) });
      }
      return true;
    }

    let body;
    try {
      body = await readJson(req, 64 * 1024);
    } catch (error) {
      sendJson(res, 400, { error: String(error.message || error) });
      return true;
    }

    const { ok, payload } = authorizePayload(body, url.pathname);
    if (!ok) {
      logEvent('warn', 'remote-fs', `拒绝未通过认证的远程文件请求：${url.pathname}`);
      sendJson(res, 403, { error: '远程文件认证校验失败' });
      return true;
    }

    if (url.pathname === '/api/remote-fs/roots') {
      sendJson(res, 200, {
        ok: true,
        roots: config.roots.map(({ id, name, readOnly }) => ({
          id,
          name,
          readOnly: Boolean(readOnly),
        })),
      });
      return true;
    }

    const root = findRoot(payload.rootId);
    if (!root) {
      sendJson(res, 404, { error: '共享根目录不存在' });
      return true;
    }
    let absPath;
    try {
      absPath = resolveTarget(root.path, payload.relPath || '');
    } catch (error) {
      sendJson(res, 400, { error: String(error.message || error) });
      return true;
    }
    if (!absPath) {
      logEvent('warn', 'remote-fs', `拒绝非法路径或符号链接访问：${root.name}/${payload.relPath || ''}`);
      sendJson(res, 403, { error: '非法路径或符号链接已拒绝' });
      return true;
    }

    if (url.pathname === '/api/remote-fs/list') {
      try {
        const stat = await fs.promises.lstat(absPath);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          sendJson(res, 400, { error: '目标不是目录' });
          return true;
        }
        const cleanRel = payload.relPath ? normalizeRelPath(String(payload.relPath)) : '';
        const dirents = await fs.promises.readdir(absPath, { withFileTypes: true });
        const entries = [];
        for (const dirent of dirents) {
          if (dirent.isSymbolicLink()) continue;
          const childRel = cleanRel ? `${cleanRel}/${dirent.name}` : dirent.name;
          if (isInternalPath(childRel)) continue;
          const info = await entryStat(path.join(absPath, dirent.name), dirent.name, childRel).catch(() => null);
          if (info) entries.push(info);
        }
        entries.sort((a, b) => {
          if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
          return a.name.localeCompare(b.name, 'zh-CN');
        });
        sendJson(res, 200, {
          ok: true,
          rootId: root.id,
          rootName: root.name,
          relPath: cleanRel,
          readOnly: Boolean(root.readOnly),
          entries,
        });
      } catch (error) {
        sendJson(res, error.code === 'ENOENT' ? 404 : 500, { error: String(error.message || error) });
      }
      return true;
    }

    if (url.pathname === '/api/remote-fs/search') {
      try {
        const query = String(payload.query || '').trim();
        if (!query || query.length > 200) {
          sendJson(res, 400, { error: '搜索关键词长度需在 1–200 个字符之间' });
          return true;
        }
        const rawMode = String(payload.mode || 'both').toLowerCase();
        const mode = rawMode === 'name' || rawMode === 'content' ? rawMode : 'both';
        const caseSensitive = payload.caseSensitive === true;
        const maxResults = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Math.floor(Number(payload.maxResults) || DEFAULT_SEARCH_RESULTS)));
        const maxDepthRaw = payload.maxDepth === undefined ? DEFAULT_SEARCH_DEPTH : Math.floor(Number(payload.maxDepth));
        const maxDepth = Number.isFinite(maxDepthRaw) ? Math.max(0, Math.min(MAX_SEARCH_DEPTH, maxDepthRaw)) : DEFAULT_SEARCH_DEPTH;

        const baseStat = await fs.promises.lstat(absPath);
        if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) {
          sendJson(res, 400, { error: '搜索起始路径不是目录' });
          return true;
        }

        const cleanRel = payload.relPath ? normalizeRelPath(String(payload.relPath)) : '';
        const needle = caseSensitive ? query : query.toLowerCase();
        const deadline = Date.now() + SEARCH_TIMEOUT_MS;
        const queue = [{ dir: absPath, rel: cleanRel, depth: 0 }];
        const matches = [];
        let scanned = 0;
        let truncated = false;
        let truncatedReason = '';

        while (queue.length > 0) {
          if (Date.now() > deadline) {
            truncated = true;
            truncatedReason = 'timeout';
            break;
          }
          const current = queue.shift();
          let dirents;
          try {
            dirents = await fs.promises.readdir(current.dir, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const dirent of dirents) {
            if (Date.now() > deadline) {
              truncated = true;
              truncatedReason = 'timeout';
              break;
            }
            if (scanned >= MAX_SEARCH_SCANNED) {
              truncated = true;
              truncatedReason = 'scanned_limit';
              break;
            }
            if (dirent.isSymbolicLink()) continue;
            const childRel = current.rel ? `${current.rel}/${dirent.name}` : dirent.name;
            if (isInternalPath(childRel)) continue;
            const childAbs = path.join(current.dir, dirent.name);
            let stat;
            try {
              stat = await fs.promises.lstat(childAbs);
            } catch {
              continue;
            }
            if (stat.isSymbolicLink()) continue;
            scanned += 1;

            const isDir = stat.isDirectory();
            const matchedBy = [];
            const snippets = [];

            if (mode === 'name' || mode === 'both') {
              const hayName = caseSensitive ? dirent.name : dirent.name.toLowerCase();
              const hayRel = caseSensitive ? childRel : childRel.toLowerCase();
              if (hayName.includes(needle) || hayRel.includes(needle)) {
                matchedBy.push('name');
              }
            }

            if (!isDir && (mode === 'content' || mode === 'both') && stat.size > 0 && stat.size <= MAX_SEARCH_CONTENT_BYTES) {
              try {
                const buf = await fs.promises.readFile(childAbs);
                if (isLikelyText(childAbs, buf)) {
                  const text = buf.toString('utf8');
                  const lines = text.split(/\r?\n/);
                  for (let i = 0; i < lines.length && snippets.length < 3; i += 1) {
                    const line = lines[i];
                    const hayLine = caseSensitive ? line : line.toLowerCase();
                    if (hayLine.includes(needle)) {
                      snippets.push({ line: i + 1, preview: line.trim().slice(0, 160) });
                    }
                  }
                  if (snippets.length > 0) matchedBy.push('content');
                }
              } catch { /* skip unreadable file */ }
            }

            if (matchedBy.length > 0) {
              matches.push({
                name: dirent.name,
                relPath: childRel,
                type: isDir ? 'dir' : 'file',
                size: isDir ? 0 : stat.size,
                mtime: Math.round(stat.mtimeMs),
                matchedBy,
                snippets,
              });
              if (matches.length >= maxResults) {
                truncated = true;
                truncatedReason = 'limit';
                break;
              }
            }

            if (isDir && current.depth < maxDepth) {
              queue.push({ dir: childAbs, rel: childRel, depth: current.depth + 1 });
            }
          }
          if (truncated) break;
        }

        logEvent('info', 'remote-fs', `远程搜索完成：${root.name}/${cleanRel}（关键词「${query}」，扫描 ${scanned} 项，命中 ${matches.length} 项）`);
        sendJson(res, 200, {
          ok: true,
          rootId: root.id,
          rootName: root.name,
          relPath: cleanRel,
          query,
          mode,
          scanned,
          truncated,
          truncatedReason,
          matches,
        });
      } catch (error) {
        sendJson(res, error.code === 'ENOENT' ? 404 : 500, { error: String(error.message || error) });
      }
      return true;
    }

    if (url.pathname === '/api/remote-fs/stat') {
      try {
        const cleanRel = payload.relPath ? normalizeRelPath(String(payload.relPath)) : '';
        const name = cleanRel ? path.basename(cleanRel) : root.name;
        const entry = await entryStat(absPath, name, cleanRel);
        if (!entry) {
          sendJson(res, 403, { error: '不支持访问符号链接' });
          return true;
        }
        sendJson(res, 200, { ok: true, entry });
      } catch (error) {
        sendJson(res, error.code === 'ENOENT' ? 404 : 500, { error: String(error.message || error) });
      }
      return true;
    }

    if (url.pathname === '/api/remote-fs/preview') {
      try {
        const stat = await fs.promises.lstat(absPath);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          sendJson(res, 200, { ok: true, previewable: false, reason: '非普通文件', size: stat.size || 0 });
          return true;
        }
        const ext = path.extname(absPath).toLowerCase();
        if (IMAGE_MIME[ext]) {
          if (stat.size > MAX_PREVIEW_IMAGE) {
            sendJson(res, 200, { ok: true, previewable: false, reason: '图片超过 5 MB 预览上限，请下载查看', size: stat.size });
            return true;
          }
          const buf = await fs.promises.readFile(absPath);
          sendJson(res, 200, {
            ok: true,
            previewable: true,
            kind: 'image',
            mime: IMAGE_MIME[ext],
            size: stat.size,
            dataUrl: `data:${IMAGE_MIME[ext]};base64,${buf.toString('base64')}`,
          });
          return true;
        }
        if (stat.size > MAX_PREVIEW_TEXT) {
          sendJson(res, 200, { ok: true, previewable: false, reason: '文本超过 64 KB 预览上限，请下载查看', size: stat.size });
          return true;
        }
        const buf = await fs.promises.readFile(absPath);
        if (!isLikelyText(absPath, buf)) {
          sendJson(res, 200, { ok: true, previewable: false, reason: '二进制文件暂不支持预览，请下载查看', size: stat.size });
          return true;
        }
        sendJson(res, 200, {
          ok: true,
          previewable: true,
          kind: 'text',
          size: stat.size,
          text: buf.toString('utf8'),
        });
      } catch (error) {
        sendJson(res, error.code === 'ENOENT' ? 404 : 500, { error: String(error.message || error) });
      }
      return true;
    }

    if (url.pathname === '/api/remote-fs/download') {
      try {
        const stat = await fs.promises.lstat(absPath);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          sendJson(res, 404, { error: '文件不存在' });
          return true;
        }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(stat.size),
          'X-Remote-File-Name': encodeURIComponent(path.basename(absPath)),
        });
        const stream = fs.createReadStream(absPath);
        stream.on('error', () => {
          if (!res.headersSent) sendJson(res, 500, { error: '读取文件失败' });
          else res.destroy();
        });
        res.on('close', () => stream.destroy());
        logEvent('info', 'remote-fs', `对端下载文件：${root.name}/${payload.relPath || ''}（${stat.size} 字节）`);
        stream.pipe(res);
      } catch (error) {
        sendJson(res, error.code === 'ENOENT' ? 404 : 500, { error: String(error.message || error) });
      }
      return true;
    }

    return false;
  }

  function endpointOf(device) {
    return resolvePeerEndpoint(device, 'pairing', getPairingPort?.() || 7891);
  }

  async function requestChallenge(host, port) {
    const res = await peerFetch(`http://${host}:${port}/api/remote-fs/challenge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requesterId: deviceId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.challenge) {
      throw new Error(data?.error || `获取认证挑战失败（HTTP ${res.status}）`);
    }
    return data.challenge;
  }

  async function signedPost(device, route, extraPayload = {}) {
    const { host, port } = endpointOf(device);
    const challenge = await requestChallenge(host, port);
    const payload = { requesterId: deviceId, ...extraPayload };
    const signed = signRequest(challenge, loadPrivateKey(), 'POST', route, payload);
    const res = await peerFetch(`http://${host}:${port}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, signed }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || `请求失败（HTTP ${res.status}）`);
    return data;
  }

  function listRemoteRoots(device) {
    return signedPost(device, '/api/remote-fs/roots');
  }

  function listRemoteDir(device, rootId, relPath = '') {
    return signedPost(device, '/api/remote-fs/list', { rootId: String(rootId || ''), relPath: String(relPath || '') });
  }

  function searchRemote(device, rootId, {
    relPath = '',
    query = '',
    mode = 'both',
    caseSensitive = false,
    maxResults = DEFAULT_SEARCH_RESULTS,
    maxDepth = DEFAULT_SEARCH_DEPTH,
  } = {}) {
    return signedPost(device, '/api/remote-fs/search', {
      rootId: String(rootId || ''),
      relPath: String(relPath || ''),
      query: String(query || ''),
      mode: String(mode || 'both'),
      caseSensitive: caseSensitive === true,
      maxResults,
      maxDepth,
    });
  }

  function withTimeout(promise, ms, label) {
    let timer;
    return Promise.race([
      promise.finally(() => clearTimeout(timer)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), ms);
        timer.unref?.();
      }),
    ]);
  }

  async function searchAllDevices(devices = [], {
    query = '',
    mode = 'name',
    caseSensitive = false,
    maxResults = 80,
    maxPerRoot = 30,
    maxDepth = DEFAULT_SEARCH_DEPTH,
    timeoutMs = SEARCH_TIMEOUT_MS,
  } = {}) {
    const cleanQuery = String(query || '').trim();
    if (!cleanQuery || cleanQuery.length > 200) {
      throw new Error('搜索关键词长度需在 1–200 个字符之间');
    }
    const rawMode = String(mode || 'name').toLowerCase();
    const cleanMode = rawMode === 'content' || rawMode === 'both' ? rawMode : 'name';
    const limit = Math.max(1, Math.min(200, Math.floor(Number(maxResults) || 80)));
    const perRoot = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Math.floor(Number(maxPerRoot) || 30)));
    const timeout = Math.max(500, Math.min(15000, Math.floor(Number(timeoutMs) || SEARCH_TIMEOUT_MS)));
    const targets = Array.isArray(devices) ? devices.filter(Boolean) : [];

    const allMatches = [];
    let anyTruncated = false;
    const summaries = await Promise.all(targets.map(async (device) => {
      const targetId = String(device.deviceId || '');
      const targetName = String(device.deviceName || targetId || '未知设备');
      try {
        const rootsRes = await withTimeout(listRemoteRoots(device), timeout, '获取目录列表超时');
        const roots = Array.isArray(rootsRes?.roots) ? rootsRes.roots : [];
        let matchCount = 0;
        let deviceTruncated = false;
        const errors = [];
        await Promise.all(roots.map(async (root) => {
          try {
            const res = await withTimeout(
              searchRemote(device, root.id, {
                query: cleanQuery,
                mode: cleanMode,
                caseSensitive: caseSensitive === true,
                maxResults: perRoot,
                maxDepth,
              }),
              timeout,
              '搜索超时'
            );
            if (res?.truncated) deviceTruncated = true;
            const list = Array.isArray(res?.matches) ? res.matches : [];
            matchCount += list.length;
            for (const item of list) {
              allMatches.push({
                ...item,
                deviceId: targetId,
                deviceName: targetName,
                rootId: root.id,
                rootName: root.name,
              });
            }
          } catch (err) {
            errors.push(`${root.name}: ${err?.message || err}`);
          }
        }));
        if (deviceTruncated) anyTruncated = true;
        return {
          deviceId: targetId,
          deviceName: targetName,
          ok: errors.length === 0 || matchCount > 0,
          rootCount: roots.length,
          matchCount,
          truncated: deviceTruncated,
          error: errors.join('；'),
        };
      } catch (err) {
        return {
          deviceId: targetId,
          deviceName: targetName,
          ok: false,
          rootCount: 0,
          matchCount: 0,
          truncated: false,
          error: String(err?.message || err),
        };
      }
    }));

    allMatches.sort((a, b) => ((b.mtime || 0) - (a.mtime || 0)) || String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'));
    const truncated = anyTruncated || allMatches.length > limit;
    logEvent('info', 'remote-fs', `跨设备搜索完成：「${cleanQuery}」，设备 ${targets.length} 台，命中 ${allMatches.length} 项${truncated ? '（已截断）' : ''}`);
    return {
      ok: true,
      query: cleanQuery,
      mode: cleanMode,
      totalMatches: allMatches.length,
      truncated,
      devices: summaries,
      matches: allMatches.slice(0, limit),
    };
  }

  function statRemote(device, rootId, relPath = '') {
    return signedPost(device, '/api/remote-fs/stat', { rootId: String(rootId || ''), relPath: String(relPath || '') });
  }

  function previewRemote(device, rootId, relPath = '') {
    return signedPost(device, '/api/remote-fs/preview', { rootId: String(rootId || ''), relPath: String(relPath || '') });
  }

  async function downloadRemoteFile(device, rootId, relPath, destPath, { fileName = '', expectedSize = 0 } = {}) {
    const { host, port } = endpointOf(device);
    const challenge = await requestChallenge(host, port);
    const payload = { requesterId: deviceId, rootId: String(rootId || ''), relPath: String(relPath || '') };
    const signed = signRequest(challenge, loadPrivateKey(), 'POST', '/api/remote-fs/download', payload);
    const bodyBuf = Buffer.from(JSON.stringify({ ...payload, signed }), 'utf8');
    const taskId = createTaskId('remote-dl', crypto.randomBytes(6).toString('hex'));
    const label = fileName || path.basename(destPath || relPath);
    const handle = taskManager.begin(taskId, {
      kind: 'remote-dl',
      name: label,
      total: expectedSize,
      meta: { destPath, deviceId: String(device?.deviceId || ''), deviceName: String(device?.deviceName || host) },
    });
    const tmpPath = `${destPath}.${crypto.randomBytes(4).toString('hex')}.part`;

    try {
      const socket = await openPeerSocket(host, port, handle.signal);
      const result = await new Promise((resolve, reject) => {
        const req = http.request({
          host,
          port,
          path: '/api/remote-fs/download',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': bodyBuf.length,
          },
          ...socketOptions(socket),
        }, (res) => {
          if (res.statusCode !== 200) {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              let msg = `下载失败（HTTP ${res.statusCode}）`;
              try {
                const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (json?.error) msg = json.error;
              } catch { /* ignore */ }
              reject(new Error(msg));
            });
            return;
          }
          const total = Number(res.headers['content-length']) || expectedSize || 0;
          let done = 0;
          handle.update({ total, done: 0 });
          const out = fs.createWriteStream(tmpPath);
          const onAbort = () => {
            res.destroy();
            out.destroy();
            reject(handle.signal.reason || new Error('下载已取消'));
          };
          handle.signal.addEventListener('abort', onAbort, { once: true });
          res.on('data', (chunk) => {
            done += chunk.length;
            handle.update({ done, total });
          });
          res.on('error', (err) => {
            handle.signal.removeEventListener('abort', onAbort);
            out.destroy();
            reject(err);
          });
          out.on('error', (err) => {
            handle.signal.removeEventListener('abort', onAbort);
            reject(err);
          });
          out.on('finish', () => {
            handle.signal.removeEventListener('abort', onAbort);
            resolve({ bytes: done });
          });
          res.pipe(out);
        });
        req.on('error', reject);
        req.end(bodyBuf);
      });
      await fs.promises.rename(tmpPath, destPath);
      handle.finish('done');
      logEvent('info', 'remote-fs', `已下载远程文件：${label}（${result.bytes} 字节）→ ${destPath}`);
      return { ok: true, taskId, destPath, bytes: result.bytes };
    } catch (error) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      handle.finish(handle.signal.aborted ? 'cancelled' : 'error', String(error.message || error));
      logEvent('error', 'remote-fs', `下载远程文件失败（${label}）：${error.message || error}`);
      throw error;
    }
  }

  async function uploadLocalFile(device, rootId, relPath, localPath) {
    const stat = await fs.promises.stat(localPath);
    if (!stat.isFile()) throw new Error('只能上传普通文件');
    const fileName = sanitizeFileName(path.basename(localPath));
    if (!fileName) throw new Error('文件名不合法');
    const { host, port } = endpointOf(device);
    const challenge = await requestChallenge(host, port);
    const payload = {
      requesterId: deviceId,
      rootId: String(rootId || ''),
      relPath: String(relPath || ''),
      fileName,
      size: stat.size,
    };
    const signed = signRequest(challenge, loadPrivateKey(), 'POST', '/api/remote-fs/upload', payload);
    const authHeader = Buffer.from(JSON.stringify({ ...payload, signed }), 'utf8').toString('base64url');
    const taskId = createTaskId('remote-ul', crypto.randomBytes(6).toString('hex'));
    const handle = taskManager.begin(taskId, {
      kind: 'remote-ul',
      name: fileName,
      total: stat.size,
      meta: { localPath, deviceId: String(device?.deviceId || ''), deviceName: String(device?.deviceName || host) },
    });

    try {
      const socket = await openPeerSocket(host, port, handle.signal);
      const data = await new Promise((resolve, reject) => {
        const req = http.request({
          host,
          port,
          path: '/api/remote-fs/upload',
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': stat.size,
            'X-Remote-Auth': authHeader,
          },
          ...socketOptions(socket),
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('error', reject);
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed = {};
            try { parsed = JSON.parse(text || '{}'); } catch { /* ignore */ }
            if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed);
            else reject(new Error(parsed?.error || `上传失败（HTTP ${res.statusCode}）`));
          });
        });
        req.on('error', reject);
        const input = fs.createReadStream(localPath);
        let done = 0;
        const onAbort = () => {
          input.destroy();
          req.destroy();
          reject(handle.signal.reason || new Error('上传已取消'));
        };
        handle.signal.addEventListener('abort', onAbort, { once: true });
        input.on('data', (chunk) => {
          done += chunk.length;
          handle.update({ done, total: stat.size });
        });
        input.on('error', (err) => {
          handle.signal.removeEventListener('abort', onAbort);
          req.destroy();
          reject(err);
        });
        input.on('end', () => handle.signal.removeEventListener('abort', onAbort));
        input.pipe(req);
      });
      handle.finish('done');
      logEvent('info', 'remote-fs', `已上传文件到对端：${fileName}（${stat.size} 字节）`);
      return { ok: true, taskId, entry: data.entry };
    } catch (error) {
      handle.finish(handle.signal.aborted ? 'cancelled' : 'error', String(error.message || error));
      logEvent('error', 'remote-fs', `上传文件到对端失败（${fileName}）：${error.message || error}`);
      throw error;
    }
  }

  return {
    getConfig,
    addRoot,
    updateRoot,
    removeRoot,
    toggleFavorite,
    handleRoute,
    listRemoteRoots,
    listRemoteDir,
    searchRemote,
    searchAllDevices,
    statRemote,
    previewRemote,
    downloadRemoteFile,
    uploadLocalFile,
  };
}

module.exports = {
  MAX_PREVIEW_TEXT,
  MAX_PREVIEW_IMAGE,
  createRemoteFsService,
};
