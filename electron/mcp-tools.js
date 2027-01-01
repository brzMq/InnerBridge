const fs = require('fs');
const path = require('path');
const { peerFetch } = require('./peer-transport');
const wol = require('../core/wol');
const defaultWolService = require('./wol-service');
const { taskManager: defaultTaskManager } = require('../core/task-manager.mjs');

const SYNC_PREVIEW_CAP = 100;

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

function capArray(arr, limit = SYNC_PREVIEW_CAP) {
  if (!Array.isArray(arr)) return { items: [], total: 0, truncated: false };
  return {
    items: arr.slice(0, limit),
    total: arr.length,
    truncated: arr.length > limit,
  };
}

function createMcpTools({
  dataDir = '',
  getDiscovery = () => null,
  getTrustedStore = () => null,
  getDiagnostics = () => null,
  getEasyTier = () => null,
  getRemoteFs = () => null,
  getSyncService = () => null,
  getTaskManager = () => defaultTaskManager,
  getLogBuffer = () => [],
  getChatInfo = () => null,
  getChatPort = () => 7890,
  getLocalDevice = () => null,
  getOfferTransfer = () => null,
  peerFetchImpl = peerFetch,
  wolService = defaultWolService,
  fsImpl = fs,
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

  function rawDevices() {
    try {
      return getDiscovery()?.list?.() || [];
    } catch {
      return [];
    }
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
    const list = rawDevices();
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

  function resolveTrustedOnlineDevice(ref) {
    const device = resolveDevice(ref);
    if (!isTrusted(device.deviceId)) {
      throw new Error(`设备「${device.deviceName || device.deviceId}」尚未配对信任，请先在 InnerBridge 设备中心完成配对`);
    }
    if (!device.presence?.online) {
      throw new Error(`设备「${device.deviceName || device.deviceId}」当前不在线`);
    }
    return device;
  }

  function findSyncTask(taskRef) {
    const syncService = getSyncService();
    if (!syncService) throw new Error('同步服务未初始化');
    const needle = String(taskRef || '').trim();
    if (!needle) throw new Error('请指定 taskId');
    const tasks = syncService.getState?.()?.tasks || [];
    const byId = tasks.find((t) => t.id === needle);
    if (byId) return { syncService, task: byId };
    const byName = tasks.filter((t) => t.name === needle);
    if (byName.length === 1) return { syncService, task: byName[0] };
    if (byName.length > 1) throw new Error(`同步任务名称「${needle}」不唯一，请使用 taskId`);
    throw new Error(`未找到同步任务：${needle}`);
  }

  const tools = [
    // ---------- 只读工具（9 个） ----------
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
          devices: rawDevices().map(summarizeDevice),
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
        const target = resolveDevice(device);
        return diagnostics.diagnoseDevice(target);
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
      name: 'remote_list_roots',
      description: '列出已配对在线设备上开放给远程浏览的目录清单。',
      write: false,
      inputSchema: {
        type: 'object',
        properties: {
          device: { type: 'string', description: '目标设备的 deviceId、IP 地址或设备名称' },
        },
        required: ['device'],
      },
      handler: async ({ device }) => {
        const remoteFs = getRemoteFs();
        if (!remoteFs) throw new Error('远程文件服务未初始化');
        const target = resolveTrustedOnlineDevice(device);
        return remoteFs.listRemoteRoots(target);
      },
    },
    {
      name: 'remote_list_dir',
      description: '浏览已配对在线设备某个共享目录下的文件和子目录。',
      write: false,
      inputSchema: {
        type: 'object',
        properties: {
          device: { type: 'string', description: '目标设备的 deviceId、IP 地址或设备名称' },
          rootId: { type: 'string', description: '远程共享目录 ID（由 remote_list_roots 返回）' },
          relPath: { type: 'string', description: '相对路径，默认根目录' },
        },
        required: ['device', 'rootId'],
      },
      handler: async ({ device, rootId, relPath = '' }) => {
        const remoteFs = getRemoteFs();
        if (!remoteFs) throw new Error('远程文件服务未初始化');
        const target = resolveTrustedOnlineDevice(device);
        return remoteFs.listRemoteDir(target, rootId, relPath);
      },
    },
    {
      name: 'remote_preview',
      description: '预览已配对在线设备上的远程文本文件（最大 64 KB）；图片仅返回元信息（不包含 base64 内容）。',
      write: false,
      inputSchema: {
        type: 'object',
        properties: {
          device: { type: 'string', description: '目标设备的 deviceId、IP 地址或设备名称' },
          rootId: { type: 'string', description: '远程共享目录 ID' },
          relPath: { type: 'string', description: '文件相对路径' },
        },
        required: ['device', 'rootId', 'relPath'],
      },
      handler: async ({ device, rootId, relPath }) => {
        const remoteFs = getRemoteFs();
        if (!remoteFs) throw new Error('远程文件服务未初始化');
        const target = resolveTrustedOnlineDevice(device);
        const result = await remoteFs.previewRemote(target, rootId, relPath);
        if (result && result.kind === 'image' && 'dataUrl' in result) {
          const { dataUrl: _omit, ...rest } = result;
          return {
            ...rest,
            dataUrlOmitted: true,
            note: '图片 base64 内容已省略以节省上下文；如需读取图片，请调用 remote_download 下载到本地。',
          };
        }
        return result;
      },
    },
    {
      name: 'list_sync_tasks',
      description: '列出所有文件夹同步任务及其当前状态、角色和运行摘要。',
      write: false,
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        const syncService = getSyncService();
        if (!syncService) throw new Error('同步服务未初始化');
        const state = syncService.getState?.() || { tasks: [], serverPort: null };
        return {
          serverPort: state.serverPort ?? null,
          tasks: state.tasks || [],
        };
      },
    },
    {
      name: 'sync_preview',
      description: '预览指定主端同步任务的待新增、待覆盖和待回收文件（列表最多返回 100 条并附带总数）。',
      write: false,
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '同步任务 ID 或唯一任务名称' },
        },
        required: ['taskId'],
      },
      handler: async ({ taskId }) => {
        const { syncService, task } = findSyncTask(taskId);
        let result;
        try {
          result = await syncService.previewTask(task.id);
        } catch (err) {
          if (err?.code === 'SYNC_SOURCE_CHANGED') {
            const changed = capArray(err.changedFiles || []);
            return {
              ok: false,
              code: err.code,
              error: err.message,
              configChanged: Boolean(err.configChanged),
              changedFiles: changed.items,
              totalChanged: changed.total,
              truncated: changed.truncated,
            };
          }
          throw err;
        }
        const additions = capArray(result?.additions || []);
        const overwrites = capArray(result?.overwrites || []);
        const trash = capArray(result?.trash || []);
        return {
          ok: true,
          taskId: task.id,
          name: task.name || '',
          additions: additions.items,
          overwrites: overwrites.items,
          trash: trash.items,
          totals: {
            additions: additions.total,
            overwrites: overwrites.total,
            trash: trash.total,
          },
          truncated: additions.truncated || overwrites.truncated || trash.truncated,
          fingerprint: result?.fingerprint || null,
        };
      },
    },
    {
      name: 'list_tasks_and_logs',
      description: '查看当前与近期后台任务快照（最多 30 条）及运行日志（支持按来源/级别筛选）。',
      write: false,
      inputSchema: {
        type: 'object',
        properties: {
          source: { type: 'string', description: '按日志来源筛选，如 sync / transfer / remote-fs / easytier / mcp' },
          level: { type: 'string', description: '按日志级别筛选：info / warn / error' },
          limit: { type: 'integer', description: '返回日志条数（默认 50，最大 200）' },
        },
      },
      handler: async ({ source, level, limit = 50 } = {}) => {
        const maxLogs = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
        const manager = getTaskManager?.();
        const tasks = manager?.list ? manager.list().slice(0, 30) : [];
        const srcFilter = source ? String(source).trim() : '';
        const lvlFilter = level ? String(level).trim().toLowerCase() : '';
        const buffer = getLogBuffer?.() || [];
        const filtered = buffer.filter((entry) => {
          if (srcFilter && entry.source !== srcFilter) return false;
          if (lvlFilter && String(entry.level || '').toLowerCase() !== lvlFilter) return false;
          return true;
        });
        return {
          tasks,
          logs: filtered.slice(-maxLogs),
          totalMatchedLogs: filtered.length,
        };
      },
    },

    // ---------- 写/操作工具（5 个，需 allowWrite） ----------
    {
      name: 'remote_download',
      description: '从已配对在线设备的远程目录下载文件到本机指定路径（默认禁止覆盖已有文件）。',
      write: true,
      inputSchema: {
        type: 'object',
        properties: {
          device: { type: 'string', description: '目标设备的 deviceId、IP 地址或设备名称' },
          rootId: { type: 'string', description: '远程共享目录 ID' },
          relPath: { type: 'string', description: '远程文件相对路径' },
          destPath: { type: 'string', description: '本机目标保存路径（绝对路径）' },
          overwrite: { type: 'boolean', description: '目标文件已存在时是否允许覆盖（默认 false）' },
        },
        required: ['device', 'rootId', 'relPath', 'destPath'],
      },
      handler: async ({ device, rootId, relPath, destPath, overwrite = false }) => {
        const remoteFs = getRemoteFs();
        if (!remoteFs) throw new Error('远程文件服务未初始化');
        const target = resolveTrustedOnlineDevice(device);
        const dest = path.resolve(String(destPath || ''));
        if (!overwrite && fsImpl.existsSync(dest)) {
          throw new Error(`目标文件已存在：${dest}（如需覆盖请显式传入 overwrite: true）`);
        }
        await fsImpl.promises.mkdir(path.dirname(dest), { recursive: true });
        return remoteFs.downloadRemoteFile(target, rootId, relPath, dest, {
          fileName: path.basename(relPath || dest),
        });
      },
    },
    {
      name: 'remote_upload',
      description: '将本机文件上传到已配对在线设备的可写远程目录。',
      write: true,
      inputSchema: {
        type: 'object',
        properties: {
          device: { type: 'string', description: '目标设备的 deviceId、IP 地址或设备名称' },
          rootId: { type: 'string', description: '远程共享目录 ID' },
          relPath: { type: 'string', description: '目标子目录相对路径，默认根目录' },
          localPath: { type: 'string', description: '本机要上传的文件绝对路径' },
        },
        required: ['device', 'rootId', 'localPath'],
      },
      handler: async ({ device, rootId, relPath = '', localPath }) => {
        const remoteFs = getRemoteFs();
        if (!remoteFs) throw new Error('远程文件服务未初始化');
        const target = resolveTrustedOnlineDevice(device);
        return remoteFs.uploadLocalFile(target, rootId, relPath, path.resolve(String(localPath || '')));
      },
    },
    {
      name: 'p2p_send_file',
      description: '向已配对在线设备发起 P2P 文件发送（对端需在界面确认接收）。',
      write: true,
      inputSchema: {
        type: 'object',
        properties: {
          device: { type: 'string', description: '目标设备的 deviceId、IP 地址或设备名称' },
          localPath: { type: 'string', description: '本机要发送的文件绝对路径' },
        },
        required: ['device', 'localPath'],
      },
      handler: async ({ device, localPath }) => {
        const offerTransfer = getOfferTransfer?.();
        if (typeof offerTransfer !== 'function') throw new Error('P2P 传输服务尚未就绪');
        const target = resolveTrustedOnlineDevice(device);
        const resolved = path.resolve(String(localPath || ''));
        const stat = await fsImpl.promises.stat(resolved);
        if (!stat.isFile()) throw new Error('p2p_send_file 仅支持普通文件');
        const targetAddress = target.network?.preferredAddress;
        if (!targetAddress) throw new Error('目标设备无可用 IP 地址');
        const result = await offerTransfer({
          targetAddress,
          targetPort: target.services?.transfer?.port || 49152,
          pairingPort: target.services?.pairing?.port || 7891,
          targetDeviceId: target.deviceId,
          targetDeviceName: target.deviceName || targetAddress,
          file: {
            path: resolved,
            name: path.basename(resolved),
            kind: 'file',
            size: stat.size,
          },
        });
        if (!result?.ok) {
          throw new Error(result?.error || `发起 P2P 传输失败（${result?.reasonCode || 'UNKNOWN'}）`);
        }
        return result;
      },
    },
    {
      name: 'chat_send',
      description: '向本机或局域网内的 InnerBridge 群聊发送一条文本消息。',
      write: true,
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要发送的文本消息内容' },
          nick: { type: 'string', description: '发送者昵称（默认使用本机设备名 + (MCP)）' },
          host: { type: 'string', description: '可选：指定群聊主机 IP 或 http://host:port；省略时自动选择本机或发现的群聊主机' },
        },
        required: ['text'],
      },
      handler: async ({ text, nick, host }) => {
        const bodyText = String(text || '').trim();
        if (!bodyText) throw new Error('消息内容不能为空');
        const local = getLocalDevice?.() || {};
        const requesterId = local.deviceId || 'innerbridge-mcp';
        const senderNick = String(nick || `${local.deviceName || 'InnerBridge'} (MCP)`).trim().slice(0, 32);
        const payload = { requesterId, nick: senderNick, text: bodyText };

        const chatInfo = getChatInfo?.();
        if (!host && chatInfo?.port) {
          const token = chatInfo.issueLocalSession?.() || '';
          const headers = { 'Content-Type': 'application/json' };
          if (token) headers.Authorization = `Bearer ${token}`;
          const res = await peerFetchImpl(`http://127.0.0.1:${chatInfo.port}/api/msg`, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data?.error || `发送群聊消息失败（HTTP ${res.status}）`);
          return data;
        }

        let targetBase = '';
        if (host) {
          const raw = String(host).trim();
          if (/^https?:\/\//i.test(raw)) {
            targetBase = raw.replace(/\/+$/, '');
          } else if (raw.includes(':')) {
            targetBase = `http://${raw}`;
          } else {
            targetBase = `http://${raw}:${getChatPort?.() || 7890}`;
          }
        } else {
          const chatPeer = rawDevices().find((d) => d.presence?.online && d.services?.chat && d.network?.preferredAddress);
          if (!chatPeer) throw new Error('未找到可用的群聊主机，请先开启 Windows 端群聊或显式传入 host');
          targetBase = `http://${chatPeer.network.preferredAddress}:${chatPeer.services.chat.port || 7890}`;
        }

        const res = await peerFetchImpl(`${targetBase}/api/msg`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 401 || data?.code === 'CHAT_ACCESS_REQUIRED') {
          throw new Error('目标群聊为受限模式，需要访问码，暂不支持通过 MCP 无码发送');
        }
        if (!res.ok) throw new Error(data?.error || `发送群聊消息失败（HTTP ${res.status}）`);
        return data;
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
          matched = resolveDevice(ref);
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

  return tools;
}

module.exports = { createMcpTools, SYNC_PREVIEW_CAP };
