import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createSyncService } = require('../electron/sync-service');
const { startSyncServer } = require('../electron/sync-server');

async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-role-swap-'));
  const keys = { a: crypto.generateKeyPairSync('ed25519'), b: crypto.generateKeyPairSync('ed25519') };
  const make = (id) => {
    const dataDir = path.join(root, id);
    fs.mkdirSync(dataDir);
    const localRoot = path.join(dataDir, 'files');
    fs.mkdirSync(localRoot);
    const privateKeyPath = path.join(dataDir, 'key.pem');
    fs.writeFileSync(privateKeyPath, keys[id].privateKey.export({ type: 'pkcs8', format: 'pem' }));
    return { localRoot, service: createSyncService({ dataDir, privateKeyPath, deviceId: id, port: 0, startServer: startSyncServer, lookupTrustedPublicKey: (peer) => keys[peer]?.publicKey }) };
  };
  const a = make('a'), b = make('b');
  t.after(async () => { await a.service.dispose(); await b.service.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const ta = a.service.addTask({ name: 'swap', role: 'master', localRoot: a.localRoot, peerDeviceId: 'b', peerAddress: '127.0.0.1', pairKey: 'ABC234', maxAttempts: 1 });
  const tb = b.service.addTask({ name: 'swap', role: 'slave', localRoot: b.localRoot, peerDeviceId: 'a', peerAddress: '127.0.0.1', pairKey: 'ABC234', maxAttempts: 1 });
  await a.service.apply(); await b.service.apply();
  a.service.updateTask(ta.id, { peerPort: b.service.port() });
  b.service.updateTask(tb.id, { peerPort: a.service.port() });
  const states = () => [a.service.getState().tasks[0], b.service.getState().tasks[0]];
  return { a, b, ta, tb, states, root };
}

test('停止的任务可协商交换主从并反向同步，交换本身不修改文件或自动启动', async (t) => {
  const f = await setup(t);
  fs.writeFileSync(path.join(f.b.localRoot, 'from-b.txt'), 'new source');
  await f.a.service.swapRoles(f.ta.id);
  const [a, b] = f.states();
  assert.equal(a.role, 'slave'); assert.equal(b.role, 'master');
  assert.equal(a.enabled, false); assert.equal(b.enabled, false);
  assert.equal(a.localRoot, f.a.localRoot); assert.equal(b.localRoot, f.b.localRoot);
  assert.equal(fs.existsSync(path.join(f.a.localRoot, 'from-b.txt')), false);
  await f.a.service.startTask(f.ta.id);
  await f.b.service.startTask(f.tb.id);
  for (let i = 0; i < 100 && !fs.existsSync(path.join(f.a.localRoot, 'from-b.txt')); i++) await sleep(20);
  assert.equal(fs.readFileSync(path.join(f.a.localRoot, 'from-b.txt'), 'utf8'), 'new source');
  await f.b.service.stopTask(f.tb.id); await f.a.service.stopTask(f.ta.id);
  for (let i = 0; i < 100 && f.b.service.getState().tasks[0].status.running; i++) await sleep(20);
});

test('任一端运行时拒绝交换，两端角色不变', async (t) => {
  const f = await setup(t);
  await f.b.service.startTask(f.tb.id);
  await assert.rejects(f.a.service.swapRoles(f.ta.id), /仍在运行/);
  assert.equal(f.states()[0].pendingRoleSwap, null);
  await assert.rejects(f.b.service.swapRoles(f.tb.id), /正在运行/);
  assert.deepEqual(f.states().map((x) => x.role), ['master', 'slave']);
});

test('交换响应丢失时持久保存待确认操作，阻止启动并允许幂等重试', async (t) => {
  const f = await setup(t);
  const originalFetch = globalThis.fetch;
  let lost = false;
  const mock = t.mock.method(globalThis, 'fetch', async (...args) => {
    const response = await originalFetch(...args);
    if (String(args[0]).endsWith('/api/sync/swap-role') && !lost) {
      lost = true;
      await response.arrayBuffer();
      throw new Error('response lost');
    }
    return response;
  });
  await assert.rejects(f.a.service.swapRoles(f.ta.id), /response lost/);
  const pending = f.states()[0].pendingRoleSwap;
  assert.ok(pending.requestId);
  assert.throws(() => f.a.service.startTask(f.ta.id), /待确认/);
  assert.throws(() => f.a.service.updateTask(f.ta.id, { name: 'changed' }), /待确认/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'a', 'sync-tasks.json'), 'utf8')).tasks[0].pendingRoleSwap.requestId, pending.requestId);
  mock.mock.restore();
  await f.a.service.swapRoles(f.ta.id);
  assert.deepEqual(f.states().map((x) => x.role), ['slave', 'master']);
  assert.equal(f.states()[0].pendingRoleSwap, null);
  await f.b.service.swapRoles(f.tb.id);
  assert.deepEqual(f.states().map((x) => x.role), ['master', 'slave']);
});

