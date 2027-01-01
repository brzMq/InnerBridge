const fs = require('fs');
const path = require('path');
const wol = require('../../core/wol');

function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonFile(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

function createDeviceTools({
  dataDir = '',
  peerDir,
  getLocalDevice = () => null,
  getDiagnostics = () => null,
  getDeviceMetrics = () => null,
  getEasyTier = () => null,
  getChatPort = () => 7890,
  wolService,
} = {}) {
  return [
    {
      name: 'list_devices',
      description: '列出本机设备信息与局域网/EasyTier 发现的所有 InnerBridge 设备（含在线、配对信任状态与服务端口）。',
      write: false,
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        const local = getLocalDevice?.() || null;
        return {
          local: local
            ? {
                deviceId: local.deviceId,
                deviceName: local.deviceName,
                platform: local.platform,
                addresses: (local.network?.addresses || []).map((a) => a.address).filter(Boolean),
                services: local.services || {},
              }
            : null,
          devices: peerDir.listRaw().map(peerDir.summarizeDevice),
        };
      },
    },
    {
      name: 'diagnose_device',
      description: '对指定设备执行连接诊断（在线、连通性 RTT、配对、TLS、传输、同步、SMB、磁盘剩余空间）。',
      write: false,
      inputSchema: {
        type: 'object',
        properties: {
          device: { type: 'string', description: '目标设备的 deviceId、IP 地址或设备名称' },
        },
        required: ['device'],
      },
      handler: async ({ device }) => {
        const diagnostics = getDiagnostics();
        if (!diagnostics) throw new Error('诊断服务未初始化');
        const target = peerDir.resolveDevice(device);
        return diagnostics.diagnoseDevice(target);
      },
    },
    {
      name: 'device_metrics',
      description: '查看本机或已配对在线设备的运行态指标（CPU 使用率/核数/负载、内存、磁盘剩余空间、运行时长）。',
      write: false,
      inputSchema: {
        type: 'object',
        properties: {
          device: { type: 'string', description: '省略或传 local/self 查询本机；或传目标设备的 deviceId、IP 或名称' },
        },
      },
      handler: async ({ device } = {}) => {
        const metricsService = getDeviceMetrics();
        if (!metricsService) throw new Error('设备运行态服务未初始化');
        const ref = String(device || '').trim();
        const local = getLocalDevice?.() || null;
        if (!ref || ['local', 'self'].includes(ref.toLowerCase()) || (local?.deviceId && ref === local.deviceId)) {
          return metricsService.getLocalMetrics();
        }
        const target = peerDir.resolveTrustedOnline(ref);
        return metricsService.getRemoteMetrics(target);
      },
    },
    {
      name: 'easytier_status',
      description: '查询 EasyTier 异地连接运行状态；可选执行中继与对端连通性测试。',
      write: false,
      inputSchema: {
        type: 'object',
        properties: {
          testConnectivity: { type: 'boolean', description: '是否同时执行连通性探测（默认 false）' },
        },
      },
      handler: async ({ testConnectivity = false } = {}) => {
        const easytier = getEasyTier();
        if (!easytier) throw new Error('EasyTier 服务未初始化');
        const status = easytier.status();
        if (!testConnectivity) return status;
        const connectivity = await easytier.testConnectivity();
        return { status, connectivity };
      },
    },
    {
      name: 'wol_wake',
      description: '向已配置 MAC 地址的目标设备发送 Wake-on-LAN 魔术包并探测上线结果。',
      write: true,
      inputSchema: {
        type: 'object',
        properties: {
          device: { type: 'string', description: '目标设备的 deviceId、IP 地址或设备名称' },
        },
        required: ['device'],
      },
      handler: async ({ device }) => {
        const ref = String(device || '').trim();
        if (!ref) throw new Error('请指定 device');
        const wolFile = path.join(dataDir, 'wol-targets.json');
        const targets = readJsonFile(wolFile, {});
        let matched = null;
        try {
          matched = peerDir.resolveDevice(ref);
        } catch {
          matched = null;
        }
        const targetId = matched?.deviceId || (targets[ref] ? ref : '');
        const config = targetId ? targets[targetId] : null;
        if (!config) {
          throw new Error(`设备「${ref}」尚未在 InnerBridge 配置远程唤醒 MAC 地址`);
        }
        const peerIp = matched?.network?.preferredAddress || '';
        const broadcasts = Array.isArray(config.broadcastAddresses) && config.broadcastAddresses.length
          ? config.broadcastAddresses
          : peerIp ? [wol.broadcastAddress(peerIp, 24)] : [];
        const result = await wolService.wake(
          { ...config, broadcastAddresses: broadcasts, address: peerIp, port: getChatPort?.() || 7890 },
          { probeMs: 30000 }
        );
        if (result.online) {
          targets[targetId] = { ...config, verified: true, verifiedAt: new Date().toISOString() };
          writeJsonFile(wolFile, targets);
        }
        return { deviceId: targetId, deviceName: matched?.deviceName || targetId, ...result };
      },
    },
  ];
}

module.exports = { createDeviceTools };
