/* global Buffer */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createMobileTrust,
  requestMobileToken,
  buildMobileCookieHeader,
  MOBILE_COOKIE_MAX_AGE,
} = require('../electron/mobile-trust.js');
const { createMobilePortal } = require('../electron/mobile-portal.js');
const { createChatRequestHandler } = require('../electron/chat-server.js');
const { createChallenge, signChallenge, verifyChallenge } = require('../core/light-auth.js');

function invokeHandler(handler, { method = 'GET', rawUrl = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = new Readable({ read() {} });
    req.method = method;
    req.url = rawUrl;
    req.headers = { ...headers };
    req.socket = { remoteAddress: '::ffff:192.168.5.42' };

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
    res.setHeader = (name, value) => {
      resHeaders[name] = value;
      resHeaders[name.toLowerCase()] = value;
    };
    res.getHeader = (name) => resHeaders[name] ?? resHeaders[name.toLowerCase()];
    res.writeHead = (code, hdrs = {}) => {
      statusCode = code;
      res.headersSent = true;
      for (const [k, v] of Object.entries(hdrs)) {
        resHeaders[k] = v;
        resHeaders[k.toLowerCase()] = v;
      }
    };
    let resolved = false;
    res.on('finish', () => {
      if (resolved) return;
      resolved = true;
      const buf = Buffer.concat(chunks);
      resolve({ status: statusCode, headers: resHeaders, buffer: buf, text: buf.toString('utf8') });
    });
    const origEnd = res.end.bind(res);
    res.end = (chunk, enc, cb) => {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), enc));
      return origEnd(undefined, undefined, cb);
    };

    Promise.resolve(handler(req, res)).catch(reject);
    if (body !== null) {
      req.push(Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
    }
    req.push(null);
  });
}

