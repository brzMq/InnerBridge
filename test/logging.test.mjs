import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { sourceForChannel, wrapIpcHandle } = require('../electron/ipc-error-logger.js');
const { createAppStorage } = require('../electron/app-storage.js');

test('sourceForChannel maps IPC prefixes to runtime log sources', () => {
  assert.equal(sourceForChannel('chat:copyImage'), 'chat');
  assert.equal(sourceForChannel('mobile:approveRequest'), 'mobile');
  assert.equal(sourceForChannel('remoteFs:list'), 'remote-fs');
  assert.equal(sourceForChannel('security:setTlsPolicy'), 'tls');
  assert.equal(sourceForChannel('host:set'), 'mount');
  assert.equal(sourceForChannel('unknown:action'), 'app');
});

test('wrapIpcHandle logs thrown errors and {ok:false,error}, skips canceled/fallback/log:*, and dedups', async () => {
  const handlers = new Map();
  const logged = [];
  const ipcMain = {
    handle: (ch, fn) => handlers.set(ch, fn),
  };
  const logEvent = (level, source, message) => {
    logged.push({ ts: new Date().toISOString(), level, source, message });
  };
  wrapIpcHandle(ipcMain, { logEvent, recentLogs: () => logged });

  ipcMain.handle('chat:saveImage', async () => ({ ok: false, error: 'WRONG_VERSION_NUMBER' }));
  ipcMain.handle('chat:copyImage', async () => ({ ok: false, needsPngFallback: true }));
  ipcMain.handle('chat:cancelSave', async () => ({ ok: false, canceled: true }));
  ipcMain.handle('sync:run', async () => { throw new Error('boom'); });
  ipcMain.handle('transfer:dup', async () => {
    logEvent('error', 'transfer', 'already logged error');
    return { ok: false, error: 'already logged error' };
  });
  ipcMain.handle('log:report', async () => ({ ok: false, error: 'should not recurse' }));

  const r1 = await handlers.get('chat:saveImage')({});
  assert.equal(r1.ok, false);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].level, 'error');
  assert.equal(logged[0].source, 'chat');
  assert.match(logged[0].message, /\[chat:saveImage\] WRONG_VERSION_NUMBER/);

  await handlers.get('chat:copyImage')({});
  await handlers.get('chat:cancelSave')({});
  await handlers.get('log:report')({});
  assert.equal(logged.length, 1);

  await assert.rejects(handlers.get('sync:run')({}), /boom/);
  assert.equal(logged.length, 2);
  assert.equal(logged[1].source, 'sync');
  assert.match(logged[1].message, /\[sync:run\] boom/);

  await handlers.get('transfer:dup')({});
  assert.equal(logged.length, 3); // only the handler's own logEvent, no duplicate
});

test('createAppStorage persists logs to app.log, reloads across restart, and rotates to app.prev.log', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-logs-'));
  const userData = path.join(base, 'InnerBridge');
  const appData = path.join(base, 'appData');
  const mockApp = {
    getPath: (key) => (key === 'userData' ? userData : appData),
    setName: () => {},
  };
  const mockBW = { getAllWindows: () => [] };
  const mockSafe = { isEncryptionAvailable: () => false };

  try {
    const s1 = createAppStorage({ app: mockApp, BrowserWindow: mockBW, safeStorage: mockSafe, IS_WIN: false, logMaxBytes: 300 });
    s1.logEvent('error', 'chat', 'first persistent error message');
    assert.ok(fs.existsSync(s1.LOG_FILE));
    assert.equal(s1.LOG_DIR, path.join(userData, 'logs'));

    // Restart reloads persisted log entry
    const s2 = createAppStorage({ app: mockApp, BrowserWindow: mockBW, safeStorage: mockSafe, IS_WIN: false, logMaxBytes: 300 });
    assert.equal(s2.logBuffer.length, 1);
    assert.equal(s2.logBuffer[0].level, 'error');
    assert.equal(s2.logBuffer[0].source, 'chat');
    assert.equal(s2.logBuffer[0].message, 'first persistent error message');

    // Trigger rotation by logging > 300 bytes
    for (let i = 0; i < 6; i += 1) {
      s2.logEvent('warn', 'app', `rotate line ${i} `.padEnd(60, 'x'));
    }
    const prevFile = path.join(s2.LOG_DIR, 'app.prev.log');
    assert.ok(fs.existsSync(prevFile), 'app.prev.log should be created on rotation');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
