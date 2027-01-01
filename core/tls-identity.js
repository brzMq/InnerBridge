/* global module, require, Buffer */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CERT_FILE = 'tls-cert.pem';
const KEY_FILE = 'tls-key.pem';
const MIN_REMAINING_MS = 30 * 24 * 60 * 60 * 1000;

// ---- Minimal ASN.1 DER encoder (RFC 5280 / X.509 v3) ----

function derLen(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf]);
}

function derSeq(items) {
  return derTlv(0x30, items);
}

function derSet(items) {
  return derTlv(0x31, items);
}

function derInteger(bytes) {
  let buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0 && (buf[start + 1] & 0x80) === 0) {
    start += 1;
  }
  buf = buf.subarray(start);
  if (buf.length === 0) buf = Buffer.from([0]);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0]), buf]);
  return derTlv(0x02, buf);
}

function derOid(oid) {
  const parts = String(oid).split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    if (val === 0) {
      out.push(0);
      continue;
    }
    const enc = [];
    while (val > 0) {
      enc.unshift(val & 0x7f);
      val = Math.floor(val / 128);
    }
    for (let j = 0; j < enc.length - 1; j += 1) enc[j] |= 0x80;
    out.push(...enc);
  }
  return derTlv(0x06, Buffer.from(out));
}

function derUtf8(str) {
  return derTlv(0x0c, Buffer.from(String(str), 'utf8'));
}

function derBool(val) {
  return derTlv(0x01, Buffer.from([val ? 0xff : 0x00]));
}

function derOctet(buf) {
  return derTlv(0x04, buf);
}

function derBitString(buf, unusedBits = 0) {
  return derTlv(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
}

function derTime(date) {
  const y = date.getUTCFullYear();
  const pad = (n) => String(n).padStart(2, '0');
  const tail = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  if (y >= 1950 && y <= 2049) {
    return derTlv(0x17, Buffer.from(`${pad(y % 100)}${tail}`, 'ascii'));
  }
  return derTlv(0x18, Buffer.from(`${String(y).padStart(4, '0')}${tail}`, 'ascii'));
}

function derToPem(der, label) {
  const b64 = der.toString('base64');
  const lines = [];
  for (let i = 0; i < b64.length; i += 64) lines.push(b64.slice(i, i + 64));
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

// ---- Public API ----

function certFingerprint(certPemOrDer) {
  const raw = new crypto.X509Certificate(certPemOrDer).raw;
  return `sha256:${crypto.createHash('sha256').update(raw).digest('hex')}`;
}

function generateSelfSignedCert({ deviceId = 'node', validDays = 3650 } = {}) {
  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const cn = `InnerBridge-${String(deviceId || 'node').slice(0, 16)}`;

  const serialBytes = crypto.randomBytes(16);
  serialBytes[0] &= 0x7f;
  if (serialBytes.every((b) => b === 0)) serialBytes[serialBytes.length - 1] = 1;

  // ecdsa-with-SHA256 (1.2.840.10045.4.3.2) MUST omit NULL parameter per RFC 5758
  const sigAlg = derSeq([derOid('1.2.840.10045.4.3.2')]);
  const name = derSeq([derSet([derSeq([derOid('2.5.4.3'), derUtf8(cn)])])]);

  const now = Date.now();
  const notBefore = new Date(now - 5 * 60 * 1000);
  const notAfter = new Date(now + validDays * 24 * 60 * 60 * 1000);
  const validity = derSeq([derTime(notBefore), derTime(notAfter)]);

  const spki = pair.publicKey.export({ type: 'spki', format: 'der' });

  const extBasicConstraints = derSeq([
    derOid('2.5.29.19'),
    derBool(true),
    derOctet(derSeq([])),
  ]);
  const extKeyUsage = derSeq([
    derOid('2.5.29.15'),
    derBool(true),
    derOctet(derBitString(Buffer.from([0x80]), 7)),
  ]);
  const extExtKeyUsage = derSeq([
    derOid('2.5.29.37'),
    derOctet(derSeq([
      derOid('1.3.6.1.5.5.7.3.1'), // serverAuth
      derOid('1.3.6.1.5.5.7.3.2'), // clientAuth
    ])),
  ]);
  const extensions = derTlv(0xa3, derSeq([extBasicConstraints, extKeyUsage, extExtKeyUsage]));

  const tbs = derSeq([
    derTlv(0xa0, derInteger(Buffer.from([2]))), // X.509 v3
    derInteger(serialBytes),
    sigAlg,
    name,
    validity,
    name,
    spki,
    extensions,
  ]);

  const signature = crypto.sign('sha256', tbs, pair.privateKey);
  const certDer = derSeq([tbs, sigAlg, derBitString(signature, 0)]);
  const certPem = derToPem(certDer, 'CERTIFICATE');
  const keyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });

  const x509 = new crypto.X509Certificate(certPem);
  if (!x509.verify(pair.publicKey)) {
    throw new Error('自签 TLS 证书自检失败');
  }
  return {
    key: keyPem,
    cert: certPem,
    certFingerprint: certFingerprint(certPem),
    validTo: x509.validTo,
  };
}