test('createMobileTrust persists hashed tokens, enforces single-use invites, and rate-limits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-mtrust-'));
  const file = path.join(dir, 'trusted-mobile-devices.json');
  let clock = 1_000_000;
  try {
    const trust = createMobileTrust({ file, now: () => clock });
    const invite = trust.createInvite({ ttlMs: 60_000 });
    assert.match(invite.pairToken, /^[a-f0-9]{32}$/);
    assert.match(invite.pairCode, /^\d{6}$/);

    // First redeem by pairCode succeeds
    const ok = trust.redeemInvite({
      pairCode: invite.pairCode,
      ip: '::ffff:192.168.5.10',
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Version/18.0 Safari/604.1',
      name: '我的 iPhone',
    });
    assert.equal(ok.ok, true);
    assert.match(ok.device.deviceId, /^mob_/);
    assert.match(ok.token, /^[a-f0-9]{64}$/);
    assert.equal(ok.device.name, '我的 iPhone');
    assert.equal(ok.device.lastIp, '192.168.5.10');

    // Plaintext token MUST NOT exist on disk
    const rawDisk = fs.readFileSync(file, 'utf8');
    assert.ok(!rawDisk.includes(ok.token));
    assert.ok(rawDisk.includes('tokenHash'));

    // Single-use: reusing pairCode or pairToken fails
    assert.equal(trust.redeemInvite({ pairCode: invite.pairCode, ip: '192.168.5.10' }).ok, false);
    assert.equal(trust.redeemInvite({ pairToken: invite.pairToken, ip: '192.168.5.10' }).ok, false);

    // Persistence across restart
    const reloaded = createMobileTrust({ file, now: () => clock });
    assert.equal(reloaded.listDevices().length, 1);
    assert.equal(reloaded.authenticate(ok.token)?.deviceId, ok.device.deviceId);
    assert.equal(reloaded.authenticate('0'.repeat(64)), null);

    // Invite expiration
    const expInvite = reloaded.createInvite({ ttlMs: 1000 });
    clock += 1001;
    assert.equal(reloaded.redeemInvite({ pairToken: expInvite.pairToken, ip: '192.168.5.11' }).status, 403);

    // Rate limiting: 8 failures -> 429
    for (let i = 0; i < 8; i += 1) {
      assert.equal(reloaded.redeemInvite({ pairCode: '000000', ip: '192.168.5.99' }).status, 403);
    }
    assert.equal(reloaded.redeemInvite({ pairCode: '000000', ip: '192.168.5.99' }).status, 429);

    // Revoke immediately invalidates token and persists removal
    const removed = reloaded.revokeDevice(ok.device.deviceId);
    assert.equal(removed?.deviceId, ok.device.deviceId);
    assert.equal(reloaded.authenticate(ok.token), null);
    assert.equal(createMobileTrust({ file }).listDevices().length, 0);

    // Cookie & bearer helpers
    const cookie = buildMobileCookieHeader(ok.token);
    assert.ok(cookie.includes('HttpOnly'));
    assert.ok(cookie.includes('SameSite=Lax'));
    assert.ok(cookie.includes('Path=/'));
    assert.ok(cookie.includes(`Max-Age=${MOBILE_COOKIE_MAX_AGE}`));
    assert.ok(!cookie.includes('Secure'));
    assert.equal(requestMobileToken({ headers: { cookie: `foo=1; innerbridge_mobile=${ok.token}; bar=2` } }), ok.token);
    assert.equal(requestMobileToken({ headers: { authorization: `Bearer mob_${ok.token}` } }), ok.token);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createMobileTrust approval request flow handles approve, single-use claim, reject, and expire', () => {
  let clock = 5_000_000;
  const resolved = [];
  const trust = createMobileTrust({
    now: () => clock,
    onPendingResolved: (id, status) => resolved.push({ id, status }),
  });

  // Approve flow
  const req1 = trust.createPendingRequest({ name: '测试安卓', ip: '192.168.5.20', userAgent: 'Android Chrome/' });
  assert.equal(req1.ok, true);
  assert.match(req1.verifyCode, /^\d{4}$/);
  assert.equal(trust.listPendingRequests().length, 1);

  // Wrong pollSecret is rejected
  assert.equal(trust.pollRequest({ requestId: req1.requestId, pollSecret: 'bad' }).status, 403);
  assert.equal(trust.pollRequest({ requestId: req1.requestId, pollSecret: req1.pollSecret }).state, 'pending');

  // Desktop approves
  const approved = trust.approveRequest(req1.requestId);
  assert.equal(approved.ok, true);
  assert.ok(resolved.some((r) => r.id === req1.requestId && r.status === 'completed'));

  // Phone claims token once
  const claimed = trust.pollRequest({ requestId: req1.requestId, pollSecret: req1.pollSecret });
  assert.equal(claimed.state, 'approved');
  assert.match(claimed.token, /^[a-f0-9]{64}$/);
  assert.equal(trust.authenticate(claimed.token)?.deviceId, approved.device.deviceId);

  // Second claim returns expired (cannot replay)
  assert.equal(trust.pollRequest({ requestId: req1.requestId, pollSecret: req1.pollSecret }).state, 'expired');

  // Reject flow
  const req2 = trust.createPendingRequest({ name: '陌生设备', ip: '192.168.5.21' });
  assert.equal(trust.rejectRequest(req2.requestId).ok, true);
  assert.equal(trust.pollRequest({ requestId: req2.requestId, pollSecret: req2.pollSecret }).state, 'rejected');

  // Expire flow
  const req3 = trust.createPendingRequest({ name: '超时设备', ip: '192.168.5.22' });
  clock += 3 * 60 * 1000 + 1;
  assert.equal(trust.listPendingRequests().length, 0);
  assert.ok(resolved.some((r) => r.id === req3.requestId && r.status === 'expired'));
});

