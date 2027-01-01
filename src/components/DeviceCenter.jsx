/* global setInterval, clearInterval */
import React, { useEffect, useState } from 'react';
import { deviceLayout, networkContext, mountBlocker, deviceRouteBlocker } from '../../core/service-access.mjs';
import { workflowBlocker } from '../lib/device-workflow.js';

const CAPABILITY_META = {
  chat: '群聊',
  fileSend: '发送文件',
  fileReceive: '接收文件',
  smbShare: 'SMB 共享',
  smbMount: 'SMB 挂载',
  shareSync: '文件同步',
  wolSender: '远程唤醒',
  wolTarget: '可被唤醒',
};
const capabilityStatus = (capability) => {
  if (capability.available) return '可用';
  if (capability.reasonCode === 'NOT_TRUSTED') return '需配对';
  if (capability.reasonCode === 'NOT_CONFIGURED') return '待配置';
  return '未就绪';
};

/** revokedName 非空表示这台设备刚刚解除了对本机的信任，需要重新配对 */
const statusText = (d, local = false, revokedName = '') => {
  if (local) return '在线 · 本机';
  if (d.trust?.state === 'identity_changed') return '设备身份已变化';
  if (revokedName) return '已被对方解除信任';
  if (!d.presence?.online) return '离线';
  return d.trust?.state === 'trusted' ? '在线 · 已信任' : '在线 · 待配对';
};

