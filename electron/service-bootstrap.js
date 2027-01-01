const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { startChatServer } = require('./chat-server');
const { createMobilePortal } = require('./mobile-portal');
const { createMobileTrust } = require('./mobile-trust');
const { collectChatAttachmentFiles } = require('./chat-folder');
const { createAttachmentSelections } = require('./chat-attachments');
const { loadOrCreateIdentity } = require('../core/device-identity');
const { createChallenge, verifyChallenge } = require('../core/light-auth');
const { startSyncServer } = require('./sync-server');
const { createAccessLog } = require('../core/access-log');
const { createSyncService } = require('./sync-service');
const { buildLocalDevice } = require('../core/capability-resolver');
const { startDiscovery, minimalAnnouncement } = require('./discovery-service');
const { createCredentialStore } = require('../core/credential-store');
const { startTransferServer } = require('./transfer-server');
const { fileJob } = require('./file-jobs');
const { verifyTransferChallenge } = require('../core/transfer');
const { normalizeServicePorts } = require('../core/service-health');
const { startPairingServer } = require('./security/pairing-service');
const { createEasyTierService } = require('./easytier-service');
const { createDiagnosticsService } = require('./diagnostics-service');
const { createRemoteFsService } = require('./remote-fs-service');
const { createDeviceMetricsService } = require('./device-metrics');
const { createMcpService } = require('./mcp-server');
const { resolvePeerTls } = require('./peer-tls-policy');
const { loadOrCreateTlsIdentity } = require('../core/tls-identity');
const { peerTransport } = require('./peer-transport');

/** 获取本机局域网 IPv4（过滤虚拟网卡） */
function getLocalIPs() {
  const nets = os.networkInterfaces();
  const skipNames = /vmware|virtualbox|vethernet|veth|wsl|hyper-v|loopback|蓝牙|bluetooth/i;
  const out = [];
  for (const name of Object.keys(nets)) {
    if (skipNames.test(name)) continue;
    for (const ni of nets[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) {
        out.push({ iface: name, ip: ni.address, netmask: ni.netmask });
      }
    }
  }
  return out;
}

/** 过滤系统/虚拟接口并优先选择 IPv4，供 WOL 展示与能力判断共用。 */
function listPhysicalNics() {
  const nics = [];
  const skip = /^(lo|awdl|llw|utun|gif|stf|bridge|anpi|veth|vmnet)|virtual|bluetooth/i;
  for (const [name, infos] of Object.entries(os.networkInterfaces())) {
    if (skip.test(name)) continue;
    const usable = (infos || []).filter((info) => info.mac && info.mac !== '00:00:00:00:00:00' && !info.internal);
    const info = usable.find((item) => item.family === 'IPv4') || usable[0];
    if (info) nics.push({ name, mac: info.mac, address: info.address, family: info.family });
  }
  return nics;
}

