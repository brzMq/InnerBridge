/* global Buffer */
import test from 'node:test';
import { URL } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  certFingerprint,
  generateSelfSignedCert,
  signTlsBinding,
  verifyTlsBinding,
  loadOrCreateTlsIdentity,
} = require('../core/tls-identity');
const { createTlsAwareServer } = require('../electron/tls-server');
const { createPeerTransport } = require('../electron/peer-transport');
const { startPairingServer } = require('../electron/security/pairing-service');
const { startTransferServer } = require('../electron/transfer-server');
const { startSyncServer } = require('../electron/sync-server');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function rawHttpGet(port, reqPath = '/') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

function startMockSocks5() {
  const server = net.createServer((client) => {
    client.on('error', () => {});
    let stage = 'greeting';
    let target = null;
    client.on('data', (buf) => {
      if (stage === 'greeting') {
        stage = 'connect';
        client.write(Buffer.from([0x05, 0x00]));
      } else if (stage === 'connect') {
        stage = 'pipe';
        const ip = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
        const port = buf.readUInt16BE(8);
        target = net.createConnection({ host: ip === '10.126.126.9' ? '127.0.0.1' : ip, port });
        target.on('error', () => client.destroy());
        target.once('close', () => client.destroy());
        target.once('connect', () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          client.pipe(target);
          target.pipe(client);
        });
      }
    });
    client.once('close', () => target?.destroy());
  });
  return listen(server).then((port) => ({ server, port }));
}

test('自签 ECDSA P-256 证书生成、持久化复用与 Ed25519 绑定验签', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-tls-id-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ed = crypto.generateKeyPairSync('ed25519');
  const other = crypto.generateKeyPairSync('ed25519');

  const first = loadOrCreateTlsIdentity(tmp, { deviceId: 'dev_001', ed25519PrivateKey: ed.privateKey });
  assert.match(first.certFingerprint, /^sha256:[a-f0-9]{64}$/);
  assert.equal(verifyTlsBinding(first.binding, ed.publicKey, { deviceId: 'dev_001', certFingerprint: first.certFingerprint }), true);
  assert.equal(verifyTlsBinding(first.binding, other.publicKey, { deviceId: 'dev_001' }), false);
  assert.equal(verifyTlsBinding(first.binding, ed.publicKey, { deviceId: 'dev_002' }), false);
  assert.equal(verifyTlsBinding({ ...first.binding, certFingerprint: `sha256:${'0'.repeat(64)}` }, ed.publicKey), false);

  const second = loadOrCreateTlsIdentity(tmp, { deviceId: 'dev_001', ed25519PrivateKey: ed.privateKey });
  assert.equal(second.certFingerprint, first.certFingerprint);
  assert.equal(certFingerprint(second.cert), first.certFingerprint);

  const fresh = generateSelfSignedCert({ deviceId: 'dev_001' });
  const fakeBinding = signTlsBinding({ deviceId: 'dev_001', certFingerprint: fresh.certFingerprint }, other.privateKey);
  assert.equal(verifyTlsBinding(fakeBinding, ed.publicKey, { deviceId: 'dev_001' }), false);
});

test('createTlsAwareServer 支持同端口双协议与强制 TLS 返回 426', async (t) => {
  const tls = generateSelfSignedCert({ deviceId: 'dev_srv' });
  let requireTls = false;
  const server = createTlsAwareServer({ tls, requireTls: () => requireTls }, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, encrypted: Boolean(req.socket.encrypted) }));
  });
  const port = await listen(server);
  t.after(() => close(server));

  const transport = createPeerTransport();
  // 默认允许 HTTP 回退
  const plainOk = await rawHttpGet(port);
  assert.equal(plainOk.status, 200);

  // Pinning TLS 匹配成功
  const tlsOk = await transport.peerFetch(`http://127.0.0.1:${port}/`, {
    tls: { useTls: true, certFingerprint: tls.certFingerprint },
  });
  assert.equal(tlsOk.status, 200);
  assert.deepEqual(await tlsOk.json(), { ok: true, encrypted: true });

  // 指纹不匹配立即中止（防中间人）
  const wrongCert = generateSelfSignedCert({ deviceId: 'dev_mitm' });
  await assert.rejects(
    () => transport.peerFetch(`http://127.0.0.1:${port}/`, {
      tls: { useTls: true, certFingerprint: wrongCert.certFingerprint },
    }),
    (err) => err.code === 'TLS_PIN_MISMATCH'
  );

  // 开启强制 TLS 后明文 HTTP 返回 426，而 HTTPS 仍可用
  requireTls = true;
  const plainBlocked = await rawHttpGet(port);
  assert.equal(plainBlocked.status, 426);

  const tlsStillOk = await transport.peerFetch(`http://127.0.0.1:${port}/`, {
    tls: { useTls: true, certFingerprint: tls.certFingerprint },
  });
  assert.equal(tlsStillOk.status, 200);
});

