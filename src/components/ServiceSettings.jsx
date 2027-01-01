import React, { useEffect, useState } from 'react';
import McpServerSettings from './McpSettingsPanel.jsx';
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
  return <section className="settings-section service-access-flat">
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
    <div className="access-list">
      {rows.map(item => <div className="access-row" key={item.label}>
        <strong>{item.label}</strong><span>{item.admin ? '管理员授权' : '普通权限'}</span>
        <span>{routeLabels[item.route]}</span><span className={item.ready ? 'access-ready' : ''}>{item.state}</span>
      </div>)}
    </div>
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
  return <section className="settings-section">
    <h3>桌面通知</h3>
    <p className="hint">应用失去焦点时发送系统通知。成功结果保留在消息中心。</p>
    <div className="settings-check-group">
      {preferences && Object.entries({ pairing: '配对请求', receive: '文件接收请求', failure: '传输和同步失败', sync: '同步邀请和批量确认', chat: '群聊新消息' }).map(([key, label]) => (
        <label key={key}><input type="checkbox" checked={preferences[key]} disabled={busy} onChange={(event) => toggle(key, event.target.checked)} /> {label}</label>
      ))}
    </div>
    {error && <p className="warn-text" role="alert">{error}</p>}
  </section>;
}

const TRUST_TTL_OPTIONS = [
  { value: 0, label: '长期有效' },
  { value: 30 * 24 * 60 * 60 * 1000, label: '30 天' },
  { value: 7 * 24 * 60 * 60 * 1000, label: '7 天' },
  { value: 24 * 60 * 60 * 1000, label: '24 小时（1 天）' },
  { value: 60 * 60 * 1000, label: '1 小时（临时）' },
];

