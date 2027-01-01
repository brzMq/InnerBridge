const PREFIX_SOURCE_MAP = [
  ['chat:', 'chat'],
  ['mobile:', 'mobile'],
  ['transfer:', 'transfer'],
  ['sync:', 'sync'],
  ['remoteFs:', 'remote-fs'],
  ['share:', 'share'],
  ['mount:', 'mount'],
  ['host:', 'mount'],
  ['easytier:', 'easytier'],
  ['mcp:', 'mcp'],
  ['pairing:', 'pairing'],
  ['device:', 'pairing'],
  ['discovery:', 'discovery'],
  ['security:', 'tls'],
  ['diagnostics:', 'diagnostics'],
  ['wol:', 'wol'],
  ['cache:', 'cache'],
  ['notifications:', 'notifications'],
];

function sourceForChannel(channel) {
  const name = String(channel || '');
  for (const [prefix, source] of PREFIX_SOURCE_MAP) {
    if (name.startsWith(prefix)) return source;
  }
  return 'app';
}

function alreadyLoggedRecently(recentLogs, message, windowMs = 1000) {
  if (typeof recentLogs !== 'function') return false;
  const list = recentLogs();
  if (!Array.isArray(list) || list.length === 0) return false;
  const target = String(message || '').trim();
  if (!target) return false;
  const cutoff = Date.now() - windowMs;
  const tail = list.slice(-5);
  return tail.some((entry) => {
    if (!entry || entry.level !== 'error') return false;
    const ts = Date.parse(entry.ts);
    if (!Number.isFinite(ts) || ts < cutoff) return false;
    const msg = String(entry.message || '');
    return msg === target || msg.includes(target);
  });
}

function wrapIpcHandle(ipcMain, { logEvent = () => {}, recentLogs = () => [] } = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function' || ipcMain.__ibErrorLogged) return ipcMain;
  const origHandle = ipcMain.handle.bind(ipcMain);
  ipcMain.__ibErrorLogged = true;

  ipcMain.handle = (channel, listener) => {
    if (String(channel || '').startsWith('log:') || typeof listener !== 'function') {
      return origHandle(channel, listener);
    }
    const source = sourceForChannel(channel);
    return origHandle(channel, async (event, ...args) => {
      try {
        const result = await listener(event, ...args);
        if (
          result &&
          typeof result === 'object' &&
          result.ok === false &&
          !result.canceled &&
          !result.needsPngFallback &&
          result.error
        ) {
          const text = String(result.error);
          if (!alreadyLoggedRecently(recentLogs, text)) {
            logEvent('error', source, `[${channel}] ${text}`);
          }
        }
        return result;
      } catch (err) {
        const text = String(err?.message || err);
        if (!alreadyLoggedRecently(recentLogs, text)) {
          logEvent('error', source, `[${channel}] ${text}`);
        }
        throw err;
      }
    });
  };
  return ipcMain;
}

module.exports = { sourceForChannel, wrapIpcHandle, alreadyLoggedRecently };
