const net = require('net');
const http = require('http');
const tls = require('tls');
const { Readable } = require('stream');
const { certFingerprint } = require('../core/tls-identity');

function socketOptions(socket) {
  return socket ? { createConnection: () => socket } : { agent: false };
}

function readExact(socket, count, state) {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (state.error) return reject(state.error);
      if (state.buffer.length >= count) {
        const chunk = state.buffer.subarray(0, count);
        state.buffer = state.buffer.subarray(count);
        cleanup();
        resolve(chunk);
      } else if (state.ended) {
        cleanup();
        reject(new Error('SOCKS5 代理连接提前断开'));
      }
    };
    const onData = (data) => {
      state.buffer = Buffer.concat([state.buffer, data]);
      check();
    };
    const onEnd = () => { state.ended = true; check(); };
    const onError = (err) => { state.error = err; cleanup(); reject(err); };
    const cleanup = () => {
      socket.removeListener('data', onData);
      socket.removeListener('end', onEnd);
      socket.removeListener('error', onError);
    };
    socket.on('data', onData);
    socket.on('end', onEnd);
    socket.on('error', onError);
    check();
  });
}

function encodeTargetAddress(host) {
  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    return Buffer.from([0x01, ...host.split('.').map(Number)]);
  }
  const hostBuf = Buffer.from(String(host), 'utf8');
  if (hostBuf.length > 255) throw new Error('目标主机名过长');
  return Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
}

function connectSocks5({ proxyHost = '127.0.0.1', proxyPort, targetHost, targetPort, timeoutMs = 15000, signal }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted?.();
    const socket = net.createConnection({ host: proxyHost, port: proxyPort });
    let finished = false;
    const state = { buffer: Buffer.alloc(0), ended: false, error: null };

    const fail = (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      socket.destroy();
      reject(err);
    };
    const onAbort = () => fail(signal.reason || new Error('连接已取消'));
    const timer = setTimeout(() => fail(new Error('SOCKS5 代理连接超时')), timeoutMs);
    timer.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });

    socket.once('error', fail);
    socket.once('connect', async () => {
      try {
        // SOCKS5 no-auth greeting
        socket.write(Buffer.from([0x05, 0x01, 0x00]));
        const greeting = await readExact(socket, 2, state);
        if (greeting[0] !== 0x05 || greeting[1] !== 0x00) {
          throw new Error('SOCKS5 代理握手失败');
        }
        // SOCKS5 CONNECT command
        const addrBuf = encodeTargetAddress(targetHost);
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(Number(targetPort), 0);
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]));
        const head = await readExact(socket, 4, state);
        if (head[0] !== 0x05 || head[1] !== 0x00) {
          throw new Error(`SOCKS5 连接目标失败（错误码 ${head[1]}）`);
        }
        const atyp = head[3];
        if (atyp === 0x01) await readExact(socket, 4 + 2, state);
        else if (atyp === 0x04) await readExact(socket, 16 + 2, state);
        else if (atyp === 0x03) {
          const len = (await readExact(socket, 1, state))[0];
          await readExact(socket, len + 2, state);
        } else {
          throw new Error('SOCKS5 响应地址类型无效');
        }
        if (state.buffer.length > 0) socket.unshift(state.buffer);
        state.buffer = Buffer.alloc(0);
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        socket.removeListener('error', fail);
        resolve(socket);
      } catch (err) {
        fail(err);
      }
    });
  });
}

/**
 * 建立 TLS 连接并在发送任何应用字节前校验对端证书指纹（Pinning）。
 * 注意：rejectUnauthorized=false 时 Node 会跳过 checkServerIdentity，因此必须在此显式校验 raw DER 的 SHA-256。
 */
