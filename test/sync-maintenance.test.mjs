import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { fileJob } = require('../electron/file-jobs');
const { createSyncService } = require('../electron/sync-service');

test('后台备份、列举、恢复、清理和重启历史', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-maintenance-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = createSyncService({ dataDir: root });
  const task = service.addTask({ role: 'slave', localRoot: root });
  const target = path.join(root, 'a.txt');
  fs.writeFileSync(target, 'before');
  const version = await fileJob('preserveVersion', { root, rel: 'a.txt', limit: 1000 });
  fs.writeFileSync(target, 'after');
  assert.equal((await service.versions(task.id))[0].id, version);
  await service.restoreVersion(task.id, version, 'a.txt');
  assert.equal(fs.readFileSync(target, 'utf8'), 'before');
  const trash = path.join(root, '.innernet-trash', '20260101-100000');
  fs.mkdirSync(trash, { recursive: true });
  fs.writeFileSync(path.join(trash, 'removed'), 'trash');
  assert.equal((await service.trash(task.id))[0].count, 1);
  assert.deepEqual((await service.purgeTrash(task.id, { all: true })).purged, ['20260101-100000']);
  service.resetIndex(task.id);
  await service.dispose();
  const restored = createSyncService({ dataDir: root });
  assert.equal(restored.getState().tasks[0].history[0].kind, 'cycle');
  await restored.dispose();
});

test('拆分后的 IPC 注册保留全部业务入口且无重复', () => {
  const channels = new Set();
  const ipcMain = { handle(key) { assert.ok(!channels.has(key), `重复 IPC 通道: ${key}`); channels.add(key); } };
  const stub = new Proxy({}, { get: () => () => {} });
  // ipc-files.js internally registers ipc-transfer.js
  const modules = ['cache', 'chat', 'devices', 'diagnostics', 'easytier', 'files', 'mcp', 'mounts', 'notifications', 'remote-fs', 'shares', 'sync', 'tasks', 'wol'];
  const ctx = {
    ipcMain,
    DATA_DIR: '.',
    CACHE_DEFAULTS: { chat: 5120, transfer: 51200, versions: 10240 },
    loadSettings: () => ({}),
    saveSettings: () => {},
    loadJSON: () => [],
    saveJSON: () => {},
    loadShares: () => [],
    loadMounts: () => [],
    transferSettings: () => ({ compressFolders: false, cacheDir: '.' }),
    transferJournal: () => null,
    easytierService: stub,
    diagnosticsService: stub,
    remoteFsService: stub,
    mcpService: stub,
    syncService: stub,
    notifications: stub,
    accessLog: stub,
    chatAttachmentSelections: stub,
    hostCredentialStore: stub,
    credentialStore: stub,
    IS_WIN: false,
    IS_MAC: false,
    fs: { existsSync: () => false },
    path,
    os,
    logEvent: () => {},
    logBuffer: [],
    transferSends: new Map(),
    transferRunner: stub,
  };
  for (const name of modules) require('../electron/ipc-' + name)(ctx);
  for (const key of [
    'sync:task:start', 'sync:task:appendIgnore', 'transfer:pause', 'transfer:resume', 'transfer:setAutoReceive', 'transfer:selectReceiveDir', 'tasks:snapshot', 'tasks:cancel', 'tasks:revealFile',
    'wol:send', 'cache:stats', 'chat:recoverJobs', 'chat:storageStats',
    'device:info', 'share:list', 'mount:list',
    'notifications:list', 'easytier:status', 'diagnostics:device',
    'remoteFs:getConfig', 'remoteFs:list', 'remoteFs:search', 'remoteFs:searchAll',
    'mcp:status', 'mcp:configure',
    'security:tlsInfo', 'security:setTlsPolicy',
  ]) assert.ok(channels.has(key), `缺少 IPC 通道: ${key}`);
});

test('拆分的 Windows 共享与服务启动纯函数保持行为一致', () => {
  const { cleanShareName, toShareName, assertLocalPath, psString } = require('../electron/windows-share-service');
  const { availableDirectory } = require('../electron/service-bootstrap');
  assert.equal(cleanShareName('测试（共享）:1.'), '测试_共享__1');
  assert.equal(toShareName('/tmp/12345'), 's_12345');
  assert.throws(() => assertLocalPath('\\\\server\\share'));
  assert.equal(psString("a'b"), "'a''b'");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-avail-'));
  try {
    fs.mkdirSync(path.join(root, 'dir'));
    assert.equal(availableDirectory(root, 'dir'), path.join(root, 'dir (1)'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
