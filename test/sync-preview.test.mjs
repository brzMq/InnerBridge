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
const { createChallenge } = require('../core/light-auth');

async function setup(t, settings = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-preview-'));
  const master = path.join(root, 'master'), slave = path.join(root, 'slave');
  fs.mkdirSync(master); fs.mkdirSync(slave);
  fs.writeFileSync(path.join(master, 'new.txt'), 'new');
  fs.writeFileSync(path.join(master, 'changed.txt'), 'updated');
  fs.writeFileSync(path.join(slave, 'changed.txt'), 'old');
  fs.writeFileSync(path.join(slave, 'extra.txt'), 'extra');
  const keys = crypto.generateKeyPairSync('ed25519');
  const keyFile = path.join(root, 'key.pem');
  fs.writeFileSync(keyFile, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  let slaveEnabled = false;
  const descriptor = () => ({ id: 'slave-task', name: 'test', peerDeviceId: 'master', localRoot: slave });
  const server = await startSyncServer({ port: 0, host: '127.0.0.1', deviceId: 'slave', createChallenge,
    lookupTrustedPublicKey: (id) => id === 'master' ? keys.publicKey : null,
    getTask: () => ({ ...descriptor(), localRoot: slaveEnabled ? slave : '' }), getPreviewTask: descriptor,
  });
  const service = createSyncService({ dataDir: root, deviceId: 'master', privateKeyPath: keyFile, port: 0, startServer: async () => ({ port: 0, close: async () => {} }) });
  const task = service.addTask({ role: 'master', name: 'preview', localRoot: master, peerDeviceId: 'slave', peerAddress: '127.0.0.1', peerPort: server.port, debounceMs: 999999, fullScanMs: 999999, maxAttempts: 1, ...settings });
  t.after(async () => { await service.stopTask(task.id); await service.dispose(); await server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { service, task, master, slave, enableSlave: () => { slaveEnabled = true; } };
}

test('首次执行清单变化后不启动监听，也不持久化启用状态', async (t) => {
  const f = await setup(t);
  f.enableSlave();
  const preview = await f.service.previewTask(f.task.id);
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url.endsWith('/api/sync/list')) {
      assert.equal(f.service.getState().tasks[0].enabled, false);
      fs.writeFileSync(path.join(f.slave, 'late.txt'), 'late');
    }
    return original(url, options);
  });
  await assert.rejects(f.service.startReviewed(f.task.id, preview.token), /重新预览/);
  const task = f.service.getState().tasks[0];
  assert.equal(task.enabled, false);
  assert.equal(task.status.started, false);
  assert.equal((await f.service.runNow(task.id)).reason, 'TASK_STOPPED');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.master, '..', 'sync-tasks.json'))).tasks[0].enabled, false);
  assert.equal(fs.readFileSync(path.join(f.slave, 'changed.txt'), 'utf8'), 'old');
});

test('大小写改名后保留新内容，下一轮不会按旧索引回收', async (t) => {
  const f = await setup(t);
  f.enableSlave();
  const id = f.task.id;
  fs.writeFileSync(path.join(f.master, 'Report.txt'), 'old');
  await f.service.startReviewed(id, (await f.service.previewTask(id)).token);
  const insensitive = fs.existsSync(path.join(f.slave, 'report.txt'));
  fs.renameSync(path.join(f.master, 'Report.txt'), path.join(f.master, 'report.txt'));
  fs.writeFileSync(path.join(f.master, 'report.txt'), 'new content');
  const preview = await f.service.previewTask(id);
  assert.deepEqual(preview.trash, insensitive ? [] : ['Report.txt']);
  if (insensitive) assert.deepEqual(preview.overwrites, ['report.txt']);
  assert.equal((await f.service.runReviewed(id, preview.token)).ok, true);
  const next = await f.service.runNow(id);
  assert.equal(next.trashed, 0);
  assert.equal(next.pushed, 0);
  assert.equal(fs.readFileSync(path.join(f.slave, 'report.txt'), 'utf8'), 'new content');
  assert.ok(fs.readdirSync(f.slave).includes('report.txt'));
});

