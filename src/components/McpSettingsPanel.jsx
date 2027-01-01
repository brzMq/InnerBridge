import React, { useEffect, useState } from 'react';

export default function McpSettingsPanel() {
  const [info, setInfo] = useState(null);
  const [portInput, setPortInput] = useState('7893');
  const [token, setToken] = useState('');
  const [revealToken, setRevealToken] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const applyStatus = (next) => {
    setInfo(next);
    if (next?.configuredPort) setPortInput(String(next.configuredPort));
  };

  useEffect(() => {
    window.api.mcp?.status?.()
      .then(applyStatus)
      .catch(() => setError('无法读取 MCP 服务状态'));
  }, []);

  const updateConfig = async (patch, okMsg = '') => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const next = await window.api.mcp.configure(patch);
      applyStatus(next);
      if (okMsg) setMessage(okMsg);
    } catch (failure) {
      setError(failure.message || '保存 MCP 配置失败');
    } finally {
      setBusy(false);
    }
  };

  const ensureToken = async () => {
    if (token) return token;
    const value = await window.api.mcp.getToken();
    setToken(value || '');
    return value || '';
  };

  const copyText = async (text, label) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setMessage(`已复制${label}`);
  };

  const handleReveal = async () => {
    setError('');
    try {
      if (!revealToken) await ensureToken();
      setRevealToken((v) => !v);
    } catch (failure) {
      setError(failure.message || '无法读取访问令牌');
    }
  };

  const handleCopyToken = async () => {
    setError('');
    try {
      const value = await ensureToken();
      await copyText(value, '访问令牌');
    } catch (failure) {
      setError(failure.message || '复制访问令牌失败');
    }
  };

  const handleRotate = async () => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const res = await window.api.mcp.rotateToken();
      setToken(res?.token || '');
      setRevealToken(true);
      setMessage('已重新生成访问令牌，旧令牌立即失效。');
    } catch (failure) {
      setError(failure.message || '重置令牌失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCopySnippet = async (kind) => {
    setError('');
    try {
      const snippets = await window.api.mcp.snippets();
      if (kind === 'http') await copyText(snippets.httpConfigJson, ' Streamable HTTP 配置');
      else await copyText(snippets.stdioConfigJson, ' stdio 桥接配置');
    } catch (failure) {
      setError(failure.message || '生成客户端配置失败');
    }
  };

  if (!info) return null;
  const tools = info.tools || [];
  const readCount = tools.filter((t) => !t.write).length;
  const writeCount = tools.filter((t) => t.write).length;

  return <section className="settings-section">
    <div className="settings-section-head">
      <h3>MCP 服务（AI 助手接入）</h3>
      <span className={`badge ${info.running ? 'ok' : 'warn'}`}>{info.running ? `运行中 · ${info.url}` : '未启动'}</span>
      <span className="hint">仅监听本机回环地址 127.0.0.1（需 Bearer 令牌）</span>
    </div>
    <label className="settings-check-row">
      <input
        type="checkbox"
        checked={Boolean(info.enabled)}
        disabled={busy}
        onChange={(event) => updateConfig({ enabled: event.target.checked }, event.target.checked ? 'MCP 服务已启用' : 'MCP 服务已关闭')}
      />
      <span>启用本机 MCP 服务（供阿序、Pi、Claude Code、Cursor 等接入）</span>
    </label>
    <label className="settings-check-row">
      <input
        type="checkbox"
        checked={Boolean(info.allowWrite)}
        disabled={busy}
        onChange={(event) => updateConfig({ allowWrite: event.target.checked }, event.target.checked ? '已允许写操作工具' : '已切换为仅只读工具')}
      />
      <span>允许写操作工具（下载/上传远程文件、发起 P2P 发送、发送群聊、远程唤醒）</span>
    </label>
    <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
      <button type="button" className="btn small" disabled={busy} onClick={() => handleCopySnippet('http')}>复制 HTTP 配置</button>
      <button type="button" className="btn small" disabled={busy} onClick={() => handleCopySnippet('stdio')}>复制 stdio 配置</button>
      <button type="button" className="btn small" disabled={busy} onClick={handleCopyToken}>复制令牌</button>
    </div>
    <details className="settings-details">
      <summary>端口、令牌管理与工具清单（端口 {info.configuredPort} · {readCount} 只读 / {writeCount} 写）</summary>
      <div className="settings-details-body">
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <label className="row" style={{ gap: 6 }}>
            <span>监听端口</span>
            <input
              className="text-input"
              type="number"
              min="1024"
              max="65535"
              style={{ width: 96 }}
              value={portInput}
              disabled={busy}
              onChange={(e) => setPortInput(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="btn small"
            disabled={busy}
            onClick={() => updateConfig({ port: Number(portInput) }, 'MCP 端口已更新')}
          >
            应用端口
          </button>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <span className="hint">访问令牌：</span>
          <code className="mono">{revealToken && token ? token : 'mcp_••••••••••••••••••••••••••••••••'}</code>
          <button type="button" className="btn small" disabled={busy} onClick={handleReveal}>{revealToken ? '隐藏' : '显示'}</button>
          <button type="button" className="btn small" disabled={busy} onClick={handleRotate}>重置令牌</button>
        </div>
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <button type="button" className="btn small" onClick={() => setShowTools((v) => !v)}>
            {showTools ? '收起工具清单' : `查看工具清单（${readCount} 只读 / ${writeCount} 写）`}
          </button>
        </div>
        {showTools && (
          <div className="cache-usage" style={{ marginTop: 4 }}>
            {tools.map((tool) => (
              <p key={tool.name} style={{ margin: '4px 0' }}>
                <code className="mono">{tool.name}</code>{' '}
                <span className={`badge ${tool.write ? 'warn' : 'ok'}`}>{tool.write ? '写操作' : '只读'}</span>{' '}
                <span className="hint">{tool.description}</span>
              </p>
            ))}
          </div>
        )}
        <p className="hint">默认关闭且仅暴露只读工具。不暴露解除配对、TLS 策略、SMB 共享密码等高危管理操作。</p>
      </div>
    </details>
    {info.error && <p role="alert" className="warn-text">{info.error}</p>}
    {error && <p role="alert" className="warn-text">{error}</p>}
    {message && <p className="hint" style={{ color: 'var(--ok, #16a34a)' }}>{message}</p>}
  </section>;
}
