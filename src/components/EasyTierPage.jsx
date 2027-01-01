import React, { useEffect, useState } from 'react';
import { formatIpcError } from '../lib/sync-ignore.js';

const STATES = {
  Disabled: '未启用',
  Checking: '正在检测',
  NotInstalled: '核心未安装',
  NeedsConfig: '待配置网络',
  Starting: '正在启动',
  Running: '核心运行中',
  Stopped: '已停止',
  Unavailable: '无法启动',
};

const formatSize = (bytes) => `${((bytes || 0) / 1048576).toFixed(1)} MB`;

export default function EasyTierPage({ onDevices }) {
  const [status, setStatus] = useState(null);
  const [mode, setMode] = useState('no-tun');
  const [networkName, setNetworkName] = useState('');
  const [networkSecret, setNetworkSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [fixedIp, setFixedIp] = useState(false);
  const [customMirror, setCustomMirror] = useState(false);
  const [virtualIp, setVirtualIp] = useState('');
  const [relayPeersText, setRelayPeersText] = useState('');
  const [downloadMirror, setDownloadMirror] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const syncFormFromStatus = (next) => {
    if (!next) return;
    setMode(next.mode === 'tun' ? 'tun' : 'no-tun');
    setNetworkName(next.networkName || '');
    setVirtualIp(next.virtualIp || '');
    setFixedIp(Boolean(next.virtualIp));
    setCustomMirror(Boolean(next.downloadMirror));
    setRelayPeersText((next.relayPeers || []).join('\n'));
    setDownloadMirror(next.downloadMirror || '');
  };

  useEffect(() => {
    let active = true;
    const off = window.api.easytier.onChange((next) => {
      if (!active) return;
      setStatus(next);
      if (next.peers?.length) setTestResult(old => old?.checks?.some(c => c.id === 'peers' && c.status === 'warn') ? null : old);
    });
    window.api.easytier.status().then((next) => {
      if (!active) return;
      setStatus(next);
      syncFormFromStatus(next);
    }).catch(() => {
      if (active) setError('无法读取 EasyTier 状态');
    });
    return () => { active = false; off(); };
  }, []);

  const act = async (action, okMessage = '', { quietError = false } = {}) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await action();
      if (result?.ok === false && !result.cancelled) {
        if (quietError) return result;
        throw new Error(result.error || '操作失败');
      }
      if (okMessage && result?.cancelled !== true) setNotice(okMessage);
      return result;
    } catch (failure) {
      setError(formatIpcError(failure));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handleSaveConfig = async () => {
    if (fixedIp && !virtualIp.trim()) return setError('请填写固定地址，或选择自动分配');
    if (customMirror && !downloadMirror.trim()) return setError('请填写镜像前缀，或选择官方源');
    const patch = {
      mode,
      networkName: networkName.trim(),
      virtualIp: virtualIp.trim(),
      relayPeers: relayPeersText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
      downloadMirror: downloadMirror.trim(),
    };
    if (networkSecret.trim()) patch.networkSecret = networkSecret.trim();
    setTestResult(null);
    const res = await act(() => window.api.easytier.configure(patch));
    if (res) {
      setStatus(res);
      setNotice(res.reused ? '配置已保存，当前连接保持不变' : '配置已保存');
      setDirty(false);
      setNetworkSecret('');
      setShowSecret(false);
    }
  };

  const handleGenerateNetwork = async () => {
    if (status?.hasSecret && !window.confirm('生成新私网会替换原密钥，运行中的连接会重启。其他设备需要重新配置，确定继续吗？')) return;
    const res = await act(() => window.api.easytier.generateNetwork(), '已生成新的私网名称与密钥，请同步填写到其他设备');
    if (res?.ok) {
      setNetworkName(res.networkName);
      setNetworkSecret(res.networkSecret);
      setShowSecret(true);
    }
  };

  const handleRevealSecret = async () => {
    if (showSecret) {
      setShowSecret(false);
      return;
    }
    if (networkSecret) {
      setShowSecret(true);
      return;
    }
    const saved = await act(() => window.api.easytier.getSecret());
    if (saved) {
      setNetworkSecret(saved);
      setShowSecret(true);
    } else {
      setNotice('当前尚未设置网络密钥，可点击「生成私网」自动创建');
    }
  };

  const handleAddCommunityRelay = async () => {
    const relay = await window.api.easytier.communityRelay();
    const lines = relayPeersText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!lines.includes(relay)) {
      lines.push(relay);
      setRelayPeersText(lines.join('\n'));
      setDirty(true);
      setNotice('已填入社区公共中继地址，点击「保存配置」后生效');
    } else setNotice('已包含社区中继，无需重复添加');
  };

  const handleTestConnectivity = async () => {
    setTesting(true);
    setError('');
    setNotice('');
    try {
      const res = await window.api.easytier.testConnectivity();
      setTestResult(res);
    } catch (failure) {
      setError(formatIpcError(failure));
    } finally {
      setTesting(false);
    }
  };

  const toggle = enabled => {
    setTestResult(null);
    return act(() => window.api.easytier.enable(enabled));
  };
  const downloading = ['downloading', 'extracting'].includes(status?.installState);
  const manifest = status?.manifest || {};
  const peers = status?.peers || [];
  const stateLabel = status?.state === 'Running'
    ? !status.address ? '等待分配虚拟 IP' : peers.length ? '已连接' : '已获取地址，等待对端'
    : STATES[status?.state] || status?.state || '加载中…';

  const stateBadgeTone = status?.state === 'Running' && peers.length
    ? 'ok'
    : (status?.state === 'Unavailable' || status?.state === 'NotInstalled') ? 'warn' : 'neutral';

  return (
    <section className="easytier-page">
      <div className="easytier-hero">
        <div className="easytier-hero-head">
          <div className="easytier-hero-title">
            <strong>EasyTier 异地组网</strong>
            <span className={`badge ${stateBadgeTone}`}>{stateLabel}</span>
            {status?.address && <code className="mono easytier-chip">{status.address}</code>}
            {status?.socksPort > 0 && <span className="hint mono">SOCKS5 :{status.socksPort}</span>}
          </div>
          <div className="easytier-hero-actions">
            <label className="switch">
              <input
                type="checkbox"
                checked={Boolean(status?.enabled)}
                disabled={!status || busy || downloading}
                onChange={(event) => toggle(event.target.checked)}
              />
              <span>启用</span>
            </label>
            <button type="button" className="btn small" disabled={busy || testing || downloading} onClick={handleTestConnectivity}>
              {testing ? '测试中…' : '连通性测试'}
            </button>
            <button type="button" className="btn small ghost" disabled={busy || !status?.enabled} onClick={() => act(() => window.api.easytier.refresh())}>
              刷新
            </button>
          </div>
        </div>
        <p className="hint">开源免费（LGPL-3.0）P2P Mesh 组网，无需账号即可跨网络连接 InnerBridge 设备。</p>

        {(!status?.installed || (status?.enabled && ['Stopped', 'Unavailable'].includes(status.state)) || status?.state === 'Running') && (
          <div className="easytier-hero-bar">
            {status?.enabled && ['Stopped', 'Unavailable'].includes(status.state) && (
              <button type="button" className="btn small primary" disabled={busy || downloading || dirty} onClick={() => toggle(true)}>
                {status.macTun && status.mode === 'tun' ? '授权启动 TUN' : '重新连接'}
              </button>
            )}
            {!status?.installed && (
              <>
                <button type="button" className="btn small primary" disabled={busy || downloading} onClick={() => act(() => window.api.easytier.install(), '', { quietError: true })}>
                  {`下载官方校验包（${manifest.version || 'v2.6.4'}）`}
                </button>
                <button type="button" className="btn small" disabled={busy || downloading} onClick={() => act(() => window.api.easytier.importPackage(), '本地安装包校验并安装成功')}>
                  导入本地 ZIP
                </button>
                <button type="button" className="btn small ghost" onClick={() => act(() => window.api.easytier.releasePage())}>
                  官方 Release
                </button>
              </>
            )}
            {status?.state === 'Running' && (
              <button type="button" className="btn small" onClick={onDevices}>查看设备列表</button>
            )}
          </div>
        )}

        {status?.error && <p className="warn-text">{status.error}</p>}
        {testResult && (
          <div className="diag-list" role="status">
            {testResult.checks.map((item) => (
              <div className="diag-item" key={item.id}>
                <div className="diag-item-head">
                  <span className={`diag-dot is-${item.status}`} aria-hidden="true" />
                  <strong>{item.label}</strong>
                  <span className="diag-value mono">{item.value}</span>
                </div>
                {item.detail && (
                  <div className="diag-advice">
                    <span className="hint" style={{ overflowWrap: 'anywhere' }}>{item.detail}</span>
                  </div>
                )}
              </div>
            ))}
            <p className="hint">测试时间：{new Date(testResult.checkedAt).toLocaleTimeString()} · 结果已同步写入「运行日志 → 异地连接」</p>
          </div>
        )}
        {downloading && (
          <div className="easytier-download" role="status">
            <p>
              {status.installState === 'extracting'
                ? 'SHA-256 校验通过，正在解压并验证可执行文件…'
                : `正在下载官方包 ${formatSize(status.downloaded)}${status.total ? ` / ${formatSize(status.total)}` : ''}`}
            </p>
            <progress aria-label="EasyTier 下载进度" max={status.total || 1} value={status.total ? status.downloaded : undefined} />
            <button type="button" className="btn small" onClick={() => window.api.easytier.cancelInstall()}>取消下载</button>
          </div>
        )}
        {status?.installError && <p role="alert" className="warn-text">{status.installError}</p>}

        <details className="settings-details easytier-version-meta">
          <summary>
            {status?.installed
              ? `核心已就绪（${manifest.version || 'v2.6.4'}）· 版本校验与重新下载`
              : `版本与 SHA-256 校验说明（${manifest.version || 'v2.6.4'}）`}
          </summary>
          <div className="settings-details-body">
            {status?.installed && (
              <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                <button type="button" className="btn small" disabled={busy || downloading} onClick={() => act(() => window.api.easytier.install(), '', { quietError: true })}>
                  重新校验下载核心
                </button>
                <button type="button" className="btn small" disabled={busy || downloading} onClick={() => act(() => window.api.easytier.importPackage(), '本地安装包校验并安装成功')}>
                  导入本地 ZIP
                </button>
                <button type="button" className="btn small ghost" onClick={() => act(() => window.api.easytier.releasePage())}>
                  官方 Release 与源码
                </button>
              </div>
            )}
            <span className="hint">
              当前版本固定锁定为 <code>{manifest.version || 'v2.6.4'}</code>（发布于 {manifest.releaseDate || '2026-05-12'}，许可证 {manifest.license || 'LGPL-3.0'}，独立进程调用）。
              锁定版本可确保两端协议兼容，并在下载或离线导入时严格校验官方 SHA-256。
            </span>
            {manifest.filename && (
              <p className="hint mono">
                包名：{manifest.filename} · SHA-256：{manifest.sha256}
              </p>
            )}
            {status?.installedVersion && (
              <p className="hint">已安装版本输出：{status.installedVersion}</p>
            )}
          </div>
        </details>
      </div>

      <div className="easytier-config-card">
        <div className="easytier-config-head">
          <div>
            <h3>网络与模式配置</h3>
            <p className="hint">两端填写相同的网络名称、密钥与中继节点即可互联。</p>
          </div>
          <div className="easytier-config-actions">
            {dirty && <span className="hint warn-text">有未保存修改</span>}
            <button type="button" className="btn small primary" disabled={busy} onClick={handleSaveConfig}>
              {dirty ? '保存并应用' : '保存配置'}
            </button>
          </div>
        </div>

        <div className="task-form easytier-form">
          <span className="k">运行模式</span>
          <div className="task-field-col">
            <div className="seg easytier-seg">
              <button type="button" className={mode === 'no-tun' ? 'on' : ''} onClick={() => { setMode('no-tun'); setDirty(true); }}>
                no-tun（应用内代理 · 免管理员）
              </button>
              <button type="button" className={mode === 'tun' ? 'on' : ''} onClick={() => { setMode('tun'); setDirty(true); }}>
                TUN（系统虚拟网卡 · 支持 SMB）
              </button>
            </div>
            <span className="hint">
              {mode === 'no-tun'
                ? '免管理员权限，覆盖应用内设备发现、配对、P2P 传输、文件同步与群聊。'
                : '用于系统 SMB 挂载。Windows 需管理员权限，macOS 启动时请求系统授权。'}
            </span>
          </div>

          <span className="k">网络名称</span>
          <div className="task-field-row">
            <input
              className="text-input"
              style={{ flex: '1 1 200px' }}
              value={networkName}
              onChange={(e) => { setNetworkName(e.target.value); setDirty(true); }}
              placeholder="例如 innerbridge-home"
            />
            <button type="button" className="btn small" disabled={busy} onClick={handleGenerateNetwork}>生成私网</button>
          </div>

          <span className="k">网络密钥</span>
          <div className="task-field-row">
            <input
              className="text-input mono"
              style={{ flex: '1 1 200px' }}
              type={showSecret ? 'text' : 'password'}
              value={networkSecret}
              onChange={(e) => { setNetworkSecret(e.target.value); setDirty(true); }}
              placeholder={status?.hasSecret ? '已保存（留空保持不变）' : '两端填写相同的私网密钥'}
            />
            <button type="button" className="btn small ghost" onClick={handleRevealSecret}>{showSecret ? '隐藏' : '查看'}</button>
            {networkSecret && (
              <button type="button" className="btn small ghost" onClick={() => { navigator.clipboard?.writeText(networkSecret); setNotice('网络密钥已复制'); }}>复制</button>
            )}
          </div>

          <span className="k">虚拟 IP</span>
          <div className="task-field-col">
            <div className="task-field-row">
              <select className="text-input easytier-select" aria-label="虚拟 IP 分配" value={fixedIp ? 'fixed' : 'auto'}
                onChange={e => { setFixedIp(e.target.value === 'fixed'); setVirtualIp(''); setDirty(true); }}>
                <option value="auto">自动分配（推荐）</option>
                <option value="fixed">固定地址</option>
              </select>
              {fixedIp && <>
                <input className="text-input mono" style={{ flex: '1 1 160px' }} aria-label="固定虚拟 IP" list="et-ip-list" value={virtualIp}
                  onChange={e => { setVirtualIp(e.target.value); setDirty(true); }} placeholder="选择或输入地址" />
                <datalist id="et-ip-list">{[1,2,3,4,5].map(n => <option key={n} value={'10.126.126.' + n} />)}</datalist>
              </>}
            </div>
            <span className="hint">{fixedIp ? '每台设备选择同一网段内的不同地址，避免与本地网络冲突。' : '自动获取地址，无需手填；同步任务需固定地址时再切换。'}</span>
          </div>

          <span className="k">中继节点</span>
          <div className="task-field-col">
            <div className="task-field-row">
              <button className="btn small" type="button" onClick={handleAddCommunityRelay}>
                添加社区公共节点
              </button>
              <button className="btn small ghost" type="button" onClick={() => { setRelayPeersText(''); setDirty(true); }}>清空</button>
            </div>
            <textarea
              className="text-input mono"
              style={{ width: '100%', minHeight: 64, resize: 'vertical' }}
              value={relayPeersText}
              onChange={(e) => { setRelayPeersText(e.target.value); setDirty(true); }}
              placeholder={'每行一个中继地址，例如：\ntcp://your-relay.example.com:11010'}
            />
            <span className="hint">建议两端填写相同的中继地址（每行一个），保存后生效。</span>
          </div>
        </div>

        <details className="settings-details easytier-advanced">
          <summary>高级选项：核心下载镜像</summary>
          <div className="settings-details-body">
            <select aria-label="下载来源" className="text-input easytier-select" value={customMirror ? 'custom' : 'official'}
              onChange={e => { setCustomMirror(e.target.value === 'custom'); setDownloadMirror(''); setDirty(true); }}>
              <option value="official">自动（官方源优先，自动切换镜像）</option>
              <option value="custom">自定义 HTTPS 镜像</option>
            </select>
            {customMirror && <input
              className="text-input"
              style={{ width: '100%' }}
              value={downloadMirror}
              onChange={(e) => { setDownloadMirror(e.target.value); setDirty(true); }}
              placeholder="可选 https:// 加速镜像前缀（下载后仍严格校验 SHA-256）"
            />}
            <span className="hint">仅影响核心下载，不影响设备间传输；所有源均严格校验官方 SHA-256。</span>
          </div>
        </details>
      </div>

      <div className="easytier-peers-card">
        <div className="easytier-config-head">
          <h3>EasyTier 网络节点</h3>
          <span className="badge neutral">{peers.length} 台在线</span>
        </div>
        {!peers.length ? (
          status?.state === 'Running' && !(status?.relayPeers || []).length ? (
            <div className="pairing-notice" role="status">
              <span>
                当前未配置<strong>中继节点</strong>，跨网络（或无直连地址）时双方无法互相发现。请确认两端填写相同的<strong>网络名称</strong>和<strong>网络密钥</strong>，并添加同一个中继节点后点击「保存配置」。
              </span>
              <button className="btn small" type="button" onClick={handleAddCommunityRelay}>
                添加社区公共节点
              </button>
            </div>
          ) : (
            <p className="hint easytier-peers-empty">
              {status?.state === 'Running'
                ? '正在等待同一私网的其他设备。请核对双方网络名、密钥及中继。'
                : '启用连接后将在此显示同网段在线节点，首次跨网访问需在「设备列表」完成配对。'}
            </p>
          )
        ) : (
          peers.map((peer) => (
            <article className="task-center-row" key={peer.id || peer.address}>
              <div className="task-center-copy">
                <strong>{peer.name || peer.address}</strong>
                <p className="hint">
                  {peer.address}
                  {peer.latencyMs !== null ? ` · ${peer.latencyMs} ms` : ''}
                  {peer.tunnelProto ? ` · ${peer.tunnelProto}` : ''}
                </p>
              </div>
              <span>{peer.connection === 'direct' ? '直连 P2P' : '中继'}</span>
            </article>
          ))
        )}
      </div>

      {notice && <p role="status" className="hint">{notice}</p>}
      {error && <p role="alert" className="warn-text">{error}</p>}
    </section>
  );
}
