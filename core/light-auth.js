/* global module, require, Buffer */
const crypto = require('crypto');
const TTL_MS = 5 * 60 * 1000;
function createChallenge({ deviceId, requesterId, now = Date.now(), ttlMs = TTL_MS } = {}) {
  if (!deviceId || !requesterId) throw new Error('认证挑战参数无效');
  return { protocol: 'innernet-auth', version: 1, challengeId: `auth_${crypto.randomBytes(16).toString('hex')}`, deviceId: String(deviceId), requesterId: String(requesterId), nonce: crypto.randomBytes(32).toString('base64url'), issuedAt: now, expiresAt: now + ttlMs };
}
function signChallenge(challenge, privateKey) {
  if (!challenge?.challengeId || !privateKey) throw new Error('认证签名参数无效');
  return { challenge, signature: crypto.sign(null, Buffer.from(JSON.stringify(challenge)), privateKey).toString('base64') };
}
function verifyChallenge(signed, publicKey, expected = {}, now = Date.now()) {
  const c = signed?.challenge;
  if (!validChallenge(c, expected, now)) return false;
  try { return crypto.verify(null, Buffer.from(JSON.stringify(c)), publicKey, Buffer.from(String(signed.signature || ''), 'base64')); } catch { return false; }
}
module.exports = { TTL_MS, createChallenge, signChallenge, verifyChallenge };

// 同步认证将方法、路由和完整业务载荷一起签名；挑战由服务端保存并一次性消费。
function requestProof(challenge, method, route, payload) {
  return { challenge, method, route, payloadHash: crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex') };
}
function signRequest(challenge, privateKey, method, route, payload) {
  const proof = requestProof(challenge, method, route, payload);
  return { ...proof, signature: crypto.sign(null, Buffer.from(JSON.stringify(proof)), privateKey).toString('base64') };
}
function verifyRequest(signed, publicKey, expected, method, route, payload, now = Date.now()) {
  const c = signed?.challenge;
  if (!validChallenge(c, expected, now)) return false;
  const proof = requestProof(c, method, route, payload);
  if (signed.method !== method || signed.route !== route || signed.payloadHash !== proof.payloadHash) return false;
  try { return crypto.verify(null, Buffer.from(JSON.stringify(proof)), publicKey, Buffer.from(String(signed.signature || ''), 'base64')); } catch { return false; }
}
function validChallenge(c, expected, now) {
  return Boolean(c && c.protocol === 'innernet-auth' && c.version === 1
    && Number.isFinite(c.issuedAt) && Number.isFinite(c.expiresAt)
    && c.issuedAt <= now && c.expiresAt > now && c.expiresAt - c.issuedAt <= TTL_MS
    && c.deviceId === expected.deviceId && c.requesterId === expected.requesterId);
}
function createChallengeLedger() {
  const issued = new Map();
  return {
    issue(challenge) {
      for (const [id, c] of issued) if (c.expiresAt <= Date.now()) issued.delete(id);
      if (issued.size >= 4096) throw new Error('认证挑战过多，请稍后重试');
      issued.set(challenge.challengeId, challenge);
      return challenge;
    },
    consume(challenge) {
      const stored = issued.get(challenge?.challengeId);
      if (!stored || stored.expiresAt <= Date.now() || JSON.stringify(stored) !== JSON.stringify(challenge)) return false;
      issued.delete(challenge.challengeId);
      return true;
    },
  };
}
module.exports.signRequest = signRequest;
module.exports.verifyRequest = verifyRequest;
module.exports.createChallengeLedger = createChallengeLedger;
