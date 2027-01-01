const http = require('http');
const crypto = require('crypto');
const { readJson } = require('./http-json');
const {
  MCP_DEFAULT_PORT,
  createMcpDispatcher,
  buildClientSnippets,
} = require('../core/mcp-protocol');
const { createMcpTools } = require('./mcp-tools');

const MAX_BODY_BYTES = 1024 * 1024;
const TOKEN_KEY = 'bearer';

function sendJson(res, status, body, extraHeaders = {}) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function isLoopbackHostname(hostname) {
  const clean = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
}

function isLoopbackHostHeader(hostHeader) {
  const raw = String(hostHeader || '').trim();
  if (!raw) return false;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0) return false;
    return isLoopbackHostname(raw.slice(0, end + 1));
  }
  const colon = raw.lastIndexOf(':');
  const host = colon >= 0 ? raw.slice(0, colon) : raw;
  return isLoopbackHostname(host);
}

function isLoopbackOriginHeader(originHeader) {
  const raw = String(originHeader || '').trim();
  if (!raw) return true;
  if (raw === 'null') return false;
  try {
    const parsed = new URL(raw);
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

function timingSafeEqualString(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizePort(raw, { allowZero = false, fallback = MCP_DEFAULT_PORT } = {}) {
  const num = Number(raw);
  if (allowZero && num === 0) return 0;
  if (Number.isInteger(num) && num >= 1024 && num <= 65535) return num;
  return fallback;
}

function createMcpService({
  dataDir = '',
  appVersion = '0.2.0',
  secretStore,
  loadConfig = () => ({}),
  saveConfig = () => {},
  stdioScriptPath = '',
  toolsDeps = {},
  logEvent = () => {},
} = {}) {
  const rawInitial = loadConfig() || {};
  let config = {
    enabled: rawInitial.enabled === true,
    port: normalizePort(rawInitial.port, { allowZero: true, fallback: MCP_DEFAULT_PORT }),
    allowWrite: rawInitial.allowWrite === true,
  };

  let server = null;
  let boundPort = null;
  let lastError = '';

  const tools = createMcpTools({
    dataDir,
    ...toolsDeps,
  });

  const dispatcher = createMcpDispatcher({
    serverInfo: { name: 'InnerBridge', version: appVersion },
    tools,
    allowWrite: () => config.allowWrite,
    onCall: ({ tool, write, ok, blocked, error, durationMs }) => {
      if (blocked) {
        logEvent('warn', 'mcp', `已拒绝写操作工具调用：${tool}（写权限未开启）`);
      } else if (ok) {
        logEvent('info', 'mcp', `工具调用成功：${tool}${write ? ' [写]' : ''}（${durationMs} ms）`);
      } else {
        logEvent('warn', 'mcp', `工具调用失败：${tool}（${error || 'unknown error'}）`);
      }
    },
  });

  function ensureToken() {
    if (!secretStore) throw new Error('MCP 令牌存储未初始化');
    let existing = '';
    try {
      existing = secretStore.get(TOKEN_KEY) || '';
    } catch {
      existing = '';
    }
    if (existing && /^mcp_[a-f0-9]{32}$/.test(existing)) return existing;
    const created = `mcp_${crypto.randomBytes(16).toString('hex')}`;
    secretStore.set(TOKEN_KEY, created);
    return created;
  }

  function getToken() {
    return ensureToken();
  }

  function rotateToken() {
    if (!secretStore) throw new Error('MCP 令牌存储未初始化');
    const created = `mcp_${crypto.randomBytes(16).toString('hex')}`;
    secretStore.set(TOKEN_KEY, created);
    logEvent('info', 'mcp', '已重新生成 MCP 访问令牌（旧令牌立即失效）');
    return { ok: true, token: created };
  }

  function handleRequest(req, res) {
    if (!isLoopbackHostHeader(req.headers.host)) {
      return sendJson(res, 403, { error: 'Forbidden: non-loopback Host header' });
    }
    if (!isLoopbackOriginHeader(req.headers.origin)) {
      return sendJson(res, 403, { error: 'Forbidden: non-loopback Origin header' });
    }

    const authHeader = String(req.headers.authorization || '');
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const provided = match ? match[1].trim() : '';
    let expected = '';
    try {
      expected = ensureToken();
    } catch {
      return sendJson(res, 500, { error: 'MCP token store unavailable' });
    }
    if (!timingSafeEqualString(provided, expected)) {
      return sendJson(res, 401, { error: 'Unauthorized: invalid bearer token' });
    }

    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { error: 'Invalid URL' });
    }

    if (url.pathname !== '/mcp') {
      return sendJson(res, 404, { error: 'Not found' });
    }

    if (req.method === 'GET') {
      return sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST, DELETE' });
    }

    if (req.method === 'DELETE') {
      return sendJson(res, 200, { ok: true });
    }

    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST, DELETE' });
    }

    readJson(req, MAX_BODY_BYTES)
      .then(async (body) => {
        const result = await dispatcher.handleMessage(body);
        if (result === null) {
          if (!res.destroyed && !res.headersSent) {
            res.writeHead(202);
            res.end();
          }
          return;
        }
        sendJson(res, 200, result);
      })
      .catch((err) => {
        const message = String(err?.message || err);
        if (message.includes('过大')) {
          return sendJson(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload too large' } });
        }
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${message}` } });
      });
  }

  async function start() {
    if (server) return status();
    ensureToken();
    lastError = '';
    const srv = http.createServer(handleRequest);
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        srv.once('error', onError);
        srv.listen(config.port, '127.0.0.1', () => {
          srv.removeListener('error', onError);
          resolve();
        });
      });
    } catch (err) {
      lastError = String(err?.message || err);
      logEvent('error', 'mcp', `MCP 服务启动失败（127.0.0.1:${config.port}）：${lastError}`);
      throw err;
    }
    server = srv;
    boundPort = srv.address()?.port ?? config.port;
    srv.on('error', (err) => {
      lastError = String(err?.message || err);
      logEvent('error', 'mcp', `MCP 服务异常：${lastError}`);
    });
    logEvent('info', 'mcp', `MCP 服务已启动：http://127.0.0.1:${boundPort}/mcp（写操作：${config.allowWrite ? '已开启' : '已关闭'}）`);
    return status();
  }

  async function stop() {
    if (!server) return status();
    const srv = server;
    const prevPort = boundPort;
    server = null;
    boundPort = null;
    await new Promise((resolve) => {
      try {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      } catch {
        resolve();
      }
    });
    logEvent('info', 'mcp', `MCP 服务已停止（原端口 ${prevPort}）`);
    return status();
  }

  function status() {
    const activePort = boundPort ?? config.port;
    return {
      enabled: config.enabled,
      running: Boolean(server),
      port: activePort,
      configuredPort: config.port,
      url: `http://127.0.0.1:${activePort}/mcp`,
      allowWrite: config.allowWrite,
      error: lastError,
      stdioScriptPath,
      tools: dispatcher.listAllTools(),
    };
  }

  async function configure(patch = {}) {
    const nextEnabled = patch.enabled === undefined ? config.enabled : Boolean(patch.enabled);
    const nextAllowWrite = patch.allowWrite === undefined ? config.allowWrite : Boolean(patch.allowWrite);
    let nextPort = config.port;
    if (patch.port !== undefined) {
      const parsed = Number(patch.port);
      if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
        throw new Error('MCP 端口必须是 1024–65535 之间的整数');
      }
      nextPort = parsed;
    }

    const portChanged = nextPort !== config.port;
    config = {
      enabled: nextEnabled,
      port: nextPort,
      allowWrite: nextAllowWrite,
    };
    saveConfig(config);

    if (!config.enabled) {
      lastError = '';
      await stop();
    } else if (server && portChanged) {
      await stop();
      await start();
    } else if (!server) {
      await start();
    }
    return status();
  }

  function getSnippets() {
    const token = ensureToken();
    const activePort = boundPort ?? config.port;
    return buildClientSnippets({
      port: activePort,
      token,
      stdioScriptPath,
    });
  }

  function dispose() {
    if (!server) return;
    const srv = server;
    server = null;
    boundPort = null;
    try {
      srv.close();
      srv.closeAllConnections?.();
    } catch { /* ignore */ }
  }

  return {
    status,
    configure,
    getToken,
    rotateToken,
    getSnippets,
    start,
    stop,
    dispose,
  };
}

module.exports = {
  createMcpService,
  isLoopbackHostHeader,
  isLoopbackOriginHeader,
};