function connectPinnedTls({
  host,
  port,
  socket: existingSocket = null,
  expectedCertFingerprint = '',
  allowUnpinned = false,
  timeoutMs = 15000,
  signal,
}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted?.();
    const tlsOptions = existingSocket
      ? { socket: existingSocket, rejectUnauthorized: false, minVersion: 'TLSv1.2' }
      : { host, port, rejectUnauthorized: false, minVersion: 'TLSv1.2' };
    const tlsSocket = tls.connect(tlsOptions);
    if (existingSocket) tlsSocket.once('close', () => existingSocket.destroy());
    let finished = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      tlsSocket.removeListener('error', fail);
      tlsSocket.removeListener('secureConnect', onSecureConnect);
    };
    const fail = (err) => {
      if (finished) return;
      finished = true;
      cleanup();
      tlsSocket.destroy();
      if (existingSocket && !existingSocket.destroyed) existingSocket.destroy();
      reject(err);
    };
    const onAbort = () => fail(signal.reason || new Error('TLS 连接已取消'));
    const timer = setTimeout(() => fail(new Error('TLS 握手超时')), timeoutMs);
    timer.unref?.();

    const onSecureConnect = () => {
      try {
        const peerCert = tlsSocket.getPeerCertificate(true);
        if (!peerCert || !peerCert.raw) {
          throw Object.assign(new Error('对端未提供 TLS 证书'), { code: 'TLS_NO_CERT' });
        }
        const now = Date.now();
        if (!(Date.parse(peerCert.valid_from) <= now && now <= Date.parse(peerCert.valid_to))) {
          throw Object.assign(new Error('对端 TLS 证书已过期或尚未生效'), { code: 'TLS_CERT_TIME' });
        }
        const actual = certFingerprint(peerCert.raw);
        if (expectedCertFingerprint) {
          if (actual.toLowerCase() !== String(expectedCertFingerprint).toLowerCase()) {
            throw Object.assign(new Error('对端 TLS 证书指纹不匹配，已中止连接'), {
              code: 'TLS_PIN_MISMATCH',
              expected: expectedCertFingerprint,
              actual,
            });
          }
        } else if (!allowUnpinned) {
          throw Object.assign(new Error('缺少对端 TLS 证书指纹，拒绝未固定连接'), {
            code: 'TLS_UNPINNED',
            actual,
          });
        }
        finished = true;
        cleanup();
        resolve(tlsSocket);
      } catch (err) {
        fail(err);
      }
    };

    signal?.addEventListener?.('abort', onAbort, { once: true });
    tlsSocket.once('error', fail);
    tlsSocket.once('secureConnect', onSecureConnect);
  });
}

function subnetPrefix(subnet) {
  const clean = String(subnet || '').trim().split('/')[0];
  const parts = clean.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d+$/.test(p))) return '';
  return `${parts[0]}.${parts[1]}.${parts[2]}.`;
}

