const dgram = require('dgram');
const { mergeDiscovered, markOffline, publicDevice } = require('../core/discovery');
const { isValidIpv4 } = require('./easytier-manifest');
const { peerFetch } = require('./peer-transport');

const DISCOVERY_PORT = 49321;

function minimalAnnouncement(device) {
  return {
    schemaVersion: device.schemaVersion,
    deviceId: device.deviceId,
    deviceName: device.deviceName,
    deviceType: device.deviceType,
    platform: device.platform,
    app: device.app,
    identity: { fingerprint: device.identity?.fingerprint || '' },
    services: device.services,
    capabilities: Object.fromEntries(
      Object.entries(device.capabilities || {}).map(([name, value]) => [name, {
        supported: Boolean(value.supported),
        configured: Boolean(value.configured),
        available: Boolean(value.available),
        verified: Boolean(value.verified),
        ...(value.reasonCode ? { reasonCode: String(value.reasonCode) } : {}),
      }])
    ),
  };
}

/**
 * UDP 广播包瘦身版：剥离较长的 tls.certFingerprint 与 tls.binding，避免超过以太网 MTU（1472 字节）触发 EMSGSIZE。
 * 完整 TLS 绑定信息仍由 TCP GET /api/pair/announcement 提供并在发现后按需拉取补全。
 */
function udpAnnouncement(device) {
  const announcement = minimalAnnouncement(device);
  if (announcement.services?.tls && typeof announcement.services.tls === 'object') {
    // A short change hint only. Never use it to authenticate a peer.
    announcement.tlsRevision = announcement.services.tls.certFingerprint?.slice(-16);
    announcement.services = {
      ...announcement.services,
      tls: {
        enabled: Boolean(announcement.services.tls.enabled),
        required: Boolean(announcement.services.tls.required),
      },
    };
  }
  return announcement;
}

function broadcastAddress(ip, mask = '255.255.255.0') {
  if (!isValidIpv4(ip) || typeof mask !== 'string') return null;
  const bits = mask.split('.').map(Number);
  if (bits.length !== 4 || !bits.every(n => Number.isInteger(n) && n >= 0 && n <= 255) || bits[3] >= 254) return null;
  return ip.split('.').map((part, i) => Number(part) | (255 ^ bits[i])).join('.');
}