function ChatAccessSettings() {
  const [state, setState] = useState(null);
  const [qr, setQr] = useState('');
  const [pairCode, setPairCode] = useState('');
  const [trustTtlMs, setTrustTtlMs] = useState(0);
  const [showQr, setShowQr] = useState(false);
  const [selectedUrl, setSelectedUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState('');
  const [error, setError] = useState('');

  const load = () => window.api.mobile?.getSettings?.()
    .then((next) => {
      if (!next) return;
      setState(next);
      setSelectedUrl((cur) => cur && (next.accessUrls || []).some((u) => u.url === cur) ? cur : (next.accessUrls?.[0]?.url || next.lanUrl || ''));
    })
    .catch(() => window.api.chat.getAccessSettings().then(setState).catch(() => {}));

  useEffect(() => { load(); }, []);

  const copy = (text, key) => {
    if (!text) return;
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    globalThis.setTimeout(() => setCopiedKey((cur) => (cur === key ? '' : cur)), 1500);
  };

  const saveAccess = async (mode, rotate = false) => {
    setBusy(true);
    setError('');
    try {
      const result = await window.api.chat.setAccessSettings({ mode, rotate });
      if (!result.ok) throw new Error(result.error);
      await load();
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  };

  const updateMobile = async (patch) => {
    if (!window.api.mobile?.setSettings) return;
    setBusy(true);
    setError('');
    try { setState(await window.api.mobile.setSettings(patch)); }
    catch (failure) { setError(failure.message || '保存移动工作台设置失败'); }
    finally { setBusy(false); }
  };

  const pickDir = async () => {
    setBusy(true);
    setError('');
    try { setState(await window.api.mobile.selectReceiveDir()); }
    catch (failure) { setError(failure.message || '选择目录失败'); }
    finally { setBusy(false); }
  };

  const refreshQr = async (url, ttlMs = trustTtlMs) => {
    const invite = await window.api.mobile?.createInvite?.({ url, trustTtlMs: ttlMs }).catch(() => null);
    setQr(invite?.qr || '');
    setPairCode(invite?.pairCode || '');
  };

  const toggleQr = async () => {
    if (!showQr) await refreshQr(selectedUrl || state?.lanUrl || '', trustTtlMs);
    setShowQr((v) => !v);
  };

  if (!state?.supported) return null;
  const recentUploads = state.recent?.uploads || [];
  const recentTexts = state.recent?.texts || [];
  const trustedMobileCount = (state.onlineClients || []).length;
  const onlineMobile = (state.onlineClients || []).filter((c) => c.online).length;
  const activeUrl = selectedUrl || state.lanUrl || '';
  const accessUrls = state.accessUrls || [];
  const fmtPairCode = (code) => {
    const s = String(code || '').replace(/\s+/g, '');
    return s.length === 6 ? `${s.slice(0, 3)} ${s.slice(3)}` : s;
  };

  return <section className="settings-section">
    <div className="settings-section-head">
      <h3>移动工作台与群聊访问</h3>
      <span className="badge ok">仅可信设备可接入</span>
      {trustedMobileCount > 0 && (
        <span className="badge neutral">{onlineMobile}/{trustedMobileCount} 台手机在线</span>
      )}
    </div>
    <p className="hint">只有经扫码/一次性配对码验证或您在「设备中心」批准的移动设备，以及已配对的桌面设备才能接入本机服务（macOS 与 Windows 均支持）。</p>

    <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
      <label className="settings-inline-field">未配对桌面群聊模式 <select className="text-input" disabled={busy} value={state.mode} onChange={(event) => saveAccess(event.target.value)}>
        <option value="open">拒绝未配对（推荐）</option>
        <option value="restricted">允许凭 8 位访问码临时加入</option>
      </select></label>
      {state.mode === 'restricted' && (
        <>
          <code className="mono">{state.code}</code>
          <button type="button" className="btn small" disabled={busy} onClick={() => saveAccess('restricted', true)}>生成新码</button>
        </>
      )}
      {activeUrl && (
        <button type="button" className="btn small ghost" onClick={() => copy(activeUrl, 'url')}>
          {copiedKey === 'url' ? '已复制地址' : '复制地址'}
        </button>
      )}
      <button type="button" className="btn small" onClick={toggleQr}>
        {showQr ? '隐藏配对二维码' : '添加可信手机'}
      </button>
    </div>

    {showQr && (
      <div className="mobile-connect-ways">
        <div className="row" style={{ flexWrap: 'wrap', gap: 12 }}>
          {accessUrls.length > 1 && (
            <label className="settings-inline-field">
              接入地址
              <select
                className="text-input"
                value={activeUrl}
                onChange={(e) => { setSelectedUrl(e.target.value); refreshQr(e.target.value, trustTtlMs); }}
              >
                {accessUrls.map((u) => (
                  <option key={u.url} value={u.url}>{u.label} — {u.url}</option>
                ))}
              </select>
            </label>
          )}
          <label className="settings-inline-field">
            授权有效期
            <select
              className="text-input"
              value={trustTtlMs}
              onChange={(e) => {
                const nextTtl = Number(e.target.value) || 0;
                setTrustTtlMs(nextTtl);
                refreshQr(activeUrl, nextTtl);
              }}
            >
              {TRUST_TTL_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </label>
        </div>
        <div className="mobile-qr-box">
          {qr ? <img src={qr} alt="移动工作台配对二维码" width={160} height={160} /> : <span className="hint">暂无可用局域网 IP 生成二维码</span>}
          <div className="mobile-qr-meta">
            <strong>手机浏览器扫码或输入 6 位一次性配对码</strong>
            <span className="hint mono">{activeUrl || '未检测到局域网地址'}</span>
            {pairCode && (
              <div className="row" style={{ gap: 8, alignItems: 'center', marginTop: 4 }}>
                <strong className="mono" style={{ fontSize: 18, letterSpacing: 2 }}>{fmtPairCode(pairCode)}</strong>
                <button type="button" className="btn small ghost" onClick={() => copy(pairCode, 'pairCode')}>
                  {copiedKey === 'pairCode' ? '已复制' : '复制配对码'}
                </button>
                <button type="button" className="btn small ghost" onClick={() => refreshQr(activeUrl, trustTtlMs)}>重新生成</button>
              </div>
            )}
            <span className="hint">配对码 5 分钟内有效、单次使用；当前授权时长：{TRUST_TTL_OPTIONS.find((o) => o.value === trustTtlMs)?.label || '长期有效'}。解除信任可在「设备中心 → 已信任的移动设备」中操作。</span>
          </div>
        </div>
      </div>
    )}

    <div className="settings-check-group">
      <label>
        <input type="checkbox" checked={state.allowFiles !== false} disabled={busy} onChange={(e) => updateMobile({ allowFiles: e.target.checked })} />
        {' '}允许手机浏览并下载「本机开放目录」（只读）
      </label>
      <label>
        <input type="checkbox" checked={state.allowUpload !== false} disabled={busy} onChange={(e) => updateMobile({ allowUpload: e.target.checked })} />
        {' '}允许手机快传文件与文本到本机
      </label>
    </div>

    {state.receiveDir && (
      <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
        <span className="hint">快传保存目录：<code className="mono">{state.receiveDir}</code></span>
        <button type="button" className="btn small" disabled={busy} onClick={pickDir}>选择目录</button>
        <button type="button" className="btn small ghost" onClick={() => window.api.mobile.openReceiveDir()}>打开目录</button>
      </div>
    )}

    {(recentTexts.length > 0 || recentUploads.length > 0) && (
      <div className="mobile-inbox-list">
        <div className="settings-section-head">
          <span className="hint">最近收到（手机快传）</span>
          <button type="button" className="btn small ghost" onClick={load}>刷新</button>
        </div>
        {recentTexts.slice(0, 5).map((item) => (
          <div className="mobile-inbox-row" key={item.id}>
            <span className="badge neutral">文本</span>
            <span className="mobile-inbox-text" title={item.text}>{item.text}</span>
            <button type="button" className="btn small ghost" onClick={() => copy(item.text, item.id)}>
              {copiedKey === item.id ? '已复制' : '复制'}
            </button>
          </div>
        ))}
        {recentUploads.slice(0, 5).map((item) => (
          <div className="mobile-inbox-row" key={item.id}>
            <span className="badge ok">文件</span>
            <span className="mobile-inbox-text mono" title={item.name}>{item.name}</span>
            <button type="button" className="btn small ghost" onClick={() => window.api.mobile.openReceiveDir()}>打开目录</button>
          </div>
        ))}
      </div>
    )}

    {error && <p role="alert" className="warn-text">{error}</p>}
  </section>;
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
  return <section className="settings-section">
    <div className="settings-section-head">
      <h3>传输加密（TLS）</h3>
      <span className={`badge ${info.enabled ? 'ok' : 'warn'}`}>{info.enabled ? '证书已启用' : '未启用'}</span>
    </div>
    <label className="settings-check-row">
      <input type="checkbox" checked={Boolean(info.requireTls)} disabled={busy || !info.enabled} onChange={(event) => toggleRequire(event.target.checked)} />
      <span>强制加密传输（拒绝明文 HTTP 连接，即时生效）</span>
    </label>
    <details className="settings-details">
      <summary>证书详情与指纹</summary>
      <div className="settings-details-body">
        {info.validTo && <p className="hint">有效期至：{new Date(info.validTo).toLocaleDateString()}</p>}
        {info.certFingerprint && (
          <p className="hint" style={{ overflowWrap: 'anywhere' }}>
            证书指纹：<code className="mono">{info.certFingerprint}</code>
          </p>
        )}
        <p className="hint">配对、P2P 传输、文件同步和远程文件浏览器会自动使用与 Ed25519 身份绑定的自签 TLS 证书与指纹固定（Pinning）。群聊（7890）保持 HTTP 以便手机浏览器扫码访问。</p>
      </div>
    </details>
    {error && <p role="alert" className="warn-text">{error}</p>}
  </section>;
}

function CacheSettings() {
  const [stats, setStats] = useState(null);
  const [limits, setLimits] = useState(null);
  const [paths, setPaths] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const apply = (value) => { setStats(value); setLimits(value.limits); };
  useEffect(() => {
    window.api.cache.stats().then(apply).catch(() => setError('无法读取缓存用量'));
    window.api.logs?.info?.().then((info) => { if (info) setPaths(info); }).catch(() => {});
  }, []);
  const run = async (operation) => {
    setBusy(true);
    setError('');
    try { apply(await operation()); }
    catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  };
  const mibVal = (bytes) => ((bytes || 0) / 1048576).toFixed(1);
  const renderMetric = (label, bytes) => (
    <span className="cache-usage-metric" key={label}>
      {label} <strong>{mibVal(bytes)}</strong> <em className="cache-unit">MiB</em>
    </span>
  );
  return <section className="settings-section">
    <h3>缓存配额与清理</h3>
    <p className="hint">0 表示不限额。孤立群聊附件和失效的 P2P 暂存保留 24 小时，同步历史版本保留 30 天。</p>
    {stats && limits && <>
      <div className="cache-limits">
        {Object.entries({ chat: '群聊附件', transfer: 'P2P 接收暂存', versions: '同步版本（每目录）' })
          .filter(([key]) => key !== 'chat' || stats.chat)
          .map(([key, label]) => (
            <label key={key} className="cache-limit-item">
              <span className="cache-limit-label">{label}</span>
              <input
                className="text-input"
                type="number"
                min="0"
                max="1048576"
                value={limits[key]}
                onChange={(event) => setLimits({ ...limits, [key]: event.target.value })}
              />
              <span className="cache-unit">MiB</span>
            </label>
          ))}
      </div>
      <div className="cache-usage">
        {stats.chat && (
          <div className="cache-usage-row">
            <span className="cache-usage-title">群聊附件</span>
            {renderMetric('已用', stats.chat.used)}
            {renderMetric('未引用', stats.chat.orphaned)}
            {renderMetric('上传预留', stats.chat.reserved)}
          </div>
        )}
        {stats.transfer && (
          <div className="cache-usage-row">
            <span className="cache-usage-title">P2P 暂存</span>
            {renderMetric('已用', stats.transfer.used)}
            {renderMetric('接收预留', stats.transfer.reserved)}
          </div>
        )}
        {stats.versions.rows.map((row) => (
          <div className="cache-usage-row" key={row.root}>
            <span className="cache-usage-title">历史版本</span>
            {row.error
              ? <span>{row.error}</span>
              : renderMetric('已用', row.used)}
            <code className="mono">{row.root}</code>
          </div>
        ))}
      </div>
      <div className="row" style={{ gap: 10 }}>
        <button className="btn small" disabled={busy} onClick={() => run(() => window.api.cache.stats())}>刷新用量</button>
        <button className="btn small" disabled={busy} onClick={() => run(() => window.api.cache.sweep())}>清理到期缓存</button>
        <button className="btn small primary" disabled={busy} onClick={() => run(() => window.api.cache.setLimits(Object.fromEntries(Object.entries(limits).map(([key, value]) => [key, Number(value)]))))}>保存配额</button>
      </div>
    </>}
    {paths?.dataDir && (
      <div className="row" style={{ flexWrap: 'wrap', gap: 10, marginTop: 14, alignItems: 'center' }}>
        <span className="hint">本机数据目录：<code className="mono">{paths.dataDir}</code></span>
        <button type="button" className="btn small ghost" onClick={() => window.api.logs?.openDataDir?.()}>打开数据目录</button>
        <button type="button" className="btn small ghost" onClick={() => window.api.logs?.openLogDir?.()}>打开日志目录</button>
      </div>
    )}
    {error && <p role="alert" className="warn-text">{error}</p>}
  </section>;
}

function ServiceIcon({ name }) {
  const props = { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '1.75', strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' };
  switch (name) {
    case 'discovery': return <svg {...props}><path d="M5 12.55a11 11 0 0 1 14.08 0" /><path d="M8.53 16.11a6 6 0 0 1 6.95 0" /><circle cx="12" cy="20" r="1" fill="currentColor" /></svg>;
    case 'chat': return <svg {...props}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>;
    case 'pairing': return <svg {...props}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /></svg>;
    case 'sync': return <svg {...props}><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" /><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" /><path d="M16 16h5v5" /></svg>;
    default: return <svg {...props}><path d="M7 17 17 7M9 7h8v8" /><path d="M4 20h16" /></svg>;
  }
}

export default function ServiceSettings({ subTab: controlledSubTab, onSubTabChange, sys, overlay }) {
  const [localSubTab, setLocalSubTab] = useState('general');
  const validTabs = ['general', 'security', 'mcp', 'ports'];
  const rawTab = controlledSubTab || localSubTab;
  const activeSubTab = validTabs.includes(rawTab) ? rawTab : 'general';
  const setSubTab = (next) => {
    setLocalSubTab(next);
    onSubTabChange?.(next);
  };
  const [ports, setPorts] = useState(null);
  const [health, setHealth] = useState(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const defaultPorts = () => Object.fromEntries(SERVICES.map((s) => [s.key, s.port]));
  const scan = () => window.api.services?.health?.().then(setHealth).catch(() => setMessage('健康检查失败，请重试。'));

  useEffect(() => {
    const defaults = defaultPorts();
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

  const resetDefaults = () => {
    setPorts(defaultPorts());
    setMessage('已恢复为默认端口，点击「保存配置」后生效。');
  };

  if (!ports) return <section className="settings app-page-surface"><p>正在读取服务配置…</p></section>;

  const healthByName = Object.fromEntries((health?.services || []).map((item) => [item.name, item]));
  const healthyCount = (health?.services || []).filter((item) => item.state === 'healthy').length;
  const occupiedCount = (health?.services || []).filter((item) => item.state === 'occupied').length;

  return (
    <section className="service-settings app-page-surface">
      <div className="page-tabs" role="tablist" aria-label="服务设置">
        {[
          ['general', '常规'],
          ['security', '安全与访问'],
          ['mcp', 'AI 接入'],
          ['ports', '网络与服务'],
        ].map(([key, label]) => (
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === key}
            key={key}
            className={`page-tab ${activeSubTab === key ? 'active' : ''}`}
            onClick={() => setSubTab(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {activeSubTab === 'ports' && (
        <div className="port-panel">
          <div className="port-summary-bar">
            <span className="port-summary-stat ok"><i aria-hidden="true" />运行正常 {healthyCount} 项</span>
            {occupiedCount > 0 && (
              <span className="port-summary-stat warn"><i aria-hidden="true" />端口冲突 {occupiedCount} 项</span>
            )}
            <span className="hint">仅检测本机服务端口</span>
            <button type="button" className="btn small" onClick={scan}>重新检测</button>
          </div>

          <div className="port-list">
            {SERVICES.map((meta) => {
              const item = healthByName[meta.key];
              const stateKey = item?.state === 'healthy' ? 'healthy' : item?.state === 'occupied' ? 'occupied' : 'idle';
              const stateLabel = item?.state === 'healthy' ? '运行正常' : item?.state === 'occupied' ? '端口冲突' : item ? '未运行' : '等待检测';
              return (
                <div className={`port-row is-${stateKey}`} key={meta.key}>
                  <span className="port-row-icon" aria-hidden="true"><ServiceIcon name={meta.key} /></span>
                  <div className="port-row-info">
                    <div className="port-row-title">
                      <strong>{meta.label}</strong>
                      <span className="port-proto mono">{meta.proto}</span>
                    </div>
                    <small>{meta.desc}</small>
                  </div>
                  <div className="port-row-status">
                    <span className={`port-state ${stateKey}`}><i aria-hidden="true" />{stateLabel}</span>
                    {item?.state === 'occupied' && item.suggestedPort && (
                      <button
                        type="button"
                        className="btn small ghost"
                        onClick={() => setPorts({ ...ports, [meta.key]: item.suggestedPort })}
                      >
                        改用 {item.suggestedPort}
                      </button>
                    )}
                  </div>
                  <label className="port-row-input">
                    <span>:</span>
                    <input
                      aria-label={`${meta.label}端口`}
                      type="number"
                      min="1"
                      max="65535"
                      value={ports[meta.key] ?? meta.port}
                      onChange={(e) => setPorts({ ...ports, [meta.key]: e.target.value })}
                    />
                  </label>
                </div>
              );
            })}
          </div>

          <div className="port-footer">
            <div className="port-footer-copy">
              <span className="hint">端口需与对端一致，修改并保存后重启应用生效。</span>
              {message && <em className="port-footer-msg">{message}</em>}
            </div>
            <div className="port-footer-actions">
              <button type="button" className="btn small ghost" disabled={busy} onClick={resetDefaults}>恢复默认</button>
              <button type="button" className="btn small primary" disabled={busy} onClick={save}>{busy ? '保存中…' : '保存配置'}</button>
            </div>
          </div>
        </div>
      )}

      {activeSubTab === 'security' && (
        <>
          <TlsSecuritySettings />
          <ChatAccessSettings />
          <ServiceAccess sys={sys} overlay={overlay} />
        </>
      )}

      {activeSubTab === 'mcp' && <McpServerSettings />}

      {activeSubTab === 'general' && (
        <>
          <NotificationPreferences />
          <CacheSettings />
        </>
      )}
    </section>
  );
}
