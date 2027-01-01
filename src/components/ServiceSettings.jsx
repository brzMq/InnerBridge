import React, { useEffect, useState } from 'react';

import { networkContext, serviceRequirements } from '../../core/service-access.mjs';

const routeLabels = { local: '仅本机', lan: '需要局域网', overlay: '无需同一局域网', app: '局域网或 EasyTier', system: '局域网或 TUN' };

function ServiceAccess({ sys, overlay }) {
  const [addresses, setAddresses] = useState(sys.ips || []);
  const [permission, setPermission] = useState('all');
  const [route, setRoute] = useState('all');
  useEffect(() => {
    let active = true;
    const update = () => window.api.device.info().then(local => {
      if (active) setAddresses(local.network?.addresses || []);
    }).catch(console.error);
    update();
    const timer = globalThis.setInterval(update, 10000);
    return () => { active = false; globalThis.clearInterval(timer); };
  }, []);
  const network = networkContext(addresses, overlay);
  const rows = serviceRequirements(sys, network).filter(item =>
    (permission === 'all' || item.admin === (permission === 'admin')) &&
    (route === 'all' || (route === 'lan' ? item.route === 'lan' : item.route !== 'lan')));
  return <section className="service-access">
    <div className="access-head">
      <h3>权限与网络</h3>
      <select className="text-input" aria-label="按权限筛选" value={permission} onChange={e => setPermission(e.target.value)}>
        <option value="all">所有权限</option><option value="standard">普通权限</option><option value="admin">需要管理员授权</option>
      </select>
      <select className="text-input" aria-label="按网络筛选" value={route} onChange={e => setRoute(e.target.value)}>
        <option value="all">所有网络</option><option value="lan">需要局域网</option><option value="other">无需同一局域网</option>
      </select>
    </div>
    <p className="hint">{network.lan ? '检测到局域网接口' : '未检测到局域网接口'} · {network.connected ? 'EasyTier ' + network.mode + ' · ' + network.peers.length + ' 台对端' : 'EasyTier 未连接'}。接口状态仅表示网络条件，实际连接还取决于对端、配对和服务端口。</p>
    {rows.map(item => <div className="access-row" key={item.label}>
      <strong>{item.label}</strong><span>{item.admin ? '管理员授权' : '普通权限'}</span>
      <span>{routeLabels[item.route]}</span><span className={item.ready ? 'access-ready' : ''}>{item.state}</span>
    </div>)}
    {!rows.length && <p className="hint">没有同时符合这两项条件的服务。</p>}
  </section>;
}

const SERVICES = [
  { key: 'discovery', label: '设备发现', proto: 'UDP', port: 49321, desc: '局域网内发现运行 InnerBridge 的设备（只广播自身，不主动扫描）' },
  { key: 'chat', label: '群聊 / 共享清单', proto: 'TCP', port: 7890, desc: '群聊服务与共享清单接口（Windows 端提供）' },
  { key: 'pairing', label: '安全配对', proto: 'TCP', port: 7891, desc: '设备配对与解除配对消息' },
  { key: 'sync', label: '文件同步', proto: 'TCP', port: 7892, desc: '主从文件同步（从端任务监听此端口）' },
  { key: 'transfer', label: '原生传输', proto: 'TCP', port: 49152, desc: 'P2P 文件传输，端口被占用时自动回退' },
];

const find = (key) => SERVICES.find((s) => s.key === key) || { label: key };

function NotificationPreferences() {
  const [preferences, setPreferences] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    window.api.notifications.preferences().then(setPreferences).catch(() => setError('无法读取通知设置'));
  }, []);
  const toggle = async (key, enabled) => {
    setBusy(true);
    setError('');
    try { setPreferences(await window.api.notifications.setPreferences({ ...preferences, [key]: enabled })); }
    catch { setError('无法保存通知设置'); }
    finally { setBusy(false); }
  };
  return <fieldset className="settings notification-preferences">
    <legend>桌面通知</legend>
    <p className="hint">应用失去焦点时发送系统通知。成功结果保留在消息中心。</p>
    {preferences && Object.entries({ pairing: '配对请求', receive: '文件接收请求', failure: '传输和同步失败', sync: '同步邀请和批量确认', chat: '群聊新消息' }).map(([key, label]) => (
      <label key={key}><input type="checkbox" checked={preferences[key]} disabled={busy} onChange={(event) => toggle(key, event.target.checked)} /> {label}</label>
    ))}
    {error && <p className="warn-text" role="alert">{error}</p>}
  </fieldset>;
}