function bindingPayload({ deviceId, certFingerprint: fp }) {
  return {
    protocol: 'innerbridge-tls',
    version: 1,
    deviceId: String(deviceId || ''),
    certFingerprint: String(fp || '').toLowerCase(),
  };
}

function signTlsBinding({ deviceId, certFingerprint: fp }, ed25519PrivateKey) {
  if (!deviceId || !fp || !ed25519PrivateKey) {
    throw new Error('TLS 身份绑定签名参数无效');
  }
  const payload = bindingPayload({ deviceId, certFingerprint: fp });
  const key = typeof ed25519PrivateKey === 'string'
    ? crypto.createPrivateKey(ed25519PrivateKey)
    : ed25519PrivateKey;
  const signature = crypto.sign(null, Buffer.from(JSON.stringify(payload)), key).toString('base64');
  return { ...payload, signature };
}

function verifyTlsBinding(binding, ed25519PublicKey, expected = {}) {
  try {
    if (!binding || typeof binding !== 'object') return false;
    if (binding.protocol !== 'innerbridge-tls' || binding.version !== 1) return false;
    const fp = String(binding.certFingerprint || '').toLowerCase();
    if (!/^sha256:[a-f0-9]{64}$/.test(fp)) return false;
    if (!binding.deviceId) return false;
    if (expected.deviceId && binding.deviceId !== String(expected.deviceId)) return false;
    if (expected.certFingerprint && fp !== String(expected.certFingerprint).toLowerCase()) return false;
    if (!binding.signature || !ed25519PublicKey) return false;
    const key = typeof ed25519PublicKey === 'string'
      ? crypto.createPublicKey(ed25519PublicKey)
      : ed25519PublicKey;
    const payload = bindingPayload({ deviceId: binding.deviceId, certFingerprint: fp });
    return crypto.verify(
      null,
      Buffer.from(JSON.stringify(payload)),
      key,
      Buffer.from(String(binding.signature), 'base64')
    );
  } catch {
    return false;
  }
}

function writeAtomic(file, content, mode = 0o644) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, file);
}

function loadOrCreateTlsIdentity(dataDir, { deviceId, ed25519PrivateKeyPath = '', ed25519PrivateKey = null } = {}) {
  if (!dataDir) throw new Error('dataDir is required');
  fs.mkdirSync(dataDir, { recursive: true });
  const keyPath = path.join(dataDir, KEY_FILE);
  const certPath = path.join(dataDir, CERT_FILE);

  let loaded = null;
  try {
    if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
      const key = fs.readFileSync(keyPath, 'utf8');
      const cert = fs.readFileSync(certPath, 'utf8');
      const x509 = new crypto.X509Certificate(cert);
      const priv = crypto.createPrivateKey(key);
      const expiresAt = Date.parse(x509.validTo);
      if (x509.checkPrivateKey(priv) && Number.isFinite(expiresAt) && expiresAt > Date.now() + MIN_REMAINING_MS) {
        loaded = {
          key,
          cert,
          certFingerprint: certFingerprint(cert),
          validTo: x509.validTo,
        };
      }
    }
  } catch {
    loaded = null;
  }

  if (!loaded) {
    loaded = generateSelfSignedCert({ deviceId });
    writeAtomic(keyPath, loaded.key, 0o600);
    writeAtomic(certPath, loaded.cert, 0o644);
  }

  let binding = null;
  const edKey = ed25519PrivateKey || (ed25519PrivateKeyPath && fs.existsSync(ed25519PrivateKeyPath)
    ? fs.readFileSync(ed25519PrivateKeyPath, 'utf8')
    : null);
  if (edKey && deviceId) {
    binding = signTlsBinding({ deviceId, certFingerprint: loaded.certFingerprint }, edKey);
  }

  return {
    key: loaded.key,
    cert: loaded.cert,
    certFingerprint: loaded.certFingerprint,
    validTo: loaded.validTo,
    binding,
  };
}

module.exports = {
  CERT_FILE,
  KEY_FILE,
  certFingerprint,
  generateSelfSignedCert,
  signTlsBinding,
  verifyTlsBinding,
  loadOrCreateTlsIdentity,
};
