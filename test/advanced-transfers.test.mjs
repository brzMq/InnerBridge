import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { TextDecoder } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { startChatServer } = require('../electron/chat-server');
const { createChatAccess } = require('../electron/chat-access');
const { createChatCache, DAY } = require('../electron/chat-cache');
const { uploadSelectedChatFile } = require('../electron/chat-upload-client');
const { createTransferRunner } = require('../electron/transfer-runner');
const { startTransferServer } = require('../electron/transfer-server');
const { createTransferJournal } = require('../electron/transfer-journal');
const { createManifest } = require('../core/transfer');
const { fileJob } = require('../electron/file-jobs');
const { preserveVersion } = require('../electron/sync-versions');

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-advanced-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('群聊受限模式保护历史、实时流、上传与下载，换码撤销会话', async (t) => {
  const root = temp(t);
  const server = await startChatServer(0, { host: '127.0.0.1', filesDir: root, imagesDir: root, accessMode: 'restricted' });
  t.after(() => new Promise((resolve) => server.server.close(resolve)));
  const get = (route, options) => fetch(server.url + route, options);
  for (const route of ['/api/msg', '/api/stream', '/img/example.png', '/file/example.txt']) {
    assert.equal((await get(route)).status, 401);
  }
  assert.equal((await get('/api/upload?requesterId=guest', { method: 'POST' })).status, 401);
  assert.equal((await get('/api/msg', { method: 'POST' })).status, 401);
  const join = await get('/api/chat/join', { method: 'POST', body: JSON.stringify({ code: server.accessInfo().code }) });
  assert.equal(join.status, 200);
  const { token } = await join.json();
  const cookie = join.headers.get('set-cookie').split(';')[0];
  const upload = await get('/api/upload?requesterId=guest&name=file.txt', { method: 'POST', headers: { Cookie: cookie }, body: 'hello' });
  const file = await upload.json();
  assert.equal(file.kind, 'text');
  assert.equal(await get(file.url + '?chatToken=' + token).then((response) => response.text()), 'hello');
  const stream = await get('/api/stream', { headers: { Cookie: cookie } });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  try {
    server.setAccessMode('restricted', true);
    let text = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    assert.match(text, /event: access/);
    assert.equal((await get('/api/msg', { headers: { Cookie: cookie } })).status, 401);
  } finally { await reader.cancel(); }
  server.setAccessMode('open');
  assert.equal((await get('/api/msg')).status, 200);
});

test('访问码错误尝试限流，群聊会话自动过期', () => {
  let time = 100;
  const access = createChatAccess('restricted', () => time);
  for (let i = 0; i < 8; i++) assert.equal(access.join('wrong', 'test').status, 403);
  assert.equal(access.join(access.code, 'test').status, 429);
  time += 300001;
  const result = access.join(access.code, 'test');
  assert.equal(access.allows(result.token), true);
  time += 12 * 60 * 60 * 1000 + 1;
  assert.equal(access.allows(result.token), false);
});

test('桌面原生文件与文件夹以流上传，ZIP 保留目录层级', async (t) => {
  const root = temp(t);
  const filesDir = path.join(root, 'received');
  const server = await startChatServer(0, { host: '127.0.0.1', filesDir, quotaBytes: () => 1024 * 1024 });
  t.after(() => new Promise((resolve) => server.server.close(resolve)));
  const folder = path.join(root, 'folder');
  fs.mkdirSync(folder);
  const source = path.join(folder, 'example.txt');
  fs.writeFileSync(source, 'file data');
  const settings = { origin: server.url, requesterId: 'device', cacheDir: path.join(root, 'outbound'), progress: () => {} };
  const single = await uploadSelectedChatFile({ ...settings, selection: { file: source, name: 'example.txt' } });
  assert.equal(single.size, 9);
  const zipped = await uploadSelectedChatFile({ ...settings, selection: { file: folder, name: 'folder', folder: true } });
  assert.equal(zipped.kind, 'folder');
  const buffer = await fetch(server.url + zipped.url).then((response) => response.arrayBuffer());
  const zip = await require('jszip').loadAsync(buffer);
  assert.equal(await zip.file('folder/example.txt').async('string'), 'file data');
  assert.deepEqual(fs.readdirSync(settings.cacheDir), []);
  assert.deepEqual(fs.readdirSync(path.join(filesDir, '.incoming')), []);
});

test('缓存清理保留消息引用、刚上传文件和活动暂存，配额不足拒绝写入', (t) => {
  const root = temp(t);
  const filesDir = path.join(root, 'files');
  const staging = path.join(filesDir, '.incoming');
  fs.mkdirSync(staging, { recursive: true });
  const now = Date.now();
  function write(dir, name, old) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'data');
    if (old) fs.utimesSync(file, new Date(now - DAY - 1000), new Date(now - DAY - 1000));
    return file;
  }
  const ref = write(filesDir, '123-aaaaaa.txt', true);
  const orphan = write(filesDir, '123-bbbbbb.txt', true);
  const recent = write(filesDir, '123-cccccc.txt', false);
  const part = write(staging, crypto.randomUUID() + '.part', true);
  const cache = createChatCache({ filesDir, messages: [{ file: { url: '/file/' + path.basename(ref) } }], quotaBytes: () => 12, now: () => now });
  assert.equal(cache.reserve(part, 4), true);
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.existsSync(part), false); // a stale on-disk part may be swept before a new reservation
  fs.writeFileSync(part, 'data');
  fs.utimesSync(part, new Date(now - DAY - 1000), new Date(now - DAY - 1000));
  cache.sweep();
  assert.ok([ref, recent, part].every((file) => fs.existsSync(file)));
  assert.equal(cache.reserve('another', 1), false);
  cache.release(part);
  cache.sweep();
  assert.equal(fs.existsSync(part), false);
});

