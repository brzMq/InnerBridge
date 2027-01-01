const fs = require('fs');
const path = require('path');

function createFileTools({
  peerDir,
  getRemoteFs = () => null,
  getOfferTransfer = () => null,
  fsImpl = fs,
} = {}) {
  return [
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
        const target = peerDir.resolveTrustedOnline(device);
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
        const target = peerDir.resolveTrustedOnline(device);
        return remoteFs.listRemoteDir(target, rootId, relPath);
      },
    },
    {
      name: 'remote_search',
      description: '在已配对在线设备的远程共享目录白名单内按文件名或文本内容搜索（自动跳过符号链接与内部目录，有超时和数量上限）。',
      write: false,
      inputSchema: {
        type: 'object',
        properties: {
          device: { type: 'string', description: '目标设备的 deviceId、IP 地址或设备名称' },
          rootId: { type: 'string', description: '远程共享目录 ID（由 remote_list_roots 返回）' },
          query: { type: 'string', description: '搜索关键词（1–200 字符）' },
          relPath: { type: 'string', description: '起始子目录相对路径，默认根目录' },
          mode: { type: 'string', enum: ['name', 'content', 'both'], description: '搜索范围：name / content / both（默认 both）' },
          caseSensitive: { type: 'boolean', description: '是否区分大小写（默认 false）' },
          maxResults: { type: 'integer', description: '最多返回条数（默认 50，最大 100）' },
          maxDepth: { type: 'integer', description: '最大目录递归深度（默认 8，最大 16）' },
        },
        required: ['device', 'rootId', 'query'],
      },
      handler: async ({ device, rootId, query, relPath = '', mode = 'both', caseSensitive = false, maxResults = 50, maxDepth = 8 }) => {
        const remoteFs = getRemoteFs();
        if (!remoteFs) throw new Error('远程文件服务未初始化');
        const target = peerDir.resolveTrustedOnline(device);
        return remoteFs.searchRemote(target, rootId, {
          relPath,
          query,
          mode,
          caseSensitive,
          maxResults,
          maxDepth,
        });
      },
    },
    {
      name: 'search_all_devices',
      description: '并发搜索所有在线且已配对设备（或指定设备）开放目录中的文件，汇总结果并隔离单台设备超时或失败。',
      write: false,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词（1–200 字符）' },
          device: { type: 'string', description: '可选：仅搜索指定设备（deviceId、IP 或名称）' },
          mode: { type: 'string', enum: ['name', 'content', 'both'], description: '搜索范围：name / content / both（默认 name）' },
          caseSensitive: { type: 'boolean', description: '是否区分大小写（默认 false）' },
          maxResults: { type: 'integer', description: '总结果上限（默认 80，最大 200）' },
          maxDepth: { type: 'integer', description: '最大目录递归深度（默认 8，最大 16）' },
        },
        required: ['query'],
      },
      handler: async ({ query, device, mode = 'name', caseSensitive = false, maxResults = 80, maxDepth = 8 }) => {
        const remoteFs = getRemoteFs();
        if (!remoteFs) throw new Error('远程文件服务未初始化');
        const peers = device
          ? [peerDir.resolveTrustedOnline(device)]
          : peerDir.listTrustedOnline();
        if (!peers.length) {
          return {
            ok: true,
            query: String(query || '').trim(),
            mode,
            totalMatches: 0,
            truncated: false,
            devices: [],
            matches: [],
            note: '当前没有在线且已配对的设备',
          };
        }
        return remoteFs.searchAllDevices(peers, {
          query,
          mode,
          caseSensitive,
          maxResults,
          maxDepth,
        });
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
        const target = peerDir.resolveTrustedOnline(device);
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
        const target = peerDir.resolveTrustedOnline(device);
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
        const target = peerDir.resolveTrustedOnline(device);
        return remoteFs.uploadLocalFile(target, rootId, relPath, path.resolve(String(localPath || '')));
      },
    },
    {
      name: 'p2p_send_file',
      description: '向已配对在线设备发起 P2P 文件发送（对端需在界面确认接收，或已开启自动接收）。',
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
        const target = peerDir.resolveTrustedOnline(device);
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
  ];
}

module.exports = { createFileTools };