test('chat server enforces mobileTrust, allows desktop Ed25519 auth, and revokes active mobile access', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-mtrust-srv-'));
  const trustFile = path.join(dir, 'trusted-mobile-devices.json');
  const rootDir = path.join(dir, 'shared');
  fs.mkdirSync(rootDir, { recursive: true });
  const peerKeys = crypto.generateKeyPairSync('ed25519');
  const peerPublicPem = peerKeys.publicKey.export({ type: 'spki', format: 'pem' });
  const trustedDesktopId = 'dev_trusted_mac';
  const webChatMsgs = [];

  const mobileTrust = createMobileTrust({ file: trustFile });
  const mobilePortal = createMobilePortal({
    deviceName: 'HostPC',
    platform: 'win32',
    mobileTrust,
    getRoots: () => [{ id: 'r1', name: '共享', path: rootDir, readOnly: true }],
    loadConfig: () => ({ allowFiles: true, allowUpload: true, receiveDir: path.join(dir, 'inbox') }),
  });

  const runtime = createChatRequestHandler({
    deviceName: 'HostPC',
    accessMode: 'open',
    mobileTrust,
    mobilePortal,
    onWebChatMessage: (msg) => webChatMsgs.push(msg),
    issueDesktopChallenge: (requesterId) => (
      requesterId === trustedDesktopId ? createChallenge({ deviceId: 'dev_host', requesterId }) : null
    ),
    verifyDesktopAuth: (signed, requesterId) => (
      requesterId === trustedDesktopId && verifyChallenge(signed, peerKeys.publicKey, { deviceId: 'dev_host', requesterId })
    ),
  });
  assert.ok(peerPublicPem);

  try {
    // 1) Untrusted access is strictly blocked
    const accessBefore = await invokeHandler(runtime.handler, { rawUrl: '/api/chat/access' });
    assert.equal(accessBefore.status, 200);
    const accessData = JSON.parse(accessBefore.text);
    assert.equal(accessData.mobileTrustRequired, true);
    assert.equal(accessData.allowed, false);
    assert.equal(accessData.deviceName, 'HostPC');

    for (const blockedUrl of ['/api/mobile/info', '/api/mobile/roots', '/api/msg', '/api/stream?web=1']) {
      const r = await invokeHandler(runtime.handler, { rawUrl: blockedUrl });
      assert.equal(r.status, 401, `${blockedUrl} should require trust`);
      assert.equal(JSON.parse(r.text).code, 'MOBILE_TRUST_REQUIRED');
    }

    // 2) Redeem one-time invite -> sets HttpOnly cookie, hides raw token
    const invite = mobileTrust.createInvite();
    const redeemed = await invokeHandler(runtime.handler, {
      method: 'POST',
      rawUrl: '/api/mobile/pair/redeem',
      headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1' },
      body: { pairToken: invite.pairToken, name: '实验室 iPhone' },
    });
    assert.equal(redeemed.status, 200);
    const redeemBody = JSON.parse(redeemed.text);
    assert.equal(redeemBody.ok, true);
    assert.equal(redeemBody.token, undefined);
    const setCookie = String(redeemed.headers['set-cookie'] || '');
    assert.ok(setCookie.startsWith('innerbridge_mobile='));
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(!setCookie.includes('Secure'));
    const cookieHeader = setCookie.split(';')[0];

    // 3) Trusted mobile cookie works on /api/mobile/* and /api/msg
    const infoRes = await invokeHandler(runtime.handler, {
      rawUrl: '/api/mobile/info',
      headers: { cookie: cookieHeader },
    });
    assert.equal(infoRes.status, 200);
    assert.equal(JSON.parse(infoRes.text).deviceName, 'HostPC');

    const msgRes = await invokeHandler(runtime.handler, {
      method: 'POST',
      rawUrl: '/api/msg',
      headers: { cookie: cookieHeader, 'content-type': 'application/json' },
      body: { requesterId: 'spoofed_id', nick: '实验室 iPhone', text: 'hello' },
    });
    assert.equal(msgRes.status, 200);
    const savedMsg = JSON.parse(msgRes.text).msg;
    assert.equal(savedMsg.requesterId, redeemBody.device.deviceId);
    assert.equal(webChatMsgs.length, 1);

    // 4) Approval request via HTTP routes sets cookie without exposing raw token
    const pairReq = await invokeHandler(runtime.handler, {
      method: 'POST',
      rawUrl: '/api/mobile/pair/request',
      headers: { 'content-type': 'application/json' },
      body: { name: '备用手机' },
    });
    const pairReqBody = JSON.parse(pairReq.text);
    assert.equal(pairReq.status, 200);
    assert.equal(mobileTrust.approveRequest(pairReqBody.requestId).ok, true);
    const pollRes = await invokeHandler(runtime.handler, {
      rawUrl: `/api/mobile/pair/status?requestId=${encodeURIComponent(pairReqBody.requestId)}&pollSecret=${encodeURIComponent(pairReqBody.pollSecret)}`,
    });
    assert.equal(pollRes.status, 200);
    assert.equal(JSON.parse(pollRes.text).token, undefined);
    assert.equal(JSON.parse(pollRes.text).state, 'approved');
    assert.ok(String(pollRes.headers['set-cookie'] || '').startsWith('innerbridge_mobile='));

    // 5) Paired desktop Ed25519 challenge-response unlocks /api/msg but not /api/mobile/*
    const untrustedCh = await invokeHandler(runtime.handler, {
      method: 'POST',
      rawUrl: '/api/chat/desktop-challenge',
      headers: { 'content-type': 'application/json' },
      body: { requesterId: 'dev_stranger' },
    });
    assert.equal(untrustedCh.status, 403);

    const chRes = await invokeHandler(runtime.handler, {
      method: 'POST',
      rawUrl: '/api/chat/desktop-challenge',
      headers: { 'content-type': 'application/json' },
      body: { requesterId: trustedDesktopId },
    });
    assert.equal(chRes.status, 200);
    const signed = signChallenge(JSON.parse(chRes.text), peerKeys.privateKey);
    const authRes = await invokeHandler(runtime.handler, {
      method: 'POST',
      rawUrl: '/api/chat/desktop-auth',
      headers: { 'content-type': 'application/json' },
      body: { requesterId: trustedDesktopId, signed },
    });
    assert.equal(authRes.status, 200);
    const desktopToken = JSON.parse(authRes.text).token;
    assert.match(desktopToken, /^[a-f0-9]{64}$/);
    const desktopMsgs = await invokeHandler(runtime.handler, {
      rawUrl: '/api/msg',
      headers: { authorization: `Bearer ${desktopToken}` },
    });
    assert.equal(desktopMsgs.status, 200);
    const desktopMobileBlocked = await invokeHandler(runtime.handler, {
      rawUrl: '/api/mobile/roots',
      headers: { authorization: `Bearer ${desktopToken}` },
    });
    assert.equal(desktopMobileBlocked.status, 401);

    // 6) Revoking trusted mobile device kicks live stream and clears cookie
    const streamChunks = [];
    let streamEnded = false;
    const mockSse = {
      writableEnded: false,
      destroyed: false,
      write: (c) => streamChunks.push(c),
      end: () => { streamEnded = true; mockSse.writableEnded = true; },
    };
    mobilePortal.touchClient({
      clientId: redeemBody.device.deviceId,
      nick: '实验室 iPhone',
      ip: '192.168.5.42',
      userAgent: 'iPhone Safari/',
      streamRes: mockSse,
    });
    assert.equal(mobilePortal.listDevices().find((d) => d.deviceId === redeemBody.device.deviceId)?.online, true);
    runtime.revokeMobileDevice(redeemBody.device.deviceId);
    assert.equal(streamEnded, true);
    assert.ok(streamChunks.some((c) => c.includes('event: kicked')));

    const afterRevoke = await invokeHandler(runtime.handler, {
      rawUrl: '/api/mobile/info',
      headers: { cookie: cookieHeader },
    });
    assert.equal(afterRevoke.status, 401);
    assert.ok(String(afterRevoke.headers['set-cookie'] || '').includes('Max-Age=0'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mobile trust supports configurable expiration (trustTtlMs) and auto-revokes on expiry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-mtrust-exp-'));
  const trustFile = path.join(dir, 'trusted-mobile-devices.json');
  let clock = 10_000_000;
  const trust = createMobileTrust({ file: trustFile, now: () => clock });
  const portal = createMobilePortal({ deviceName: 'HostPC', mobileTrust: trust });
  const runtime = createChatRequestHandler({ deviceName: 'HostPC', mobileTrust: trust, mobilePortal: portal });

  try {
    // 1) Permanent trust (trustTtlMs = 0)
    const permInvite = trust.createInvite({ trustTtlMs: 0 });
    const permRedeem = trust.redeemInvite({ pairToken: permInvite.pairToken, ip: '192.168.5.30', name: '长期设备' });
    assert.equal(permRedeem.device.expiresAt, 0);
    assert.ok(buildMobileCookieHeader(permRedeem.token, 0, clock).includes(`Max-Age=${MOBILE_COOKIE_MAX_AGE}`));

    // 2) Temporary trust via invite (1 hour)
    const oneHour = 60 * 60 * 1000;
    const tempInvite = trust.createInvite({ trustTtlMs: oneHour });
    assert.equal(tempInvite.trustTtlMs, oneHour);
    const redeemed = await invokeHandler(runtime.handler, {
      method: 'POST',
      rawUrl: '/api/mobile/pair/redeem',
      headers: { 'content-type': 'application/json' },
      body: { pairToken: tempInvite.pairToken, name: '临时访客' },
    });
    assert.equal(redeemed.status, 200);
    const redeemedDevice = JSON.parse(redeemed.text).device;
    assert.equal(redeemedDevice.expiresAt, clock + oneHour);
    const tempCookie = String(redeemed.headers['set-cookie'] || '').split(';')[0];
    assert.ok(buildMobileCookieHeader('a'.repeat(64), clock + oneHour, clock).includes('Max-Age=3600'));

    // Before expiry: info returns trustExpiresAt
    const infoOk = await invokeHandler(runtime.handler, {
      rawUrl: '/api/mobile/info',
      headers: { cookie: tempCookie },
    });
    assert.equal(infoOk.status, 200);
    assert.equal(JSON.parse(infoOk.text).trustExpiresAt, clock + oneHour);

    // 3) Temporary trust via approveRequest (2 hours)
    const twoHours = 2 * oneHour;
    const req = trust.createPendingRequest({ name: '临时审批', ip: '192.168.5.31' });
    const approved = trust.approveRequest(req.requestId, { trustTtlMs: twoHours });
    assert.equal(approved.device.expiresAt, clock + twoHours);
    const claimed = trust.pollRequest({ requestId: req.requestId, pollSecret: req.pollSecret });
    assert.equal(trust.authenticate(claimed.token)?.expiresAt, clock + twoHours);

    // Advance past 1 hour: temp invite device expires and is removed from disk; 2h & permanent stay valid
    clock += oneHour + 1000;
    assert.equal(trust.authenticate(claimed.token)?.deviceId, approved.device.deviceId);
    const infoExpired = await invokeHandler(runtime.handler, {
      rawUrl: '/api/mobile/info',
      headers: { cookie: tempCookie },
    });
    assert.equal(infoExpired.status, 401);
    assert.equal(JSON.parse(infoExpired.text).code, 'MOBILE_TRUST_REQUIRED');
    assert.ok(String(infoExpired.headers['set-cookie'] || '').includes('Max-Age=0'));

    const reloaded = createMobileTrust({ file: trustFile, now: () => clock });
    const remainingIds = reloaded.listDevices().map((d) => d.deviceId);
    assert.ok(remainingIds.includes(permRedeem.device.deviceId));
    assert.ok(remainingIds.includes(approved.device.deviceId));
    assert.ok(!remainingIds.includes(redeemedDevice.deviceId));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
