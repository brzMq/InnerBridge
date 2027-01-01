/* global Buffer */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URL } from 'node:url';
import { Readable, Writable } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createMobilePortal,
  sanitizeUploadFileName,
  resolveUniqueDest,
  normalizeMobileSettings,
  parseDeviceLabel,
} = require('../electron/mobile-portal.js');
const { createChatAccess } = require('../electron/chat-access.js');

function invokeRoute(portal, { method = 'GET', rawUrl = '/api/mobile/info', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = new Readable({ read() {} });
    req.method = method;
    req.url = rawUrl;
    req.headers = headers;
    req.socket = { remoteAddress: '::ffff:192.168.5.99' };

    const chunks = [];
    let statusCode = 200;
    const resHeaders = {};
    const res = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(Buffer.from(chunk));
        cb();
      },
    });
    res.headersSent = false;
    res.writeHead = (code, hdrs = {}) => {
      statusCode = code;
      res.headersSent = true;
      Object.assign(resHeaders, hdrs);
    };
    let resolved = false;
    const finish = () => {
      if (resolved) return;
      resolved = true;
      const buf = Buffer.concat(chunks);
      resolve({ status: statusCode, headers: resHeaders, buffer: buf, text: buf.toString('utf8') });
    };
    res.on('finish', finish);
    const origEnd = res.end.bind(res);
    res.end = (chunk, enc, cb) => {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), enc));
      return origEnd(undefined, undefined, cb);
    };

    const url = new URL(rawUrl, 'http://localhost');
    portal.handleRoute(req, res, url)
      .then((handled) => {
        if (!handled) resolve({ handled: false, status: 404, headers: {}, buffer: Buffer.alloc(0), text: '' });
      })
      .catch(reject);

    if (body !== null) {
      req.push(Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
    }
    req.push(null);
  });
}