export default function DeviceCenter({ onAction, sys, pairingFocus, overlay }) {
  const [devices, setDevices] = useState([]);
  const [selected, setSelected] = useState(null);
  const [discoveryError, setDiscoveryError] = useState(false);
  const [localDeviceId, setLocalDeviceId] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);
  const isWin = sys.platform === 'win32';
  const [pairing, setPairing] = useState(null);
  const [incoming, setIncoming] = useState([]);
  const [notice, setNotice] = useState('');
  const [revokedBy, setRevokedBy] = useState({});
  const [accessLog, setAccessLog] = useState([]);
  const [wolTargets, setWolTargets] = useState({});
  const [localNics, setLocalNics] = useState([]);
  const [wolEditing, setWolEditing] = useState(null);
  const [wolDraft, setWolDraft] = useState({ targetMac: '', broadcast: '' });
  const [waking, setWaking] = useState('');
  const [diagOpen, setDiagOpen] = useState(null); // { device, loading, result, error }

  const runDiagnostics = async (device) => {
    setDiagOpen({ device, loading: true, result: null, error: '' });
    try {
      const result = await window.api.diagnostics.device(device);
      setDiagOpen({ device, loading: false, result, error: '' });
    } catch (err) {
      setDiagOpen({ device, loading: false, result: null, error: String(err?.message || err) });
    }
  };

  const refresh = () => {
    window.api.discovery.list()
      .then((all) => {
        const local = all.find(d => d.trust?.state === 'local');
        setDiscoveryError(false);
        if (local?.deviceId) {
          setLocalDeviceId(local.deviceId);
          setDevices([
            { ...local, presence: { ...(local.presence || {}), online: true }, network: { ...(local.network || {}), preferredAddress: '本机' }, trust: { ...(local.trust || {}), state: 'local' } },
            ...(all || []).filter((d) => d.deviceId !== local.deviceId),
          ]);
        } else {
          setDevices(all || []);
        }
      })
      .catch(() => setDiscoveryError(true));
    window.api.pairing?.pending?.().then(setIncoming).catch(() => {});
    window.api.access?.list?.().then(setAccessLog).catch(() => {});
    window.api.wol?.list?.().then(setWolTargets).catch(() => {});
  };

  useEffect(() => {
    window.api.wol?.localNics?.().then(setLocalNics).catch(() => {});
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5000);
    const offIncoming = window.api.pairing?.onIncoming?.((item) =>
      setIncoming((all) => (all.some((x) => x.sessionId === item.sessionId) ? all : [...all, item]))
    );
    // 对端主动解除信任时由主进程推送，这里立即刷新并给出明确原因
    const offRevoked = window.api.pairing?.onRevoked?.(({ deviceId, deviceName }) => {
      setRevokedBy((old) => ({ ...old, [deviceId]: deviceName || deviceId }));
      setNotice(`「${deviceName || deviceId}」已解除与本机信任，如需继续使用请重新配对。`);
      refresh();
    });
    return () => {
      clearInterval(timer);
      offIncoming?.();
      offRevoked?.();
    };
  }, []);

  const requestPairing = async (device) => {
    if (pairingBusy || pairing?.state === 'pending') return;
    setPairingBusy(true);
    try {
      const result = await window.api.pairing.request(device);
      if (result.ok) {
        setPairing({ ...result, deviceName: device.deviceName, remoteDeviceId: device.deviceId, state: 'pending' });
        setNotice('配对请求已送达对端，请核对两台设备显示的 6 位验证码。');
      } else {
        setNotice(
          result.reasonCode === 'REMOTE_UNREACHABLE'
            ? '目标设备暂时无法连接，请确认它已开机且配对服务可访问。'
            : '无法发起配对，请检查目标设备信息后重试。'
        );
      }
    } catch (error) {
      setNotice(`无法发起配对：${error.message || error}`);
    } finally {
      setPairingBusy(false);
    }
  };

  useEffect(() => {
    if (!pairing?.sessionId || pairing.state !== 'pending') return undefined;
    let checking = false;
    let stopped = false;
    const poll = async () => {
      if (pairing.expiresAt && Date.now() >= pairing.expiresAt) {
        stopped = true;
        setPairing((old) => ({ ...old, state: 'expired' }));
        setNotice('配对验证码已过期，请重新发起。');
        return;
      }
      if (checking) return;
      checking = true;
      const result = await window.api.pairing.status(pairing).catch(() => null);
      checking = false;
      if (stopped) return;
      if (result?.reasonCode === 'PAIRING_IDENTITY_MISMATCH') {
        stopped = true;
        setPairing(old => ({ ...old, state: 'rejected' }));
        setNotice('设备身份或证书绑定不匹配，已停止配对。请核对两端身份后重试。');
        return;
      }
      if (result?.ok && result.state !== 'pending') {
        setPairing((old) => ({ ...old, state: result.state }));
        setRevokedBy((old) => {
          const next = { ...old };
          delete next[pairing.remoteDeviceId];
          return next;
        });
        setNotice(result.state === 'accepted' ? '对端已确认验证码，配对完成。' : '配对未完成，请重新发起。');
        refresh();
      }
    };
    poll();
    const timer = setInterval(poll, 2000);
    return () => { stopped = true; clearInterval(timer); };
  }, [pairing?.sessionId, pairing?.state, pairing?.host, pairing?.port, pairing?.remoteDeviceId, pairing?.expiresAt]);

  const confirmIncoming = async (item) => {
    const result = await window.api.pairing.confirmIncoming({ sessionId: item.sessionId, code: item.code || '' });
    if (result.ok) {
      setIncoming((all) => all.filter((x) => x.sessionId !== item.sessionId));
      setRevokedBy((old) => {
        const next = { ...old };
        delete next[item.fromDeviceId];
        return next;
      });
      setNotice(`已确认 ${item.fromDeviceName} 的配对请求。`);
      refresh();
    } else {
      setNotice(`验证码未通过：${result.reasonCode || 'UNKNOWN'}`);
    }
  };

  const unpair = async (device) => {
    const result = await window.api.pairing.unpair(device).catch(() => null);
    if (!result?.ok) { setNotice('无法解除配对，请刷新设备列表后重试。'); return; }
    setRevokedBy((old) => {
      const next = { ...old };
      delete next[device.deviceId];
      return next;
    });
    setNotice(
      result?.delivered === false
        ? `已解除与 ${device.deviceName} 的配对。对方当前不在线，未能送达通知；它下次尝试操作时会自动解除。`
        : `已解除与 ${device.deviceName} 的配对，对方已同步解除。`
    );
    refresh();
  };

  const defaultBroadcast = (ip) => {
    const parts = String(ip || '').split('.');
    return parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.255` : '';
  };

  const openWolEdit = (device) => {
    const saved = wolTargets[device.deviceId];
    setWolDraft({
      targetMac: saved?.targetMac || '',
      broadcast: saved?.broadcastAddresses?.[0] || defaultBroadcast(device.network?.preferredAddress),
    });
    setWolEditing(device.deviceId);
  };

  const saveWol = async (device) => {
    const result = await window.api.wol.saveTarget({
      deviceId: device.deviceId,
      targetMac: wolDraft.targetMac,
      broadcastAddresses: wolDraft.broadcast ? [wolDraft.broadcast] : [],
    });
    if (result.ok) {
      setNotice(`已保存「${device.deviceName}」的远程唤醒配置，可在它关机后尝试唤醒验证。`);
      setWolEditing(null);
      refresh();
    } else {
      setNotice(result.reasonCode === 'MAC_INVALID' ? 'MAC 地址格式不对，请检查后重试。' : '保存失败，请重试。');
    }
  };

  const wakeDevice = async (device) => {
    setWaking(device.deviceId);
    try {
      const result = await window.api.wol.send({ deviceId: device.deviceId });
      setNotice(
        result.online
          ? `「${device.deviceName}」已唤醒上线。`
          : `唤醒包已发送，但「${device.deviceName}」暂未上线。请确认：电源已插好、BIOS 已开启远程唤醒、使用有线网络。`
      );
      refresh();
    } catch (err) {
      setNotice(`唤醒失败：${err.message || '未知错误'}`);
    } finally {
      setWaking('');
    }
  };

  const local = devices.find(d => d.deviceId === localDeviceId);
  const network = networkContext(local?.network?.addresses || sys.ips, overlay);
  const displayDevices = devices.map(device => {
    const routeReason = overlay ? deviceRouteBlocker(device, network) : '';
    return routeReason ? { ...device, routeReason, presence: { ...device.presence, online: false } } : device;
  });
  const { focus, ordered } = deviceLayout(displayDevices, selected);
  const onlineCount = displayDevices.filter(d => d.presence?.online).length;
  const choose = id => {
    setSelected(id);
    globalThis.requestAnimationFrame(() => {
      const title = document.querySelector('.device-card.is-focused .device-card-title');
      title?.focus({ preventScroll: true });
      title?.scrollIntoView({ block: 'nearest' });
    });
  };

  return (
    <section className="device-center app-page-surface">
      <div className="device-center-head">
        <div>
          <h2>设备中心</h2>
          <p>{onlineCount} 台在线 · {devices.length - onlineCount} 台离线或不可达{network.connected ? ' · EasyTier ' + network.mode : ''}</p>
        </div>
        <div className="task-center-actions">
          {devices.length > 1 && <button className="btn" onClick={() => focus ? setSelected('') : choose(ordered[0].deviceId)}>
            {focus ? '全部展开' : '紧凑显示'}
          </button>}
          <button className="btn" onClick={refresh}>刷新设备列表</button>
        </div>
      </div>

      {[...incoming].sort((a, b) => Number(b.sessionId === pairingFocus) - Number(a.sessionId === pairingFocus)).map((item) => (
        <div className={`pairing-notice ${item.sessionId === pairingFocus ? 'notification-focus' : ''}`} key={item.sessionId}>
          <strong>{item.fromDeviceName}</strong> 请求与本机配对。请在对方设备上确认显示的是同一个配对码：
          <strong className="mono">{item.code}</strong>
          <button className="btn small" onClick={() => confirmIncoming(item)}>
            配对码一致，允许
          </button>
          <button
            className="btn small"
            onClick={async () => {
              await window.api.pairing.rejectIncoming({ sessionId: item.sessionId });
              setIncoming((all) => all.filter((x) => x.sessionId !== item.sessionId));
            }}
          >
            拒绝
          </button>
        </div>
      ))}

      {pairing?.state === 'pending' && (
        <div className="pairing-notice">
          正在与 <strong>{pairing.deviceName}</strong> 配对，请确认对方设备显示相同配对码：
          <strong className="mono">{pairing.code}</strong>
        </div>
      )}

      {notice && <p className="pairing-notice" role="status">{notice}</p>}

      {discoveryError && <div className="pairing-notice" role="status">
        无法刷新设备列表。 <button className="btn small" onClick={() => onAction('settings')}>检查本机服务</button>
      </div>}

      <div className={focus ? 'device-grid is-compact' : 'device-grid'}>
        {ordered.map((d) => {
          const isLocal = d.deviceId === localDeviceId;
          const revokedName = revokedBy[d.deviceId] || '';
          const { routeReason } = d;
          const offline = !isLocal && !d.presence?.online;
          const capabilityLimit = name => {
            if (offline) return routeReason ? '暂不可达' : '离线';
            if (name === 'wolSender' && !network.lan) return '需局域网';
            if (name === 'smbShare' && isLocal && !sys.isAdmin) return '需管理员';
            return '';
          };
          const icon = d.deviceType === 'laptop' ? '💻' : d.platform === 'win32' ? '🖥️' : '▣';
          const stateText = routeReason ? '暂不可达' : statusText(d, isLocal, revokedName);
          if (focus && focus !== d.deviceId) return (
            <button key={d.deviceId} className={'device-mini' + (offline ? ' is-offline' : '')}
              aria-expanded="false" onClick={() => choose(d.deviceId)}>
              <span aria-hidden="true">{icon}</span>
              <span><strong>{d.deviceName}</strong><small>{stateText} · {d.network?.preferredAddress || d.platform}</small></span>
              <span aria-hidden="true">›</span>
            </button>
          );
          const actions = [];
          if (!isLocal && d.trust?.state === 'trusted') {
            actions.push(['transfer', 'transfer', '发送文件'], ['sync', 'sync', '创建同步'], ['remoteFs', 'remoteFs', '浏览文件']);
            if (!isWin && d.platform === 'win32') actions.push(['share', 'main', '查看共享']);
          }
          const shortcuts = actions.map(([kind, page, label]) => ({
            page, label, reason: routeReason || workflowBlocker(kind, d, { revoked: !!revokedName })?.message,
          }));
          const blockers = [...new Set(shortcuts.map((shortcut) => shortcut.reason).filter(Boolean))];
          return (
            <article className={'device-card' + (offline ? ' is-offline' : '') + (focus ? ' is-focused' : '')} key={d.deviceId}>
              <button type="button" className="device-card-title" aria-expanded="true"
                onClick={() => focus ? setSelected('') : choose(d.deviceId)} disabled={devices.length < 2}>
                <span className="device-type-icon">
                  {icon}
                </span>
                <span>
                  <strong>{d.deviceName}</strong>
                  <small>{d.hostname || d.platform}</small>
                </span>
                {devices.length > 1 && <small className="device-toggle">{focus ? '全部展开' : '单独展开'}</small>}
              </button>
              <div className={`device-state ${revokedName ? 'offline' : d.presence?.online ? 'online' : 'offline'}`}>
                {stateText}
              </div>
              <dl>
                <dt>地址</dt>
                <dd>{d.network?.preferredAddress || '本机'}{!isLocal && d.presence?.source === 'easytier' ? ' · EasyTier' : ''}</dd>
                <dt>设备 ID</dt>
                <dd className="mono">{d.deviceId}</dd>
              </dl>
              {routeReason && !shortcuts.length && <p className="hint">{routeReason}</p>}
              <div className="device-capabilities">
                {Object.entries(d.capabilities || {})
                  .filter(([, c]) => c.supported)
                  .map(([name, c]) => {
                    const limit = capabilityLimit(name);
                    return (
                      <span key={name} className={`capability-badge ${!limit && c.available ? 'cap-on' : 'cap-off'}`} title={limit || c.reasonCode || ''}>
                        {CAPABILITY_META[name] || name}
                        <small>{limit || capabilityStatus(c)}</small>
                      </span>
                    );
                  })}
              </div>
              {isLocal && localNics.length > 0 && (
                <div className="nic-list">
                  <small>本机网卡 MAC（供其他设备配置远程唤醒时复制）：</small>
                  {localNics.map((n) => (
                    <div key={`${n.name}-${n.mac}`} className="nic-row">
                      <div className="nic-meta">
                        <strong>{n.name}</strong>
                        <span>{n.address}{n.family ? ` · ${n.family}` : ''}</span>
                      </div>
                      <code className="mono nic-mac">{n.mac}</code>
                      <button className="btn small" onClick={() => navigator.clipboard?.writeText(n.mac)}>复制</button>
                    </div>
                  ))}
                </div>
              )}
              {!isLocal && d.trust?.state !== 'trusted' && d.trust?.state !== 'identity_changed' && (
                <button className="btn small" disabled={pairingBusy || pairing?.state === 'pending' || offline} onClick={() => requestPairing(d)}>
                  {revokedName ? '重新配对' : '发起配对'}
                </button>
              )}
              {shortcuts.length > 0 && <>
                <div className="task-center-actions">
                  {shortcuts.map(({ page, label, reason }) => (
                    <button key={page} className="btn small" disabled={!!reason} onClick={() => onAction(page, d)}>{label}</button>
                  ))}
                </div>
                {!isWin && !offline && mountBlocker(d.network?.preferredAddress, overlay) &&
                  <p className="hint">{mountBlocker(d.network.preferredAddress, overlay)}</p>}
                {blockers.map((reason) => <p className="hint" key={reason}>{reason}</p>)}
              </>}
              {!isLocal && (
                <button className="btn small ghost" onClick={() => runDiagnostics(d)}>
                  连接诊断
                </button>
              )}
              {!isLocal && d.trust?.state === 'trusted' && (
                <button className="btn small danger" onClick={() => unpair(d)}>
                  解除配对
                </button>
              )}
              {!isLocal && d.trust?.state === 'trusted' && (() => {
                const target = wolTargets[d.deviceId];
                const wolReady = target?.state === 'verified' || target?.state === 'configured';
                return (
                  <div className="wol-block">
                    {wolEditing === d.deviceId ? (
                      <div className="wol-form">
                        <label>
                          目标 MAC
                          <input
                            value={wolDraft.targetMac}
                            placeholder="AA-BB-CC-DD-EE-FF"
                            onChange={(e) => setWolDraft({ ...wolDraft, targetMac: e.target.value })}
                          />
                        </label>
                        <label>
                          广播地址
                          <input
                            value={wolDraft.broadcast}
                            placeholder="192.168.31.255"
                            onChange={(e) => setWolDraft({ ...wolDraft, broadcast: e.target.value })}
                          />
                        </label>
                        <p className="hint">MAC 可在目标设备「设备中心」的本机网卡区复制；BIOS 需开启远程唤醒（WOL），建议使用有线网络。</p>
                        <div className="wol-actions">
                          <button className="btn small primary" onClick={() => saveWol(d)}>保存</button>
                          <button className="btn small ghost" onClick={() => setWolEditing(null)}>取消</button>
                        </div>
                      </div>
                    ) : wolReady ? (
                      <>
                        <div className="wol-row">
                          <small>
                            远程唤醒（WOL）已配置
                            {target.state === 'verified' ? ' · 已验证可唤醒' : ' · 尚未实际验证'}
                          </small>
                          <button className="btn small ghost" onClick={() => openWolEdit(d)}>修改</button>
                        </div>
                        {!routeReason && !d.presence?.online && (
                          <button className="btn small" disabled={!network.lan || waking === d.deviceId} onClick={() => wakeDevice(d)}>
                            {!network.lan ? '唤醒需要局域网' : waking === d.deviceId ? '唤醒中…（最长等 30 秒）' : '唤醒设备'}
                          </button>
                        )}
                      </>
                    ) : (
                      <button className="btn small ghost" onClick={() => openWolEdit(d)}>设置远程唤醒</button>
                    )}
                  </div>
                );
              })()}
              {d.trust?.state === 'identity_changed' && (
                <div>
                  <p className="hint">核对设备后解除旧配对，再发起新的配对。</p>
                  <button className="btn small danger" onClick={() => {
                    if (confirm(`确认清除「${d.deviceName}」的旧配对记录？`)) unpair(d);
                  }}>解除旧配对</button>
                </div>
              )}
            </article>
          );
        })}
      </div>

      <div className="lan-devices">
        <h3>访问过本机的设备</h3>
        <p className="hint">
          只有访问过本机服务的设备才会出现在这里（如拉取共享清单、群聊发言、文件同步）。
          不主动扫描网络；设备名取自已配对信息，未配对设备仅显示短标识。
        </p>
        {accessLog.length === 0 ? (
          <p className="hint">暂无记录。当其他设备访问本机的共享、群聊或同步服务后会自动出现。</p>
        ) : (
          <table className="lan-table">
            <thead>
              <tr><th>设备</th><th>IP</th><th>来源</th><th>最近访问</th></tr>
            </thead>
            <tbody>
              {accessLog.map((r, i) => {
                const known = devices.find((d) => d.deviceId === r.requesterId);
                const kindLabel = r.kind === 'chat' ? '群聊' : r.kind === 'share' ? '共享清单' : r.kind === 'sync' ? '文件同步' : (r.kind || '未知');
                return (
                  <tr key={`${r.requesterId}-${i}`}>
                    <td className="mono">{known?.deviceName || known?.name || r.name || `${r.requesterId.slice(0, 8)}…`}</td>
                    <td className="mono">{r.ip}</td>
                    <td>{kindLabel}</td>
                    <td>{new Date(r.at).toLocaleString()}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {diagOpen && (
        <div className="modal-mask" onClick={() => setDiagOpen(null)}>
          <div className="modal sync-task-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>连接诊断 — {diagOpen.device.deviceName || diagOpen.device.deviceId}</h3>
              <button className="icon-btn" onClick={() => setDiagOpen(null)}>✕</button>
            </div>
            <div className="modal-body">
              <p className="hint">
                目标地址：<code className="mono">{diagOpen.device.network?.preferredAddress || '未知'}</code>
                {diagOpen.result?.overall && (
                  <span className={`badge ${diagOpen.result.overall === 'ok' ? 'ok' : 'warn'}`} style={{ marginLeft: 8 }}>
                    {diagOpen.result.overall === 'ok' ? '连接正常' : diagOpen.result.overall === 'warn' ? '存在待优化项' : '发现连接异常'}
                  </span>
                )}
              </p>
              {diagOpen.loading && <p className="hint" style={{ marginTop: 12 }}>正在逐项检测设备在线状态、端口连通性、配对、SMB 与磁盘空间…</p>}
              {diagOpen.error && <p className="error" style={{ marginTop: 12 }}>{diagOpen.error}</p>}
              {diagOpen.result && (
                <div className="diag-list">
                  {diagOpen.result.checks.map((item) => (
                    <div className="diag-item" key={item.id}>
                      <div className="diag-item-head">
                        <span className="diag-dot">{item.status === 'ok' ? '🟢' : item.status === 'warn' ? '🟡' : '🔴'}</span>
                        <strong>{item.label}</strong>
                        <span className="diag-value mono">{item.value}</span>
                      </div>
                      {item.advice && (
                        <div className="diag-advice">
                          <span className="hint">{item.advice}</span>
                          {item.actionPage && (
                            <button className="btn small ghost" onClick={() => { setDiagOpen(null); onAction(item.actionPage, diagOpen.device); }}>
                              前往处理
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              <div className="modal-foot">
                <button className="btn" disabled={diagOpen.loading} onClick={() => runDiagnostics(diagOpen.device)}>重新诊断</button>
                <button className="btn primary" onClick={() => setDiagOpen(null)}>关闭</button>
              </div>
            </div>
          </div>
        </div>
      )}

    </section>
  );
}