function availableDirectory(parent, name) {
  const safeName = path.basename(String(name || '接收的文件夹')).replace(/[\\/:*?"<>|]/g, '_').trim() || '接收的文件夹';
  let candidate = path.join(parent, safeName);
  for (let index = 1; fs.existsSync(candidate); index += 1) candidate = path.join(parent, `${safeName} (${index})`);
  return candidate;
}

function createServiceBootstrap({ app, safeStorage, session, electronNet, PLATFORM, IS_WIN, IS_MAC, storage, winShares, getMainWindow, getNotifications }) {
  const {
    DATA_DIR, CHAT_MESSAGES_FILE, CHAT_IMAGES_DIR, CHAT_FILES_DIR,
    loadSettings, saveSettings, shareManifestForSync, transferSettings, transferJournal,
    logEvent, loadCacheLimits, cacheLimit,
  } = storage;
  const { isAdmin } = winShares;

  let chatInfo = null;
  let chatStartup = null;
  let mobilePortal = null;
  let mobileTrust = null;
  let pairingServer = null;
  let transferServer = null;
  let trustedCredentialStore = null;
  let hostCredentialStore = null;
  let accessLog = null;
  let discoveryService = null;
  let syncService = null;
  let easytierService = null;
  let diagnosticsService = null;
  let remoteFsService = null;
  let deviceMetricsService = null;
  let mcpService = null;
  let offerTransferFn = null;
  let tlsIdentity = null;
  let autoMountTimer = null;
  const isTlsRequired = () => loadSettings().tlsRequireEncryption === true;
  let cachedAdminState;
  const chatAttachmentSelections = createAttachmentSelections(collectChatAttachmentFiles);

  async function assertSafeTarEntries(archive) {
    const listing = await fileJob('command', {
      command: IS_WIN ? 'tar' : '/usr/bin/tar',
      args: ['-tf', archive],
      timeout: 600000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const entries = listing.split(/\r?\n/).filter(Boolean);
    for (const entry of entries) {
      const normalized = entry.replace(/\\/g, '/');
      if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').includes('..')) {
        throw new Error(`文件夹中包含不安全路径：${entry}`);
      }
    }
  }

  /** 读取已配对设备持久化的 Ed25519 公钥；未配对、未存公钥或读取异常时返回 null。 */
  function trustedDevicePublicKey(deviceId) {
    const id = String(deviceId || '');
    if (!id || !trustedCredentialStore) return null;
    try {
      return JSON.parse(trustedCredentialStore.get(id) || '{}').publicKey || null;
    } catch {
      return null;
    }
  }

  /**
   * 本机解除对某设备的信任，并立即把变更推给界面。
   * reason=remote 表示是对端主动送达的撤销，界面据此区分「从未配对」和「被对方解除」。
   */
  function revokeTrustLocal(deviceId, { reason = 'local', deviceName = '' } = {}) {
    const id = String(deviceId || '');
    if (!id) return { ok: false, reasonCode: 'DEVICE_ID_REQUIRED' };
    trustedCredentialStore?.remove(id);
    try {
      const settings = loadSettings();
      if (settings.transferAutoReceive && Object.hasOwn(settings.transferAutoReceive, id)) {
        delete settings.transferAutoReceive[id];
        saveSettings(settings);
      }
    } catch { /* ignore */ }
    const who = deviceName || id;
    logEvent('warn', 'pairing', reason === 'remote' ? `${who} 已解除与本机信任` : `已解除与 ${who} 的信任`);
    if (reason === 'remote') getNotifications()?.revoked(id, who);
    getMainWindow()?.webContents.send('pairing:revoked', { deviceId: id, deviceName: who, reason });
    return { ok: true, deviceId: id };
  }

  /** 按 IP 反查设备 ID，用于「只知道主机地址」的场景（如轻量 API 拉取被拒）被动降级 */
  function deviceIdByHost(host) {
    const target = String(host || '').trim();
    if (!target || !discoveryService) return '';
    try {
      return discoveryService.list().find((d) => d.network?.preferredAddress === target)?.deviceId || '';
    } catch {
      return '';
    }
  }

  /** 对端已不信任本机时被动降级，避免界面长期停留在「已信任」的假象上 */
  function demoteUntrusted(deviceId, context = '') {
    const id = String(deviceId || '');
    if (!id || !trustedCredentialStore) return false;
    let saved = null;
    try { saved = JSON.parse(trustedCredentialStore.get(id) || '{}'); } catch { saved = null; }
    if (!saved?.fingerprint) return false;
    revokeTrustLocal(id, { reason: 'remote', deviceName: '' });
    logEvent('warn', 'pairing', `对端已不信任本机${context ? `（${context}）` : ''}，已自动解除信任，需重新配对`);
    return true;
  }

  /** 读取主机的统一密码（不暴露给前端），仅用于挂载解析 */
  function hostPasswordFor(host) {
    const id = String(host || '').trim();
    if (!id || !hostCredentialStore) return '';
    try { return JSON.parse(hostCredentialStore.get(id) || '{}').password || ''; } catch { return ''; }
  }

  /** 用主机密码补全挂载项里缺失的 password（不修改原始记录） */
  function resolveMountPassword(mount) {
    if (!mount) return mount;
    if (mount.password) return mount;
    const fromHost = hostPasswordFor(mount.host);
    return fromHost ? { ...mount, password: fromHost } : mount;
  }

  let localIdentity;
  function buildRuntimeLocalDevice() {
    const configured = normalizeServicePorts(loadSettings().servicePorts || {});
    if (IS_WIN && cachedAdminState === undefined) cachedAdminState = isAdmin();
    const physicalNics = listPhysicalNics();
    const runtime = {
      platform: PLATFORM,
      platformVersion: os.release(),
      deviceType: IS_WIN ? 'desktop' : 'laptop',
      deviceName: os.hostname(),
      app: { name: 'InnerBridge', version: app.getVersion(), protocolVersion: 1 },
      network: { addresses: getLocalIPs().map((n) => ({ address: n.ip, netmask: n.netmask, interfaceName: n.iface, family: 'IPv4' })) },
      config: { wolTarget: physicalNics.length > 0 },
      // services 是发现协议需要的端点；capabilityServices 是“功能此刻是否能工作”的运行态。
      services: {
        chat: IS_WIN && chatInfo ? { port: chatInfo.port } : false,
        pairing: { port: pairingServer?.port || configured.pairing, tls: Boolean(tlsIdentity) },
        transfer: transferServer ? { port: transferServer.port, tls: Boolean(tlsIdentity) } : false,
        sync: syncService?.port?.() ? { port: syncService.port(), tls: Boolean(tlsIdentity) } : false,
        tls: tlsIdentity
          ? { enabled: true, required: isTlsRequired(), certFingerprint: tlsIdentity.certFingerprint, binding: tlsIdentity.binding }
          : false,
      },
      capabilityServices: {
        chat: true,
        fileSend: Boolean(transferServer),
        fileReceive: Boolean(transferServer),
        smbShare: Boolean(IS_WIN && cachedAdminState),
        smbMount: IS_MAC,
        shareSync: Boolean(syncService),
        wolSender: true,
        wolTarget: physicalNics.length > 0,
      },
      trusted: true,
    };
    return buildLocalDevice({ ...localIdentity, ...runtime });
  }

  function initCoreServices() {
    const easytierSecretStore = createCredentialStore(path.join(DATA_DIR, 'easytier-secret.json'), { safeStorage });
    easytierService = createEasyTierService({
      platform: PLATFORM,
      arch: process.arch,
      dataDir: DATA_DIR,
      isAdmin,
      fetcher: electronNet?.fetch ? (url, opts) => electronNet.fetch(url, opts) : globalThis.fetch,
      getPairingPort: () => pairingServer?.port || normalizeServicePorts(loadSettings().servicePorts || {}).pairing,
      secretStore: {
        get: key => easytierSecretStore.get(key),
        set(key, value) {
          if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密存储不可用，请解锁系统凭据库后重试');
          easytierSecretStore.set(key, value);
        },
      },
      loadConfig: () => loadSettings().easytier || {},
      saveConfig: (next) => {
        const settings = loadSettings();
        settings.easytier = next;
        saveSettings(settings);
      },
      logEvent,
      onProxyChange: ({ enabled, socksPort, overlayAddresses, overlaySubnet }) => {
        if (enabled && socksPort) {
          peerTransport.setProxy({ socksPort, overlayAddresses, overlaySubnet });
          const pac = peerTransport.buildRendererPacScript();
          if (pac && session?.defaultSession?.setProxy) {
            const pacUrl = `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(pac, 'utf8').toString('base64')}`;
            session.defaultSession.setProxy({ pacScript: pacUrl }).catch(() => {});
          }
        } else {
          peerTransport.clearProxy();
          session?.defaultSession?.setProxy?.({ mode: 'system' }).catch(() => {});
        }
      },
      onPeers: ({ addresses, mode, selfAddress }) => {
        const ports = normalizeServicePorts(loadSettings().servicePorts || {});
        if (addresses.length && !discoveryService) {
          discoveryService = startDiscovery(buildRuntimeLocalDevice(), { port: ports.discovery });
        }
        if (discoveryService) {
          discoveryService.updateLocal(buildRuntimeLocalDevice());
          discoveryService.setOverlayTargets(addresses, {
            source: 'easytier',
            noTun: mode === 'no-tun',
            pairingPort: pairingServer?.port || ports.pairing,
            selfAddress: selfAddress || '',
          });
        }
      },
      onChange: (status) => {
        const win = getMainWindow();
        if (win && !win.isDestroyed()) win.webContents.send('easytier:change', status);
      },
    });
    trustedCredentialStore = createCredentialStore(path.join(DATA_DIR, 'trusted-devices.json'), { safeStorage });
    // 主机统一密码库：与配对凭据同一加密机制，独立文件便于备份/迁移
    hostCredentialStore = createCredentialStore(path.join(DATA_DIR, 'host-credentials.json'), { safeStorage });
    // 访问过本机的设备记录（群聊/共享清单/同步入口）
    accessLog = createAccessLog(path.join(DATA_DIR, 'access-log.json'));
    mobileTrust = createMobileTrust({
      file: path.join(DATA_DIR, 'trusted-mobile-devices.json'),
      logEvent,
      onPendingRequest: (request) => {
        getNotifications()?.mobilePairRequest?.(request);
        const win = getMainWindow();
        if (win && !win.isDestroyed()) win.webContents.send('mobile:pending', { type: 'request', request });
      },
      onPendingResolved: (requestId, status) => {
        getNotifications()?.mobilePairResolved?.(requestId, status);
        const win = getMainWindow();
        if (win && !win.isDestroyed()) win.webContents.send('mobile:pending', { type: 'resolved', requestId, status });
      },
      onDevicesChange: () => {
        const win = getMainWindow();
        if (win && !win.isDestroyed()) win.webContents.send('mobile:pending', { type: 'devices' });
      },
    });
    // 文件夹同步：主从角色的编排层，内部按角色决定是否起监听或 HTTP 服务
    localIdentity = loadOrCreateIdentity(path.join(DATA_DIR, 'device.json'), { platform: PLATFORM, deviceName: os.hostname() });
    const syncIdentity = localIdentity;
    try {
      tlsIdentity = loadOrCreateTlsIdentity(DATA_DIR, {
        deviceId: syncIdentity.deviceId,
        ed25519PrivateKeyPath: path.join(DATA_DIR, 'device.json.private.pem'),
      });
      logEvent('info', 'tls', `已加载设备 TLS 证书（${tlsIdentity.certFingerprint.slice(0, 19)}…）`);
    } catch (error) {
      tlsIdentity = null;
      logEvent('error', 'tls', `TLS 证书初始化失败，${isTlsRequired() ? '加密服务已停用' : '仅支持 HTTP'}：${error.message}`);
    }
    peerTransport.setTlsResolver((host, port, url) => {
      const peer = discoveryService?.list().find(d =>
        d.presence?.online && d.network?.preferredAddress === host);
      let saved;
      if (peer?.deviceId) {
        try { saved = JSON.parse(trustedCredentialStore.get(peer.deviceId) || '{}'); }
        catch { return { useTls: true, bindingMismatch: true }; }
      }
      const policy = resolvePeerTls({ peer, saved, port, url, required: isTlsRequired() });
      if (policy.verifiedPin && saved.tlsCertFingerprint !== policy.verifiedPin) {
        policy.onVerified = () => {
          const current = JSON.parse(trustedCredentialStore.get(peer.deviceId) || '{}');
          if (current.publicKey === saved.publicKey && current.tlsCertFingerprint === saved.tlsCertFingerprint) {
            trustedCredentialStore.set(peer.deviceId, JSON.stringify({ ...current, tlsCertFingerprint: policy.verifiedPin }));
          }
        };
      }
      return policy;
    });
    syncService = createSyncService({
      dataDir: DATA_DIR,
      deviceId: syncIdentity.deviceId,
      deviceName: syncIdentity.deviceName || os.hostname(),
      privateKeyPath: path.join(DATA_DIR, 'device.json.private.pem'),
      port: normalizeServicePorts(loadSettings().servicePorts || {}).sync,
      quotaBytes: () => cacheLimit('versions'),
      startServer: (opts) => startSyncServer({
        ...opts,
        createChallenge,
        tls: tlsIdentity ? { key: tlsIdentity.key, cert: tlsIdentity.cert } : null,
        requireTls: isTlsRequired,
      }),
      lookupTrustedPublicKey: (id) => trustedDevicePublicKey(id),
      logEvent,
      onState: (state) => {
        getNotifications()?.syncState(state);
        getMainWindow()?.webContents.send('sync:state', { tasks: state.tasks, serverPort: state.serverPort });
      },
      onAccess: (e) => accessLog?.record(e),
    });
    loadCacheLimits();
    diagnosticsService = createDiagnosticsService({
      isWin: IS_WIN,
      isMac: IS_MAC,
      isAdmin,
      getDiscovery: () => discoveryService,
      getEasyTier: () => easytierService,
      getTransferServer: () => transferServer,
      getSyncService: () => syncService,
      getTrustedStore: () => trustedCredentialStore,
      getHostCredentialStore: () => hostCredentialStore,
      getShares: () => storage.loadShares(),
      getTransferSettings: () => transferSettings(),
      getPorts: () => normalizeServicePorts(loadSettings().servicePorts || {}),
      logEvent,
    });
    remoteFsService = createRemoteFsService({
      deviceId: syncIdentity.deviceId,
      privateKeyPath: path.join(DATA_DIR, 'device.json.private.pem'),
      lookupTrustedPublicKey: (id) => trustedDevicePublicKey(id),
      getPairingPort: () => pairingServer?.port || normalizeServicePorts(loadSettings().servicePorts || {}).pairing,
      loadConfig: () => loadSettings().remoteFs || {},
      saveConfig: (next) => {
        const settings = loadSettings();
        settings.remoteFs = next;
        saveSettings(settings);
      },
      logEvent,
    });
    deviceMetricsService = createDeviceMetricsService({
      deviceId: syncIdentity.deviceId,
      deviceName: syncIdentity.deviceName || os.hostname(),
      privateKeyPath: path.join(DATA_DIR, 'device.json.private.pem'),
      lookupTrustedPublicKey: (id) => trustedDevicePublicKey(id),
      getPairingPort: () => pairingServer?.port || normalizeServicePorts(loadSettings().servicePorts || {}).pairing,
      getDiskPath: () => transferSettings().cacheDir,
      logEvent,
    });
    const mcpSecretStore = createCredentialStore(path.join(DATA_DIR, 'mcp-token.json'), { safeStorage });
    const stdioScriptPath = app.isPackaged
      ? path.join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'mcp-stdio.js')
      : path.join(__dirname, 'mcp-stdio.js');
    mcpService = createMcpService({
      dataDir: DATA_DIR,
      appVersion: app.getVersion(),
      secretStore: mcpSecretStore,
      loadConfig: () => loadSettings().mcp || {},
      saveConfig: (next) => {
        const settings = loadSettings();
        settings.mcp = next;
        saveSettings(settings);
      },
      stdioScriptPath,
      toolsDeps: {
        getDiscovery: () => discoveryService,
        getTrustedStore: () => trustedCredentialStore,
        getDiagnostics: () => diagnosticsService,
        getEasyTier: () => easytierService,
        getRemoteFs: () => remoteFsService,
        getDeviceMetrics: () => deviceMetricsService,
        getSyncService: () => syncService,
        getLogBuffer: () => storage.logBuffer,
        getChatInfo: () => chatInfo,
        getChatPort: () => normalizeServicePorts(loadSettings().servicePorts || {}).chat,
        getLocalDevice: () => buildRuntimeLocalDevice(),
        getOfferTransfer: () => offerTransferFn,
      },
      logEvent,
    });
  }

  async function sweepCaches() {
    for (const sweep of [chatInfo?.sweepCache, transferServer?.sweep, syncService?.sweepCache]) {
      try { await sweep?.(); } catch (error) { logEvent('warn', 'cache', error.message); }
    }
  }

  async function startTransfer() {
    if (transferServer) return transferServer;
    const configured = normalizeServicePorts(loadSettings().servicePorts || {});
    const localIdentityForTransfer = localIdentity.deviceId;
    const trustedSenderKey = (manifest) => {
      const saved = trustedDevicePublicKey(manifest.senderId);
      if (!saved || !manifest.senderPublicKey) return null;
      const key = crypto.createPublicKey(saved);
      const offered = crypto.createPublicKey(manifest.senderPublicKey);
      const format = { type: 'spki', format: 'pem' };
      return key.export(format) === offered.export(format) ? key : null;
    };
    const transferAuth = (manifest, bearer) => {
      try {
        const state = transferServer?.sessions?.get(String(manifest?.transferId || ''));
        return Boolean(state && state.offerToken && bearer && state.offerToken === bearer && trustedSenderKey(manifest));
      } catch { return false; }
    };
    transferServer = await startTransferServer({
      port: configured.transfer,
      root: transferSettings().cacheDir,
      journal: transferJournal('receive'),
      quotaBytes: () => cacheLimit('transfer'),
      onOffer: (offer) => getNotifications()?.transferOffer(offer),
      onOfferResolved: (id, status) => getNotifications()?.transferResolved(id, status),
      onResult: (state) => getNotifications()?.transferResult('receive', state.manifest.transferId, state.manifest.name, state.error),
      finalizeReceived: async ({ tmp, state }) => {
        if (state.manifest.kind !== 'folder' || state.manifest.folderMode !== 'raw') return;
        await assertSafeTarEntries(tmp);
        const targetDir = availableDirectory(state.targetDir, state.manifest.name);
        await fs.promises.mkdir(targetDir, { recursive: true });
        try {
          await fileJob('command', { command: IS_WIN ? 'tar' : '/usr/bin/tar', args: ['-xf', tmp, '-C', targetDir], timeout: 600000 });
          await fs.promises.unlink(tmp);
          return targetDir;
        } catch (error) {
          await fs.promises.rm(targetDir, { recursive: true, force: true });
          throw error;
        }
      },
      verifyOfferChallenge: (signed, manifest) => {
        try {
          const key = trustedSenderKey(manifest);
          return Boolean(key && verifyTransferChallenge(signed, key, {
            senderId: manifest.senderId, receiverId: localIdentityForTransfer, transferId: manifest.transferId,
          }));
        } catch { return false; }
      },
      // offer 在会话创建前执行，由 verifyOfferChallenge（可信公钥+签名）把关
      authorizeOffer: () => true,
      authorize: (manifest, bearer) => transferAuth(manifest, bearer),
      authorizeStatus: (manifest, bearer) => transferAuth(manifest, bearer),
      resolveAutoAccept: ({ manifest, senderName }) => {
        const senderId = String(manifest?.senderId || '');
        if (!senderId || !trustedDevicePublicKey(senderId)) return null;
        const rule = transferSettings().autoReceive?.[senderId];
        if (!rule?.enabled || !rule.dir) return null;
        if (rule.maxSizeMB > 0 && manifest.size > rule.maxSizeMB * 1024 * 1024) {
          logEvent('info', 'transfer', `来自 ${senderName} 的「${manifest.name}」超过自动接收上限（${rule.maxSizeMB} MB），改为手动确认`);
          return null;
        }
        try {
          fs.mkdirSync(rule.dir, { recursive: true });
          if (!fs.statSync(rule.dir).isDirectory()) throw new Error('目标不是文件夹');
        } catch (err) {
          logEvent('warn', 'transfer', `自动接收目录不可用（${rule.dir}），改为手动确认：${err.message}`);
          return null;
        }
        logEvent('info', 'transfer', `已按规则自动接收来自 ${senderName} 的「${manifest.name}」→ ${rule.dir}`);
        return { dir: rule.dir };
      },
      tls: tlsIdentity ? { key: tlsIdentity.key, cert: tlsIdentity.cert } : null,
      requireTls: isTlsRequired,
    });
    logEvent('info', 'transfer', `原生传输服务已启动（等待受认证传输会话）：${transferServer.host}:${transferServer.port}`);
    return transferServer;
  }

  async function startPairing() {
    if (pairingServer) return pairingServer;
    const identity = localIdentity;
    pairingServer = await startPairingServer({
      port: normalizeServicePorts(loadSettings().servicePorts || {}).pairing,
      deviceId: identity.deviceId,
      identityFingerprint: identity.identity?.fingerprint || '',
      identityPublicKey: identity.identity?.publicKey || '',
      privateKey: fs.readFileSync(path.join(DATA_DIR, 'device.json.private.pem'), 'utf8'),
      onRequest: (request) => {
        getNotifications()?.pairRequest(request);
        logEvent('info', 'pairing', `收到 ${request.fromDeviceName} 的配对请求`);
        getMainWindow()?.webContents.send('pairing:incoming', request);
      },
      lookupTrustedPublicKey: (deviceId) => trustedDevicePublicKey(deviceId),
      onRevoked: ({ deviceId, deviceName }) => revokeTrustLocal(deviceId, { reason: 'remote', deviceName }),
      getAnnouncement: () => minimalAnnouncement(buildRuntimeLocalDevice()),
      extraHandlers: [
        ...(remoteFsService ? [(req, res, url) => remoteFsService.handleRoute(req, res, url)] : []),
        ...(deviceMetricsService ? [(req, res, url) => deviceMetricsService.handleRoute(req, res, url)] : []),
      ],
      tls: tlsIdentity ? { key: tlsIdentity.key, cert: tlsIdentity.cert } : null,
      requireTls: isTlsRequired,
      tlsCertFingerprint: tlsIdentity?.certFingerprint || '',
      tlsBinding: tlsIdentity?.binding || null,
    });
    logEvent('info', 'pairing', `配对服务已启动：${pairingServer.port}`);
    return pairingServer;
  }

  function startChat() {
    const identity = localIdentity;
    mobilePortal = createMobilePortal({
      deviceName: os.hostname(),
      platform: PLATFORM,
      mobileTrust,
      getRoots: () => remoteFsService?.getConfig().roots || [],
      loadConfig: () => loadSettings().mobilePortal || {},
      saveConfig: (next) => {
        const settings = loadSettings();
        settings.mobilePortal = next;
        saveSettings(settings);
      },
      logEvent,
      onAccess: (e) => accessLog?.record(e),
      onUploadReceived: (item) => getNotifications()?.mobileUpload?.(item),
      onTextReceived: (item) => getNotifications()?.mobileText?.(item),
      onOutboundChange: () => chatInfo?.broadcastEvent?.('mobile_update', { ts: Date.now() }),
    });
    const desktopAuthOpts = {
      issueDesktopChallenge: (requesterId) => {
        if (!trustedDevicePublicKey(requesterId)) return null;
        return createChallenge({ deviceId: identity.deviceId, requesterId });
      },
      verifyDesktopAuth: (signed, requesterId) => {
        const publicKey = trustedDevicePublicKey(requesterId);
        if (!publicKey) return false;
        try {
          return verifyChallenge(signed, crypto.createPublicKey(publicKey), { deviceId: identity.deviceId, requesterId });
        } catch {
          return false;
        }
      },
    };
    const shareAuthOpts = IS_WIN ? {
      // 轻量认证：只给已配对设备下发挑战，避免向未知设备泄露本机 deviceId
      issueShareChallenge: desktopAuthOpts.issueDesktopChallenge,
      verifyShareAuth: desktopAuthOpts.verifyDesktopAuth,
      // 脱敏清单：只有 shareName / account / unified，口令不出网
      shareManifest: shareManifestForSync,
    } : {};
    chatStartup = startChatServer(normalizeServicePorts(loadSettings().servicePorts || {}).chat, {
      file: CHAT_MESSAGES_FILE,
      accessMode: loadSettings().chatAccessMode,
      quotaBytes: () => cacheLimit('chat'),
      imagesDir: CHAT_IMAGES_DIR,
      filesDir: CHAT_FILES_DIR,
      deviceName: os.hostname(),
      onEvent: (e) => logEvent(e.level, e.source, e.message),
      mobilePortal,
      mobileTrust,
      ...desktopAuthOpts,
      ...shareAuthOpts,
      onWebChatMessage: (msg) => getNotifications()?.mobileChat?.(msg),
      onAccess: (e) => accessLog?.record(e),
    })
      .then((info) => {
        chatInfo = info;
        const ip = getLocalIPs()[0]?.ip || '局域网IP';
        logEvent('info', 'mobile', `移动工作台与群聊服务已启动: http://${ip}:${info.port}/ (本机 http://127.0.0.1:${info.port}/)`);
      })
      .catch((err) => {
        logEvent('error', 'chat', '移动工作台/群聊服务启动失败: ' + err.message);
      });
    return chatStartup;
  }

  function dispose() {
    if (autoMountTimer) clearInterval(autoMountTimer);
    autoMountTimer = null;
    easytierService?.close();
    peerTransport.clearProxy();
    peerTransport.clearTlsResolver();
    session?.defaultSession?.setProxy?.({ mode: 'system' }).catch(() => {});
    discoveryService?.close();
    syncService?.dispose().catch(() => {});
    mcpService?.dispose();
  }

  return {
    get chatInfo() { return chatInfo; },
    get chatStartup() { return chatStartup; },
    get mobilePortal() { return mobilePortal; },
    get mobileTrust() { return mobileTrust; },
    get pairingServer() { return pairingServer; },
    get transferServer() { return transferServer; },
    get trustedCredentialStore() { return trustedCredentialStore; },
    get hostCredentialStore() { return hostCredentialStore; },
    get accessLog() { return accessLog; },
    get discoveryService() { return discoveryService; },
    set discoveryService(value) { discoveryService = value; },
    get syncService() { return syncService; },
    get easytierService() { return easytierService; },
    get diagnosticsService() { return diagnosticsService; },
    get remoteFsService() { return remoteFsService; },
    get deviceMetricsService() { return deviceMetricsService; },
    get mcpService() { return mcpService; },
    setOfferTransfer(fn) { offerTransferFn = typeof fn === 'function' ? fn : null; },
    get tlsIdentity() { return tlsIdentity; },
    get autoMountTimer() { return autoMountTimer; },
    set autoMountTimer(value) { autoMountTimer = value; },
    chatAttachmentSelections,
    initCoreServices,
    revokeTrustLocal,
    deviceIdByHost,
    demoteUntrusted,
    hostPasswordFor,
    resolveMountPassword,
    trustedDevicePublicKey,
    buildRuntimeLocalDevice,
    startTransfer,
    startPairing,
    startChat,
    sweepCaches,
    dispose,
  };
}

module.exports = {
  createServiceBootstrap,
  getLocalIPs,
  listPhysicalNics,
  availableDirectory,
};