function ChatAccessSettings() {
  const [state, setState] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => { window.api.chat.getAccessSettings().then(setState).catch(() => {}); }, []);
  const save = async (mode, rotate = false) => {
    setError('');
    try {
      const result = await window.api.chat.setAccessSettings({ mode, rotate });
      if (!result.ok) throw new Error(result.error);
      setState(result);
    } catch (failure) { setError(failure.message); }
  };
  if (!state?.supported) return null;
  return <fieldset className="settings notification-preferences">
    <legend>群聊访问</legend>
    <label>模式 <select className="text-input" value={state.mode} onChange={(event) => save(event.target.value)}>
      <option value="open">开放群聊</option><option value="restricted">受限群聊</option>
    </select></label>
    {state.mode === 'restricted' && <p className="row">访问码 <code className="mono">{state.code}</code><button className="btn small" onClick={() => save('restricted', true)}>生成新码</button></p>}
    <p className="hint">手机扫码打开群聊地址，受限模式需另行输入访问码。更换访问码会使旧会话失效。</p>
    {error && <p role="alert" className="warn-text">{error}</p>}
  </fieldset>;
}

function TlsSecuritySettings() {
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    window.api.security?.tlsInfo?.().then(setInfo).catch(() => setError('无法读取 TLS 加密状态'));
  }, []);
  const toggleRequire = async (checked) => {
    setBusy(true);
    setError('');
    try {
      const next = await window.api.security.setTlsPolicy({ requireTls: checked });
      setInfo(next);
    } catch (failure) {
      setError(failure.message || '无法保存加密策略');
    } finally {
      setBusy(false);
    }
  };
  if (!info) return null;
  return <fieldset className="settings notification-preferences">
    <legend>传输加密（TLS）</legend>
    <p className="row">
      <span className={`badge ${info.enabled ? 'ok' : 'warn'}`}>{info.enabled ? '证书已启用' : '未启用'}</span>
      {info.validTo && <span className="hint">有效期至：{new Date(info.validTo).toLocaleDateString()}</span>}
    </p>
    {info.certFingerprint && (
      <p className="hint" style={{ overflowWrap: 'anywhere' }}>
        证书指纹：<code className="mono">{info.certFingerprint}</code>
      </p>
    )}
    <label>
      <input type="checkbox" checked={Boolean(info.requireTls)} disabled={busy || !info.enabled} onChange={(event) => toggleRequire(event.target.checked)} />
      {' '}强制加密传输（拒绝明文 HTTP 连接，即时生效）
    </label>
    <p className="hint">配对、P2P 传输、文件同步和远程文件浏览器会自动使用与 Ed25519 身份绑定的自签 TLS 证书与指纹固定（Pinning）。群聊（7890）保持 HTTP 以便手机浏览器扫码访问。</p>
    {error && <p role="alert" className="warn-text">{error}</p>}
  </fieldset>;
}

