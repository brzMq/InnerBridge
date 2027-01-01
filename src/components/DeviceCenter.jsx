/* global setInterval, clearInterval */
import React, { useEffect, useState } from 'react';
import EasyTierPage from './EasyTierPage.jsx';
import { networkContext, mountBlocker, deviceRouteBlocker } from '../../core/service-access.mjs';
import { workflowBlocker } from '../lib/device-workflow.js';
import { usePersistentState } from '../lib/ui-state.js';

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
  if (local) return '本机';
  if (d.trust?.state === 'identity_changed') return '设备身份已变化';
  if (revokedName) return '已被对方解除信任';
  if (!d.presence?.online) return '离线';
  return d.trust?.state === 'trusted' ? '在线 · 已信任' : '在线 · 待配对';
};

const platformLabel = (platform) => {
  if (platform === 'win32') return 'Windows';
  if (platform === 'darwin') return 'macOS';
  if (platform === 'linux') return 'Linux';
  return platform || '未知系统';
};

const shortId = (id) => (id && id.length > 18 ? `${id.slice(0, 10)}…${id.slice(-6)}` : (id || '未知'));

const TRUST_TTL_OPTIONS = [
  { value: 0, label: '长期有效' },
  { value: 30 * 24 * 60 * 60 * 1000, label: '30 天' },
  { value: 7 * 24 * 60 * 60 * 1000, label: '7 天' },
  { value: 24 * 60 * 60 * 1000, label: '24 小时（1 天）' },
  { value: 60 * 60 * 1000, label: '1 小时（临时）' },
];