test('停止的两端可以只读预览新增、覆盖和回收，确认后才执行', async (t) => {
  const f = await setup(t);
  const plan = await f.service.previewTask(f.task.id);
  assert.deepEqual(plan.additions, ['new.txt']);
  assert.deepEqual(plan.overwrites, ['changed.txt']);
  assert.deepEqual(plan.trash, ['extra.txt']);
  assert.equal(f.service.getState().tasks[0].enabled, false);
  assert.deepEqual(fs.readdirSync(f.slave).sort(), ['changed.txt', 'extra.txt']);
  await assert.rejects(f.service.startReviewed(f.task.id, 'unapproved'), /预览已过期/);
  f.enableSlave();
  await f.service.startReviewed(f.task.id, plan.token);
  for (let i = 0; i < 100 && !f.service.getState().tasks[0].status.lastSyncAt; i++) await sleep(20);
  assert.equal(fs.readFileSync(path.join(f.slave, 'changed.txt'), 'utf8'), 'updated');
  assert.equal(fs.readFileSync(path.join(f.slave, 'new.txt'), 'utf8'), 'new');
  assert.equal(fs.existsSync(path.join(f.slave, 'extra.txt')), false);
  const { listVersions } = require('../electron/sync-versions');
  const versions = listVersions(f.slave);
  assert.equal(versions.length, 1);
  assert.equal(versions[0].path, 'changed.txt');
});

for (const change of ['local', 'remote', 'settings']) {
  test(`预览后 ${change} 变化使确认失效，任务保持停止`, async (t) => {
    const f = await setup(t);
    const plan = await f.service.previewTask(f.task.id);
    if (change === 'local') fs.writeFileSync(path.join(f.master, 'newer.txt'), 'changed');
    if (change === 'remote') fs.writeFileSync(path.join(f.slave, 'remote-new.txt'), 'changed');
    if (change === 'settings') f.service.updateTask(f.task.id, { ignore: '*.txt' });
    await assert.rejects(f.service.startReviewed(f.task.id, plan.token), /已变更/);
    assert.equal(f.service.getState().tasks[0].enabled, false);
    assert.equal(fs.readFileSync(path.join(f.slave, 'changed.txt'), 'utf8'), 'old');
  });
}


test('过期预览不能启动任务，也不会修改从端文件', async (t) => {
  const f = await setup(t);
  const plan = await f.service.previewTask(f.task.id);
  const originalNow = Date.now();
  t.mock.method(Date, 'now', () => originalNow + 300001);
  await assert.rejects(f.service.startReviewed(f.task.id, plan.token), /预览已过期/);
  t.mock.restoreAll();
  assert.equal(f.service.getState().tasks[0].enabled, false);
  assert.equal(fs.readFileSync(path.join(f.slave, 'changed.txt'), 'utf8'), 'old');
});

test('达到批量阈值时在写入前暂停，确认预览后恢复同步', async (t) => {
  const f = await setup(t, { batchReviewLimit: 2 });
  f.enableSlave();
  await f.service.startTask(f.task.id);
  const status = () => f.service.getState().tasks[0].status;
  for (let i = 0; i < 100 && !status().review; i++) await sleep(20);
  assert.deepEqual(status().review, { overwrites: 1, trash: 1, limit: 2 });
  const stored = JSON.parse(fs.readFileSync(path.join(path.dirname(f.master), 'sync-tasks.json'), 'utf8'));
  assert.deepEqual(stored.tasks[0].batchReview, status().review);
  assert.equal((await f.service.runNow(f.task.id)).reason, 'REVIEW_REQUIRED');
  assert.deepEqual(fs.readdirSync(f.slave).sort(), ['changed.txt', 'extra.txt']);
  assert.equal(fs.readFileSync(path.join(f.slave, 'changed.txt'), 'utf8'), 'old');
  const preview = await f.service.previewTask(f.task.id);
  assert.equal((await f.service.runReviewed(f.task.id, preview.token)).ok, true);
  assert.equal(status().review, null);
  assert.equal(fs.readFileSync(path.join(f.slave, 'changed.txt'), 'utf8'), 'updated');
  assert.equal(fs.existsSync(path.join(f.slave, 'extra.txt')), false);
});

