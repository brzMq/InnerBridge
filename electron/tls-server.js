const net = require('net');
const http = require('http');
const https = require('https');

const UPGRADE_RESPONSE =
  'HTTP/1.1 426 Upgrade Required\r\n' +
  'Content-Type: application/json; charset=utf-8\r\n' +
  'Connection: close\r\n' +
  '\r\n' +
  '{"error":"服务端已启用强制 TLS 加密，请升级客户端"}';

/**
 * 创建支持同端口 TLS / HTTP 双协议识别的服务。
 * - 未提供 tls 证书时直接返回普通 http.createServer，保持测试与旧调用兼容。
 * - 提供 tls 证书时，首字节为 0x16（TLS ClientHello）走 HTTPS；
 *   明文 HTTP 在 requireTls() 为真时直接返回 426，否则回落到 HTTP。
 */
function createTlsAwareServer({ tls = null, requireTls = () => false } = {}, requestListener) {
  const isRequired = () => typeof requireTls === 'function' ? requireTls() : Boolean(requireTls);
  const httpServer = http.createServer((req, res) => {
    // Check every request, including keep-alive sockets opened before a policy change.
    if (isRequired()) {
      res.writeHead(426, { Connection: 'close', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '服务端要求 TLS 加密，拒绝明文请求' }));
      return;
    }
    return requestListener(req, res);
  });
  if (!tls?.key || !tls?.cert) {
    if (isRequired()) throw new Error('强制加密已启用，缺少 TLS 证书，服务无法启动');
    return httpServer;
  }
  const httpsServer = https.createServer({
    key: tls.key,
    cert: tls.cert,
    minVersion: 'TLSv1.2',
  }, requestListener);


  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    let handled = false;
    const timer = setTimeout(() => {
      if (!handled) socket.destroy();
    }, 10000);
    timer.unref?.();

    const cleanup = () => clearTimeout(timer);
    socket.once('close', cleanup);

    socket.once('readable', () => {
      const head = socket.read(1);
      if (!head) return;
      handled = true;
      cleanup();
      socket.unshift(head);
      if (head[0] === 0x16) {
        httpsServer.emit('connection', socket);
      } else if (isRequired()) {
        try {
          socket.end(UPGRADE_RESPONSE);
        } catch {
          socket.destroy();
        }
      } else {
        httpServer.emit('connection', socket);
      }
    });
  });

  server.tlsEnabled = true;
  return server;
}

module.exports = { createTlsAwareServer };