test('同步明细区分待重试、已接收和已回收的文件', async (t) => {
  const f = await setup(t);
  await f.b.service.startTask(f.tb.id);
  await f.a.service.startTask(f.ta.id);
  for (let i = 0; i < 100 && f.states()[0].status.running; i++) await sleep(20);
  const rel = 'blocked.txt';
  const source = path.join(f.a.localRoot, rel);
  const destination = path.join(f.b.localRoot, rel);
  fs.writeFileSync(source, 'new file');
  fs.mkdirSync(destination);

  const failed = await f.a.service.runNow(f.ta.id);
  assert.equal(failed.failed, 1);
  let [master, slave] = f.states();
  assert.equal(master.status.pendingRetry, 1);
  assert.deepEqual(master.status.retryFiles, [{ kind: 'push', path: rel, ok: false, message: '同步目标不是普通文件' }]);
  assert.ok(!slave.history.some((entry) => entry.kind === 'receive' && entry.path === rel));

  fs.rmdirSync(destination);
  await f.a.service.runNow(f.ta.id);
  [master, slave] = f.states();
  assert.equal(master.status.pendingRetry, 0);
  assert.deepEqual(master.status.retryFiles, []);
  assert.ok(slave.history.some((entry) => entry.kind === 'receive' && entry.path === rel && entry.ok));
  fs.unlinkSync(source);
  await f.a.service.runNow(f.ta.id);
  assert.ok(f.states()[1].history.some((entry) => entry.kind === 'trash' && entry.path === rel && entry.ok));
});

test('从端在回收请求前停止时主端中止本轮并保留索引，恢复后补做回收', async (t) => {
  const f = await setup(t);
  await f.b.service.startTask(f.tb.id);
  await f.a.service.startTask(f.ta.id);
  for (let i = 0; i < 100 && f.states()[0].status.running; i++) await sleep(20);
  const rel = 'to-remove.txt';
  const source = path.join(f.a.localRoot, rel);
  const destination = path.join(f.b.localRoot, rel);
  fs.writeFileSync(source, 'file to remove');
  assert.equal((await f.a.service.runNow(f.ta.id)).pushed, 1);
  const indexFile = path.join(f.root, 'a', 'sync-index', `${f.ta.id}.json`);
  const savedIndex = fs.readFileSync(indexFile, 'utf8');
  const lastSyncAt = f.states()[0].status.lastSyncAt;
  fs.unlinkSync(source);

  const request = globalThis.fetch;
  const intercept = t.mock.method(globalThis, 'fetch', async (url, ...args) => {
    if (url.endsWith('/api/sync/trash')) await f.b.service.stopTask(f.tb.id);
    return request(url, ...args);
  });
  const interrupted = await f.a.service.runNow(f.ta.id);
  intercept.mock.restore();

  assert.equal(interrupted.ok, false);
  assert.equal(interrupted.peerStopped, true);
  assert.equal(f.states()[0].status.peerStopped, true);
  assert.equal(f.states()[0].status.lastSyncAt, lastSyncAt);
  assert.equal(fs.readFileSync(indexFile, 'utf8'), savedIndex);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'file to remove');

  await f.b.service.startTask(f.tb.id);
  assert.equal((await f.a.service.runNow(f.ta.id)).trashed, 1);
  assert.equal(fs.existsSync(destination), false);
  assert.equal(f.states()[0].status.peerStopped, false);
  assert.equal(f.states()[0].status.lastError, null);
});
