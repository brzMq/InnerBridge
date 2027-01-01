import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { startSyncServer } = require('../electron/sync-server');
const { createChallenge, signRequest } = require('../core/light-auth');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-security-'));
  const root = path.join(dir, 'root');
  fs.mkdirSync(root);
  const keys = crypto.generateKeyPairSync('ed25519');
  const otherKeys = crypto.generateKeyPairSync('ed25519');
  let enabled = true;
  const server = await startSyncServer({
    port: 0, host: '127.0.0.1', deviceId: 'receiver', createChallenge,
    lookupTrustedPublicKey: (id) => id === 'sender' ? keys.publicKey : id === 'other' ? otherKeys.publicKey : null,
    getTask: (key) => key === 'TASK01' ? { id: 'task', peerDeviceId: 'sender', localRoot: enabled ? root : '' } : null,
  });
  t.after(async () => { await server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const post = async (route, body) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const proof = async (route, body = {}, requesterId = 'sender') => {
    const payload = { ...body, pairKey: 'TASK01', requesterId };
    const { body: challenge } = await post('/api/sync/challenge', { requesterId });
    return { ...payload, signed: signRequest(challenge, requesterId === 'sender' ? keys.privateKey : otherKeys.privateKey, 'POST', route, payload) };
  };
  const request = async (route, body, requesterId) => post(route, await proof(route, body, requesterId));
  const begin = async (rel = 'file.txt') => {
    const result = await request('/api/sync/begin', { path: rel, size: 4, chunkSize: 1024, sha256: crypto.createHash('sha256').update('test').digest('hex') });
    return result;
  };
  return { dir, root, keys, post, proof, request, begin, stop: () => { enabled = false; } };
}

test('同步非法 JSON 返回 400，服务仍可继续处理请求', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.post('/api/sync/challenge', '{')).status, 400);
  assert.equal((await f.request('/api/sync/list')).status, 200);
});

test('同步挑战不可重放，也不能修改请求体或跨路由使用', async (t) => {
  const f = await fixture(t);
  const payload = await f.proof('/api/sync/list');
  assert.equal((await f.post('/api/sync/list', { ...payload, pairKey: 'OTHER' })).status, 403);
  assert.equal((await f.post('/api/sync/purge', payload)).status, 403);
  assert.equal((await f.post('/api/sync/list', payload)).status, 200);
  assert.equal((await f.post('/api/sync/list', payload)).status, 403);
});

test('未由服务端签发的自造挑战被拒绝', async (t) => {
  const f = await fixture(t);
  const payload = await f.proof('/api/sync/list');
  const { signed: _old, ...body } = payload;
  payload.signed = signRequest(createChallenge({ deviceId: 'receiver', requesterId: 'sender' }), f.keys.privateKey, 'POST', '/api/sync/list', body);
  assert.equal((await f.post('/api/sync/list', payload)).status, 403);
});

test('其他已配对设备不能访问任务或接管传输会话', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/sync/list', {}, 'other')).status, 403);
  const { body } = await f.begin();
  assert.equal((await f.request('/api/sync/chunk', { transferId: body.transferId, index: 0, data: 'dGVzdA==' }, 'other')).status, 403);
});

for (const phase of ['chunk', 'commit']) {
  test(`任务停止后拒绝 ${phase}，原文件不变`, async (t) => {
    const f = await fixture(t);
    fs.writeFileSync(path.join(f.root, 'file.txt'), 'original');
    const { body } = await f.begin();
    if (phase === 'commit') assert.equal((await f.request('/api/sync/chunk', { transferId: body.transferId, index: 0, data: 'dGVzdA==' })).status, 200);
    f.stop();
    assert.equal((await f.request(`/api/sync/${phase}`, { transferId: body.transferId, index: 0, data: 'dGVzdA==' })).status, 409);
    assert.equal(fs.readFileSync(path.join(f.root, 'file.txt'), 'utf8'), 'original');
  });
}

test('同步拒绝符号链接、绝对路径、内部目录和目录穿越', async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.dir, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(f.root, 'link'), 'junction');
  for (const rel of ['link/file.txt', '/absolute.txt', '../file.txt', 'nested/../../file.txt', '.innernet-incoming/file.txt', '.innernet-trash/file.txt']) {
    assert.equal((await f.begin(rel)).status, 400, rel);
  }
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('提交前路径被换为符号链接时拒绝落盘', async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.dir, 'outside');
  fs.mkdirSync(outside);
  const { body } = await f.begin('link/file.txt');
  assert.equal((await f.request('/api/sync/chunk', { transferId: body.transferId, index: 0, data: 'dGVzdA==' })).status, 200);
  fs.symlinkSync(outside, path.join(f.root, 'link'), 'junction');
  assert.equal((await f.request('/api/sync/commit', { transferId: body.transferId })).status, 409);
  assert.deepEqual(fs.readdirSync(outside), []);
});