const formatTrustExpiry = (expiresAt) => {
  const ts = Number(expiresAt) || 0;
  if (!ts) return '长期有效';
  const diff = ts - Date.now();
  const d = new Date(ts);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (diff <= 0) return '已过期';
  if (diff < 24 * 60 * 60 * 1000) {
    const mins = Math.max(1, Math.ceil(diff / 60000));
    if (mins < 60) return `剩余 ${mins} 分钟（至 ${hhmm}）`;
    const hours = Math.floor(mins / 60);
    return `剩余 ${hours} 小时（至 ${hhmm}）`;
  }
  return `有效期至 ${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
};

function DeviceIcon({ platform, deviceType }) {
  const props = { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '1.75', strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' };
  if (deviceType === 'phone') {
    return (
      <svg {...props}>
        <rect x="6" y="2" width="12" height="20" rx="2.5" />
        <path d="M11 18h2" />
      </svg>
    );
  }
  if (deviceType === 'laptop' || platform === 'darwin') {
    return (
      <svg {...props}>
        <rect x="3" y="4" width="18" height="12" rx="2" />
        <path d="M2 20h20" />
      </svg>
    );
  }
  return (
    <svg {...props}>
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8M12 17v4" />
    </svg>
  );
}

export default function DeviceCenter({ subTab = 'list', onSubTabChange, onAction, sys, pairingFocus, overlay }) {
  const [localSubTab, setLocalSubTab] = useState('list');
  const activeSubTab = subTab || localSubTab;
  const setSubTab = (next) => {
    setLocalSubTab(next);
    onSubTabChange?.(next);
  };
  const [devices, setDevices] = useState([]);
  const [expandedIds, setExpandedIds] = useState({});
  const toggleExpand = (id) => setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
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
  const [mobileInfo, setMobileInfo] = useState(null);
  const [mobileModal, setMobileModal] = useState(null); // { loading, qr, info, selectedUrl, pairCode, expiresAt, trustTtlMs }
  const [pendingTtlById, setPendingTtlById] = useState({});
  const [copiedId, setCopiedId] = useState('');

  const fmtPairCode = (code) => {
    const s = String(code || '').replace(/\s+/g, '');
    return s.length === 6 ? `${s.slice(0, 3)} ${s.slice(3)}` : s;
  };

  const refreshMobileInvite = async (url, info, trustTtlMs = 0) => {
    const invite = await window.api.mobile?.createInvite?.({ url, trustTtlMs }).catch(() => null);
    setMobileModal((prev) => (prev ? {
      ...prev,
      loading: false,
      qr: invite?.qr || '',
      info: info || prev.info,
      selectedUrl: invite?.url || url || '',
      pairCode: invite?.pairCode || '',
      expiresAt: invite?.expiresAt || 0,
      trustTtlMs,
    } : null));
  };

  const openMobileQr = async () => {
    setMobileModal({ loading: true, qr: '', info: mobileInfo, selectedUrl: '', pairCode: '', expiresAt: 0, trustTtlMs: 0 });
    try {
      const info = await window.api.mobile?.getSettings?.().catch(() => null);
      if (info) setMobileInfo(info);
      const defaultUrl = info?.accessUrls?.[0]?.url || info?.lanUrl || '';
      await refreshMobileInvite(defaultUrl, info, 0);
    } catch {
      setMobileModal({ loading: false, qr: '', info: null, selectedUrl: '', pairCode: '', expiresAt: 0, trustTtlMs: 0 });
    }
  };

  const approveMobileRequest = async (req) => {
    try {
      const ttlMs = Number(pendingTtlById[req.requestId] || 0);
      const next = await window.api.mobile?.approveRequest?.(req.requestId, ttlMs);
      if (next) setMobileInfo(next);
      setPendingTtlById((prev) => {
        const copy = { ...prev };
        delete copy[req.requestId];
        return copy;
      });
      const ttlLabel = TRUST_TTL_OPTIONS.find((o) => o.value === ttlMs)?.label || '长期有效';
      setNotice(`已信任移动设备「${req.name || req.deviceLabel}」（${ttlLabel}）。`);
    } catch (err) {
      setNotice(`批准失败：${err.message || err}`);
    }
  };

  const rejectMobileRequest = async (req) => {
    try {
      const next = await window.api.mobile?.rejectRequest?.(req.requestId);
      if (next) setMobileInfo(next);
      setNotice(`已拒绝「${req.name || req.deviceLabel}」的接入申请。`);
    } catch {
      setNotice('操作失败，请重试。');
    }
  };

  const revokeMobileDevice = async (client) => {
    const name = client.name || client.deviceLabel;
    if (!confirm(`确认解除「${name}」的信任？解除后该设备将立即断开，下次接入需重新配对或申请。`)) return;
    try {
      const next = await window.api.mobile?.revokeDevice?.(client.deviceId || client.clientId);
      if (next) setMobileInfo(next);
      setNotice(`已解除移动设备「${name}」的信任。`);
    } catch {
      setNotice('解除信任失败，请重试。');
    }
  };

  const copyDeviceId = (id) => {
    if (!id) return;
    navigator.clipboard?.writeText(id).catch(() => {});
    setCopiedId(id);
    globalThis.setTimeout(() => setCopiedId((cur) => (cur === id ? '' : cur)), 1500);
  };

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
    window.api.mobile?.getSettings?.().then((info) => { if (info) setMobileInfo(info); }).catch(() => {});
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
    const offMobilePending = window.api.mobile?.onPending?.(() => {
      window.api.mobile?.getSettings?.().then((info) => { if (info) setMobileInfo(info); }).catch(() => {});
    });
    return () => {
      clearInterval(timer);
      offIncoming?.();
      offRevoked?.();
      offMobilePending?.();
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
  const { ordered } = (() => {
    const rank = (d) => {
      if (d.deviceId === localDeviceId) return 2;
      if (d.presence?.online && d.trust?.state === 'trusted') return 0;
      if (d.presence?.online) return 1;
      return 3;
    };
    return { ordered: [...displayDevices].sort((a, b) => rank(a) - rank(b)) };
  })();
  const onlineCount = displayDevices.filter((d) => d.presence?.online).length;
  const pairedCount = devices.filter((d) => d.deviceId !== localDeviceId && d.trust?.state === 'trusted').length;
  const [onboardDone, setOnboardDone] = usePersistentState('devices.onboardDone', () => {
    try { return localStorage.getItem('innerbridge-onboarded') === '1'; } catch { return false; }
  });
  const finishOnboarding = () => {
    try { localStorage.setItem('innerbridge-onboarded', '1'); } catch { /* ignore */ }
    setOnboardDone(true);
  };

  const mobileClients = mobileInfo?.onlineClients || [];
  const onlineMobileCount = mobileClients.filter((c) => c.online).length;
  const tabsHeader = (
    <div className="page-tabs" role="tablist" aria-label="设备中心">
      <button type="button" role="tab" aria-selected={activeSubTab === 'list'} className={`page-tab ${activeSubTab === 'list' ? 'active' : ''}`} onClick={() => setSubTab('list')}>设备列表</button>
      <button type="button" role="tab" aria-selected={activeSubTab === 'easytier'} className={`page-tab ${activeSubTab === 'easytier' ? 'active' : ''}`} onClick={() => setSubTab('easytier')}>
        {network.connected && <span className="page-tab-dot" aria-hidden="true" />}
        异地连接 · EasyTier
      </button>
      {activeSubTab === 'list' && (
        <div className="page-tabs-meta">
          <span className="hint">{onlineCount} 台桌面在线{onlineMobileCount > 0 ? ` · ${onlineMobileCount} 台手机在线` : ''}</span>
          <button type="button" className="btn small ghost" onClick={openMobileQr}>手机接入</button>
          <button type="button" className="btn small" onClick={refresh}>刷新</button>
        </div>
      )}
    </div>
  );

  if (activeSubTab === 'easytier') {
    return (
      <section className="device-center app-page-surface">
        {tabsHeader}
        <EasyTierPage onDevices={() => setSubTab('list')} />
      </section>
    );
  }

  return (
    <section className="device-center app-page-surface">
      {tabsHeader}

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

      {(mobileInfo?.pendingRequests || []).map((req) => (
        <div className="pairing-notice" key={req.requestId}>
          <strong>{req.name || req.deviceLabel}</strong>（<span className="mono">{req.ip || '局域网'}</span>）请求接入移动工作台，请核对手机端确认码：
          <strong className="mono">{req.verifyCode}</strong>
          <select
            className="text-input"
            aria-label="授权有效期"
            style={{ width: 'auto', minWidth: 112 }}
            value={pendingTtlById[req.requestId] ?? 0}
            onChange={(e) => setPendingTtlById((prev) => ({ ...prev, [req.requestId]: Number(e.target.value) || 0 }))}
          >
            {TRUST_TTL_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <button type="button" className="btn small primary" onClick={() => approveMobileRequest(req)}>
            信任并允许
          </button>
          <button type="button" className="btn small" onClick={() => rejectMobileRequest(req)}>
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
        无法刷新设备列表。 <button className="btn small" onClick={() => onAction('settings:ports')}>检查本机服务</button>
      </div>}

      <div className="device-list-cards">
        {pairedCount === 0 && !onboardDone && (
          <section className="onboarding-card" aria-label="首次使用引导">
            <div className="onboarding-head">
              <strong>欢迎使用 InnerBridge · 3 步开始</strong>
              <button type="button" className="btn small ghost" onClick={finishOnboarding}>我知道了</button>
            </div>
            <ol className="onboarding-steps">
              <li><b>连接网络</b><span>两台设备连接同一局域网；不在一起时先在「异地连接」中启用组网。</span></li>
              <li><b>完成配对</b><span>在下方设备列表点「发起配对」，核对两端显示的 6 位验证码。</span></li>
              <li><b>开始使用</b><span>配对后可浏览远程文件、发送文件、创建同步任务。</span></li>
            </ol>
            <div className="onboarding-actions">
              <button type="button" className="btn small" onClick={() => setSubTab('easytier')}>设置异地连接</button>
            </div>
          </section>
        )}
        {ordered.map((d) => {
          const isLocal = d.deviceId === localDeviceId;
          const revokedName = revokedBy[d.deviceId] || '';
          const { routeReason } = d;
          const offline = !isLocal && !d.presence?.online;
          const expanded = Boolean(expandedIds[d.deviceId]);
          const capabilityLimit = (name) => {
            if (offline) return routeReason ? '暂不可达' : '离线';
            if (name === 'wolSender' && !network.lan) return '需局域网';
            if (name === 'smbShare' && isLocal && !sys.isAdmin) return '需管理员';
            return '';
          };
          const osText = platformLabel(isLocal ? sys.platform : d.platform);
          const stateLabel = routeReason ? '暂不可达' : statusText(d, isLocal, revokedName);
          const badgeTone = isLocal
            ? 'local'
            : (revokedName || d.trust?.state === 'identity_changed')
              ? 'warn'
              : d.presence?.online ? 'online' : 'offline';
          const localIp = sys.ips?.[0]?.ip || '';
          const displayName = isLocal ? (d.deviceName || sys.hostname) : d.deviceName;
          const target = wolTargets[d.deviceId];
          const wolReady = target?.state === 'verified' || target?.state === 'configured';
          const subLine = isLocal
            ? [
                osText,
                localIp && localIp !== displayName ? localIp : '',
                isWin ? (sys.isAdmin ? '管理员权限' : '普通权限') : '',
              ].filter(Boolean).join(' · ')
            : offline
              ? `${routeReason || '当前离线'} · ${osText}${wolReady ? ' · 已配置 WOL' : ''}`
              : [
                  d.network?.preferredAddress || '',
                  osText,
                  d.presence?.source === 'easytier' ? 'EasyTier 异地' : '局域网直连',
                  d.services?.tls ? 'TLS' : '未声明 TLS',
                ].filter(Boolean).join(' · ');

          const actions = [];
          if (!isLocal && d.trust?.state === 'trusted') {
            actions.push(['remoteFs', 'remoteFs', '浏览文件'], ['transfer', 'transfer', '发文件'], ['remoteFs', 'remoteSearch', '搜索']);
          }
          const shortcuts = actions.map(([kind, page, label]) => ({
            page, label, reason: routeReason || workflowBlocker(kind, d, { revoked: !!revokedName })?.message,
          }));
          const secondaryActions = [];
          if (!isLocal && d.trust?.state === 'trusted') {
            secondaryActions.push({ page: 'sync', label: '创建同步', reason: routeReason || workflowBlocker('sync', d, { revoked: !!revokedName })?.message });
            if (!isWin && d.platform === 'win32') {
              secondaryActions.push({ page: 'main', label: 'SMB 挂载', reason: routeReason || workflowBlocker('share', d, { revoked: !!revokedName })?.message });
            }
          }
          const blockers = [...new Set([...shortcuts, ...secondaryActions].map((s) => s.reason).filter(Boolean))];

          return (
            <article className={`device-card-v2 ${offline ? 'is-offline' : ''}`} key={d.deviceId}>
              <div className="device-card-head">
                <span className="device-card-icon">
                  <DeviceIcon platform={isLocal ? sys.platform : d.platform} deviceType={d.deviceType} />
                </span>
                <div className="device-card-copy">
                  <div className="device-card-title-row">
                    <strong>{displayName}</strong>
                    <span className={`device-badge ${badgeTone}`}>
                      <i aria-hidden="true" />
                      {stateLabel}
                    </span>
                  </div>
                  <small>{subLine}</small>
                </div>
                <div className="device-row-actions">
                  {!isLocal && d.trust?.state === 'trusted' && !offline && shortcuts.map(({ page, label, reason }, idx) => (
                    <button key={page} type="button" className={`btn small ${idx === 0 ? 'soft' : ''} ${page === 'remoteSearch' ? 'device-action-extra' : ''}`} disabled={!!reason} onClick={() => onAction(page, d)}>{label}</button>
                  ))}
                  {!isLocal && d.trust?.state === 'trusted' && offline && wolReady && !routeReason && (
                    <button type="button" className="btn small" disabled={!network.lan || waking === d.deviceId} onClick={() => wakeDevice(d)}>
                      {!network.lan ? '需局域网' : waking === d.deviceId ? '唤醒中…' : '唤醒'}
                    </button>
                  )}
                  {!isLocal && d.trust?.state !== 'trusted' && d.trust?.state !== 'identity_changed' && (
                    <button type="button" className="btn small primary" disabled={pairingBusy || pairing?.state === 'pending' || offline} onClick={() => requestPairing(d)}>
                      {revokedName ? '重新配对' : '发起配对'}
                    </button>
                  )}
                  {d.trust?.state === 'identity_changed' && (
                    <button type="button" className="btn small danger" onClick={() => {
                      if (confirm(`确认清除「${d.deviceName}」的旧配对记录？`)) unpair(d);
                    }}>解除旧配对</button>
                  )}
                  <button
                    type="button"
                    className="btn small ghost"
                    aria-expanded={expanded}
                    onClick={() => toggleExpand(d.deviceId)}
                  >
                    {expanded ? '收起 ▴' : '详情 ▾'}
                  </button>
                </div>
              </div>

              {expanded && (
                <div className="device-card-detail">
                  <div className="device-detail-grid">
                    <div><span>IP 地址</span><strong className="mono">{isLocal ? (localIp || '本机') : (d.network?.preferredAddress || '未知')}</strong></div>
                    <div><span>系统平台</span><strong>{osText}</strong></div>
                    {!isLocal && <div><span>传输安全</span><strong>{d.services?.tls ? '支持 TLS 加密' : '未声明 TLS'}</strong></div>}
                    <div>
                      <span>设备 ID</span>
                      <div className="device-id-inline">
                        <strong className="mono" title={d.deviceId}>{shortId(d.deviceId)}</strong>
                        <button type="button" className="device-copy-btn" onClick={() => copyDeviceId(d.deviceId)}>
                          {copiedId === d.deviceId ? '已复制' : '复制'}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="device-capabilities">
                    {Object.entries(d.capabilities || {})
                      .filter(([, c]) => c.supported)
                      .map(([name, c]) => {
                        const limit = capabilityLimit(name);
                        const ready = !limit && c.available;
                        return (
                          <span key={name} className={`capability-badge ${ready ? 'cap-on' : 'cap-off'}`} title={limit || c.reasonCode || ''}>
                            <i className="cap-dot" aria-hidden="true" />
                            {CAPABILITY_META[name] || name}
                            {!ready && <small>{limit || capabilityStatus(c)}</small>}
                          </span>
                        );
                      })}
                  </div>

                  {!isWin && !offline && mountBlocker(d.network?.preferredAddress, overlay) &&
                    <p className="hint">{mountBlocker(d.network.preferredAddress, overlay)}</p>}
                  {blockers.map((reason) => <p className="hint" key={reason}>{reason}</p>)}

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
                          <button type="button" className="btn small ghost" onClick={() => navigator.clipboard?.writeText(n.mac)}>复制</button>
                        </div>
                      ))}
                    </div>
                  )}

                  {!isLocal && (
                    <div className="device-card-footer">
                      <div className="device-card-footer-left">
                        {shortcuts.filter((s) => s.page === 'remoteSearch').map(({ page, label, reason }) => (
                          <button key={page} type="button" className="btn small device-action-narrow-only" disabled={!!reason || offline} onClick={() => onAction(page, d)}>{label}</button>
                        ))}
                        {secondaryActions.map(({ page, label, reason }) => (
                          <button key={page} type="button" className="btn small" disabled={!!reason} onClick={() => onAction(page, d)}>{label}</button>
                        ))}
                        <button type="button" className="btn small" onClick={() => runDiagnostics(d)}>连接诊断</button>
                        {d.trust?.state === 'trusted' && (
                          <button type="button" className="btn small danger ghost" onClick={() => unpair(d)}>解除配对</button>
                        )}
                      </div>
                      {d.trust?.state === 'trusted' && wolEditing !== d.deviceId && (
                        wolReady ? (
                          <div className="device-card-footer-right">
                            <span className="hint">WOL 已配置{target.state === 'verified' ? ' · 已验证' : ' · 待验证'}</span>
                            <button type="button" className="btn small ghost" onClick={() => openWolEdit(d)}>修改</button>
                          </div>
                        ) : (
                          <button type="button" className="btn small ghost" onClick={() => openWolEdit(d)}>设置远程唤醒</button>
                        )
                      )}
                    </div>
                  )}

                  {!isLocal && d.trust?.state === 'trusted' && wolEditing === d.deviceId && (
                    <div className="wol-block">
                      <div className="wol-form">
                        <label>
                          目标 MAC
                          <input
                            className="text-input"
                            value={wolDraft.targetMac}
                            placeholder="AA-BB-CC-DD-EE-FF"
                            onChange={(e) => setWolDraft({ ...wolDraft, targetMac: e.target.value })}
                          />
                        </label>
                        <label>
                          广播地址
                          <input
                            className="text-input"
                            value={wolDraft.broadcast}
                            placeholder="192.168.31.255"
                            onChange={(e) => setWolDraft({ ...wolDraft, broadcast: e.target.value })}
                          />
                        </label>
                        <p className="hint">MAC 可在目标设备「设备中心」的本机详情中复制；BIOS 需开启远程唤醒（WOL），建议使用有线网络。</p>
                        <div className="wol-actions">
                          <button type="button" className="btn small primary" onClick={() => saveWol(d)}>保存</button>
                          <button type="button" className="btn small ghost" onClick={() => setWolEditing(null)}>取消</button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </article>
          );
        })}
      </div>

      {mobileClients.length > 0 && (
        <>
          <div className="device-section-label">
            <span>已信任的移动设备</span>
            <span className="hint">{onlineMobileCount} 台在线 · 共 {mobileClients.length} 台已信任</span>
          </div>
          <div className="device-list-cards">
            {mobileClients.map((c) => (
              <article className={`device-card-v2 ${c.online ? '' : 'is-offline'}`} key={c.deviceId || c.clientId}>
                <div className="device-card-head">
                  <span className="device-card-icon">
                    <DeviceIcon deviceType="phone" />
                  </span>
                  <div className="device-card-copy">
                    <div className="device-card-title-row">
                      <strong>{c.name || c.deviceLabel}</strong>
                      <span className={`device-badge ${c.online ? 'online' : 'offline'}`}>
                        <i aria-hidden="true" />
                        {c.online ? '已信任 · 在线' : '已信任 · 离线'}
                      </span>
                    </div>
                    <small>
                      {[c.ip, c.deviceLabel, formatTrustExpiry(c.expiresAt), c.lastAction, !c.online && c.lastSeenAt ? new Date(c.lastSeenAt).toLocaleString() : ''].filter(Boolean).join(' · ')}
                    </small>
                  </div>
                  <div className="device-row-actions">
                    <button type="button" className="btn small soft" disabled={!c.online} onClick={() => onAction('transfer', { mobileClient: c })}>发文件</button>
                    <button type="button" className="btn small" onClick={() => window.api.mobile?.openReceiveDir?.()}>快传目录</button>
                    <button type="button" className="btn small danger ghost" onClick={() => revokeMobileDevice(c)}>解除信任</button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </>
      )}

      <details className="lan-devices">
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>访问过本机的设备（{accessLog.length}）</summary>
        <p className="hint" style={{ marginTop: 8 }}>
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
                const kindLabel = r.kind === 'chat' ? '群聊' : r.kind === 'mobile' ? '移动工作台' : r.kind === 'share' ? '共享清单' : r.kind === 'sync' ? '文件同步' : (r.kind || '未知');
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
      </details>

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
                        <span className={`diag-dot is-${item.status}`} aria-hidden="true" />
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

      {mobileModal && (
        <div className="modal-mask" onClick={() => setMobileModal(null)}>
          <div className="modal sync-task-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>手机接入（移动工作台）</h3>
              <button type="button" className="icon-btn" onClick={() => setMobileModal(null)}>✕</button>
            </div>
            <div className="modal-body">
              {mobileModal.loading ? (
                <p className="hint">正在生成接入信息…</p>
              ) : (() => {
                const urls = mobileModal.info?.accessUrls || [];
                const activeUrl = mobileModal.selectedUrl || mobileModal.info?.lanUrl || '';
                const activeTtl = Number(mobileModal.trustTtlMs || 0);
                const ttlLabel = TRUST_TTL_OPTIONS.find((o) => o.value === activeTtl)?.label || '长期有效';
                const pairCode = mobileModal.pairCode || '';
                const inviteText = pairCode
                  ? `InnerBridge 移动工作台\n地址：${activeUrl}\n一次性配对码：${fmtPairCode(pairCode)}（5 分钟内有效）\n授权有效期：${ttlLabel}`
                  : `InnerBridge 移动工作台\n地址：${activeUrl}`;
                return (
                  <div className="mobile-connect-ways">
                    <div className="row" style={{ flexWrap: 'wrap', gap: 12 }}>
                      {urls.length > 1 && (
                        <label className="settings-inline-field">
                          接入地址
                          <select
                            className="text-input"
                            value={activeUrl}
                            onChange={(e) => refreshMobileInvite(e.target.value, mobileModal.info, activeTtl)}
                          >
                            {urls.map((u) => (
                              <option key={u.url} value={u.url}>{u.label} — {u.url}</option>
                            ))}
                          </select>
                        </label>
                      )}
                      <label className="settings-inline-field">
                        授权有效期
                        <select
                          className="text-input"
                          value={activeTtl}
                          onChange={(e) => refreshMobileInvite(activeUrl, mobileModal.info, Number(e.target.value) || 0)}
                        >
                          {TRUST_TTL_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <div className="mobile-qr-box">
                      {mobileModal.qr
                        ? <img src={mobileModal.qr} alt="移动工作台扫码二维码" width={168} height={168} />
                        : <span className="hint">未检测到可用局域网 IP，请先连接局域网或开启 EasyTier。</span>}
                      <div className="mobile-qr-meta">
                        <strong>仅可信设备可接入</strong>
                        <span className="hint">1. 扫码即完成一次性配对验证并加入信任列表；</span>
                        <span className="hint">2. 或直接打开下方地址，输入 6 位一次性配对码：</span>
                        {pairCode && (
                          <div className="row" style={{ gap: 8, alignItems: 'center', marginTop: 4 }}>
                            <strong className="mono" style={{ fontSize: 18, letterSpacing: 2 }}>{fmtPairCode(pairCode)}</strong>
                            <button type="button" className="btn small ghost" onClick={() => copyDeviceId(pairCode)}>
                              {copiedId === pairCode ? '已复制' : '复制配对码'}
                            </button>
                            <button type="button" className="btn small ghost" onClick={() => refreshMobileInvite(activeUrl, mobileModal.info, activeTtl)}>
                              刷新配对码
                            </button>
                          </div>
                        )}
                        <span className="hint">配对码 5 分钟内有效、单次使用；验证后授权时长为「{ttlLabel}」。</span>
                        {activeUrl && (
                          <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                            <code className="mono">{activeUrl}</code>
                            <button type="button" className="btn small ghost" onClick={() => copyDeviceId(activeUrl)}>
                              {copiedId === activeUrl ? '已复制' : '复制地址'}
                            </button>
                            <button type="button" className="btn small" onClick={() => copyDeviceId(inviteText)}>
                              {copiedId === inviteText ? '已复制说明' : '复制接入说明'}
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                    <p className="hint">若未提前获取配对码，手机打开地址后也可点击「申请接入此电脑」，在设备中心核对 4 位确认码后批准。不在同一局域网时，可在手机安装 EasyTier 加入同一私网后用虚拟 IP 访问。</p>
                  </div>
                );
              })()}
              <div className="modal-foot">
                <button type="button" className="btn small ghost" onClick={() => { setMobileModal(null); onAction('settings:security'); }}>管理移动端权限</button>
                <button type="button" className="btn small primary" onClick={() => setMobileModal(null)}>关闭</button>
              </div>
            </div>
          </div>
        </div>
      )}

    </section>
  );
}
