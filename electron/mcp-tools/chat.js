const { URLSearchParams } = require('url');

function createChatTools({
  peerDir,
  getLocalDevice = () => null,
  getChatInfo = () => null,
  getChatPort = () => 7890,
  getTaskManager,
  getLogBuffer = () => [],
  peerFetchImpl,
} = {}) {
  function resolveChatTarget(host) {
    const chatInfo = getChatInfo?.();
    if (!host && chatInfo?.port) {
      return {
        baseUrl: `http://127.0.0.1:${chatInfo.port}`,
        token: chatInfo.issueLocalSession?.() || '',
        local: true,
      };
    }
    if (host) {
      const raw = String(host).trim();
      let baseUrl = '';
      if (/^https?:\/\//i.test(raw)) {
        baseUrl = raw.replace(/\/+$/, '');
      } else if (raw.includes(':')) {
        baseUrl = `http://${raw}`;
      } else {
        baseUrl = `http://${raw}:${getChatPort?.() || 7890}`;
      }
      return { baseUrl, token: '', local: false };
    }
    const chatPeer = peerDir.listRaw().find((d) => d.presence?.online && d.services?.chat && d.network?.preferredAddress);
    if (!chatPeer) throw new Error('未找到可用的群聊主机，请先开启 Windows 端群聊或显式传入 host');
    return {
      baseUrl: `http://${chatPeer.network.preferredAddress}:${chatPeer.services.chat.port || 7890}`,
      token: '',
      local: false,
    };
  }

  return [
    {
      name: 'chat_history',
      description: '只读查询本机或局域网 InnerBridge 群聊的最近消息与附件清单（支持关键字筛选）。',
      write: false,
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: '返回消息条数（默认 30，最大 100）' },
          query: { type: 'string', description: '可选：按消息文本或附件名筛选' },
          host: { type: 'string', description: '可选：指定群聊主机 IP 或 http://host:port；省略时自动选择本机或发现的群聊主机' },
        },
      },
      handler: async ({ limit = 30, query = '', host } = {}) => {
        const { baseUrl, token } = resolveChatTarget(host);
        const maxLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 30)));
        const params = new URLSearchParams({ limit: String(maxLimit) });
        const q = String(query || '').trim();
        if (q) params.set('q', q);
        const headers = {};
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await peerFetchImpl(`${baseUrl}/api/msg?${params.toString()}`, { headers });
        const data = await res.json().catch(() => ({}));
        if (res.status === 401 || data?.code === 'CHAT_ACCESS_REQUIRED') {
          throw new Error('目标群聊为受限模式，需要访问码，暂不支持通过 MCP 无码读取历史消息');
        }
        if (!res.ok) throw new Error(data?.error || `读取群聊历史失败（HTTP ${res.status}）`);
        const list = Array.isArray(data.messages) ? data.messages : [];
        return {
          host: baseUrl,
          count: list.length,
          messages: list.map((m) => ({
            id: m.id,
            nick: m.nick,
            text: m.text || '',
            ts: m.ts,
            image: m.image || null,
            file: m.file || null,
            reply: m.reply || null,
          })),
        };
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

        const { baseUrl, token, local: isLocal } = resolveChatTarget(host);
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await peerFetchImpl(`${baseUrl}/api/msg`, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!isLocal && (res.status === 401 || data?.code === 'CHAT_ACCESS_REQUIRED')) {
          throw new Error('目标群聊为受限模式，需要访问码，暂不支持通过 MCP 无码发送');
        }
        if (!res.ok) throw new Error(data?.error || `发送群聊消息失败（HTTP ${res.status}）`);
        return data;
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
  ];
}

module.exports = { createChatTools };
