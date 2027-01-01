const crypto = require('crypto');
const { fingerprint } = require('../core/device-identity');
const { verifyTlsBinding } = require('../core/tls-identity');
const { peerFetch } = require('./peer-transport');

function verifiedTlsFingerprint(publicKeyPem, deviceId, certFp, binding) {
  if (!publicKeyPem || !certFp || !binding) return '';
  try {
    return verifyTlsBinding(binding, crypto.createPublicKey(publicKeyPem), { deviceId, certFingerprint: certFp })
      ? String(certFp).toLowerCase()
      : '';
  } catch {
    return '';
  }
}

module.exports = function registerDevices(context) {
  const {
    ipcMain, normalizeServicePorts, loadSettings, saveSettings, DEFAULT_PORTS, net, dgram,
    RANGES, syncService, describePort, credentialStore, notifications, revokeTrustLocal,
    loadOrCreateIdentity, path, DATA_DIR, signRevocation, createRevocation, os, fs, PLATFORM,
    buildRuntimeLocalDevice, startDiscovery, resolveAdvertisedCapabilities,
    getLocalIPs, isAdmin, dialog, logEvent,
  } = context;
  ipcMain.handle('services:ports', () => normalizeServicePorts(loadSettings().servicePorts || {}));
  ipcMain.handle('services:setPorts', (_e, ports = {}) => { const normalized = normalizeServicePorts(ports); const settings = loadSettings(); settings.servicePorts = normalized; saveSettings(settings); logEvent?.('info', 'app', `已更新服务端口配置：${JSON.stringify(normalized)}`); return { ok: true, ports: normalized, restartRequired: true }; });
  ipcMain.handle('security:tlsInfo', () => ({
    enabled: Boolean(context.tlsIdentity),
    requireTls: loadSettings().tlsRequireEncryption === true,
    certFingerprint: context.tlsIdentity?.certFingerprint || '',
    validTo: context.tlsIdentity?.validTo || '',
  }));
  ipcMain.handle('security:setTlsPolicy', (_e, { requireTls } = {}) => {
    const enabled = Boolean(requireTls);
    if (enabled && !context.tlsIdentity) throw new Error('TLS 证书不可用，无法启用强制加密，请检查证书后重启');
    const settings = loadSettings();
    settings.tlsRequireEncryption = enabled;
    saveSettings(settings);
    logEvent?.('info', 'tls', enabled ? '已开启强制 TLS 加密传输' : '已关闭强制 TLS 加密传输（允许旧节点回落 HTTP）');
    try { context.discoveryService?.updateLocal(buildRuntimeLocalDevice()); } catch { /* 广播刷新失败不影响策略保存 */ }
    return {
      ok: true,
      enabled: Boolean(context.tlsIdentity),
      requireTls: enabled,
      certFingerprint: context.tlsIdentity?.certFingerprint || '',
      validTo: context.tlsIdentity?.validTo || '',
    };
  });
  ipcMain.handle('services:health', async () => {
    const ports = normalizeServicePorts({ transfer: context.transferServer?.port || DEFAULT_PORTS.transfer });
    const checkTcp = (port) => new Promise((resolve) => { const socket = net.createConnection({ host: '127.0.0.1', port }); socket.once('connect', () => { socket.destroy(); resolve(true); }); socket.once('error', () => resolve(false)); socket.setTimeout(300, () => { socket.destroy(); resolve(false); }); });
    const checkUdp = (port) => new Promise((resolve) => { const socket = dgram.createSocket('udp4'); socket.once('listening', () => { socket.close(() => resolve(false)); }); socket.once('error', (error) => { socket.close(() => resolve(error.code === 'EADDRINUSE')); }); socket.bind(port, '127.0.0.1'); });
    const result = []; for (const [name, port] of Object.entries(ports)) { const check = RANGES[name] === 'udp' ? checkUdp : checkTcp; const occupied = await check(port); const expected = name === 'discovery' ? Boolean(context.discoveryService?.port === port) : name === 'chat' ? Boolean(context.chatInfo?.port === port) : name === 'pairing' ? Boolean(context.pairingServer?.port === port) : name === 'transfer' ? Boolean(context.transferServer?.port === port) : name === 'sync' ? Boolean(syncService?.port() === port) : false; const item = describePort(name, port, occupied, expected); if (occupied && !expected) { for (let candidate = port + 1; candidate < Math.min(port + 100, 65536); candidate += 1) { if (!(await check(candidate))) { item.suggestedPort = candidate; break; } } } result.push(item); } return { ports, services: result, checkedAt: new Date().toISOString() };
  });
  ipcMain.handle('pairing:pending', () => context.pairingServer?.pending?.() || []);
  ipcMain.handle('pairing:confirmIncoming', (_e, { sessionId, code } = {}) => {
    const result = context.pairingServer?.confirm?.(sessionId, code) || { ok: false, reasonCode: 'PAIRING_SERVICE_UNAVAILABLE' };
    if (result.ok) {
      const tlsCertFingerprint = verifiedTlsFingerprint(result.remotePublicKey, result.remoteDeviceId, result.remoteTlsCertFingerprint, result.remoteTlsBinding);
      credentialStore.set(result.remoteDeviceId, JSON.stringify({ authorization: result.authorization, fingerprint: result.remoteFingerprint, publicKey: result.remotePublicKey || '', ...(tlsCertFingerprint ? { tlsCertFingerprint } : {}) }));
      notifications.pairResolved(sessionId);
      logEvent?.('info', 'pairing', `已确认配对请求：${result.remoteDeviceId}`);
    }
    return result;
  });
  ipcMain.handle('pairing:rejectIncoming', (_e, { sessionId } = {}) => {
    const result = context.pairingServer?.reject?.(sessionId) || { ok: false, reasonCode: 'PAIRING_SERVICE_UNAVAILABLE' };
    if (result.ok) {
      notifications.pairResolved(sessionId);
      logEvent?.('info', 'pairing', `已拒绝配对请求：${sessionId}`);
    }
    return result;
  });
  ipcMain.handle('pairing:unpair', async (_e, remote = {}) => {
    const deviceId = String(remote.deviceId || '');
    if (!deviceId) return { ok: false, reasonCode: 'DEVICE_ID_REQUIRED' };
    // 先删本机凭据，再通知对端；对端不在线时也要让本机立即生效
    const local = revokeTrustLocal(deviceId, { deviceName: remote.deviceName || '' });
    const host = String(remote.network?.preferredAddress || '');
    const port = Number(remote.services?.pairing?.port || 7891);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      return { ...local, delivered: false, reason: 'REMOTE_ENDPOINT_UNKNOWN' };
    }
    try {
      const identity = loadOrCreateIdentity(path.join(DATA_DIR, 'device.json'), {});
      const signed = signRevocation(
        createRevocation({ deviceId: identity.deviceId, deviceName: identity.deviceName || os.hostname(), targetDeviceId: deviceId }),
        fs.readFileSync(path.join(DATA_DIR, 'device.json.private.pem'), 'utf8')
      );
      const response = await peerFetch(`http://${host}:${port}/api/pair/revoke`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ signed }) });
      return { ...local, delivered: response.ok };
    } catch {
      // 送达失败不影响本机已解除；对端下次操作被拒时会走被动降级
      return { ...local, delivered: false, reason: 'REMOTE_UNREACHABLE' };
    }
  });
  ipcMain.handle('pairing:request', async (_e, remote = {}) => {
    const identity = loadOrCreateIdentity(path.join(DATA_DIR, 'device.json'), { platform: PLATFORM, deviceName: os.hostname() });
    const host = String(remote.network?.preferredAddress || ''); const port = Number(remote.services?.pairing?.port || 7891);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reasonCode: 'REMOTE_ENDPOINT_INVALID' };
    try {
      const response = await peerFetch(`http://${host}:${port}/api/pair/request`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fromDeviceId: identity.deviceId, fromDeviceName: identity.deviceName, fromFingerprint: identity.identity?.fingerprint || identity.deviceId, fromPublicKey: identity.identity?.publicKey || '', fromTlsCertFingerprint: context.tlsIdentity?.certFingerprint || '', fromTlsBinding: context.tlsIdentity?.binding || null, toDeviceId: String(remote.deviceId || '') }) });
      const body = await response.json();
      if (response.ok) logEvent?.('info', 'pairing', `已向 ${remote.deviceName || host} 发起配对请求`);
      else logEvent?.('warn', 'pairing', `向 ${remote.deviceName || host} 发起配对被拒：${body?.error || response.status}`);
      return response.ok ? { ok: true, ...body, host, port, expectedFingerprint: remote.identity?.fingerprint } : { ok: false, reasonCode: 'REMOTE_REJECTED' };
    } catch (error) {
      logEvent?.('warn', 'pairing', `向 ${remote.deviceName || host} 发起配对失败：${error.message || error}`);
      return { ok: false, reasonCode: 'REMOTE_UNREACHABLE' };
    }
  });
  ipcMain.handle('pairing:status', async (_e, session = {}) => { try { const response = await peerFetch(`http://${session.host}:${session.port}/api/pair/status/${encodeURIComponent(session.sessionId)}`); const body = await response.json(); // 发起方一侧也要存下对端公钥：否则对端主动送达的撤销凭据我们验不了签
    if (response.ok && body.state === 'accepted' && session.remoteDeviceId) {
      const tlsCertFingerprint = verifiedTlsFingerprint(body.identityPublicKey, session.remoteDeviceId, body.tlsCertFingerprint, body.tlsBinding);
      if (!body.identityPublicKey || fingerprint(body.identityPublicKey) !== body.identityFingerprint ||
          (session.expectedFingerprint && body.identityFingerprint !== session.expectedFingerprint) ||
          ((body.tlsCertFingerprint || body.tlsBinding || loadSettings().tlsRequireEncryption) && !tlsCertFingerprint)) {
        return { ok: false, reasonCode: 'PAIRING_IDENTITY_MISMATCH' };
      }
      credentialStore.set(session.remoteDeviceId, JSON.stringify({ authorization: body.authorization || null, fingerprint: body.identityFingerprint || '', publicKey: body.identityPublicKey || '', ...(tlsCertFingerprint ? { tlsCertFingerprint } : {}), pairedAt: new Date().toISOString() }));
    } return response.ok ? { ok: true, ...body } : { ok: false, reasonCode: 'STATUS_UNAVAILABLE' }; } catch { return { ok: false, reasonCode: 'REMOTE_UNREACHABLE' }; } });
  ipcMain.handle('discovery:list', async () => {
    const local = buildRuntimeLocalDevice();
    if (!context.discoveryService) context.discoveryService = startDiscovery(local, { port: normalizeServicePorts(loadSettings().servicePorts || {}).discovery });
    else context.discoveryService.updateLocal(local);
    return context.discoveryService.list().map((device) => {
      if (device.deviceId === local.deviceId) return { ...local, trust: { state: 'local' } };
      let trustState = 'unpaired';
      try { const saved = JSON.parse(credentialStore.get(device.deviceId) || '{}'); if (saved.fingerprint) trustState = saved.fingerprint === device.identity?.fingerprint ? 'trusted' : 'identity_changed'; } catch { /* 损坏凭据按未配对处理 */ }
      return { ...device, trust: { ...device.trust, state: trustState }, capabilities: resolveAdvertisedCapabilities(device, trustState === 'trusted') };
    });
  });
  ipcMain.handle('device:info', () => buildRuntimeLocalDevice());
  // 系统信息
  ipcMain.handle('sys:info', () => ({
    platform: PLATFORM,
    hostname: os.hostname(),
    username: (() => {
      try {
        return os.userInfo().username;
      } catch {
        return '';
      }
    })(),
    ips: getLocalIPs(),
    isAdmin: isAdmin(),
    home: os.homedir(),
  }));

  // 目录选择
  ipcMain.handle('dialog:selectFolder', async () => {
    const r = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: '选择要共享的文件夹',
    });
    return r.canceled ? null : r.filePaths[0];
  });
};