test('确认后的执行清单变化时停止，批量保护保持待确认', async (t) => {
  const f = await setup(t, { batchReviewLimit: 2 });
  f.enableSlave();
  await f.service.startTask(f.task.id);
  const status = () => f.service.getState().tasks[0].status;
  for (let i = 0; i < 100 && !status().review; i++) await sleep(20);
  const preview = await f.service.previewTask(f.task.id);
  const originalFetch = globalThis.fetch;
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/api/sync/list')) fs.writeFileSync(path.join(f.slave, 'after-confirm.txt'), 'not approved');
    return originalFetch(url, options);
  });
  const result = await f.service.runReviewed(f.task.id, preview.token);
  mock.mock.restore();
  assert.equal(result.ok, false);
  assert.match(result.error, /重新预览/);
  assert.ok(status().review);
  assert.equal(fs.existsSync(path.join(f.slave, 'new.txt')), false);
  assert.equal(fs.readFileSync(path.join(f.slave, 'after-confirm.txt'), 'utf8'), 'not approved');
});

test('内容校验发现大小与修改时间相同的差异，并保持两端原样', async (t) => {
  const f = await setup(t);
  const source = path.join(f.master, 'same-size.txt');
  const target = path.join(f.slave, 'same-size.txt');
  fs.writeFileSync(source, 'aa');
  fs.writeFileSync(target, 'bb');
  const time = new Date(1750000000000);
  fs.utimesSync(source, time, time);
  fs.utimesSync(target, time, time);
  const result = await f.service.checkIntegrity(f.task.id);
  assert.equal(result.differences, 2);
  assert.ok(result.paths.includes('same-size.txt'));
  assert.equal(fs.readFileSync(source, 'utf8'), 'aa');
  assert.equal(fs.readFileSync(target, 'utf8'), 'bb');
});

test('取消同步预览后可重新生成清单', async (t) => {
  const f = await setup(t);
  const pending = f.service.previewTask(f.task.id);
  f.service.cancelPreview(f.task.id);
  await assert.rejects(pending, /预览已取消/);
  assert.equal((await f.service.previewTask(f.task.id)).additions.length, 1);
});

for (const mode of ['fast', 'smart', 'strict']) {
  test(`${mode} 模式处理同大小同时间的内容损坏`, async t => {
    const f = await setup(t, mode === 'smart' ? {} : { syncMode: mode });
    f.enableSlave();
    const id = f.task.id;
    assert.equal(f.task.syncMode, mode);
    await f.service.startReviewed(id, (await f.service.previewTask(id)).token);
    const target = path.join(f.slave, 'new.txt');
    const time = fs.statSync(target).mtime;
    fs.writeFileSync(target, 'bad');
    fs.utimesSync(target, time, time);
    const preview = await f.service.previewTask(id);
    assert.deepEqual(preview.overwrites, mode === 'fast' ? [] : ['new.txt']);
    assert.equal((await f.service.runReviewed(id, preview.token)).ok, true);
    assert.equal(fs.readFileSync(target, 'utf8'), mode === 'fast' ? 'bad' : 'new');
  });
}

test('智能模式按小时复核，严格模式每轮复核', () => {
  const { shouldHash } = require('../electron/sync-integrity');
  assert.equal(shouldHash('smart', 'poll', 1, 3600000), false);
  assert.equal(shouldHash('smart', 'poll', 1, 3600001), true);
  assert.equal(shouldHash('strict', 'watch', 1, 2), true);
  assert.equal(shouldHash('fast', 'start'), false);
});

test('严格模式在监听触发的自动轮次修复从端静默损坏', async t => {
  const f = await setup(t, { syncMode: 'strict', debounceMs: 100 });
  f.enableSlave();
  const id = f.task.id;
  await f.service.startReviewed(id, (await f.service.previewTask(id)).token);
  const target = path.join(f.slave, 'new.txt');
  const time = fs.statSync(target).mtime;
  fs.writeFileSync(target, 'bad');
  fs.utimesSync(target, time, time);
  fs.writeFileSync(path.join(f.master, 'trigger.txt'), 'trigger');
  for (let i = 0; i < 250; i++) {
    if (fs.existsSync(path.join(f.slave, 'trigger.txt')) && !f.service.getState().tasks[0].status.running) break;
    await sleep(20);
  }
  assert.equal(fs.readFileSync(target, 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(f.slave, 'trigger.txt'), 'utf8'), 'trigger');
});

