const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MOBILE_COOKIE_NAME = 'innerbridge_mobile';
const MOBILE_COOKIE_MAX_AGE = 180 * 24 * 60 * 60; // 180 days (seconds)
const INVITE_TTL_MS = 5 * 60 * 1000;
const PENDING_TTL_MS = 3 * 60 * 1000;
const CLAIM_TTL_MS = 60 * 1000;
const ATTEMPT_WINDOW_MS = 5 * 60 * 1000;
const TOUCH_PERSIST_INTERVAL_MS = 60 * 1000;
const MAX_DEVICES = 128;
const MAX_INVITES = 12;
const MAX_PENDING = 10;
const MIN_TRUST_TTL_MS = 60 * 1000;
const MAX_TRUST_TTL_MS = 365 * 24 * 60 * 60 * 1000;

function normalizeTrustTtlMs(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.max(MIN_TRUST_TTL_MS, Math.min(MAX_TRUST_TTL_MS, Math.round(value)));
}

function parseDeviceLabel(userAgent = '') {
  const ua = String(userAgent || '');
  const isWeChat = /MicroMessenger/i.test(ua);
  const isEdge = /EdgA|EdgiOS|Edg\//i.test(ua);
  const isChrome = /CriOS|Chrome\//i.test(ua) && !isEdge;
  const isFirefox = /FxiOS|Firefox\//i.test(ua);
  const isSafari = /Safari\//i.test(ua) && !isChrome && !isEdge && !isFirefox && !isWeChat;
  const browser = isWeChat ? '微信' : isEdge ? 'Edge' : isChrome ? 'Chrome' : isFirefox ? 'Firefox' : isSafari ? 'Safari' : '浏览器';
  if (/iPhone/i.test(ua)) return `iPhone · ${browser}`;
  if (/iPad/i.test(ua)) return `iPad · ${browser}`;
  if (/HarmonyOS|ArkWeb/i.test(ua)) return `鸿蒙设备 · ${browser}`;
  if (/Android/i.test(ua)) return `Android · ${browser}`;
  if (/Macintosh|Mac OS X/i.test(ua)) return `macOS · ${browser}`;
  if (/Windows/i.test(ua)) return `Windows · ${browser}`;
  return browser;
}

function normalizeIp(ip = '') {
  return String(ip || '').replace(/^::ffff:/, '').trim();
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function safeEqualHex(a, b) {
  const strA = String(a || '');
  const strB = String(b || '');
  if (!strA || strA.length !== strB.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(strA, 'utf8'), Buffer.from(strB, 'utf8'));
  } catch {
    return false;
  }
}

function buildMobileCookieHeader(token, expiresAt = 0, nowMs = Date.now()) {
  const maxAge = expiresAt > 0
    ? Math.max(1, Math.floor((expiresAt - nowMs) / 1000))
    : MOBILE_COOKIE_MAX_AGE;
  return `${MOBILE_COOKIE_NAME}=${token}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax; Path=/`;
}

function clearMobileCookieHeader() {
  return `${MOBILE_COOKIE_NAME}=; Max-Age=0; HttpOnly; SameSite=Lax; Path=/`;
}

function requestMobileToken(req) {
  const bearer = req?.headers?.authorization?.match(/^Bearer mob_([a-f0-9]{64})$/i)?.[1];
  if (bearer) return bearer.toLowerCase();
  const cookie = req?.headers?.cookie?.match(/(?:^|;\s*)innerbridge_mobile=([a-f0-9]{64})(?:;|$)/i)?.[1];
  return cookie ? cookie.toLowerCase() : '';
}

function publicDevice(record) {
  return {
    deviceId: record.deviceId,
    name: record.name || record.deviceLabel || '移动设备',
    deviceLabel: record.deviceLabel || '浏览器',
    createdAt: record.createdAt || 0,
    lastSeenAt: record.lastSeenAt || 0,
    lastIp: record.lastIp || '',
    expiresAt: Number(record.expiresAt) || 0,
    trusted: true,
  };
}

function publicPending(entry) {
  return {
    requestId: entry.requestId,
    name: entry.name || entry.deviceLabel || '移动设备',
    deviceLabel: entry.deviceLabel || '浏览器',
    ip: entry.ip || '',
    verifyCode: entry.verifyCode,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
  };
}

