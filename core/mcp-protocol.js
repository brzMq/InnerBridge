/* global module */
const MCP_PROTOCOL_VERSION = '2025-03-26';
const MCP_DEFAULT_PORT = 7893;
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2025-06-18', '2024-11-05'];

function rpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: err };
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function formatToolResult(value) {
  if (
    value &&
    typeof value === 'object' &&
    Array.isArray(value.content)
  ) {
    return {
      content: value.content,
      isError: Boolean(value.isError),
    };
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return {
    content: [{ type: 'text', text }],
    isError: false,
  };
}

function createMcpDispatcher({
  serverInfo = { name: 'InnerBridge', version: '0.2.0' },
  tools = [],
  allowWrite = () => false,
  onCall = () => {},
} = {}) {
  const toolMap = new Map();
  for (const tool of tools) {
    if (tool?.name) toolMap.set(tool.name, tool);
  }

  function listTools() {
    const canWrite = Boolean(allowWrite());
    return tools
      .filter((t) => !t.write || canWrite)
      .map((t) => ({
        name: t.name,
        description: t.description || '',
        inputSchema: t.inputSchema || { type: 'object', properties: {} },
      }));
  }

  function listAllTools() {
    return tools.map((t) => ({
      name: t.name,
      description: t.description || '',
      write: Boolean(t.write),
      inputSchema: t.inputSchema || { type: 'object', properties: {} },
    }));
  }

  async function handleSingle(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return rpcError(null, -32600, 'Invalid Request');
    }
    const isNotification = item.id === undefined;
    if (item.jsonrpc !== '2.0' || typeof item.method !== 'string') {
      return rpcError(item.id ?? null, -32600, 'Invalid Request');
    }
    const { id, method, params } = item;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled' || method.startsWith('notifications/')) {
      return null;
    }

    if (method === 'initialize') {
      if (isNotification) return null;
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : MCP_PROTOCOL_VERSION;
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo,
      });
    }

    if (method === 'ping') {
      return isNotification ? null : rpcResult(id, {});
    }

    if (method === 'tools/list') {
      return isNotification ? null : rpcResult(id, { tools: listTools() });
    }

    if (method === 'tools/call') {
      if (isNotification) return null;
      const name = typeof params?.name === 'string' ? params.name : '';
      const tool = toolMap.get(name);
      if (!tool) {
        return rpcError(id, -32602, `Unknown tool: ${name}`);
      }
      if (tool.write && !allowWrite()) {
        try {
          onCall({ tool: tool.name, write: true, ok: false, blocked: true, durationMs: 0 });
        } catch { /* ignore */ }
        return rpcResult(id, {
          content: [{
            type: 'text',
            text: `工具 ${tool.name} 属于写操作，当前未启用写权限。请在 InnerBridge「服务设置 → MCP 服务」中开启「允许写操作」。`,
          }],
          isError: true,
        });
      }
      const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? params.arguments
        : {};
      const start = Date.now();
      try {
        const value = await tool.handler(args);
        const durationMs = Date.now() - start;
        try {
          onCall({ tool: tool.name, write: Boolean(tool.write), ok: true, durationMs });
        } catch { /* ignore */ }
        return rpcResult(id, formatToolResult(value));
      } catch (err) {
        const durationMs = Date.now() - start;
        const message = String(err?.message || err);
        try {
          onCall({ tool: tool.name, write: Boolean(tool.write), ok: false, error: message, durationMs });
        } catch { /* ignore */ }
        return rpcResult(id, {
          content: [{ type: 'text', text: message }],
          isError: true,
        });
      }
    }

    if (isNotification) return null;
    return rpcError(id, -32601, `Method not found: ${method}`);
  }

  async function handleMessage(msg) {
    if (Array.isArray(msg)) {
      if (msg.length === 0) {
        return rpcError(null, -32600, 'Invalid Request');
      }
      const out = [];
      for (const item of msg) {
        const res = await handleSingle(item);
        if (res !== null) out.push(res);
      }
      return out.length ? out : null;
    }
    return handleSingle(msg);
  }

  return {
    listTools,
    listAllTools,
    handleMessage,
  };
}

function buildClientSnippets({ port = MCP_DEFAULT_PORT, token = '', stdioScriptPath = '' } = {}) {
  const httpUrl = `http://127.0.0.1:${port}/mcp`;
  const httpConfig = {
    mcpServers: {
      innerbridge: {
        url: httpUrl,
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    },
  };
  const stdioConfig = {
    mcpServers: {
      innerbridge: {
        command: 'node',
        args: stdioScriptPath ? [stdioScriptPath] : ['electron/mcp-stdio.js'],
        env: {
          INNERBRIDGE_MCP_URL: httpUrl,
          INNERBRIDGE_MCP_TOKEN: token,
        },
      },
    },
  };
  return {
    httpUrl,
    httpConfigJson: JSON.stringify(httpConfig, null, 2),
    stdioConfigJson: JSON.stringify(stdioConfig, null, 2),
  };
}

module.exports = {
  MCP_PROTOCOL_VERSION,
  MCP_DEFAULT_PORT,
  SUPPORTED_PROTOCOL_VERSIONS,
  createMcpDispatcher,
  buildClientSnippets,
};
