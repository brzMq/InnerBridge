const { createChallengeLedger } = require('../core/light-auth');
/**
 * 局域网聊天服务（内嵌于 Windows 共享端主进程）
 * - GET  /           网页版聊天室（手机/任意浏览器可用）
 * - GET  /api/msg    消息历史
 * - POST /api/msg    发送消息 {nick, text}
 * - GET  /api/stream SSE 实时推送
 * - POST /api/shares/challenge  轻量认证挑战（需注入 issueShareChallenge）
 * - POST /api/shares/manifest   已签名的共享清单（需注入 verifyShareAuth）
 * 零依赖：Node 原生 http。消息持久化到 messages.jsonl，内存与文件均上限 MAX_MSG（1000）条。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { createChatCache } = require('./chat-cache');
const { createChatAccess, requestChatToken, LIFETIME } = require('./chat-access');
const {
  normalizeClientId,
  resolveReply,
  selectMessages,
} = require('./chat-protocol');

const MAX_MSG = 1000; // 内存与持久化文件的最大消息条数（超出裁剪最旧的）
const MAX_NICK = 32;
const { MAX_TEXT } = require('../core/chat-text.mjs');
const MAX_IMG = 5 * 1024 * 1024; // 图片大小上限 5MB
const MAX_TEXT_FILE = 1 * 1024 * 1024;
const MAX_ARCHIVE = 200 * 1024 * 1024;
const MAX_GENERIC_FILE = 200 * 1024 * 1024;
// 允许上传的文本文件扩展名（白名单）
const TEXT_EXTS = new Set([
  'txt', 'text', 'md', 'markdown', 'rst', 'adoc', 'csv', 'tsv', 'log', 'json', 'json5', 'jsonl',
  'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'properties', 'env', 'xml', 'xsl', 'xsd', 'sql',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue', 'svelte', 'astro', 'py', 'rb', 'php', 'java',
  'go', 'rs', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'swift', 'kt', 'kts', 'sh', 'bash', 'zsh',
  'fish', 'bat', 'cmd', 'ps1', 'psm1', 'html', 'htm', 'css', 'scss', 'less', 'graphql', 'gql',
  'tex', 'rtf', 'svg',
]);
const ARCHIVE_EXTS = new Set(['zip', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'ico', 'avif', 'heic', 'heif']);

// ---------- 持久化 ----------

function loadPersist(file) {
  if (!file || !fs.existsSync(file)) return [];
  try {
    const lines = fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean);
    const msgs = lines
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .filter((m) => m && typeof m.id === 'number' && typeof m.text === 'string');
    return msgs.slice(-MAX_MSG);
  } catch {
    return [];
  }
}

function appendPersist(file, msg) {
  if (!file) return;
  try {
    fs.appendFileSync(file, JSON.stringify(msg) + '\n', 'utf-8');
  } catch {
    /* 磁盘失败不影响聊天 */
  }
}

function rewritePersist(file, list) {
  if (!file) return;
  try { fs.writeFileSync(file, list.map((m) => JSON.stringify(m)).join('\n') + (list.length ? '\n' : ''), 'utf-8'); } catch { /* ignore */ }
}

/** 纯函数：把消息行裁剪到最近 max 条（保留末尾），供单测；未超限时返回原数组 */
function trimLines(lines, max) {
  if (!Array.isArray(lines) || lines.length <= max) return lines;
  return lines.slice(-max);
}

/** 文件行数超过上限时裁剪（保留最近 MAX_MSG 条），用临时文件+rename 原子重写降低损坏风险 */
function trimPersist(file) {
  if (!file || !fs.existsSync(file)) return;
  try {
    const lines = fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean);
    const keptArr = trimLines(lines, MAX_MSG);
    if (keptArr.length === lines.length) return; // 未超上限，无需重写
    const kept = keptArr.join('\n') + '\n';
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, kept, 'utf-8');
    fs.renameSync(tmp, file);
  } catch {
    /* 忽略 */
  }
}

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      data += c;
      if (data.length > 100 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function stageUpload(req, temp, maxBytes) {
  let size = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > maxBytes) return callback(new Error('文件超过大小限制'));
      callback(null, chunk);
    },
  });
  await pipeline(req, limiter, fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
  return size;
}

async function readPrefix(file, length) {
  const fd = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fd.read(buf);
    return buf.subarray(0, bytesRead);
  } finally { await fd.close(); }
}