function McpServerSettings() {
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

  return <fieldset className="settings notification-preferences">
    <legend>MCP 服务（AI 助手接入）</legend>
    <p className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
      <span className={`badge ${info.running ? 'ok' : 'warn'}`}>{info.running ? `运行中 · ${info.url}` : '未启动'}</span>
      <span className="hint">仅监听本机回环地址 127.0.0.1（需 Bearer 令牌）</span>
    </p>
    <label>
      <input
        type="checkbox"
        checked={Boolean(info.enabled)}
        disabled={busy}
        onChange={(event) => updateConfig({ enabled: event.target.checked }, event.target.checked ? 'MCP 服务已启用' : 'MCP 服务已关闭')}
      />
      {' '}启用本机 MCP 服务（供阿序、Pi、Claude Code、Cursor 等接入）
    </label>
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
        className="btn small"
        disabled={busy}
        onClick={() => updateConfig({ port: Number(portInput) }, 'MCP 端口已更新')}
      >
        应用端口
      </button>
    </div>
    <label>
      <input
        type="checkbox"
        checked={Boolean(info.allowWrite)}
        disabled={busy}
        onChange={(event) => updateConfig({ allowWrite: event.target.checked }, event.target.checked ? '已允许写操作工具' : '已切换为仅只读工具')}
      />
      {' '}允许写操作工具（下载/上传远程文件、发起 P2P 发送、发送群聊、远程唤醒）
    </label>
    <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
      <span className="hint">访问令牌：</span>
      <code className="mono">{revealToken && token ? token : 'mcp_••••••••••••••••••••••••••••••••'}</code>
      <button className="btn small" disabled={busy} onClick={handleReveal}>{revealToken ? '隐藏' : '显示'}</button>
      <button className="btn small" disabled={busy} onClick={handleCopyToken}>复制令牌</button>
      <button className="btn small" disabled={busy} onClick={handleRotate}>重置令牌</button>
    </div>
    <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
      <button className="btn small" disabled={busy} onClick={() => handleCopySnippet('http')}>复制 HTTP 配置</button>
      <button className="btn small" disabled={busy} onClick={() => handleCopySnippet('stdio')}>复制 stdio 配置</button>
      <button className="btn small" onClick={() => setShowTools((v) => !v)}>
        {showTools ? '收起工具清单' : `查看工具清单（${readCount} 只读 / ${writeCount} 写）`}
      </button>
    </div>
    {showTools && (
      <div className="cache-usage" style={{ marginTop: 8 }}>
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
    {info.error && <p role="alert" className="warn-text">{info.error}</p>}
    {error && <p role="alert" className="warn-text">{error}</p>}
    {message && <p className="hint" style={{ color: 'var(--ok, #16a34a)' }}>{message}</p>}
  </fieldset>;
}

function CacheSettings() {
  const [stats, setStats] = useState(null);
  const [limits, setLimits] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const apply = (value) => { setStats(value); setLimits(value.limits); };
  useEffect(() => { window.api.cache.stats().then(apply).catch(() => setError('无法读取缓存用量')); }, []);
  const run = async (operation) => {
    setBusy(true);
    setError('');
    try { apply(await operation()); }
    catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  };
  const mib = (bytes) => `${((bytes || 0) / 1048576).toFixed(1)} MiB`;
  return <fieldset className="settings notification-preferences">
    <legend>缓存配额与清理</legend>
    <p className="hint">0 表示不限额。孤立群聊附件和失效的 P2P 暂存保留 24 小时，同步历史版本保留 30 天。</p>
    {stats && limits && <>
      <div className="cache-limits">{Object.entries({ chat: '群聊附件', transfer: 'P2P 接收暂存', versions: '同步版本（每目录）' }).filter(([key]) => key !== 'chat' || stats.chat).map(([key, label]) =>
        <label key={key}>{label}<input className="text-input" type="number" min="0" max="1048576" value={limits[key]} onChange={(event) => setLimits({ ...limits, [key]: event.target.value })} /> MiB</label>)}</div>
      <div className="cache-usage">
        {stats.chat && <p>群聊附件 {mib(stats.chat.used)} · 未引用 {mib(stats.chat.orphaned)} · 上传预留 {mib(stats.chat.reserved)}</p>}
        {stats.transfer && <p>P2P 暂存 {mib(stats.transfer.used)} · 接收预留 {mib(stats.transfer.reserved)}</p>}
        {stats.versions.rows.map((row) => <p key={row.root}>历史版本 {row.error || mib(row.used)} · <code>{row.root}</code></p>)}
      </div>
      <div className="row">
        <button className="btn small" disabled={busy} onClick={() => run(() => window.api.cache.stats())}>刷新用量</button>
        <button className="btn small" disabled={busy} onClick={() => run(() => window.api.cache.sweep())}>清理到期缓存</button>
        <button className="btn small primary" disabled={busy} onClick={() => run(() => window.api.cache.setLimits(Object.fromEntries(Object.entries(limits).map(([key, value]) => [key, Number(value)]))))}>保存配额</button>
      </div>
    </>}
    {error && <p role="alert" className="warn-text">{error}</p>}
  </fieldset>;
}

export default function ServiceSettings({ sys, overlay }) {
  const [ports, setPorts] = useState(null);
  const [health, setHealth] = useState(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const scan = () => window.api.services?.health?.().then(setHealth).catch(() => setMessage('健康检查失败，请重试。'));

  useEffect(() => {
    const defaults = Object.fromEntries(SERVICES.map((s) => [s.key, s.port]));
    const load = window.api.services?.ports?.();
    if (!load) {
      setPorts(defaults);
      setMessage('当前运行版本未提供端口配置 IPC，已显示默认端口；请重启开发服务。');
    } else {
      load.then(setPorts).catch(() => { setPorts(defaults); setMessage('端口配置读取失败，已显示默认端口。'); });
    }
    scan();
  }, []);

  const save = async () => {
    if (!window.api.services?.setPorts) { setMessage('当前运行版本不支持保存端口配置，请重启开发服务。'); return; }
    setBusy(true);
    const result = await window.api.services.setPorts(ports);
    setBusy(false);
    setMessage(result.ok ? '端口配置已保存，请重启应用后生效。' : '端口配置保存失败。');
    scan();
  };

  if (!ports) return <section className="settings app-page-surface"><p>正在读取服务配置…</p></section>;

  const healthByName = Object.fromEntries((health?.services || []).map((item) => [item.name, item]));
  const healthyCount = (health?.services || []).filter((item) => item.state === 'healthy').length;
  const occupiedCount = (health?.services || []).filter((item) => item.state === 'occupied').length;

  return (
    <section className="service-settings app-page-surface">
      <div className="service-settings-hero">
        <div>
          <h2>服务设置</h2>
          <p>管理 InnerBridge 的设备发现、安全配对、群聊、同步和点对点传输端口。</p>
        </div>
        <button className="btn" onClick={scan}>重新检测</button>
      </div>

      <div className="service-overview">
        <div><span className="service-overview-icon ok">✓</span><span><strong>{healthyCount}</strong><small>运行中的服务</small></span></div>
        <div><span className={`service-overview-icon ${occupiedCount ? 'warn' : ''}`}>!</span><span><strong>{occupiedCount}</strong><small>需要处理的端口</small></span></div>
        <div><span className="service-overview-icon">⌁</span><span><strong>仅本机</strong><small>检测不扫描局域网</small></span></div>
      </div>

      <ServiceAccess sys={sys} overlay={overlay} />
      <NotificationPreferences />
      <TlsSecuritySettings />
      <McpServerSettings />
      <ChatAccessSettings />
      <CacheSettings />

      <div className="service-section-head"><div><h3>功能服务</h3><p>端口需要与对端配置一致；修改后重启应用生效。</p></div></div>
      <div className="service-card-grid">
        {SERVICES.map((meta) => {
          const item = healthByName[meta.key];
          const stateLabel = item?.state === 'healthy' ? '运行正常' : item?.state === 'occupied' ? '端口冲突' : item ? '未运行' : '等待检测';
          return (
            <article className={`service-card ${item?.state || ''}`} key={meta.key}>
              <div className="service-card-head">
                <span className="service-card-icon">{meta.key === 'discovery' ? '⌁' : meta.key === 'chat' ? '◌' : meta.key === 'pairing' ? '◇' : meta.key === 'sync' ? '↕' : '⇄'}</span>
                <div><strong>{meta.label}</strong><span>{meta.proto} 服务</span></div>
                <em><i />{stateLabel}</em>
              </div>
              <p>{meta.desc}</p>
              <label className="service-port-input"><span>监听端口</span><div><small>:</small><input aria-label={`${meta.label}端口`} type="number" min="1" max="65535" value={ports[meta.key] ?? meta.port} onChange={(e) => setPorts({ ...ports, [meta.key]: e.target.value })} /></div></label>
              {item?.state === 'occupied' && item.suggestedPort && <button className="service-suggestion" onClick={() => setPorts({ ...ports, [meta.key]: item.suggestedPort })}>端口已被其他程序占用，改用建议端口 {item.suggestedPort}</button>}
            </article>
          );
        })}
      </div>

      <div className="service-settings-footer">
        <div><strong>应用新的端口配置</strong><span>保存不会中断当前服务，重启 InnerBridge 后统一生效。</span>{message && <em>{message}</em>}</div>
        <button className="btn primary" disabled={busy} onClick={save}>{busy ? '保存中…' : '保存配置'}</button>
      </div>
    </section>
  );
}