test('智能模式拒绝确认后大小与时间未变的内容替换', async t => {
  const f = await setup(t);
  f.enableSlave();
  const target = path.join(f.master, 'new.txt');
  fs.utimesSync(target, 1700000000, 1700000000);
  const preview = await f.service.previewTask(f.task.id);
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url.endsWith('/api/sync/list')) {
      fs.writeFileSync(target, 'bad');
      fs.utimesSync(target, 1700000000, 1700000000);
    }
    return original(url, options);
  });
  await assert.rejects(f.service.startReviewed(f.task.id, preview.token), /重新预览/);
  assert.equal(f.service.getState().tasks[0].enabled, false);
  assert.equal(fs.existsSync(path.join(f.slave, 'new.txt')), false);
});

test('预览变更错误返回结构化变化文件，追加忽略规则后可继续同步', async (t) => {
  const f = await setup(t);
  f.enableSlave();
  const plan = await f.service.previewTask(f.task.id);
  const volatileFile = path.join(f.master, 'volatile.tmp');
  fs.writeFileSync(volatileFile, 'v1');
  let caught = null;
  try {
    await f.service.startReviewed(f.task.id, plan.token);
  } catch (error) {
    caught = error;
  }
  assert.equal(caught?.code, 'SYNC_SOURCE_CHANGED');
  assert.ok(caught.changedFiles.some((item) => item.side === 'local' && item.path === 'volatile.tmp' && item.reason === 'added'));

  const added = f.service.appendIgnoreRules(f.task.id, ['volatile.tmp', 'volatile.tmp']);
  assert.equal(added.ok, true);
  assert.equal(added.added, 1);

  const nextPlan = await f.service.previewTask(f.task.id);
  assert.equal(nextPlan.additions.includes('volatile.tmp'), false);
  await f.service.startReviewed(f.task.id, nextPlan.token);
  assert.equal(fs.existsSync(path.join(f.slave, 'volatile.tmp')), false);
  assert.equal(fs.readFileSync(path.join(f.slave, 'new.txt'), 'utf8'), 'new');
});

test('verifyPlan 在校验期间源文件消失时返回结构化变化文件列表', async (t) => {
  const f = await setup(t);
  const { verifyPlan } = require('../electron/sync-integrity');
  const current = new Map([['vanished.txt', { size: 3, mtimeMs: Date.now() }]]);
  let caught = null;
  try {
    await verifyPlan(f.task, current, [], { toPush: [] }, async () => ({ files: [] }), null, () => {});
  } catch (error) {
    caught = error;
  }
  assert.equal(caught?.code, 'SYNC_SOURCE_CHANGED');
  assert.deepEqual(caught.changedFiles, [{ path: 'vanished.txt', side: 'local', reason: 'missing' }]);
});

test('保留排除项模式下预览与执行不扫描、不校验从端忽略目录中的文件（含 .asar）', async (t) => {
  const f = await setup(t, { ignore: 'release/\nnode_modules/', cleanupIgnoredOnSlave: false });
  f.enableSlave();
  const asarDir = path.join(f.slave, 'release', 'mac-arm64', 'InnerBridge.app', 'Contents', 'Resources');
  const nmDir = path.join(f.slave, 'node_modules', 'pkg');
  fs.mkdirSync(asarDir, { recursive: true });
  fs.mkdirSync(nmDir, { recursive: true });
  const asarFile = path.join(asarDir, 'app.asar');
  const nmFile = path.join(nmDir, 'a.txt');
  fs.writeFileSync(asarFile, 'asar-v1');
  fs.writeFileSync(nmFile, 'nm-v1');

  const preview = await f.service.previewTask(f.task.id);
  assert.deepEqual(preview.trash, ['extra.txt']);

  // 预览后改动从端被忽略的文件，确认启动仍应成功且保留忽略目录。
  fs.writeFileSync(asarFile, 'asar-v2-changed');
  fs.writeFileSync(nmFile, 'nm-v2-changed');
  await f.service.startReviewed(f.task.id, preview.token);
  assert.equal(fs.readFileSync(asarFile, 'utf8'), 'asar-v2-changed');
  assert.equal(fs.readFileSync(nmFile, 'utf8'), 'nm-v2-changed');

  // 切换为“标记失效并清理”时，从端忽略目录仍应出现在回收清单中。
  await f.service.stopTask(f.task.id);
  f.service.updateTask(f.task.id, { cleanupIgnoredOnSlave: true });
  const cleanupPreview = await f.service.previewTask(f.task.id);
  assert.ok(cleanupPreview.trash.includes('release/mac-arm64/InnerBridge.app/Contents/Resources/app.asar'));
  assert.ok(cleanupPreview.trash.includes('node_modules/pkg/a.txt'));
});
