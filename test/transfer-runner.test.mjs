import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createTransferRunner } = require('../electron/transfer-runner');
const { startTransferServer } = require('../electron/transfer-server');
const { createManifest, createTransferState } = require('../core/transfer');

async function setup(t, state = 'accepted') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-runner-'));
  const file = path.join(root, 'source.txt');
  fs.writeFileSync(file, 'abcdefgh');
  const manifest = createManifest({ senderId: 'a', receiverId: 'b', name: 'test.txt', size: 8, chunkSize: 4, sha256: crypto.createHash('sha256').update('abcdefgh').digest('hex') });
  const receiving = createTransferState(manifest);
  receiving.state = state; receiving.targetDir = path.join(root, 'received');
  const service = await startTransferServer({ port: 0, host: '127.0.0.1', root: path.join(root, 'incoming'), sessions: new Map([[manifest.transferId, receiving]]), authorize: (_m, token) => token === 'token', authorizeStatus: (_m, token) => token === 'token' });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const info = { transferId: manifest.transferId, file: { path: file, name: 'source.txt' }, host: '127.0.0.1', port: service.port, token: 'token', total: 8, chunkCount: 2, sent: 0, state: 'queued' };
  return { root, info, service, receiving, runner: createTransferRunner({ chunkSize: 4 }) };
}

test('发送执行器分块完成后报告速度、进度并释放控制器', async (t) => {
  const f = await setup(t);
  await f.runner.start(f.info);
  assert.equal(f.info.state, 'done');
  assert.equal(f.info.sent, 8);
  assert.ok(f.info.bytesPerSecond > 0);
  assert.equal(f.info.remainingSeconds, 0);
  assert.equal(f.info.controller, null);
  assert.equal(fs.readFileSync(path.join(f.root, 'received', 'test.txt'), 'utf8'), 'abcdefgh');
});

test('等待接收时可取消，双方会话结束且不落盘', async (t) => {
  const f = await setup(t, 'offered');
  const running = f.runner.start(f.info);
  assert.equal((await f.runner.cancel(f.info)).ok, true);
  await running;
  assert.equal(f.info.state, 'cancelled');
  assert.equal(f.receiving.state, 'cancelled');
  assert.equal(f.info.controller, null);
  assert.equal(fs.existsSync(path.join(f.root, 'received', 'test.txt')), false);
});

test('远端校验中拒绝取消，未授权请求不能取消会话', async (t) => {
  const f = await setup(t, 'verifying');
  const denied = await fetch(`http://127.0.0.1:${f.service.port}/api/transfer/cancel/${f.info.transferId}`, { method: 'POST', headers: { Authorization: 'Bearer wrong' } });
  assert.equal(denied.status, 403);
  f.info.state = 'sending';
  assert.equal((await f.runner.cancel(f.info)).ok, false);
  assert.equal(f.receiving.state, 'verifying');
  assert.equal(f.info.state, 'sending');
});

test('取消不完整接收会话会删除暂存块并拒绝后续分块', async (t) => {
  const f = await setup(t);
  const url = `http://127.0.0.1:${f.service.port}/transfer/${f.info.transferId}/chunk`;
  const headers = { Authorization: 'Bearer token', 'X-Chunk-Index': '0' };
  assert.equal((await fetch(url, { method: 'POST', headers, body: 'abcd' })).status, 200);
  const part = path.join(f.root, 'incoming', `${f.info.transferId}.part`);
  assert.equal(fs.existsSync(part), true);
  assert.equal(f.service.cancel(f.info.transferId).ok, true);
  assert.equal(fs.existsSync(part), false);
  assert.equal((await fetch(url, { method: 'POST', headers, body: 'abcd' })).status, 403);
});


test('接收端取消正在写入的分块时立即通知发送方并清理文件', async (t) => {
  const f = await setup(t);
  const response = new Promise((resolve, reject) => {
    const request = http.request(`http://127.0.0.1:${f.service.port}/transfer/${f.info.transferId}/chunk`, {
      method: 'POST', headers: { Authorization: 'Bearer token', 'X-Chunk-Index': 0, 'Content-Length': 4 },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => { resolve({ status: res.statusCode, body: JSON.parse(text) }); request.destroy(); });
    });
    request.on('error', reject);
    request.write('ab');
  });
  for (let i = 0; i < 100 && !f.receiving.activeWrites?.size; i++) await sleep(10);
  assert.equal(f.receiving.activeWrites.size, 1);
  assert.equal(f.service.cancel(f.info.transferId).ok, true);
  const result = await response;
  assert.equal(result.status, 409);
  assert.equal(result.body.cancelled, true);
  assert.equal(f.receiving.state, 'cancelled');
  assert.equal(fs.existsSync(path.join(f.root, 'incoming', `${f.info.transferId}.part`)), false);
});