test('配对、传输与同步服务均支持启用 TLS，且可经 SOCKS5 隧道握手固定', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-tls-srv-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ed = crypto.generateKeyPairSync('ed25519');
  const tls = loadOrCreateTlsIdentity(tmp, { deviceId: 'dev_srv', ed25519PrivateKey: ed.privateKey });

  const pairing = await startPairingServer({
    port: 0,
    deviceId: 'dev_srv',
    tls,
    requireTls: () => true,
    tlsCertFingerprint: tls.certFingerprint,
    tlsBinding: tls.binding,
    getAnnouncement: () => ({ deviceId: 'dev_srv' }),
  });
  const transfer = await startTransferServer({
    port: 0,
    root: path.join(tmp, 'transfer'),
    tls,
    requireTls: () => true,
  });
  const sync = await startSyncServer({
    port: 0,
    deviceId: 'dev_srv',
    getTask: () => null,
    createChallenge: () => ({}),
    tls,
    requireTls: () => true,
  });
  const socks = await startMockSocks5();
  t.after(async () => {
    await close(pairing.server);
    await transfer.close();
    await sync.close();
    await close(socks.server);
  });

  // 经 SOCKS5 代理 + Pinning TLS 访问配对公告
  const transport = createPeerTransport();
  transport.setProxy({ socksPort: socks.port, overlayAddresses: ['10.126.126.9'] });
  const viaProxy = await transport.peerFetch(`http://10.126.126.9:${pairing.port}/api/pair/announcement`, {
    tls: { useTls: true, certFingerprint: tls.certFingerprint },
    signal: globalThis.AbortSignal.timeout(3000),
  });
  assert.deepEqual(await viaProxy.json(), { deviceId: 'dev_srv' });
  for (const service of [transfer, sync]) {
    const response = await transport.peerFetch(`http://10.126.126.9:${service.port}/unknown`, {
      tls: { useTls: true, certFingerprint: tls.certFingerprint },
      signal: globalThis.AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 404);
  }
});

test('强制 TLS 时缺少证书拒绝启动，运行时策略也能阻止明文', async t => {
  assert.throws(() => createTlsAwareServer({ requireTls: true }, () => {}), /证书/);
  let required = false;
  const server = createTlsAwareServer({ requireTls: () => required }, (_req, res) => res.end('ok'));
  const port = await listen(server);
  t.after(() => close(server));
  assert.equal((await rawHttpGet(port)).status, 200);
  required = true;
  assert.equal((await rawHttpGet(port)).status, 426);
});

test('UDP 发现公告剥离 TLS 绑定字段以避免 EMSGSIZE，完整公告仍保留绑定', () => {
  const { minimalAnnouncement, udpAnnouncement } = require('../electron/discovery-service');
  const { buildLocalDevice } = require('../core/capability-resolver');
  const ed = crypto.generateKeyPairSync('ed25519');
  const tls = generateSelfSignedCert({ deviceId: 'dev_0123456789abcdef0123456789abcdef' });
  const binding = signTlsBinding({ deviceId: 'dev_0123456789abcdef0123456789abcdef', certFingerprint: tls.certFingerprint }, ed.privateKey);
  const dev = buildLocalDevice({
    deviceId: 'dev_0123456789abcdef0123456789abcdef',
    deviceName: 'MacBook-Pro-very-long-hostname.local',
    platform: 'darwin',
    deviceType: 'laptop',
    app: { name: 'InnerBridge', version: '0.2.0', protocolVersion: 1 },
    identity: { fingerprint: `sha256:${'a'.repeat(43)}` },
    services: {
      chat: false,
      pairing: { port: 7891, tls: true },
      transfer: { port: 49152, tls: true },
      sync: { port: 7892, tls: true },
      tls: { enabled: true, required: false, certFingerprint: tls.certFingerprint, binding },
    },
    capabilityServices: { chat: true, fileSend: true, fileReceive: true, smbShare: false, smbMount: true, shareSync: true, wolSender: true, wolTarget: true },
    trusted: true,
  });

  const compact = udpAnnouncement(dev);
  const compactBytes = Buffer.byteLength(JSON.stringify({ ...compact, requestReply: true }));
  assert.ok(compactBytes < 1400, `UDP 公告包过长：${compactBytes} bytes`);
  assert.deepEqual(compact.services.tls, { enabled: true, required: false });

  const full = minimalAnnouncement(dev);
  assert.equal(full.services.tls.certFingerprint, tls.certFingerprint);
  assert.deepEqual(full.services.tls.binding, binding);
});

