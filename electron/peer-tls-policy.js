const { verifyTlsBinding } = require('../core/tls-identity');

// Only public discovery and first pairing may bootstrap without an existing pin.
function resolvePeerTls({ peer, saved, port, url, required }) {
  const services = peer?.services || {};
  const route = url.pathname;
  const securePort = ['pairing', 'transfer', 'sync'].some(key => Number(services[key]?.port) === port);
  if (url.protocol === 'http:' && !securePort &&
      (/^\/api\/shares\/(challenge|manifest)$/.test(route) ||
        /^\/api\/chat\/(desktop-challenge|desktop-auth)$/.test(route) ||
        route === '/api/upload' ||
        route.startsWith('/img/') ||
        route.startsWith('/file/'))) {
    return { useTls: false };
  }
  // Public announcement must remain readable after rotation. It contains no credentials.
  if (route === '/api/pair/announcement') return { useTls: true, allowUnpinned: true };
  const tls = services.tls;
  if (saved?.publicKey && tls?.binding) {
    const pin = tls.certFingerprint;
    if (!pin || !verifyTlsBinding(tls.binding, saved.publicKey, {
      deviceId: peer.deviceId, certFingerprint: pin,
    })) return { useTls: true, bindingMismatch: true };
    return { useTls: true, expectedCertFingerprint: pin, verifiedPin: pin };
  }
  if (saved?.publicKey && saved.tlsCertFingerprint) {
    return { useTls: true, expectedCertFingerprint: saved.tlsCertFingerprint };
  }
  const pairing = route === '/api/pair/request' || /^\/api\/pair\/status\/[^/]+$/.test(route);
  if (pairing && !saved?.publicKey) return { useTls: true, allowUnpinned: true };
  if (!peer || required || saved?.publicKey || tls?.enabled || url.protocol === 'https:') {
    return { useTls: true, allowUnpinned: false };
  }
  return { useTls: false };
}

module.exports = { resolvePeerTls };