async function transfer(t, { journal, quotaBytes } = {}) {
  const root = temp(t);
  const source = path.join(root, 'source.bin');
  const chunkSize = 64 * 1024;
  const data = Buffer.alloc(chunkSize * 2, 42);
  fs.writeFileSync(source, data);
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  const manifest = createManifest({ senderId: 'a', receiverId: 'b', name: 'result.bin', size: data.length, chunkSize, sha256 });
  const receiveDir = path.join(root, 'destination');
  const settings = { port: 0, host: '127.0.0.1', root: path.join(root, 'incoming'), authorize: (_manifest, token) => token === 'secret', quotaBytes };
  if (journal) settings.journal = createTransferJournal(path.join(root, 'journal'), { seal: (value) => Buffer.from(value), unseal: (value) => value.toString() });
  let server = await startTransferServer(settings);
  t.after(() => server.close());
  const restart = async () => {
    await server.close();
    server = await startTransferServer(settings);
    return server;
  };
  const offer = await fetch(`http://127.0.0.1:${server.port}/api/transfer/offer`, { method: 'POST', headers: { Authorization: 'Bearer secret' }, body: JSON.stringify({ manifest }) });
  assert.equal(offer.status, 200);
  const decision = server.decide(manifest.transferId, true, receiveDir, 'secret');
  const sendInfo = { transferId: manifest.transferId, file: { path: source, name: 'source.bin', sha256 }, host: '127.0.0.1', port: server.port, token: 'secret', total: data.length, chunkCount: 2, state: 'paused' };
  return { server, restart, decision, sendInfo, chunkSize, data, receiveDir };
}

test('P2P 丢失中间分块响应后查询原会话，只发送缺块', async (t) => {
  const f = await transfer(t);
  assert.equal(f.decision.ok, true);
  const posted = [];
  f.server.server.prependListener('request', (req, res) => {
    if (!req.url.endsWith('/chunk')) return;
    const index = Number(req.headers['x-chunk-index']);
    posted.push(index);
    if (posted.length === 1) res.end = () => res.destroy();
  });
  await createTransferRunner({ chunkSize: f.chunkSize }).start(f.sendInfo);
  assert.equal(f.sendInfo.state, 'done');
  assert.deepEqual(posted, [0, 1]);
  assert.deepEqual(fs.readFileSync(path.join(f.receiveDir, 'result.bin')), f.data);
});

test('接收端重启后从会话日志恢复已收块，并验证续传源文件', async (t) => {
  const f = await transfer(t, { journal: true });
  assert.equal(f.decision.ok, true);
  const first = await fetch(`http://127.0.0.1:${f.server.port}/transfer/${f.sendInfo.transferId}/chunk`, {
    method: 'POST', headers: { Authorization: 'Bearer secret', 'X-Chunk-Index': '0' }, body: f.data.subarray(0, f.chunkSize),
  });
  assert.equal(first.status, 200);
  const restored = await f.restart();
  const info = { ...f.sendInfo, port: restored.port };
  const posted = [];
  restored.server.prependListener('request', (req) => {
    if (req.url.endsWith('/chunk')) posted.push(Number(req.headers['x-chunk-index']));
  });
  fs.writeFileSync(info.file.path, Buffer.alloc(f.data.length, 10));
  await createTransferRunner({ chunkSize: f.chunkSize }).start(info, true);
  assert.match(info.error, /源文件已变化/);
  assert.deepEqual(posted, []);
  fs.writeFileSync(info.file.path, f.data);
  await createTransferRunner({ chunkSize: f.chunkSize }).start(info, true);
  assert.equal(info.state, 'done');
  assert.deepEqual(posted, [1]);
  assert.deepEqual(fs.readdirSync(f.receiveDir), ['result.bin']);
});

test('P2P 配额不足时不接受会话，同步配额不足时保留当前文件', async (t) => {
  const f = await transfer(t, { quotaBytes: () => 4 });
  assert.equal(f.decision.ok, false);
  assert.match(f.decision.error, /配额/);
  assert.equal(f.server.cacheStats().reserved, 0);
  const root = temp(t);
  const file = path.join(root, 'file.txt');
  fs.writeFileSync(file, 'original');
  assert.throws(() => preserveVersion(root, 'file.txt', 1), /配额/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
});

test('目录扫描可取消，正常扫描仍返回文件清单', async (t) => {
  const root = temp(t);
  fs.writeFileSync(path.join(root, 'sample.txt'), 'hi');
  const controller = new globalThis.AbortController();
  const pending = fileJob('scan', { root }, controller.signal);
  controller.abort(new Error('测试取消'));
  await assert.rejects(pending, /测试取消/);
  assert.equal((await fileJob('scan', { root })).get('sample.txt').size, 2);
});