test('sanitizeUploadFileName and resolveUniqueDest prevent traversal and overwrites', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-mobile-util-'));
  try {
    assert.equal(sanitizeUploadFileName('../../etc/passwd'), 'passwd');
    assert.equal(sanitizeUploadFileName('a:b*c?.png'), 'a_b_c_.png');
    assert.equal(sanitizeUploadFileName('...hidden.txt'), 'hidden.txt');
    assert.equal(sanitizeUploadFileName('', 'fallback.bin'), 'fallback.bin');

    const first = resolveUniqueDest(dir, 'photo.jpg');
    assert.equal(first.fileName, 'photo.jpg');
    fs.writeFileSync(first.fullPath, '1');
    const second = resolveUniqueDest(dir, 'photo.jpg');
    assert.equal(second.fileName, 'photo (1).jpg');
    fs.writeFileSync(second.fullPath, '2');
    const third = resolveUniqueDest(dir, 'photo.jpg');
    assert.equal(third.fileName, 'photo (2).jpg');

    const norm = normalizeMobileSettings({ allowFiles: false, allowUpload: true, receiveDir: dir });
    assert.equal(norm.allowFiles, false);
    assert.equal(norm.allowUpload, true);
    assert.equal(norm.receiveDir, path.resolve(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mobile portal lists, previews, downloads with Range, and blocks traversal/symlinks', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-mobile-fs-'));
  const rootDir = path.join(base, 'shared');
  const receiveDir = path.join(base, 'inbox');
  const secretFile = path.join(base, 'secret.txt');
  fs.mkdirSync(path.join(rootDir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'hello.txt'), '0123456789abcdef', 'utf8');
  fs.writeFileSync(path.join(rootDir, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  fs.writeFileSync(path.join(rootDir, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0, 4]));
  fs.writeFileSync(secretFile, 'top-secret', 'utf8');
  try {
    fs.symlinkSync(secretFile, path.join(rootDir, 'link.txt'));
  } catch { /* Windows without symlink privilege */ }

  const portal = createMobilePortal({
    deviceName: 'TestHost',
    platform: 'darwin',
    getRoots: () => [{ id: 'r1', name: '文档', path: rootDir, readOnly: true }],
    loadConfig: () => ({ allowFiles: true, allowUpload: true, receiveDir }),
  });

  try {
    const info = await invokeRoute(portal, { rawUrl: '/api/mobile/info' });
    assert.equal(info.status, 200);
    assert.equal(JSON.parse(info.text).deviceName, 'TestHost');
    assert.equal(JSON.parse(info.text).rootCount, 1);

    const roots = await invokeRoute(portal, { rawUrl: '/api/mobile/roots' });
    assert.equal(JSON.parse(roots.text).roots[0].path, undefined);

    const list = await invokeRoute(portal, { rawUrl: '/api/mobile/list?rootId=r1' });
    const names = JSON.parse(list.text).entries.map((e) => e.name);
    assert.equal(names[0], 'sub');
    assert.ok(names.includes('hello.txt'));
    assert.ok(!names.includes('link.txt'));

    const textPrev = await invokeRoute(portal, { rawUrl: '/api/mobile/preview?rootId=r1&relPath=hello.txt' });
    assert.equal(JSON.parse(textPrev.text).kind, 'text');
    assert.equal(JSON.parse(textPrev.text).text, '0123456789abcdef');

    const imgPrev = await invokeRoute(portal, { rawUrl: '/api/mobile/preview?rootId=r1&relPath=pic.png' });
    assert.equal(JSON.parse(imgPrev.text).kind, 'image');

    const binPrev = await invokeRoute(portal, { rawUrl: '/api/mobile/preview?rootId=r1&relPath=bin.dat' });
    assert.equal(JSON.parse(binPrev.text).previewable, false);

    const rangeDl = await invokeRoute(portal, {
      rawUrl: `/api/mobile/download/${encodeURIComponent('中文说明.txt')}?rootId=r1&relPath=hello.txt`,
      headers: { range: 'bytes=2-5' },
    });
    assert.equal(rangeDl.status, 206);
    assert.equal(rangeDl.text, '2345');

    fs.writeFileSync(path.join(rootDir, '测试报告_81ae0c30.pdf'), 'pdf-data', 'utf8');
    const cnDl = await invokeRoute(portal, {
      rawUrl: `/api/mobile/download/${encodeURIComponent('测试报告_81ae0c30.pdf')}?rootId=r1&relPath=${encodeURIComponent('测试报告_81ae0c30.pdf')}`,
    });
    assert.equal(cnDl.status, 200);
    assert.ok(cnDl.headers['Content-Disposition'].includes(`filename*=UTF-8''${encodeURIComponent('测试报告_81ae0c30.pdf')}`));
    assert.ok(!cnDl.headers['Content-Disposition'].includes('filename="'));

    const traversal = await invokeRoute(portal, { rawUrl: '/api/mobile/download?rootId=r1&relPath=../secret.txt' });
    assert.equal(traversal.status, 403);

    if (fs.existsSync(path.join(rootDir, 'link.txt'))) {
      const sym = await invokeRoute(portal, { rawUrl: '/api/mobile/download?rootId=r1&relPath=link.txt' });
      assert.equal(sym.status, 403);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('mobile portal uploads with conflict rename, saves texts, and respects disabled flags', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-mobile-up-'));
  const receiveDir = path.join(base, 'inbox');
  const portal = createMobilePortal({
    deviceName: 'MacTest',
    getRoots: () => [{ id: 'r1', name: '共享', path: base, readOnly: true }],
    loadConfig: () => ({ allowFiles: true, allowUpload: true, receiveDir }),
  });

  try {
    const up1 = await invokeRoute(portal, {
      method: 'POST',
      rawUrl: '/api/mobile/upload?name=report.txt&sender=iPhone',
      body: 'first-version',
    });
    assert.equal(up1.status, 200);
    assert.equal(JSON.parse(up1.text).file.name, 'report.txt');

    const up2 = await invokeRoute(portal, {
      method: 'POST',
      rawUrl: '/api/mobile/upload?name=report.txt&sender=iPhone',
      body: 'second-version',
    });
    assert.equal(up2.status, 200);
    assert.equal(JSON.parse(up2.text).file.name, 'report (1).txt');
    assert.equal(fs.readFileSync(path.join(receiveDir, 'report.txt'), 'utf8'), 'first-version');
    assert.equal(fs.readFileSync(path.join(receiveDir, 'report (1).txt'), 'utf8'), 'second-version');

    const tx = await invokeRoute(portal, {
      method: 'POST',
      rawUrl: '/api/mobile/text',
      body: JSON.stringify({ text: 'https://example.com', sender: 'iPhone' }),
    });
    assert.equal(tx.status, 200);

    const recent = await invokeRoute(portal, { rawUrl: '/api/mobile/recent' });
    const data = JSON.parse(recent.text);
    assert.equal(data.uploads.length, 2);
    assert.equal(data.texts.length, 1);
    assert.equal(data.texts[0].text, 'https://example.com');

    portal.updateSettings({ allowFiles: false, allowUpload: false });
    const blockedFiles = await invokeRoute(portal, { rawUrl: '/api/mobile/roots' });
    assert.equal(blockedFiles.status, 403);
    const blockedUp = await invokeRoute(portal, {
      method: 'POST',
      rawUrl: '/api/mobile/upload?name=x.txt',
      body: 'nope',
    });
    assert.equal(blockedUp.status, 403);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('mobile client tracking, device label parsing, and kick/revoke work properly', () => {
  assert.equal(parseDeviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'), 'iPhone · Safari');
  assert.equal(parseDeviceLabel('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36'), 'Android · Chrome');
  assert.equal(parseDeviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) MicroMessenger/8.0.50'), 'iPhone · 微信');
  assert.equal(parseDeviceLabel('Mozilla/5.0 (iPad; CPU OS 17_0) Version/17.0 Safari/605.1.15'), 'iPad · Safari');

  const access = createChatAccess('restricted');
  const token = access.issue();
  assert.equal(access.allows(token), true);

  const portal = createMobilePortal({ deviceName: 'Mac' });
  const written = [];
  let ended = false;
  const mockStream = {
    writableEnded: false,
    destroyed: false,
    write: (chunk) => written.push(chunk),
    end: () => { ended = true; mockStream.writableEnded = true; },
  };

  portal.touchClient({
    clientId: 'web_test_phone_1',
    nick: '我的 iPhone',
    ip: '::ffff:192.168.5.66',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Version/18.0 Safari/604.1',
    action: '在线 · 移动工作台',
    token,
    streamRes: mockStream,
  });

  const onlineList = portal.listClients();
  assert.equal(onlineList.length, 1);
  assert.equal(onlineList[0].online, true);
  assert.equal(onlineList[0].ip, '192.168.5.66');
  assert.equal(onlineList[0].name, '我的 iPhone');
  assert.equal(onlineList[0].deviceLabel, 'iPhone · Safari');

  const kicked = portal.kickClient('web_test_phone_1', (t) => access.revoke(t));
  assert.equal(kicked, true);
  assert.equal(ended, true);
  assert.ok(written.some((chunk) => chunk.includes('event: kicked')));
  assert.equal(access.allows(token), false);
  assert.equal(portal.listClients()[0].online, false);
});

test('mobile portal bidirectional outbound queue and callbacks work properly', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-mobile-bi-'));
  const receiveDir = path.join(base, 'inbox');
  const sendFile = path.join(base, '全国人事考试服务平台_81ae0c30.pdf');
  fs.writeFileSync(sendFile, 'hello-from-desktop', 'utf8');

  const events = { uploads: 0, texts: 0, outbound: 0 };
  const portal = createMobilePortal({
    deviceName: 'Mac',
    loadConfig: () => ({ allowFiles: true, allowUpload: true, receiveDir }),
    onUploadReceived: () => { events.uploads += 1; },
    onTextReceived: () => { events.texts += 1; },
    onOutboundChange: () => { events.outbound += 1; },
  });

  try {
    const pushedFile = portal.pushFileToMobile(sendFile);
    const pushedText = portal.pushTextToMobile('https://innerbridge.local');
    assert.equal(events.outbound, 2);
    assert.equal(pushedFile.kind, 'file');
    assert.equal(pushedFile.downloadCount, 0);
    assert.equal(pushedFile.lastDownloadedAt, 0);
    assert.ok(pushedFile.url.endsWith(`/${encodeURIComponent('全国人事考试服务平台_81ae0c30.pdf')}`));
    assert.equal(pushedText.kind, 'text');

    const outList = await invokeRoute(portal, { rawUrl: '/api/mobile/outbound' });
    assert.equal(outList.status, 200);
    const items = JSON.parse(outList.text).items;
    assert.equal(items.length, 2);
    assert.equal(items.find((i) => i.id === pushedFile.id).fullPath, undefined);

    const rangeDl = await invokeRoute(portal, { rawUrl: pushedFile.url, headers: { range: 'bytes=6-9' } });
    assert.equal(rangeDl.status, 206);
    assert.equal(rangeDl.text, 'from');
    assert.equal(portal.getOutbound().find((i) => i.id === pushedFile.id).downloadCount, 0);

    const dl = await invokeRoute(portal, { rawUrl: pushedFile.url });
    assert.equal(dl.status, 200);
    assert.equal(dl.text, 'hello-from-desktop');
    assert.ok(dl.headers['Content-Disposition'].includes(`filename*=UTF-8''${encodeURIComponent('全国人事考试服务平台_81ae0c30.pdf')}`));
    assert.ok(!dl.headers['Content-Disposition'].includes('filename="'));
    assert.ok(!dl.headers['Content-Disposition'].includes('____'));
    const afterDl = portal.getOutbound().find((i) => i.id === pushedFile.id);
    assert.equal(afterDl.downloadCount, 1);
    assert.ok(afterDl.lastDownloadedAt > 0);
    assert.equal(events.outbound, 3);

    assert.equal(portal.removeOutbound(pushedFile.id), true);
    assert.equal(events.outbound, 4);
    const missing = await invokeRoute(portal, { rawUrl: pushedFile.url });
    assert.equal(missing.status, 404);

    await invokeRoute(portal, { method: 'POST', rawUrl: '/api/mobile/upload?name=from-phone.txt&sender=iPhone', body: 'hi' });
    await invokeRoute(portal, { method: 'POST', rawUrl: '/api/mobile/text', body: JSON.stringify({ text: 'link', sender: 'iPhone' }) });
    assert.equal(events.uploads, 1);
    assert.equal(events.texts, 1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('touchClient deduplicates fallback ip records and stale offline duplicates from same phone', () => {
  const portal = createMobilePortal({ deviceName: 'Mac' });
  const ua = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36';
  const mockStream = {
    writableEnded: false,
    destroyed: false,
    write: () => {},
    end: () => { mockStream.writableEnded = true; },
  };

  // 1) Request without clientId arrives first -> creates ip: fallback
  portal.touchClient({ ip: '::ffff:192.168.5.14', userAgent: ua, action: '已打开移动工作台' });
  assert.equal(portal.listClients().length, 1);

  // 2) SSE connects with real clientId -> merges and removes ip: fallback
  portal.touchClient({
    clientId: 'web_android_816',
    nick: '访客816',
    ip: '192.168.5.14',
    userAgent: ua,
    action: '在线 · 移动工作台',
    streamRes: mockStream,
  });
  let list = portal.listClients();
  assert.equal(list.length, 1);
  assert.equal(list[0].clientId, 'web_android_816');
  assert.equal(list[0].name, '访客816');
  assert.equal(list[0].online, true);

  // 3) Another request without clientId arrives while online -> attaches to existing online entry
  portal.touchClient({ ip: '192.168.5.14', userAgent: ua, action: '浏览目录：文档' });
  list = portal.listClients();
  assert.equal(list.length, 1);
  assert.equal(list[0].lastAction, '浏览目录：文档');
  assert.equal(list[0].online, true);

  // 4) Stale offline record with same IP + UA is removed when a new real clientId arrives
  portal.detachStream('web_android_816', mockStream);
  portal.touchClient({
    clientId: 'web_android_new',
    nick: '访客999',
    ip: '192.168.5.14',
    userAgent: ua,
    action: '在线 · 移动工作台',
    streamRes: mockStream,
  });
  list = portal.listClients();
  assert.equal(list.length, 1);
  assert.equal(list[0].clientId, 'web_android_new');
  assert.equal(list[0].name, '访客999');
});