function startDiscovery(localDevice, { port = DISCOVERY_PORT, onChange, getLocalDevice, onError = () => {} } = {}) {
  let currentLocal = localDevice;
  const registry = new Map([[currentLocal.deviceId, currentLocal]]);
  let overlayTargets = new Set();
  let overlaySource = 'easytier';
  let overlayNoTun = false;
  let overlayPairingPort = 7891;
  let overlaySelfAddress = '';
  let ready = false;
  let closed = false;
  let probing = false;
  const lanSeen = new Map();
  const tlsHydrateAt = new Map();
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const replied = new Map();
  let lastError = '';
  const report = err => {
    if (lastError !== err.message) onError(err);
    lastError = err.message;
  };

  const hydratePeerTls = async (device, remoteAddress, isOverlay) => {
    const pairingPort = Number(device?.services?.pairing?.port) || overlayPairingPort || 7891;
    const key = `${device.deviceId}:${remoteAddress}`;
    const now = Date.now();
    if (now - (tlsHydrateAt.get(key) || 0) < 30000) return;
    if (tlsHydrateAt.size >= 512) tlsHydrateAt.delete(tlsHydrateAt.keys().next().value);
    tlsHydrateAt.set(key, now);
    try {
      const response = await peerFetch(`http://${remoteAddress}:${pairingPort}/api/pair/announcement`, {
        signal: globalThis.AbortSignal.timeout(isOverlay ? 10000 : 4000),
      });
      if (!response.ok) return;
      const fullDevice = await response.json();
      if (fullDevice?.deviceId === device.deviceId) {
        ingest(fullDevice, remoteAddress, isOverlay);
      }
    } catch {
      // 补全失败不阻断设备发现，下次周期性心跳超过冷却后会重试。
    }
  };

  const ingest = (device, remoteAddress, isOverlay) => {
    if (!device?.deviceId || device.deviceId === currentLocal.deviceId) return;
    if (isOverlay && !overlayTargets.has(remoteAddress)) return;
    const now = Date.now();
    const previous = registry.get(device.deviceId);
    const sameIdentity = previous?.identity?.fingerprint &&
      previous.identity.fingerprint === device.identity?.fingerprint;
    const compact = device.services?.tls?.enabled && !device.services.tls.binding;
    const rotated = device.tlsRevision && previous?.services?.tls?.certFingerprint &&
      device.tlsRevision !== previous.services.tls.certFingerprint.slice(-16);
    if (!rotated && sameIdentity && device.services?.tls?.enabled && !device.services?.tls?.binding && previous?.services?.tls?.binding) {
      device.services = {
        ...device.services,
        tls: {
          ...previous.services.tls,
          enabled: true,
          required: Boolean(device.services.tls.required),
        },
      };
    }
    if (!isOverlay) lanSeen.set(device.deviceId, { address: remoteAddress, at: now });
    const lan = lanSeen.get(device.deviceId);
    const preferLan = isOverlay && lan && now - lan.at < 45000 &&
      previous?.identity?.fingerprint === device.identity?.fingerprint;
    device.network = { preferredAddress: preferLan ? lan.address : remoteAddress };
    device.presence = { source: preferLan || !isOverlay ? 'lan' : overlaySource };
    mergeDiscovered(registry, device);
    onChange?.([...registry.values()].map(publicDevice));
    if (compact && !closed && (rotated || !device.services.tls.binding || !device.tlsRevision)) {
      hydratePeerTls(device, remoteAddress, isOverlay).catch(() => {});
    }
  };

  const probeOverlayHttp = async () => {
    if (closed || !overlayTargets.size || probing) return;
    probing = true;
    try {
      const targets = [...overlayTargets];
      await Promise.allSettled(targets.map(async (target) => {
        try {
          const response = await peerFetch(`http://${target}:${overlayPairingPort}/api/pair/announcement`, {
            signal: globalThis.AbortSignal.timeout(10000),
          });
          if (!response.ok) return;
          const device = await response.json();
          ingest(device, target, true);
        } catch {
          // 离线或尚未启动 InnerBridge 的虚拟网节点静默跳过。
        }
      }));
    } finally {
      probing = false;
    }
  };

  const announce = () => {
    if (!ready || closed) return;
    const packet = Buffer.from(JSON.stringify({ ...udpAnnouncement(currentLocal), requestReply: true }));
    try { socket.setBroadcast(true); } catch (err) { report(err); return; }
    const targets = new Set(['255.255.255.255']);
    for (const address of currentLocal.network?.addresses || []) {
      const ip = String(address.address || '');
      if (overlaySelfAddress && ip === overlaySelfAddress) continue;
      if (overlayTargets.has(ip)) continue;
      const target = broadcastAddress(ip, address.netmask);
      if (target) targets.add(target);
    }
    if (!overlayNoTun) {
      for (const target of overlayTargets) targets.add(target);
    }
    for (const target of targets) socket.send(packet, 0, packet.length, port, target, err => { if (err) report(err); });
    if (overlayTargets.size) probeOverlayHttp().catch(() => {});
  };

  socket.on('message', (buffer, remote) => {
    try {
      const device = JSON.parse(buffer.toString('utf8'));
      const isOverlay = overlayTargets.has(remote.address);
      const request = device.requestReply === true;
      delete device.requestReply;
      ingest(device, remote.address, isOverlay);
      // Reply once by unicast, including on networks with asymmetric broadcast delivery.
      if (request && device.deviceId && device.deviceId !== currentLocal.deviceId &&
          remote.port === port && Date.now() - (replied.get(remote.address) || 0) > 5000) {
        if (replied.size >= 512) replied.delete(replied.keys().next().value);
        replied.set(remote.address, Date.now());
        socket.send(Buffer.from(JSON.stringify(udpAnnouncement(currentLocal))), port, remote.address, err => { if (err) report(err); });
      }
    } catch {
      // 忽略格式错误或非本协议的 UDP 数据包。
    }
  });
  socket.on('error', report);
  socket.bind(port, '0.0.0.0', () => { ready = true; announce(); });

  const timer = setInterval(() => {
    try {
      const next = getLocalDevice?.();
      if (next?.deviceId === currentLocal.deviceId) {
        currentLocal = next;
        registry.set(next.deviceId, next);
      }
      announce();
    } catch (error) { report(error); }
  }, 15000);
  timer.unref?.();
  const offline = setInterval(
    () => onChange?.([...markOffline(registry).values()].map(publicDevice)),
    10000
  );
  offline.unref?.();

  return {
    port,
    list: () => [...markOffline(registry).values()].map(publicDevice),
    refresh: announce,
    setOverlayTargets(addresses, options = {}) {
      const nextSource = options.source || 'easytier';
      const next = new Set((Array.isArray(addresses) ? addresses : []).filter(isValidIpv4));
      const removed = [...overlayTargets].filter((address) => !next.has(address));
      const prevSource = overlaySource;
      overlaySource = nextSource;
      overlayNoTun = Boolean(options.noTun);
      overlayPairingPort = Number(options.pairingPort) || 7891;
      overlaySelfAddress = String(options.selfAddress || '');
      overlayTargets = next;
      for (const [id, device] of registry) {
        if (device.presence?.source === prevSource && removed.includes(device.network?.preferredAddress)) {
          registry.set(id, { ...device, presence: { ...device.presence, online: false } });
        }
      }
      announce();
      if (overlayTargets.size) probeOverlayHttp().catch(() => {});
    },
    updateLocal: (next) => {
      if (!next?.deviceId) return;
      const changed = JSON.stringify(minimalAnnouncement(currentLocal)) !== JSON.stringify(minimalAnnouncement(next));
      if (currentLocal.deviceId !== next.deviceId) registry.delete(currentLocal.deviceId);
      currentLocal = next;
      registry.set(next.deviceId, next);
      if (changed) announce();
    },
    close: () => {
      closed = true;
      clearInterval(timer);
      clearInterval(offline);
      socket.close();
    },
  };
}

module.exports = { broadcastAddress, DISCOVERY_PORT, minimalAnnouncement, udpAnnouncement, startDiscovery };