/** 通过 magic bytes 检测图片类型，返回 {ext, mime} 或 null */
function detectImageType(buf) {
  if (!buf || buf.length < 2) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: 'png', mime: 'image/png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return { ext: 'gif', mime: 'image/gif' };
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return { ext: 'webp', mime: 'image/webp' };
  if (buf[0] === 0x42 && buf[1] === 0x4d) return { ext: 'bmp', mime: 'image/bmp' };
  if ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) || (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)) return { ext: 'tiff', mime: 'image/tiff' };
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return { ext: 'ico', mime: 'image/x-icon' };
  if (buf.length >= 12 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (['avif', 'avis', 'heic', 'heix', 'hevc', 'hevx'].includes(brand)) {
      return { ext: brand.startsWith('hei') ? 'heic' : 'avif', mime: brand.startsWith('hei') ? 'image/heic' : 'image/avif' };
    }
  }
  return null;
}

function cleanUploadName(origName, fallback) {
  return String(origName || '').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 80) || fallback;
}

function uploadPolicy(origName, contentType) {
  const ext = path.extname(String(origName || '')).slice(1).toLowerCase();
  if (String(contentType || '').toLowerCase().startsWith('image/') || IMAGE_EXTS.has(ext)) {
    return { kind: 'image', maxBytes: MAX_GENERIC_FILE };
  }
  if (ARCHIVE_EXTS.has(ext)) return { kind: 'archive', maxBytes: MAX_ARCHIVE };
  if (TEXT_EXTS.has(ext)) return { kind: 'text', maxBytes: MAX_GENERIC_FILE };
  return { kind: 'file', maxBytes: MAX_GENERIC_FILE };
}