test('跨卷接收会在目标盘暂存并保留已有同名文件', async (t) => {
  const f = await setup(t);
  const target = f.receiving.targetDir;
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'test.txt'), 'existing');
  const source = path.join(f.root, 'incoming', `${f.info.transferId}.part`);
  const rename = fs.renameSync;
  let crossed = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === source) {
      crossed = true;
      throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
    }
    return rename(from, to);
  });

  await f.runner.start(f.info);

  assert.equal(crossed, true);
  assert.equal(f.info.state, 'done');
  assert.equal(fs.readFileSync(path.join(target, 'test.txt'), 'utf8'), 'existing');
  assert.equal(fs.readFileSync(path.join(target, 'test (1).txt'), 'utf8'), 'abcdefgh');
  assert.deepEqual(fs.readdirSync(target).sort(), ['test (1).txt', 'test.txt']);
  assert.deepEqual(fs.readdirSync(path.dirname(source)), []);
});

test('跨卷复制中断后清理暂存，保留目标目录已有文件', async (t) => {
  const f = await setup(t);
  const target = f.receiving.targetDir;
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'test.txt'), 'existing');
  t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
  });
  t.mock.method(fs.promises, 'copyFile', async (_from, to) => {
    await fs.promises.writeFile(to, 'incomplete');
    throw Object.assign(new Error('目标磁盘空间不足'), { code: 'ENOSPC' });
  });

  await f.runner.start(f.info);

  assert.equal(f.info.state, 'error');
  assert.match(f.info.error, /目标磁盘空间不足/);
  assert.equal(fs.readFileSync(path.join(target, 'test.txt'), 'utf8'), 'existing');
  assert.deepEqual(fs.readdirSync(target), ['test.txt']);
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'incoming')), []);
});

test('最后一块响应丢失时查询接收结果，双方完成且文件只落盘一次', async (t) => {
  const f = await setup(t);
  let chunks = 0;
  let dropped = false;
  f.service.server.prependListener('request', (req, res) => {
    if (!req.url.endsWith('/chunk')) return;
    chunks += 1;
    if (req.headers['x-chunk-index'] !== '1') return;
    res.end = () => { dropped = true; res.destroy(); };
  });

  await f.runner.start(f.info);

  assert.equal(dropped, true);
  assert.equal(chunks, 2);
  assert.equal(f.info.state, 'done');
  assert.equal(f.info.sent, 8);
  assert.equal(f.receiving.state, 'completed');
  assert.deepEqual(fs.readdirSync(f.receiving.targetDir), ['test.txt']);
  assert.equal(fs.readFileSync(path.join(f.receiving.targetDir, 'test.txt'), 'utf8'), 'abcdefgh');
});

test('对端暂时不可达时保留待确认状态，恢复后可查询原会话', async (t) => {
  const f = await setup(t);
  const request = globalThis.fetch;
  let offline = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (offline && url.includes('/status/')) throw new Error('断网');
    const response = await request(url, options);
    if (options.headers['X-Chunk-Index'] === 1) {
      await response.arrayBuffer();
      offline = true;
      throw new Error('响应丢失');
    }
    return response;
  });

  await f.runner.start(f.info);

  assert.equal(f.receiving.state, 'completed');
  assert.equal(f.info.state, 'unconfirmed');
  assert.equal(f.info.controller, null);
  offline = false;
  assert.deepEqual(await f.runner.checkResult(f.info), { ok: true, state: 'done' });
  assert.deepEqual(fs.readdirSync(f.receiving.targetDir), ['test.txt']);
});

test('手动暂停保留接收会话，继续时校验源文件', async t => {
  const f = await setup(t, 'offered');
  f.info.file.sha256 = crypto.createHash('sha256').update('abcdefgh').digest('hex');
  const running = f.runner.start(f.info);
  assert.equal(f.runner.pause(f.info).ok, true);
  await running;
  assert.equal(f.info.state, 'paused');
  assert.equal(f.receiving.state, 'offered');
  f.receiving.state = 'accepted';
  await f.runner.start(f.info, true);
  assert.equal(f.info.state, 'done');
});

test('重启保留暂停原因和重试预算，最后一块发出前保存待确认状态', async t => {
  const { recoverSend } = require('../electron/transfer-runner');
  const restored = recoverSend({ state: 'paused', pauseReason: 'manual', pauseRequested: true,
    autoResumeAttempts: 8, nextAutoResumeAt: 9999 });
  assert.equal(restored.pauseReason, 'manual');
  assert.equal(restored.autoResumeAttempts, 8);
  assert.equal(restored.nextAutoResumeAt, 9999);
  assert.ok(!restored.pauseRequested);
  const f = await setup(t);
  let snapshot;
  const runner = createTransferRunner({ chunkSize: 4, checkpoint: info => { snapshot = recoverSend(info); } });
  await runner.start(f.info);
  assert.equal(snapshot.state, 'unconfirmed');
  assert.equal(snapshot.sent, 4);
  assert.equal(f.info.state, 'done');
  assert.equal((await runner.checkResult(snapshot)).state, 'done');
});

test('证书固定失败不会进入网络重试', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    throw Object.assign(new Error('证书不匹配'), { code: 'TLS_PIN_MISMATCH' });
  });
  const info = { transferId: 'tls-fail', file: { name: 'test' }, host: '127.0.0.1', port: 1 };
  await createTransferRunner({ chunkSize: 4 }).start(info);
  assert.equal(info.state, 'error');
  assert.equal(calls, 1);
});
