function endpointOf(device, serviceName = 'pairing', fallbackPort = 7891) {
  const host = String(device?.network?.preferredAddress || device?.host || '').trim();
  const port = Number(device?.services?.[serviceName]?.port || device?.port || fallbackPort);
  if (!host) throw new Error('设备地址为空');
  return { host, port };
}

function createPeerDirectory({
  getDiscovery = () => null,
  getTrustedStore = () => null,
} = {}) {
  function isTrusted(deviceId) {
    const id = String(deviceId || '');
    if (!id) return false;
    try {
      const raw = getTrustedStore()?.get?.(id);
      if (!raw) return false;
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return Boolean(parsed?.publicKey);
    } catch {
      return false;
    }
  }

  function listRaw() {
    try {
      return getDiscovery()?.list?.() || [];
    } catch {
      return [];
    }
  }

  function listTrustedOnline() {
    return listRaw().filter((d) => d?.presence?.online && isTrusted(d.deviceId));
  }

  function summarizeDevice(device) {
    if (!device) return null;
    const addresses = (device.network?.addresses || []).map((a) => a.address).filter(Boolean);
    return {
      deviceId: device.deviceId,
      deviceName: device.deviceName || device.deviceId,
      platform: device.platform || '',
      online: Boolean(device.presence?.online),
      trusted: isTrusted(device.deviceId),
      address: device.network?.preferredAddress || addresses[0] || '',
      addresses,
      overlay: Boolean(device.network?.overlay),
      services: {
        chat: device.services?.chat ? device.services.chat.port : false,
        pairing: device.services?.pairing ? device.services.pairing.port : false,
        transfer: device.services?.transfer ? device.services.transfer.port : false,
        sync: device.services?.sync ? device.services.sync.port : false,
        tls: Boolean(device.services?.tls),
      },
    };
  }

  function resolveDevice(ref) {
    const needle = String(ref || '').trim();
    if (!needle) throw new Error('请指定 device（设备 ID、IP 或名称）');
    const list = listRaw();
    const byId = list.find((d) => d.deviceId === needle);
    if (byId) return byId;
    const byIp = list.find((d) =>
      d.network?.preferredAddress === needle ||
      (d.network?.addresses || []).some((a) => a.address === needle));
    if (byIp) return byIp;
    const lower = needle.toLowerCase();
    const exactName = list.filter((d) => String(d.deviceName || '').toLowerCase() === lower);
    if (exactName.length === 1) return exactName[0];
    if (exactName.length > 1) {
      throw new Error(`设备名称「${needle}」存在多个匹配，请改用 deviceId 或 IP`);
    }
    const partial = list.filter((d) => String(d.deviceName || '').toLowerCase().includes(lower));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) {
      throw new Error(`设备「${needle}」匹配到多台设备：${partial.map((d) => `${d.deviceName} (${d.deviceId})`).join('、')}`);
    }
    throw new Error(`未找到设备：${needle}`);
  }

  function resolveTrustedOnline(ref) {
    const device = resolveDevice(ref);
    if (!isTrusted(device.deviceId)) {
      throw new Error(`设备「${device.deviceName || device.deviceId}」尚未配对信任，请先在 InnerBridge 设备中心完成配对`);
    }
    if (!device.presence?.online) {
      throw new Error(`设备「${device.deviceName || device.deviceId}」当前不在线`);
    }
    return device;
  }

  return {
    isTrusted,
    listRaw,
    listTrustedOnline,
    summarizeDevice,
    resolveDevice,
    resolveTrustedOnline,
    endpointOf,
  };
}

module.exports = {
  endpointOf,
  createPeerDirectory,
};