async function storeUpload({ temp, size, origName, folder, policy, imagesDir, filesDir }) {
  const image = !folder && size <= MAX_IMG ? detectImageType(await readPrefix(temp, 16)) : null;
  const name = cleanUploadName(origName, 'file');
  const extension = path.extname(name).slice(1).toLowerCase();
  let kind = image ? 'image' : policy.kind === 'archive' ? (folder ? 'folder' : 'archive') : 'file';
  if (folder && (extension !== 'zip' || !size)) throw new Error('文件夹附件缺少 ZIP 内容');
  if (!image && policy.kind === 'text' && size <= MAX_TEXT_FILE) {
    const buf = await fs.promises.readFile(temp);
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(buf);
      if (!buf.includes(0)) kind = 'text';
    } catch { /* 保留原字节，作为普通附件发送 */ }
  }
  const dir = image ? imagesDir : filesDir;
  if (!dir) throw new Error('附件存储未配置');
  const ext = image?.ext || extension.replace(/[^a-z0-9]/g, '').slice(0, 12);
  const stored = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext ? `.${ext}` : ''}`;
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.rename(temp, path.join(dir, stored));
  return { url: `/${image ? 'img' : 'file'}/${stored}`, name, size, kind };
}

function startChatServer(preferredPort = 7890, opts = {}) {
  const persistFile = opts.file || null;
  const imagesDir = opts.imagesDir || null;
  const filesDir = opts.filesDir || null;
  const listenHost = opts.host || '0.0.0.0';
  const onEvent = (e) => { try { opts.onEvent && opts.onEvent(e); } catch { /* 忽略日志回调自身异常 */ } };
  const onAccess = (e) => { try { opts.onAccess && opts.onAccess({ ...e, ip: String(e.ip || '').replace(/^::ffff:/, '') }); } catch { /* 记录失败不影响业务 */ } };
  const messages = loadPersist(persistFile);
  const cache = createChatCache({ imagesDir, filesDir, messages, quotaBytes: opts.quotaBytes || (() => 0) });
  const access = createChatAccess(opts.accessMode);
  const clients = new Map();
  const shareChallenges = createChallengeLedger();
  let maxId = messages.reduce((max, message) => Math.max(max, message.id || 0), 0);

  const broadcastEvent = (event, data) => {
    const payload = `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`;
    for (const [res, token] of clients) {
      if (res.writableEnded || res.destroyed) continue;
      if (!access.allows(token)) { res.end(); continue; }
      try {
        res.write(payload);
      } catch {
        clients.delete(res);
      }
    }
  };
  const broadcast = (msg) => broadcastEvent('', msg);
  const broadcastPresence = () => broadcastEvent('presence', { online: clients.size });

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    // CORS 预检
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      });
      res.end();
      return;
    }

    // 网页版聊天室
    if (req.method === 'GET' && url.pathname === '/') {
      const html = fs.readFileSync(path.join(__dirname, 'chat.html'), 'utf-8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer' });
      res.end(html.replace('__CHAT_TEXT_LIMIT__', String(MAX_TEXT)));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/vendor/jszip.min.js') {
      const jszip = require.resolve('jszip/dist/jszip.min.js');
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'max-age=86400' });
      fs.createReadStream(jszip).pipe(res);
      return;
    }

    // 轻量免密共享清单：仅由主进程注入挑战签发器与签名校验器后开放
    // 未注入时这两个路由不注册，请求落入 404 —— 避免未接线状态下裸奔。
    if (req.method === 'POST' && url.pathname === '/api/shares/challenge' && typeof opts.issueShareChallenge === 'function') {
      try {
        const input = JSON.parse(await readBody(req));
        const challenge = opts.issueShareChallenge(String(input.requesterId || ''));
        if (!challenge) return sendJSON(res, 403, { error: '设备未获信任' });
        onAccess({ requesterId: String(input.requesterId || ''), ip: req.socket.remoteAddress, kind: 'share' });
        return sendJSON(res, 200, shareChallenges.issue(challenge));
      } catch { return sendJSON(res, 400, { error: '挑战请求无效' }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/shares/manifest' && typeof opts.verifyShareAuth === 'function') {
      try {
        const input = JSON.parse(await readBody(req));
        if (!opts.verifyShareAuth(input.signed, String(input.requesterId || '')) || !shareChallenges.consume(input.signed?.challenge)) return sendJSON(res, 403, { error: '设备未获信任' });
        onAccess({ requesterId: String(input.requesterId || ''), ip: req.socket.remoteAddress, kind: 'share' });
        return sendJSON(res, 200, { shares: typeof opts.shareManifest === 'function' ? opts.shareManifest() : [] });
      } catch { return sendJSON(res, 400, { error: '认证请求无效' }); }
    }

    const token = requestChatToken(req, url);
    if (req.method === 'GET' && url.pathname === '/api/chat/access') {
      return sendJSON(res, 200, { mode: access.mode, allowed: access.allows(token) });
    }
    if (req.method === 'POST' && url.pathname === '/api/chat/join') {
      try {
        const { code } = JSON.parse(await readBody(req));
        const result = access.join(code, req.socket.remoteAddress);
        if (!result.ok) return sendJSON(res, result.status, { error: result.error });
        if (result.token) res.setHeader('Set-Cookie', `innerbridge_chat=${result.token}; Max-Age=${LIFETIME / 1000}; HttpOnly; SameSite=Strict; Path=/`);
        return sendJSON(res, 200, result);
      } catch { return sendJSON(res, 400, { error: '加入请求无效' }); }
    }
    const protectedRoute = ['/api/msg', '/api/upload', '/api/stream'].includes(url.pathname) ||
      url.pathname.startsWith('/img/') || url.pathname.startsWith('/file/');
    if (protectedRoute && !access.allows(token)) return sendJSON(res, 401, { error: '请输入群聊访问码', code: 'CHAT_ACCESS_REQUIRED' });

    // 消息历史
    if (req.method === 'GET' && url.pathname === '/api/msg') {
      const list = selectMessages(messages, {
        since: url.searchParams.get('since'),
        before: url.searchParams.get('before'),
        limit: url.searchParams.get('limit'),
        q: url.searchParams.get('q'),
      });
      sendJSON(res, 200, { messages: list });
      return;
    }


    // 文件上传（二进制 body；文件夹由客户端压缩为 zip，并附带 ?folder=1）
    if (req.method === 'POST' && url.pathname === '/api/upload') {
      const requesterId = String(url.searchParams.get('requesterId') || '').trim().slice(0, 80);
      if (!requesterId) return sendJSON(res, 400, { error: '上传必须携带设备身份' });
      const origName = url.searchParams.get('name') || '';
      const policy = uploadPolicy(origName, req.headers['content-type']);
      const declared = Number(req.headers['content-length']);
      if (declared > policy.maxBytes) return sendJSON(res, 413, { error: '文件超过大小限制' });
      const folder = url.searchParams.get('folder') === '1';
      if (!cache.staging) return sendJSON(res, 400, { error: '附件存储未配置' });
      const temp = path.join(cache.staging, `${crypto.randomUUID()}.part`);
      try {
        if (!cache.reserve(temp, Number.isFinite(declared) ? declared : policy.maxBytes)) return sendJSON(res, 507, { error: '群聊附件缓存配额不足' });
        await fs.promises.mkdir(cache.staging, { recursive: true });
        if (!(await fs.promises.lstat(cache.staging)).isDirectory()) throw new Error('群聊暂存目录无效');
        const size = await stageUpload(req, temp, policy.maxBytes);
        if (!access.allows(token)) return sendJSON(res, 401, { error: '群聊访问权限已失效', code: 'CHAT_ACCESS_REQUIRED' });
        if (!size && !origName.trim()) throw new Error('空文件需要文件名');
        const result = await storeUpload({ temp, size, origName, folder, policy, imagesDir, filesDir });
        onEvent({ level: 'info', source: 'chat', message: `附件已上传：${result.name}（${size} 字节）` });
        onAccess({ requesterId, ip: req.socket.remoteAddress, kind: 'chat' });
        return sendJSON(res, 200, { ok: true, ...result });
      } catch (error) {
        onEvent({ level: 'warn', source: 'chat', message: '文件上传失败: ' + error.message });
        if (!res.destroyed) return sendJSON(res, 400, { error: String(error.message || error) });
      } finally {
        await fs.promises.unlink(temp).catch(() => {});
        cache.release(temp);
      }
      return;
    }

    // 图片访问（静态服务，basename 防路径穿越）
    if (req.method === 'GET' && url.pathname.startsWith('/img/')) {
      const name = path.basename(url.pathname);
      const file = imagesDir ? path.join(imagesDir, name) : null;
      if (!file || !fs.existsSync(file)) return sendJSON(res, 404, { error: '图片不存在' });
      const head = await readPrefix(file, 16).catch(() => null);
      if (!head) return sendJSON(res, 404, { error: '图片不存在' });
      const type = detectImageType(head);
      res.writeHead(200, {
        'Content-Type': type ? type.mime : 'application/octet-stream',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
      fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
      return;
    }

    // 文本文件下载（附件，basename 防路径穿越）
    if (req.method === 'GET' && url.pathname.startsWith('/file/')) {
      const name = path.basename(url.pathname);
      const file = filesDir ? path.join(filesDir, name) : null;
      if (!file || !fs.existsSync(file)) return sendJSON(res, 404, { error: '文件不存在' });
      const ext = path.extname(name).slice(1).toLowerCase();
      const mime = {
        txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv', log: 'text/plain',
        zip: 'application/zip', '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar',
        tar: 'application/x-tar', gz: 'application/gzip', tgz: 'application/gzip',
        bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', ico: 'image/x-icon', avif: 'image/avif', heic: 'image/heic', heif: 'image/heif',
      }[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': TEXT_EXTS.has(ext) ? mime + '; charset=utf-8' : mime,
        'Content-Disposition': `attachment; filename="file-${name}"`,
        'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
      fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
      return;
    }

    // 发送消息（支持图片 image、文本文件 file，text 可为空）
    if (req.method === 'POST' && url.pathname === '/api/msg') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        if (!access.allows(token)) return sendJSON(res, 401, { error: '群聊访问权限已失效', code: 'CHAT_ACCESS_REQUIRED' });
        const requesterId = String(body.requesterId || '').trim().slice(0, 80);
        const nick = String(body.nick || '').trim().slice(0, MAX_NICK);
        const text = String(body.text || '').trim();
        if (text.length > MAX_TEXT) {
          return sendJSON(res, 413, { code: 'CHAT_TEXT_TOO_LONG', error: '消息过长，请以 TXT 附件发送' });
        }
        const clientId = normalizeClientId(body.clientId);
        const image = typeof body.image === 'string' && /^\/img\/[A-Za-z0-9._-]+$/.test(body.image) ? body.image : null;
        const file =
          body.file && typeof body.file === 'object' &&
          typeof body.file.url === 'string' && /^\/file\/[A-Za-z0-9._-]+$/.test(body.file.url) &&
          typeof body.file.name === 'string' && body.file.name.length <= 80
            ? {
                url: body.file.url,
                name: body.file.name.slice(0, 80),
                kind: ['text', 'file', 'archive', 'folder'].includes(body.file.kind) ? body.file.kind : 'file',
                size: Number.isFinite(body.file.size) && body.file.size >= 0 ? Math.floor(body.file.size) : 0,
              }
            : null;
        if (!requesterId) {
          onEvent({ level: 'warn', source: 'chat', message: '消息被拒: 未携带设备身份（不允许匿名发言）' });
          return sendJSON(res, 400, { error: '请以本机设备身份进入群聊，不允许匿名发言' });
        }
        if (!nick) {
          onEvent({ level: 'warn', source: 'chat', message: '消息被拒: 昵称为空' });
          return sendJSON(res, 400, { error: '昵称不能为空' });
        }
        if (!text && !image && !file) {
          onEvent({ level: 'warn', source: 'chat', message: '消息被拒: 内容为空' });
          return sendJSON(res, 400, { error: '内容不能为空' });
        }
        if (clientId) {
          const existing = messages.find((message) => message.clientId === clientId);
          if (existing) return sendJSON(res, 200, { ok: true, duplicate: true, msg: existing });
        }
        const reply = resolveReply(body.replyTo, messages);
        const msg = {
          id: ++maxId,
          nick,
          requesterId,
          text,
          ts: Date.now(),
          ...(clientId ? { clientId } : {}),
          ...(reply ? { reply } : {}),
          ...(image ? { image } : {}),
          ...(file ? { file } : {}),
        };
        messages.push(msg);
        appendPersist(persistFile, msg);
        if (messages.length > MAX_MSG) {
          messages.splice(0, messages.length - MAX_MSG);
          trimPersist(persistFile); // 先追加后裁剪，文件最多 MAX_MSG+1 行 → 裁到 MAX_MSG
        }
        broadcast(msg);
        let preview;
        if (image) preview = '[图片]' + (text.length > 100 ? text.slice(0, 100) + '…' : text);
        else if (file) preview = `[文件] ${file.name}`;
        else preview = text.length > 120 ? text.slice(0, 120) + '…' : text;
        onEvent({ level: 'info', source: 'chat', message: `消息 [${msg.nick}]: ${preview}` });
        onAccess({ requesterId, ip: req.socket.remoteAddress, kind: 'chat', name: nick });
        sendJSON(res, 200, { ok: true, msg });
      } catch (e) {
        onEvent({ level: 'warn', source: 'chat', message: '消息被拒: ' + (e.message || e) });
        sendJSON(res, 400, { error: String(e.message || e) });
      }
      return;
    }


    // SSE 实时推送
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      res.write(': connected\n\n');
      clients.set(res, token);
      broadcastPresence();
      const heartbeat = setInterval(() => {
        if (!access.allows(token)) { res.end(); return; }
        try { res.write(': ping\n\n'); } catch { /* close handler cleans up */ }
      }, 20000);
      onEvent({ level: 'info', source: 'chat', message: `SSE 客户端接入，当前在线 ${clients.size}` });
      req.on('close', () => {
        clearInterval(heartbeat);
        clients.delete(res);
        broadcastPresence();
        onEvent({ level: 'info', source: 'chat', message: `SSE 客户端断开，剩余 ${clients.size}` });
      });
      return;
    }

    sendJSON(res, 404, { error: 'not found' });
  };

  const server = http.createServer(handler);

  return new Promise((resolve, reject) => {
    const tryPort = (port) => {
      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && port < preferredPort + 10) {
          tryPort(port + 1);
        } else {
          reject(err);
        }
      });
      server.listen(port, listenHost, () => {
        const actualPort = server.address().port;
        resolve({ port: actualPort, url: `http://127.0.0.1:${actualPort}` });
      });
    };
    tryPort(preferredPort);
  }).then((info) => ({
    ...info,
    server,
    messages,
    broadcast,
    broadcastEvent,
    online: () => clients.size,
    cacheStats: cache.usage,
    sweepCache: cache.sweep,
    accessInfo: () => ({ mode: access.mode, code: access.code }),
    issueLocalSession: () => access.issue(),
    setAccessMode(mode, rotate) {
      if (!access.configure(mode, rotate)) return;
      for (const res of clients.keys()) res.end('event: access\ndata: {}\n\n');
    },
    deleteMessages: (ids) => { const wanted = new Set((ids || []).map(Number)); const kept = messages.filter((m) => !wanted.has(m.id)); messages.splice(0, messages.length, ...kept); rewritePersist(persistFile, messages); broadcastEvent('reset', { reason: 'delete' }); return kept.length; },
  }));
}

module.exports = { startChatServer, trimLines, uploadPolicy };
