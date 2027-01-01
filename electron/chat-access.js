const crypto = require('crypto');
const LIFETIME = 12 * 60 * 60 * 1000;
const ATTEMPT_WINDOW = 5 * 60 * 1000;

function createChatAccess(initialMode, now = Date.now) {
  let mode = 'open';
  let code = '';
  const sessions = new Map();
  const attempts = new Map();
  let globalAttempts = { count: 0, until: 0 };

  function configure(value, rotate = false) {
    const next = value === 'restricted' ? 'restricted' : 'open';
    if (next === mode && !rotate) return false;
    mode = next;
    code = mode === 'restricted' ? String(crypto.randomInt(10000000, 100000000)) : '';
    sessions.clear();
    attempts.clear();
    globalAttempts = { count: 0, until: 0 };
    return true;
  }

  function issue() {
    if (mode === 'open') return '';
    const time = now();
    for (const [token, expiry] of sessions) if (expiry <= time) sessions.delete(token);
    if (sessions.size >= 512) sessions.delete(sessions.keys().next().value);
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, time + LIFETIME);
    return token;
  }

  function join(value, address) {
    if (mode === 'open') return { ok: true, token: '' };
    const time = now();
    for (const [ip, attempt] of attempts) if (attempt.until <= time) attempts.delete(ip);
    if (globalAttempts.until <= time) globalAttempts = { count: 0, until: time + ATTEMPT_WINDOW };
    const attempt = attempts.get(address) || { count: 0, until: time + ATTEMPT_WINDOW };
    if (attempt.count >= 8 || globalAttempts.count >= 120) return { status: 429, error: '尝试过多，请稍后再试' };
    attempt.count += 1;
    globalAttempts.count += 1;
    attempts.set(address, attempt);
    if (typeof value !== 'string' || !/^\d{8}$/.test(value) || !crypto.timingSafeEqual(Buffer.from(value), Buffer.from(code))) {
      return { status: 403, error: '群聊访问码错误' };
    }
    attempts.delete(address);
    return { ok: true, token: issue() };
  }

  configure(initialMode);
  return {
    configure, issue, join,
    revoke: (token) => { if (token) sessions.delete(token); },
    get mode() { return mode; },
    get code() { return code; },
    allows: (token) => mode === 'open' || (sessions.get(token) || 0) > now(),
  };
}

function requestChatToken(req, url) {
  const bearer = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
  const cookie = req.headers.cookie?.match(/(?:^|;\s*)innerbridge_chat=([a-f0-9]{64})(?:;|$)/i)?.[1];
  return bearer || url.searchParams.get('chatToken') || cookie || '';
}

module.exports = { createChatAccess, requestChatToken, LIFETIME };