const { resolvePeerTls } = require('../electron/peer-tls-policy');

test('TLS 仅允许公开公告与首次配对引导，业务请求必须固定证书', () => {
  const peer = { deviceId: 'win', services: { chat: { port: 7890 }, tls: { enabled: true } } };
  const policy = (pathname, saved) => resolvePeerTls({ peer, saved, required: true,
    port: 7890, url: new URL('http://localhost:7890' + pathname) });
  assert.equal(policy('/api/pair/announcement').allowUnpinned, true);
  assert.equal(policy('/api/pair/request').allowUnpinned, true);
  assert.equal(policy('/api/pair/status/123').allowUnpinned, true);
  assert.equal(policy('/api/pair/request', { publicKey: 'key' }).allowUnpinned, false);
  for (const route of ['/api/pair/transfer-challenge', '/api/sync/challenge', '/api/remote-fs/challenge']) {
    assert.deepEqual(policy(route), { useTls: true, allowUnpinned: false });
  }
  assert.equal(policy('/api/upload').useTls, false);
  assert.equal(policy('/api/shares/manifest').useTls, false);
  assert.equal(policy('/img/sample.png').useTls, false);
  assert.equal(policy('/file/a.txt').useTls, false);
  assert.equal(policy('/api/chat/desktop-challenge').useTls, false);
  assert.equal(policy('/api/chat/desktop-auth').useTls, false);
  assert.equal(resolvePeerTls({ peer: undefined, saved: undefined, required: true,
    port: 7890, url: new URL('http://127.0.0.1:7890/img/sample.png') }).useTls, false);
  assert.equal(resolvePeerTls({ peer: undefined, saved: undefined, required: true,
    port: 7890, url: new URL('http://127.0.0.1:7890/api/chat/desktop-auth') }).useTls, false);
});

test('同一设备轮换证书后必须验证签名并成功握手，拒绝伪造绑定与旧指纹', async t => {
  const deviceId = 'dev_rotate';
  const ed = crypto.generateKeyPairSync('ed25519');
  const tls = generateSelfSignedCert({ deviceId });
  const server = createTlsAwareServer({ tls, requireTls: true }, (_req, res) => res.end('ok'));
  const port = await listen(server);
  t.after(() => close(server));
  const saved = { publicKey: ed.publicKey.export({ type: 'spki', format: 'pem' }),
    tlsCertFingerprint: generateSelfSignedCert({ deviceId }).certFingerprint };
  const announcement = { enabled: true };
  const peer = { deviceId, services: { tls: announcement } };
  const transport = createPeerTransport();
  const target = 'http://127.0.0.1:' + port + '/api/sync/challenge';
  let verified = false;
  transport.setTlsResolver((_host, port, url) => ({
    ...resolvePeerTls({ peer, saved, required: true, port, url }),
    onVerified: () => { verified = true; },
  }));
  await assert.rejects(transport.peerFetch(target), { code: 'TLS_PIN_MISMATCH' });
  announcement.certFingerprint = tls.certFingerprint;
  const payload = { deviceId, certFingerprint: tls.certFingerprint };
  announcement.binding = signTlsBinding(payload, crypto.generateKeyPairSync('ed25519').privateKey);
  await assert.rejects(transport.peerFetch(target), { code: 'TLS_BINDING_MISMATCH' });
  assert.equal(verified, false);
  announcement.binding = signTlsBinding(payload, ed.privateKey);
  assert.equal((await transport.peerFetch(target)).status, 200);
  assert.equal(verified, true);
});

test('配对主机拒绝无效身份，不创建待确认会话', async t => {
  const service = await startPairingServer({ port: 0, deviceId: 'local', identityPublicKey: 'local-key' });
  t.after(() => close(service.server));
  const response = await fetch('http://127.0.0.1:' + service.port + '/api/pair/request', {
    method: 'POST', body: JSON.stringify({ fromDeviceId: 'peer', toDeviceId: 'local',
      fromPublicKey: 'wrong', fromFingerprint: 'different' }),
  });
  assert.equal(response.status, 403);
  assert.equal(service.pending().length, 0);
});