function createMobileTrust({
  file = null,
  logEvent = () => {},
  onPendingRequest = () => {},
  onPendingResolved = () => {},
  onDevicesChange = () => {},
  now = Date.now,
} = {}) {
  const devices = new Map(); // deviceId -> { deviceId, name, deviceLabel, tokenHash, createdAt, lastSeenAt, lastIp }
  const invites = new Map(); // pairToken -> { pairToken, pairCode, expiresAt }
  const pending = new Map(); // requestId -> entry
  const redeemAttempts = new Map(); // ip -> { count, until }
  const requestAttempts = new Map(); // ip -> { count, until }
  let globalRedeemAttempts = { count: 0, until: 0 };
  let lastSavedAt = 0;

  function load() {
    if (!file || !fs.existsSync(file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const list = Array.isArray(raw?.devices) ? raw.devices : [];
      const time = now();
      for (const item of list) {
        if (!item || typeof item.deviceId !== 'string' || !/^[a-f0-9]{64}$/i.test(String(item.tokenHash || ''))) continue;
        const expiresAt = Number(item.expiresAt) || 0;
        if (expiresAt > 0 && expiresAt <= time) continue;
        devices.set(item.deviceId, {
          deviceId: item.deviceId,
          name: String(item.name || '').trim().slice(0, 32),
          deviceLabel: String(item.deviceLabel || '浏览器').slice(0, 64),
          tokenHash: String(item.tokenHash).toLowerCase(),
          createdAt: Number(item.createdAt) || 0,
          lastSeenAt: Number(item.lastSeenAt) || 0,
          lastIp: normalizeIp(item.lastIp || ''),
          expiresAt,
        });
      }
    } catch (err) {
      logEvent('warn', 'mobile', `读取可信移动设备列表失败：${err.message || err}`);
    }
  }

  function save() {
    if (!file) return;
    try {
      const dir = path.dirname(file);
      fs.mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify({
        version: 1,
        devices: [...devices.values()],
      }, null, 2);
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
      lastSavedAt = now();
    } catch (err) {
      logEvent('warn', 'mobile', `保存可信移动设备列表失败：${err.message || err}`);
    }
  }

  function pruneInvites(time = now()) {
    for (const [key, entry] of invites) {
      if (entry.expiresAt <= time) invites.delete(key);
    }
  }

  function prunePending(time = now()) {
    for (const [id, entry] of pending) {
      if (entry.state === 'pending' && entry.expiresAt <= time) {
        pending.delete(id);
        try { onPendingResolved(id, 'expired'); } catch { /* ignore */ }
      } else if (entry.state !== 'pending' && entry.claimExpiresAt <= time) {
        pending.delete(id);
      }
    }
  }

  function pruneExpiredDevices(time = now()) {
    const expired = [];
    for (const [id, record] of devices) {
      if (record.expiresAt > 0 && record.expiresAt <= time) {
        expired.push(record);
        devices.delete(id);
      }
    }
    if (expired.length > 0) {
      save();
      for (const record of expired) {
        logEvent('info', 'mobile', `移动设备信任已到期失效：${record.name || record.deviceLabel}（${record.lastIp || '未知 IP'}）`);
      }
      try { onDevicesChange(); } catch { /* ignore */ }
    }
  }

  function registerDevice({ name = '', ip = '', userAgent = '', trustTtlMs = 0 } = {}) {
    const time = now();
    const deviceLabel = parseDeviceLabel(userAgent);
    const cleanName = String(name || '').trim().slice(0, 32) || deviceLabel;
    const token = crypto.randomBytes(32).toString('hex');
    const deviceId = `mob_${crypto.randomUUID()}`;
    const ttl = normalizeTrustTtlMs(trustTtlMs);
    const expiresAt = ttl > 0 ? time + ttl : 0;
    if (devices.size >= MAX_DEVICES) {
      const oldest = [...devices.entries()].sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt)[0];
      if (oldest) devices.delete(oldest[0]);
    }
    const record = {
      deviceId,
      name: cleanName,
      deviceLabel,
      tokenHash: hashToken(token),
      createdAt: time,
      lastSeenAt: time,
      lastIp: normalizeIp(ip),
      expiresAt,
    };
    devices.set(deviceId, record);
    save();
    try { onDevicesChange(); } catch { /* ignore */ }
    return { token, device: publicDevice(record) };
  }

  function authenticate(token) {
    pruneExpiredDevices();
    const raw = String(token || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(raw)) return null;
    const digest = hashToken(raw);
    for (const record of devices.values()) {
      if (safeEqualHex(record.tokenHash, digest)) {
        return publicDevice(record);
      }
    }
    return null;
  }

  function touchDevice(deviceId, { ip = '', userAgent = '', name = '' } = {}) {
    const record = devices.get(String(deviceId || ''));
    if (!record) return null;
    const time = now();
    const cleanIp = normalizeIp(ip);
    const cleanName = String(name || '').trim().slice(0, 32);
    const nextLabel = userAgent ? parseDeviceLabel(userAgent) : record.deviceLabel;
    let changed = false;
    if (cleanIp && cleanIp !== record.lastIp) { record.lastIp = cleanIp; changed = true; }
    if (nextLabel && nextLabel !== record.deviceLabel) { record.deviceLabel = nextLabel; changed = true; }
    if (cleanName && cleanName !== record.name) { record.name = cleanName; changed = true; }
    record.lastSeenAt = time;
    if (changed || time - lastSavedAt > TOUCH_PERSIST_INTERVAL_MS) {
      save();
    }
    return publicDevice(record);
  }

  function createInvite({ ttlMs = INVITE_TTL_MS, trustTtlMs = 0 } = {}) {
    const time = now();
    pruneInvites(time);
    while (invites.size >= MAX_INVITES) {
      invites.delete(invites.keys().next().value);
    }
    const pairToken = crypto.randomBytes(16).toString('hex');
    const pairCode = String(crypto.randomInt(100000, 1000000));
    const expiresAt = time + ttlMs;
    const normalizedTrustTtl = normalizeTrustTtlMs(trustTtlMs);
    invites.set(pairToken, { pairToken, pairCode, expiresAt, trustTtlMs: normalizedTrustTtl });
    return { pairToken, pairCode, expiresAt, trustTtlMs: normalizedTrustTtl };
  }

  function redeemInvite({ pairToken = '', pairCode = '', ip = '', userAgent = '', name = '' } = {}) {
    const time = now();
    const cleanIp = normalizeIp(ip) || 'unknown';
    pruneInvites(time);
    for (const [k, v] of redeemAttempts) if (v.until <= time) redeemAttempts.delete(k);
    if (globalRedeemAttempts.until <= time) globalRedeemAttempts = { count: 0, until: time + ATTEMPT_WINDOW_MS };
    const attempt = redeemAttempts.get(cleanIp) || { count: 0, until: time + ATTEMPT_WINDOW_MS };
    if (attempt.count >= 8 || globalRedeemAttempts.count >= 60) {
      return { ok: false, status: 429, error: '尝试次数过多，请 5 分钟后再试' };
    }

    const tokenInput = String(pairToken || '').trim().toLowerCase();
    const codeInput = String(pairCode || '').replace(/\s+/g, '').trim();
    let matchedKey = '';
    for (const [key, invite] of invites) {
      if (tokenInput && safeEqualHex(invite.pairToken, tokenInput)) {
        matchedKey = key;
        break;
      }
      if (/^\d{6}$/.test(codeInput) && safeEqualHex(invite.pairCode, codeInput)) {
        matchedKey = key;
        break;
      }
    }

    if (!matchedKey) {
      attempt.count += 1;
      globalRedeemAttempts.count += 1;
      redeemAttempts.set(cleanIp, attempt);
      logEvent('warn', 'mobile', `移动设备配对验证失败（来源 ${cleanIp}）`);
      return { ok: false, status: 403, error: '配对码无效或已过期，请在电脑端重新获取' };
    }

    const matchedInvite = invites.get(matchedKey);
    invites.delete(matchedKey);
    redeemAttempts.delete(cleanIp);
    const { token, device } = registerDevice({ name, ip: cleanIp, userAgent, trustTtlMs: matchedInvite?.trustTtlMs || 0 });
    logEvent('info', 'mobile', `已信任新移动设备（配对验证）：${device.name}（${cleanIp}）`);
    return { ok: true, token, device };
  }

  function createPendingRequest({ name = '', ip = '', userAgent = '' } = {}) {
    const time = now();
    const cleanIp = normalizeIp(ip) || 'unknown';
    prunePending(time);
    for (const [k, v] of requestAttempts) if (v.until <= time) requestAttempts.delete(k);
    const attempt = requestAttempts.get(cleanIp) || { count: 0, until: time + ATTEMPT_WINDOW_MS };
    if (attempt.count >= 5) {
      return { ok: false, status: 429, error: '申请过于频繁，请 5 分钟后再试' };
    }
    const activeCount = [...pending.values()].filter((e) => e.state === 'pending').length;
    if (activeCount >= MAX_PENDING) {
      return { ok: false, status: 429, error: '当前待处理接入申请过多，请先在电脑端处理' };
    }

    attempt.count += 1;
    requestAttempts.set(cleanIp, attempt);
    const deviceLabel = parseDeviceLabel(userAgent);
    const entry = {
      requestId: `mreq_${crypto.randomUUID()}`,
      pollSecret: crypto.randomBytes(16).toString('hex'),
      verifyCode: String(crypto.randomInt(1000, 10000)),
      name: String(name || '').trim().slice(0, 32) || deviceLabel,
      deviceLabel,
      ip: cleanIp,
      userAgent: String(userAgent || '').slice(0, 256),
      state: 'pending',
      createdAt: time,
      expiresAt: time + PENDING_TTL_MS,
      claimExpiresAt: 0,
      issuedToken: '',
      device: null,
    };
    pending.set(entry.requestId, entry);
    const pub = publicPending(entry);
    logEvent('info', 'mobile', `收到移动设备接入申请：${pub.name}（${cleanIp} · 确认码 ${pub.verifyCode}）`);
    try { onPendingRequest(pub); } catch { /* ignore */ }
    return {
      ok: true,
      requestId: entry.requestId,
      pollSecret: entry.pollSecret,
      verifyCode: entry.verifyCode,
      expiresAt: entry.expiresAt,
    };
  }

  function pollRequest({ requestId = '', pollSecret = '' } = {}) {
    prunePending();
    const id = String(requestId || '').trim();
    const entry = pending.get(id);
    if (!entry) return { ok: true, state: 'expired' };
    if (!safeEqualHex(entry.pollSecret, String(pollSecret || '').trim().toLowerCase())) {
      return { ok: false, status: 403, error: '申请凭证无效' };
    }
    if (entry.state === 'pending') {
      return { ok: true, state: 'pending', expiresAt: entry.expiresAt };
    }
    if (entry.state === 'rejected') {
      pending.delete(id);
      return { ok: true, state: 'rejected' };
    }
    if (entry.state === 'approved') {
      const token = entry.issuedToken;
      const device = entry.device;
      pending.delete(id);
      return { ok: true, state: 'approved', token, device };
    }
    return { ok: true, state: 'expired' };
  }

  function approveRequest(requestId, opts = {}) {
    prunePending();
    const id = String(requestId || '').trim();
    const entry = pending.get(id);
    if (!entry || entry.state !== 'pending') {
      return { ok: false, error: '该接入申请已过期或已处理' };
    }
    const trustTtlMs = typeof opts === 'number' ? opts : opts?.trustTtlMs;
    const { token, device } = registerDevice({
      name: entry.name,
      ip: entry.ip,
      userAgent: entry.userAgent,
      trustTtlMs,
    });
    entry.state = 'approved';
    entry.issuedToken = token;
    entry.device = device;
    entry.claimExpiresAt = now() + CLAIM_TTL_MS;
    logEvent('info', 'mobile', `已批准移动设备接入：${device.name}（${entry.ip || '局域网'}）`);
    try { onPendingResolved(id, 'completed'); } catch { /* ignore */ }
    return { ok: true, device };
  }

  function rejectRequest(requestId) {
    prunePending();
    const id = String(requestId || '').trim();
    const entry = pending.get(id);
    if (!entry || entry.state !== 'pending') {
      return { ok: false, error: '该接入申请已过期或已处理' };
    }
    entry.state = 'rejected';
    entry.claimExpiresAt = now() + CLAIM_TTL_MS;
    logEvent('info', 'mobile', `已拒绝移动设备接入申请：${entry.name}（${entry.ip || '局域网'}）`);
    try { onPendingResolved(id, 'dismissed'); } catch { /* ignore */ }
    return { ok: true };
  }

  function listPendingRequests() {
    prunePending();
    return [...pending.values()]
      .filter((entry) => entry.state === 'pending')
      .map(publicPending)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  function listDevices() {
    pruneExpiredDevices();
    return [...devices.values()]
      .map(publicDevice)
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  function revokeDevice(deviceId) {
    const id = String(deviceId || '').trim();
    const record = devices.get(id);
    if (!record) return null;
    devices.delete(id);
    save();
    const removed = publicDevice(record);
    logEvent('warn', 'mobile', `已解除移动设备信任：${removed.name}（${removed.lastIp || '未知 IP'}）`);
    try { onDevicesChange(); } catch { /* ignore */ }
    return removed;
  }

  load();
  return {
    authenticate,
    touchDevice,
    createInvite,
    redeemInvite,
    createPendingRequest,
    pollRequest,
    approveRequest,
    rejectRequest,
    listPendingRequests,
    listDevices,
    revokeDevice,
  };
}

module.exports = {
  createMobileTrust,
  parseDeviceLabel,
  requestMobileToken,
  buildMobileCookieHeader,
  clearMobileCookieHeader,
  MOBILE_COOKIE_NAME,
  MOBILE_COOKIE_MAX_AGE,
};