function normalizeHeaders(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function') {
    headers.forEach((value, key) => { out[key] = value; });
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

function toNodeReadable(body) {
  if (!body) return null;
  if (typeof body.pipe === 'function') return body;
  if (typeof body.getReader === 'function') return Readable.fromWeb(body);
  return null;
}

function createPeerTransport() {
  let socksPort = 0;
  let overlayAddresses = new Set();
  let overlayPrefix = '';
  let tlsResolver = null;

  function setProxy({ socksPort: port = 0, overlayAddresses: addresses = [], overlaySubnet = '' } = {}) {
    socksPort = Number.isInteger(port) && port > 0 ? port : 0;
    overlayAddresses = new Set((Array.isArray(addresses) ? addresses : []).filter(Boolean));
    overlayPrefix = subnetPrefix(overlaySubnet);
  }

  function clearProxy() {
    socksPort = 0;
    overlayAddresses = new Set();
    overlayPrefix = '';
  }

  function setTlsResolver(fn) {
    tlsResolver = typeof fn === 'function' ? fn : null;
  }

  function clearTlsResolver() {
    tlsResolver = null;
  }

  function shouldProxyHost(host) {
    if (!socksPort || !host) return false;
    const target = String(host).trim().replace(/^\[|\]$/g, '');
    if (target === 'localhost' || target === '127.0.0.1' || target === '::1') return false;
    if (overlayAddresses.has(target)) return true;
    if (overlayPrefix && target.startsWith(overlayPrefix)) return true;
    return false;
  }

  function resolveTlsPolicy(url, explicitTls) {
    const targetPort = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    if (explicitTls && typeof explicitTls === 'object') {
      return {
        useTls: explicitTls.useTls !== false,
        expectedCertFingerprint: explicitTls.certFingerprint || explicitTls.expectedCertFingerprint || '',
        allowUnpinned: Boolean(explicitTls.allowUnpinned),
        onVerified: explicitTls.onVerified,
        bindingMismatch: false,
      };
    }
    if (url.protocol === 'https:') {
      return (typeof tlsResolver === 'function' ? tlsResolver(url.hostname, targetPort, url) : null) || {
        useTls: true,
        expectedCertFingerprint: '',
        allowUnpinned: false,
        bindingMismatch: false,
      };
    }
    if (url.protocol === 'http:' && typeof tlsResolver === 'function') {
      return tlsResolver(url.hostname, targetPort, url) || null;
    }
    return null;
  }

  async function openPeerConnection({ host, port, tls: explicitTls, timeoutMs = 15000, signal } = {}) {
    const targetPort = Number(port) || 80;
    const probeUrl = new URL(`http://${host}:${targetPort}/`);
    const policy = resolveTlsPolicy(probeUrl, explicitTls);
    if (policy?.bindingMismatch) {
      throw Object.assign(new Error('对端 TLS 证书身份绑定校验失败，已阻止不安全连接'), { code: 'TLS_BINDING_MISMATCH' });
    }
    const rawSocket = shouldProxyHost(host)
      ? await connectSocks5({
          proxyHost: '127.0.0.1',
          proxyPort: socksPort,
          targetHost: host,
          targetPort,
          timeoutMs,
          signal,
        })
      : null;
    if (policy?.useTls) {
      const socket = await connectPinnedTls({
        host,
        port: targetPort,
        socket: rawSocket,
        expectedCertFingerprint: policy.expectedCertFingerprint || '',
        allowUnpinned: Boolean(policy.allowUnpinned),
        timeoutMs,
        signal,
      });
      try { policy.onVerified?.(); }
      catch (error) { socket.destroy(); throw error; }
      return socket;
    }
    return rawSocket;
  }

  async function transportFetch(url, options = {}, { tlsPolicy = null } = {}) {
    const targetPort = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    const readySocket = await openPeerConnection({
      host: url.hostname,
      port: targetPort,
      tls: tlsPolicy || { useTls: url.protocol === 'https:' },
      signal: options.signal,
    });
    const encrypted = Boolean(readySocket?.encrypted);
    return new Promise((resolve, reject) => {
      const headers = normalizeHeaders(options.headers);
      const req = http.request({
        host: url.hostname,
        port: targetPort,
        path: `${url.pathname}${url.search}`,
        method: options.method || 'GET',
        headers,
        // agent:false creates a default Agent which ignores createConnection.
        ...socketOptions(readySocket),
        signal: options.signal,
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const data = Buffer.concat(chunks);
          const status = res.statusCode || 500;
          const respHeaders = new globalThis.Headers();
          for (const [key, value] of Object.entries(res.headers || {})) {
            if (Array.isArray(value)) {
              for (const item of value) respHeaders.append(key, item);
            } else if (value !== undefined) {
              respHeaders.set(key, String(value));
            }
          }
          resolve({
            ok: status >= 200 && status < 300,
            status,
            statusText: res.statusMessage || '',
            headers: respHeaders,
            encrypted,
            text: async () => data.toString('utf8'),
            json: async () => JSON.parse(data.toString('utf8')),
            arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
          });
        });
      });
      req.once('close', () => readySocket?.destroy());
      req.on('error', reject);

      const body = options.body;
      if (body === undefined || body === null) {
        req.end();
      } else if (typeof body === 'string' || Buffer.isBuffer(body)) {
        req.end(body);
      } else if (body instanceof Uint8Array || ArrayBuffer.isView(body)) {
        req.end(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
      } else if (body instanceof ArrayBuffer) {
        req.end(Buffer.from(body));
      } else {
        const stream = toNodeReadable(body);
        if (stream) stream.pipe(req);
        else req.end(String(body));
      }
    });
  }

  function peerFetch(input, options = {}) {
    let url;
    try {
      url = input instanceof URL ? input : new URL(String(input));
    } catch {
      return globalThis.fetch(input, options);
    }
    const tlsPolicy = resolveTlsPolicy(url, options.tls);
    if (tlsPolicy?.bindingMismatch) {
      return Promise.reject(Object.assign(new Error('对端 TLS 证书身份绑定校验失败，已阻止不安全连接'), { code: 'TLS_BINDING_MISMATCH' }));
    }
    const useProxy = shouldProxyHost(url.hostname);
    if (!tlsPolicy?.useTls && !useProxy) {
      return globalThis.fetch(input, options).then((response) => {
        if (url.protocol === 'http:' && !response.redirected) response.encrypted = false;
        return response;
      });
    }
    return transportFetch(url, options, { tlsPolicy });
  }

  function buildRendererPacScript() {
    if (!socksPort || (!overlayAddresses.size && !overlayPrefix)) return '';
    const hosts = [...overlayAddresses];
    return `function FindProxyForURL(url, host) {
  var h = host.toLowerCase();
  var exact = ${JSON.stringify(hosts)};
  for (var i = 0; i < exact.length; i++) {
    if (h === exact[i]) return "SOCKS5 127.0.0.1:${socksPort}";
  }
  ${overlayPrefix ? `if (h.indexOf(${JSON.stringify(overlayPrefix)}) === 0) return "SOCKS5 127.0.0.1:${socksPort}";` : ''}
  return "DIRECT";
}`;
  }

  return {
    setProxy,
    clearProxy,
    setTlsResolver,
    clearTlsResolver,
    shouldProxyHost,
    openPeerConnection,
    peerFetch,
    buildRendererPacScript,
    getProxyConfig: () => ({ socksPort, overlayAddresses: [...overlayAddresses], overlayPrefix }),
  };
}

const peerTransport = createPeerTransport();

module.exports = {
  socketOptions,
  connectSocks5,
  connectPinnedTls,
  createPeerTransport,
  peerTransport,
  peerFetch: (...args) => peerTransport.peerFetch(...args),
};
