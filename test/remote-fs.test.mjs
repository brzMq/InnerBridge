/* global Buffer */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createRemoteFsService } = require('../electron/remote-fs-service');
const { startPairingServer } = require('../electron/security/pairing-service');

test('远程文件浏览器支持目录浏览、越权拦截、预览、流式下载与只读/可写上传', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-remotefs-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const sharedDir = path.join(tmp, 'shared');
  const subDir = path.join(sharedDir, 'sub');
  const localDir = path.join(tmp, 'local');
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(localDir, { recursive: true });
  fs.writeFileSync(path.join(sharedDir, 'readme.txt'), 'hello remote fs', 'utf8');
  fs.writeFileSync(path.join(sharedDir, 'big.bin'), Buffer.alloc(70 * 1024, 0x01));
  fs.writeFileSync(path.join(subDir, 'nested.md'), '# nested', 'utf8');
  const uploadSource = path.join(localDir, 'upload.txt');
  fs.writeFileSync(uploadSource, 'uploaded payload', 'utf8');

  const clientKeys = crypto.generateKeyPairSync('ed25519');
  const serverKeys = crypto.generateKeyPairSync('ed25519');
  const clientPubPem = clientKeys.publicKey.export({ type: 'spki', format: 'pem' });
  const serverPubPem = serverKeys.publicKey.export({ type: 'spki', format: 'pem' });

  let serverConfig = {};
  const serverService = createRemoteFsService({
    deviceId: 'dev-server',
    privateKey: serverKeys.privateKey,
    lookupTrustedPublicKey: (id) => (id === 'dev-client' ? clientPubPem : null),
    loadConfig: () => serverConfig,
    saveConfig: (c) => { serverConfig = c; },
  });
  const cfg = serverService.addRoot({ name: 'Shared', path: sharedDir, readOnly: true });
  const rootId = cfg.roots[0].id;

  const pairing = await startPairingServer({
    port: 0,
    deviceId: 'dev-server',
    extraHandlers: [(req, res, url) => serverService.handleRoute(req, res, url)],
  });
  t.after(() => new Promise((resolve) => pairing.server.close(resolve)));

  const clientService = createRemoteFsService({
    deviceId: 'dev-client',
    privateKey: clientKeys.privateKey,
    lookupTrustedPublicKey: (id) => (id === 'dev-server' ? serverPubPem : null),
    getPairingPort: () => pairing.port,
  });

  const peer = {
    deviceId: 'dev-server',
    network: { preferredAddress: '127.0.0.1' },
    services: { pairing: { port: pairing.port } },
  };

  // roots 不泄露绝对路径
  const rootsRes = await clientService.listRemoteRoots(peer);
  assert.equal(rootsRes.roots.length, 1);
  assert.equal(rootsRes.roots[0].name, 'Shared');
  assert.equal(rootsRes.roots[0].path, undefined);

  // 列目录（目录优先）
  const listRes = await clientService.listRemoteDir(peer, rootId, '');
  assert.equal(listRes.entries[0].type, 'dir');
  assert.equal(listRes.entries[0].name, 'sub');

  // 拒绝路径穿越
  await assert.rejects(() => clientService.listRemoteDir(peer, rootId, '../local'), /非法|路径/);

  // 文本预览与超限不可预览
  const previewOk = await clientService.previewRemote(peer, rootId, 'readme.txt');
  assert.equal(previewOk.previewable, true);
  assert.equal(previewOk.text, 'hello remote fs');
  const previewBig = await clientService.previewRemote(peer, rootId, 'big.bin');
  assert.equal(previewBig.previewable, false);

  // 流式下载
  const dest = path.join(localDir, 'downloaded.txt');
  const dlRes = await clientService.downloadRemoteFile(peer, rootId, 'readme.txt', dest);
  assert.equal(dlRes.ok, true);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'hello remote fs');

  // 只读目录拒绝上传
  await assert.rejects(() => clientService.uploadLocalFile(peer, rootId, '', uploadSource), /只读/);

  // 改为可写后上传成功
  serverService.updateRoot(rootId, { readOnly: false });
  const ulRes = await clientService.uploadLocalFile(peer, rootId, 'sub', uploadSource);
  assert.equal(ulRes.ok, true);
  assert.equal(fs.readFileSync(path.join(subDir, 'upload.txt'), 'utf8'), 'uploaded payload');

  // 远程搜索：文件名、内容摘要、模式切换、数量截断与符号链接过滤
  fs.writeFileSync(path.join(sharedDir, 'needle-doc.txt'), 'line one\nalpha marker\nline three', 'utf8');
  fs.writeFileSync(path.join(subDir, 'notes.md'), 'contains alpha marker inside\nand another Alpha Marker', 'utf8');
  fs.writeFileSync(path.join(sharedDir, 'alpha-1.txt'), 'plain', 'utf8');
  fs.writeFileSync(path.join(sharedDir, 'alpha-2.txt'), 'plain', 'utf8');
  const outsideFile = path.join(localDir, 'secret-alpha.txt');
  fs.writeFileSync(outsideFile, 'alpha marker outside', 'utf8');
  try {
    fs.symlinkSync(outsideFile, path.join(sharedDir, 'link-alpha.txt'));
  } catch { /* ignore on platforms disallowing symlinks */ }

  const searchBoth = await clientService.searchRemote(peer, rootId, { query: 'alpha marker', mode: 'both' });
  assert.equal(searchBoth.ok, true);
  assert.ok(searchBoth.matches.some((m) => m.relPath === 'needle-doc.txt' && m.matchedBy.includes('content') && m.snippets[0].line === 2));
  assert.ok(searchBoth.matches.some((m) => m.relPath === 'sub/notes.md' && m.snippets.length === 2));
  assert.ok(!searchBoth.matches.some((m) => m.name === 'link-alpha.txt'));

  const searchNameOnly = await clientService.searchRemote(peer, rootId, { query: 'alpha', mode: 'name' });
  assert.ok(searchNameOnly.matches.some((m) => m.name === 'alpha-1.txt' && m.matchedBy.includes('name')));
  assert.ok(!searchNameOnly.matches.some((m) => m.relPath === 'needle-doc.txt'));
  assert.ok(!searchNameOnly.matches.some((m) => m.name === 'link-alpha.txt'));

  const searchContentOnly = await clientService.searchRemote(peer, rootId, { query: 'alpha marker', mode: 'content', caseSensitive: true });
  assert.equal(searchContentOnly.matches.find((m) => m.relPath === 'sub/notes.md')?.snippets.length, 1);
  assert.ok(!searchContentOnly.matches.some((m) => m.name === 'alpha-1.txt'));

  const searchLimited = await clientService.searchRemote(peer, rootId, { query: 'alpha', mode: 'name', maxResults: 1 });
  assert.equal(searchLimited.matches.length, 1);
  assert.equal(searchLimited.truncated, true);
  assert.equal(searchLimited.truncatedReason, 'limit');

  // 跨设备聚合搜索：隔离不可达设备，不阻断正常设备的结果汇总
  const offlinePeer = {
    deviceId: 'dev-unreachable',
    deviceName: 'OfflineBox',
    network: { preferredAddress: '127.0.0.1' },
    services: { pairing: { port: 1 } },
  };
  const agg = await clientService.searchAllDevices(
    [{ ...peer, deviceName: 'ServerBox' }, offlinePeer],
    { query: 'alpha', mode: 'name', timeoutMs: 1500 }
  );
  assert.equal(agg.ok, true);
  assert.ok(agg.matches.some((m) => m.deviceId === 'dev-server' && m.deviceName === 'ServerBox' && m.rootId === rootId));
  assert.equal(agg.devices.find((d) => d.deviceId === 'dev-server')?.ok, true);
  assert.equal(agg.devices.find((d) => d.deviceId === 'dev-unreachable')?.ok, false);
});
