/* global setInterval, clearInterval */
import React, { useEffect, useState, useCallback, useRef } from 'react';
import { usePersistentState } from '../lib/ui-state.js';

const fmtSize = (n) => {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024 * 1024) return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(2)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${v} B`;
};

const SEND_STATE = { queued: '排队中', waiting: '等待接收', sending: '传输中', reconnecting: '正在重连', paused: '等待续传', checking: '正在确认接收结果', unconfirmed: '接收结果待确认', done: '已完成', error: '失败', cancelled: '已取消' };
const RECEIVE_STATE = { accepted: '等待发送', transferring: '正在接收', verifying: '正在校验', completed: '接收完成', indeterminate: '需核对落盘结果', failed: '接收失败' };

export default function TransferPage({ isWin = false, isAdmin = false, intent, onIntentHandled, onViewTask }) {
  const [info, setInfo] = useState(null);
  const [ports, setPorts] = useState(null);
  const [devices, setDevices] = useState([]);
  const [trustedDevices, setTrustedDevices] = useState([]);
  const [mobileClients, setMobileClients] = useState([]);
  const [mobileInfo, setMobileInfo] = useState(null);
  const [mobileOutbound, setMobileOutbound] = useState([]);
  const [mobileTextDraft, setMobileTextDraft] = useState('');
  const [mobileTextBusy, setMobileTextBusy] = useState(false);
  const [copiedMobileText, setCopiedMobileText] = useState('');
  const [file, setFile] = usePersistentState('transfer.file', null);
  const [target, setTarget] = usePersistentState('transfer.target', '');
  const [sends, setSends] = useState([]);
  const [offers, setOffers] = useState([]);
  const [receiving, setReceiving] = useState({}); // transferId -> {state, targetDir}
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [section, setSection] = usePersistentState('transfer.section', 'send');
  const [focusedOffer, setFocusedOffer] = useState('');
  const [focusedSend, setFocusedSend] = useState('');
  const focusRef = useRef(null);
  const didFocus = useRef(false);
  const [offersLoaded, setOffersLoaded] = useState(false);
  const [tlsInfo, setTlsInfo] = useState(null);
  const [transferPrefs, setTransferPrefs] = useState({ compressFolders: false, cacheDir: '', speedLimitMBps: 0, autoResume: true, autoReceive: {} });

  useEffect(() => {
    if (!intent) return;
    if (intent.file) setFile(intent.file);
    if (intent.mobileClient) setTarget(`mobile:${intent.mobileClient.clientId}`);
    else if (intent.device) setTarget(intent.device.deviceId);
    didFocus.current = false;
    setFocusedOffer(intent.offerId || '');
    setFocusedSend(intent.sendId || '');
    setSection(intent.offerId ? 'receive' : (intent.section || 'send'));
    onIntentHandled?.();
  }, [intent, onIntentHandled]);
  useEffect(() => {
    if (!didFocus.current && focusRef.current) {
      focusRef.current.scrollIntoView({ block: 'nearest' });
      didFocus.current = true;
    }
  }, [sends, offers, section, focusedOffer, focusedSend]);
  const show = useCallback((text, ok = true) => { setMsg({ text, ok }); setTimeout(() => setMsg(null), 4000); }, []);
  const pickFile = async (kind = 'file') => {
    try {
      const selected = await window.api.transfer.selectFile(kind);
      if (!selected) return;
      setFile(selected);
      show(`已选择${selected.kind === 'folder' ? '文件夹' : '文件'}：${selected.name}`);
    } catch (e) { setError(String(e.message || e)); }
  };

  const refresh = useCallback(async () => {
    try {
      const [sd, of, allDevices, mobileInfo] = await Promise.all([
        window.api.transfer.sends().catch(() => []),
        window.api.transfer.listOffers(),
        window.api.discovery.list(),
        window.api.mobile?.getSettings?.().catch(() => null),
      ]);
      const trusted = (allDevices || []).filter((d) => d.trust?.state === 'trusted');
      setTrustedDevices(trusted);
      setDevices(trusted.filter((d) => d.presence?.online));
      setMobileInfo(mobileInfo || null);
      setMobileClients((mobileInfo?.onlineClients || []).filter((c) => c.online));
      setMobileOutbound(mobileInfo?.outbound || []);
      setSends(sd || []);
      setOffers(of || []);
      setOffersLoaded(true);
      // 汇总接收中的会话状态（accepted/transferring/completed）
      const recv = {};
      for (const o of of || []) {
        const st = await window.api.transfer.status(o.transferId).catch(() => null);
        if (st?.server?.state && st.server.state !== 'offered') recv[o.transferId] = { state: st.server.state, targetDir: st.server.targetDir };
      }
      setReceiving(recv);
    } catch { /* 忽略轮询失败 */ }
  }, []);

  useEffect(() => {
    window.api.transfer.info().then(setInfo).catch(() => setError('无法读取 P2P 传输服务状态'));
    window.api.security?.tlsInfo?.().then(setTlsInfo).catch(() => {});
    window.api.transfer.getSettings().then(setTransferPrefs).catch(() => {});
    window.api.services.ports().then(setPorts).catch(() => setPorts({ transfer: 49152, pairing: 7891 }));
    window.api.discovery.list().then((all) => {
      const trusted = (all || []).filter((d) => d.trust?.state === 'trusted');
      setTrustedDevices(trusted);
      setDevices(trusted.filter((d) => d.presence?.online));
    }).catch(() => { setTrustedDevices([]); setDevices([]); });
    refresh();
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [refresh]);

  const send = async () => {
    if (!file) return show('请先选择要发送的文件或文件夹', false);
    if (!target) return show('请选择接收设备', false);
    if (target.startsWith('mobile:')) {
      if (file.kind === 'folder') {
        return show('手机网页暂不支持直接接收文件夹，请先压缩为 ZIP 或选择文件', false);
      }
      if (!file.path || !window.api.mobile?.pushFilePath) {
        return show('当前文件不支持推送到手机，请重新选择文件', false);
      }
      try {
        const next = await window.api.mobile.pushFilePath(file.path);
        if (next) setMobileInfo(next);
        setMobileOutbound(next?.outbound || []);
        show(`已推送「${file.name}」到手机，请在手机「快传 → 电脑发来的」点击下载`);
        setFile(null);
      } catch (e) {
        show(`推送到手机失败：${e.message || e}`, false);
      }
      return;
    }
    const dev = devices.find((d) => d.deviceId === target);
    if (!dev) return show('设备已离线或信任状态已变化，请重新选择', false);
    const transferPort = Number(ports?.transfer) || 49152;
    const pairingPort = Number(ports?.pairing) || 7891;
    try {
      const r = await window.api.transfer.offer({
        targetAddress: dev.network?.preferredAddress,
        targetPort: Number(dev.services?.transfer?.port) || transferPort,
        pairingPort: Number(dev.services?.pairing?.port) || pairingPort,
        targetDeviceId: dev.deviceId,
        targetDeviceName: dev.deviceName,
        file,
      });
      if (!r.ok) return show(r.error || `发起失败（${r.reasonCode}），请确认对端已开机且已配对`, false);
      show(`已向 ${dev.deviceName || dev.deviceId.slice(0, 8)} 发起传输：${r.name}`);
      setFile(null);
      setTarget('');
      refresh();
    } catch (e) { show(String(e.message || e), false); }
  };

  const decide = async (offer, accept) => {
    try {
      const r = await window.api.transfer.decide({ transferId: offer.transferId, accept });
      if (r.reasonCode === 'CANCELLED') return;
      if (!r.ok) return show(r.error || `操作失败（${r.reasonCode}）`, false);
      show(accept ? `已接受 ${offer.senderName} 的传输` : `已拒绝 ${offer.senderName} 的传输`);
      await refresh();
    } catch (e) { show(String(e.message || e), false); }
  };

  const controlSend = async (id, action) => {
    try {
      const result = await window.api.transfer[action](id);
      if (!result.ok) throw new Error(result.error || '操作失败');
      if (action === 'retry') show('已重新发送请求，请等待接收方确认');
      if (action === 'cancel') show('发送已取消');
      await refresh();
    } catch (e) { show(String(e.message || e), false); }
  };

  const removeSend = async (transferId) => {
    const result = await window.api.transfer.removeSend(transferId);
    if (!result.ok) return show(result.reasonCode === 'TRANSFER_ACTIVE' ? '传输进行中，暂不能删除' : '记录已不存在', false);
    setSends((all) => all.filter((item) => item.transferId !== transferId));
  };

  const saveTransferPrefs = async (patch) => {
    try {
      const result = await window.api.transfer.setSettings({ ...transferPrefs, ...patch });
      if (!result.ok) return show('传输设置保存失败', false);
      setTransferPrefs({
        compressFolders: result.compressFolders,
        cacheDir: result.cacheDir,
        speedLimitMBps: result.speedLimitMBps ?? 0,
        autoResume: result.autoResume !== false,
        autoReceive: result.autoReceive || {},
      });
      show(result.restartRequired ? '设置已保存，缓存目录将在重启应用后完全生效' : '传输设置已保存');
    } catch (e) { show(String(e.message || e), false); }
  };

  const chooseCacheDir = async () => {
    const selected = await window.api.transfer.selectCacheDir();
    if (selected) await saveTransferPrefs({ cacheDir: selected });
  };

  const updateAutoReceive = async (rule) => {
    try {
      const result = await window.api.transfer.setAutoReceive(rule);
      if (!result?.ok) return show(result?.error || '自动接收规则保存失败', false);
      setTransferPrefs((prev) => ({ ...prev, autoReceive: result.autoReceive || {} }));
      show(rule.remove ? '已移除自动接收规则' : '自动接收规则已保存');
    } catch (e) { show(String(e.message || e), false); }
  };

  const toggleAutoReceive = async (deviceId, enabled) => {
    const current = transferPrefs.autoReceive?.[deviceId] || {};
    let dir = current.dir || '';
    if (enabled && !dir) {
      const picked = await window.api.transfer.selectReceiveDir();
      if (!picked) return;
      dir = picked;
    }
    await updateAutoReceive({ deviceId, enabled, dir, maxSizeMB: current.maxSizeMB ?? 500 });
  };

  const pickAutoReceiveDir = async (deviceId) => {
    const current = transferPrefs.autoReceive?.[deviceId] || {};
    const picked = await window.api.transfer.selectReceiveDir(current.dir || '');
    if (!picked) return;
    await updateAutoReceive({ deviceId, dir: picked, enabled: current.enabled ?? false, maxSizeMB: current.maxSizeMB ?? 500 });
  };

  const tPort = Number(ports?.transfer) || 49152;
  const autoEnabledCount = Object.values(transferPrefs.autoReceive || {}).filter((rule) => rule?.enabled && rule.dir).length;
  const autoDeviceRows = (() => {
    const seen = new Set();
    const rows = [];
    for (const d of trustedDevices) {
      seen.add(d.deviceId);
      rows.push({ deviceId: d.deviceId, name: d.deviceName || d.deviceId.slice(0, 8), online: Boolean(d.presence?.online), address: d.network?.preferredAddress || '', orphan: false });
    }
    for (const id of Object.keys(transferPrefs.autoReceive || {})) {
      if (!seen.has(id)) rows.push({ deviceId: id, name: id.slice(0, 12), online: false, address: '', orphan: true });
    }
    return rows;
  })();
  const pendingOfferCount = offers.filter((offer) => {
    const state = receiving[offer.transferId]?.state || offer.state;
    return state === 'offered';
  }).length;

  const selectedTargetDevice = !target.startsWith('mobile:') ? (devices.find((d) => d.deviceId === target) || null) : null;
  const selectedMobileClient = target.startsWith('mobile:') ? (mobileClients.find((c) => `mobile:${c.clientId}` === target) || null) : null;
  const removeMobileOutbound = async (id) => {
    try {
      const next = await window.api.mobile?.removeOutbound?.(id);
      if (next) {
        setMobileInfo(next);
        setMobileOutbound(next.outbound || []);
      }
    } catch { /* ignore */ }
  };
  const sendMobileText = async () => {
    const text = mobileTextDraft.trim();
    if (!text) return;
    setMobileTextBusy(true);
    try {
      const next = await window.api.mobile?.pushText?.(text);
      if (next) {
        setMobileInfo(next);
        setMobileOutbound(next.outbound || []);
      }
      setMobileTextDraft('');
      show('已推送文本到手机，请在手机「快传 → 电脑发来的」中复制');
    } catch (e) {
      show(`推送文本到手机失败：${e.message || e}`, false);
    } finally {
      setMobileTextBusy(false);
    }
  };
  const copyMobileText = (text) => {
    if (!text) return;
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedMobileText(text);
    globalThis.setTimeout(() => setCopiedMobileText((cur) => (cur === text ? '' : cur)), 1500);
  };
  const displayedSends = [...sends]
    .sort((a, b) => Number(b.transferId === focusedSend) - Number(a.transferId === focusedSend))
    .slice(0, 3);

  const sendWorkspace = (
    <>
      <div className="transfer-target-bar">
        <strong>发送到</strong>
        <select
          aria-label="选择接收设备"
          value={target}
          onChange={(e) => setTarget(e.target.value)}
        >
          <option value="">{devices.length || mobileClients.length ? '选择在线设备（桌面或手机）…' : '暂无可用设备（请先配对或手机扫码接入）'}</option>
          {devices.length > 0 && mobileClients.length > 0 ? (
            <>
              <optgroup label="已配对桌面设备">
                {devices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.deviceName || d.deviceId.slice(0, 8)}（{d.network?.preferredAddress || '地址未知'}）
                  </option>
                ))}
              </optgroup>
              <optgroup label="在线移动设备（网页快传）">
                {mobileClients.map((c) => (
                  <option key={`mobile:${c.clientId}`} value={`mobile:${c.clientId}`}>
                    {c.name || c.deviceLabel}（{c.ip || '网页接入'} · 手机快传）
                  </option>
                ))}
              </optgroup>
            </>
          ) : (
            <>
              {devices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.deviceName || d.deviceId.slice(0, 8)}（{d.network?.preferredAddress || '地址未知'}）
                </option>
              ))}
              {mobileClients.map((c) => (
                <option key={`mobile:${c.clientId}`} value={`mobile:${c.clientId}`}>
                  {c.name || c.deviceLabel}（{c.ip || '网页接入'} · 手机快传）
                </option>
              ))}
            </>
          )}
        </select>
        {selectedTargetDevice && (
          <span className="device-status-pill online">
            ● 在线 · {selectedTargetDevice.presence?.source === 'easytier' ? '异地连接' : '局域网'} · {selectedTargetDevice.services?.tls ? '支持加密' : '未声明 TLS'}
          </span>
        )}
        {selectedMobileClient && (
          <span className="device-status-pill online">
            ● 在线 · 手机快传（推送到手机一键下载）
          </span>
        )}
        {!selectedMobileClient && (!tlsInfo || tlsInfo.requireTls || !tlsInfo.enabled) && (
          <span className="transfer-target-meta">
            {!tlsInfo ? '尚未确认本机 TLS 配置' : tlsInfo.requireTls ? '本机强制 TLS 加密' : '本机未启用 TLS'}
          </span>
        )}
      </div>

      <div className="transfer-dropzone">
        <strong>选择要发送的文件或文件夹</strong>
        <p>
          {isWin && isAdmin
            ? '管理员模式下请直接点击下方按钮选择文件或文件夹（受 Windows UIPI 限制不支持跨权限拖入）。'
            : '已配对设备间直连传输，使用签名认证与 SHA-256 完整性校验，不限制文件大小。'}
        </p>
        <div className="transfer-dropzone-actions">
          <button type="button" className="btn primary" onClick={() => pickFile('file')}>选择文件</button>
          <button type="button" className="btn" onClick={() => pickFile('folder')}>
            选择文件夹{transferPrefs.compressFolders ? '（压缩 ZIP）' : '（保持目录）'}
          </button>
        </div>
      </div>

      {selectedMobileClient && (
        <div className="transfer-target-bar" style={{ marginTop: 10 }}>
          <strong>发文本</strong>
          <input
            className="text-input"
            style={{ flex: 1 }}
            placeholder={`输入文本或链接发给 ${selectedMobileClient.name || selectedMobileClient.deviceLabel}…`}
            value={mobileTextDraft}
            onChange={(e) => setMobileTextDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) sendMobileText(); }}
          />
          <button type="button" className="btn small primary" disabled={mobileTextBusy || !mobileTextDraft.trim()} onClick={sendMobileText}>
            发送文本
          </button>
        </div>
      )}

      {file && (
        <div className="transfer-selected-bar">
          <span className="transfer-file-icon">{file.kind === 'folder' ? '▰' : '▤'}</span>
          <div>
            <strong>{file.name}</strong>
            <small>
              {file.kind === 'folder'
                ? `文件夹 · ${transferPrefs.compressFolders ? '发送前压缩为 ZIP' : '保持目录结构不压缩'}`
                : fmtSize(file.size)}
              {selectedTargetDevice
                ? ` → ${selectedTargetDevice.deviceName || selectedTargetDevice.deviceId.slice(0, 8)}`
                : selectedMobileClient
                  ? ` → ${selectedMobileClient.name || selectedMobileClient.deviceLabel}（手机快传）`
                  : ' · 请先选择接收设备'}
            </small>
          </div>
          <button type="button" className="btn small ghost" onClick={() => setFile(null)}>移除</button>
          <button type="button" className="btn primary" disabled={!file || !target} onClick={send}>发送</button>
        </div>
      )}

      {mobileOutbound.length > 0 && (
        <>
          <div className="transfer-flat-head">
            <h3>已推送到手机的内容</h3>
            <span className="hint">手机在「快传 → 电脑发来的」中查看或下载</span>
          </div>
          <div className="transfer-flat-list">
            {mobileOutbound.map((item) => (
              <div className="transfer-flat-row" key={item.id}>
                <span className="transfer-file-icon">{item.kind === 'file' ? '▤' : '¶'}</span>
                <div className="transfer-flat-copy">
                  <strong>{item.kind === 'file' ? item.name : item.text}</strong>
                  <span>
                    {item.kind === 'file' ? `${fmtSize(item.size)} · ` : '文本 · '}
                    {new Date(item.at).toLocaleTimeString()}
                  </span>
                </div>
                {item.kind === 'file' ? (
                  <em className={item.downloadCount > 0 ? 'ok-text' : ''}>
                    {item.downloadCount > 0 ? `手机已下载（${item.downloadCount} 次）` : '待手机下载'}
                  </em>
                ) : (
                  <em>已推送</em>
                )}
                <button type="button" className="transfer-history-delete" onClick={() => removeMobileOutbound(item.id)}>撤回</button>
              </div>
            ))}
          </div>
        </>
      )}
      {focusedSend && offersLoaded && !sends.some((s) => s.transferId === focusedSend) && <p role="status" className="hint">该发送记录已移除。</p>}
      {sends.length > 0 && (
        <>
          <div className="transfer-flat-head">
            <h3>最近发送</h3>
            <button type="button" className="btn small ghost" onClick={() => onViewTask?.('')}>查看全部任务 →</button>
          </div>
          <div className="transfer-flat-list">
            {displayedSends.map((s) => (
              <div className={`transfer-flat-row ${s.transferId === focusedSend ? 'notification-focus' : ''}`} ref={s.transferId === focusedSend ? focusRef : null} key={s.transferId}>
                <span className="transfer-file-icon">▤</span>
                <div className="transfer-flat-copy">
                  <strong>{s.name}</strong>
                  <span>
                    {s.state === 'done' ? fmtSize(s.total) : `${fmtSize(s.sent)} / ${fmtSize(s.total)}`}
                    {typeof s.encrypted === 'boolean' ? ` · ${s.encrypted ? 'TLS 已加密' : '含明文 HTTP'}` : ''}
                    {s.error ? ` · ${s.error}` : ''}
                    {s.state === 'sending' && s.bytesPerSecond > 0 ? ` · ${fmtSize(s.bytesPerSecond)}/s · 约 ${Math.ceil(s.remainingSeconds)} 秒` : ''}
                  </span>
                  {['waiting', 'sending', 'reconnecting', 'paused'].includes(s.state) && (
                    <div className="transfer-progress"><i style={{ width: `${s.total ? Math.min(100, (s.sent / s.total) * 100) : 0}%` }} /></div>
                  )}
                </div>
                <em className={s.state === 'error' ? 'error' : ''}>
                  {s.state === 'paused' ? (s.pauseReason === 'manual' ? '已手动暂停' : '等待自动续传') : (SEND_STATE[s.state] || s.state)}
                </em>
                {['waiting', 'sending', 'reconnecting'].includes(s.state) && <button className="btn small" onClick={() => controlSend(s.transferId, 'pause')}>暂停</button>}
                {['queued', 'waiting', 'sending', 'reconnecting', 'paused'].includes(s.state) && <button className="btn small" onClick={() => controlSend(s.transferId, 'cancel')}>取消</button>}
                {s.canResume && <button className="btn small" onClick={() => controlSend(s.transferId, 'resume')}>继续</button>}
                {s.canCheckResult && <button className="btn small" onClick={() => controlSend(s.transferId, 'checkResult')}>查询结果</button>}
                {['error', 'cancelled'].includes(s.state) && s.canRetry && <button className="btn small" onClick={() => controlSend(s.transferId, 'retry')}>重发</button>}
                <button className="transfer-history-delete" disabled={!['done', 'error', 'cancelled', 'unconfirmed'].includes(s.state)} title={['done', 'error', 'cancelled', 'unconfirmed'].includes(s.state) ? '删除记录' : '传输完成后可删除'} onClick={() => removeSend(s.transferId)}>删除</button>
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );

  const receiveWorkspace = (
    <>
      {autoEnabledCount > 0 && <p className="hint" style={{ marginBottom: 10 }}>已为 {autoEnabledCount} 台信任设备开启自动接收，超过上限或目录不可用时仍需手动确认。</p>}
      {focusedOffer && offersLoaded && !offers.some((offer) => offer.transferId === focusedOffer) && <p role="status" className="hint">所选请求已失效或已取消。</p>}
      {offers.length === 0 ? (
        <div className="transfer-dropzone">
          <strong>正在等待传输请求</strong>
          <p>保持 InnerBridge 运行，来自已配对设备的发送请求会出现在这里；文件校验通过后才会写入所选目录。</p>
        </div>
      ) : (
        <div className="transfer-flat-list">
          {[...offers].sort((a, b) => Number(b.transferId === focusedOffer) - Number(a.transferId === focusedOffer)).map((o) => {
            const state = receiving[o.transferId]?.state || o.state;
            return (
              <div key={o.transferId} ref={o.transferId === focusedOffer ? focusRef : null} className={`transfer-flat-row ${o.transferId === focusedOffer ? 'notification-focus' : ''}`}>
                <span className="transfer-file-icon">{o.kind === 'folder' ? '▰' : '▤'}</span>
                <div className="transfer-flat-copy">
                  <strong>{o.name}</strong>
                  <span>来自 {o.senderName} · {o.kind === 'folder' ? '文件夹' : fmtSize(o.size)}{typeof o.encrypted === 'boolean' ? ` · ${o.encrypted ? 'TLS 已加密' : '含明文 HTTP'}` : ''}</span>
                </div>
                {state !== 'offered'
                  ? <em className={state === 'failed' ? 'error' : ''}>{RECEIVE_STATE[state] || state}</em>
                  : <div className="transfer-offer-actions">
                      <button className="btn small danger" onClick={() => decide(o, false)}>拒绝</button>
                      <button className="btn small primary" onClick={() => decide(o, true)}>接受</button>
                    </div>}
                {state !== 'offered' && <button className="btn small" onClick={() => onViewTask?.(`receive:${o.transferId}`)}>查看任务</button>}
              </div>
            );
          })}
        </div>
      )}
      {((mobileInfo?.recent?.uploads || []).length > 0 || (mobileInfo?.recent?.texts || []).length > 0) && (
        <>
          <div className="transfer-flat-head" style={{ marginTop: 18 }}>
            <h3>手机快传收件</h3>
            <div className="row" style={{ gap: 8 }}>
              {mobileInfo?.receiveDir && <span className="hint mono">{mobileInfo.receiveDir}</span>}
              <button type="button" className="btn small" onClick={() => window.api.mobile?.openReceiveDir?.()}>打开目录</button>
            </div>
          </div>
          <div className="transfer-flat-list">
            {(mobileInfo?.recent?.texts || []).slice(0, 10).map((item) => (
              <div className="transfer-flat-row" key={item.id}>
                <span className="transfer-file-icon">¶</span>
                <div className="transfer-flat-copy">
                  <strong title={item.text}>{item.text}</strong>
                  <span>文本 · 来自 {item.sender || '手机'} · {new Date(item.at).toLocaleTimeString()}</span>
                </div>
                <button type="button" className="btn small ghost" onClick={() => copyMobileText(item.text)}>
                  {copiedMobileText === item.text ? '已复制' : '复制'}
                </button>
              </div>
            ))}
            {(mobileInfo?.recent?.uploads || []).slice(0, 10).map((item) => (
              <div className="transfer-flat-row" key={item.id}>
                <span className="transfer-file-icon">▤</span>
                <div className="transfer-flat-copy">
                  <strong title={item.name}>{item.name}</strong>
                  <span>{fmtSize(item.size)} · 来自 {item.sender || '手机'} · {new Date(item.at).toLocaleTimeString()}</span>
                </div>
                <button type="button" className="btn small ghost" onClick={() => window.api.mobile?.openReceiveDir?.()}>打开目录</button>
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );

  const settingsWorkspace = (
    <>
      <div className="port-summary-bar" style={{ marginBottom: 14 }}>
        <span className={`port-summary-stat ${info?.port ? 'ok' : 'warn'}`}><i aria-hidden="true" />{info?.port ? `传输服务监听 ${info?.host || '0.0.0.0'}:${info?.port || tPort}` : '传输服务未启动'}</span>
        <span className="hint">监听端口与全局 TLS 策略请在「服务设置」中统一管理。</span>
      </div>
      <div className="transfer-settings-grid">
        <div><span>文件夹传输</span><strong>{transferPrefs.compressFolders ? '压缩为 ZIP' : '默认不压缩'}</strong><small>内网传输默认保持目录结构，减少压缩等待。</small><label className="transfer-toggle"><input type="checkbox" checked={transferPrefs.compressFolders} onChange={(e) => saveTransferPrefs({ compressFolders: e.target.checked })} />压缩文件夹</label></div>
        <div>
          <span>传输限速</span>
          <strong>{transferPrefs.speedLimitMBps > 0 ? `${transferPrefs.speedLimitMBps} MB/s` : '不限速'}</strong>
          <small>限制大文件发送速率，修改后对正在进行的传输立即生效。</small>
          <div className="task-field-row" style={{ marginTop: 6 }}>
            {[0, 5, 20, 50].map((val) => (
              <button key={val} className={`btn small ${Number(transferPrefs.speedLimitMBps) === val ? 'primary' : ''}`} onClick={() => saveTransferPrefs({ speedLimitMBps: val })}>
                {val === 0 ? '不限速' : `${val} MB/s`}
              </button>
            ))}
            <input
              className="text-input"
              type="number"
              min="0"
              max="1000"
              aria-label="自定义限速 MB/s"
              style={{ width: 88, flex: '0 0 88px' }}
              value={transferPrefs.speedLimitMBps}
              onChange={(e) => saveTransferPrefs({ speedLimitMBps: Math.max(0, Math.min(1000, Number(e.target.value) || 0)) })}
            />
          </div>
        </div>
        <div>
          <span>断点自动续传</span>
          <strong>{transferPrefs.autoResume ? '已启用' : '已关闭'}</strong>
          <small>网络断开恢复或应用重启后自动续传未完成任务（手动暂停除外）。</small>
          <label className="transfer-toggle"><input type="checkbox" checked={transferPrefs.autoResume} onChange={(e) => saveTransferPrefs({ autoResume: e.target.checked })} />启用自动续传</label>
        </div>
        <div className="wide"><span>缓存目录</span><strong className="mono">{transferPrefs.cacheDir || info?.root || '—'}</strong><small>内容校验通过后才会移动到你选择的保存目录；修改目录后需重启应用。</small><button className="btn small" onClick={chooseCacheDir}>修改缓存目录</button></div>
        <div className="wide">
          <span>信任设备自动接收</span>
          <strong>{autoEnabledCount > 0 ? `已启用 ${autoEnabledCount} 台设备` : '默认关闭'}</strong>
          <small>仅对已配对信任设备生效。开启后，来自对应设备的文件校验通过将直接保存到默认目录，无需弹窗确认；解除配对时自动清除规则。</small>
          {autoDeviceRows.length === 0 ? (
            <p className="hint" style={{ marginTop: 8 }}>暂无已配对设备，请先在「设备中心」完成配对。</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
              {autoDeviceRows.map((row) => {
                const rule = transferPrefs.autoReceive?.[row.deviceId] || { enabled: false, dir: '', maxSizeMB: 500 };
                return (
                  <div key={row.deviceId} style={{ padding: '10px 12px', borderRadius: 8, border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div className="row" style={{ flexWrap: 'wrap', gap: 8, justifyContent: 'space-between' }}>
                      <div className="row" style={{ gap: 8 }}>
                        <strong>{row.name}</strong>
                        <span className={`badge ${row.online ? 'ok' : ''}`}>{row.online ? '在线' : row.orphan ? '未发现' : '离线'}</span>
                        {row.address && <small className="mono">{row.address}</small>}
                      </div>
                      <div className="row" style={{ gap: 8 }}>
                        {!row.orphan && (
                          <label className="transfer-toggle" style={{ margin: 0 }}>
                            <input type="checkbox" checked={Boolean(rule.enabled)} onChange={(e) => toggleAutoReceive(row.deviceId, e.target.checked)} />
                            自动接收
                          </label>
                        )}
                        {row.orphan && (
                          <button className="btn small ghost" onClick={() => updateAutoReceive({ deviceId: row.deviceId, remove: true })}>移除规则</button>
                        )}
                      </div>
                    </div>
                    <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                      <small className="mono" style={{ overflowWrap: 'anywhere' }}>{rule.dir || '尚未选择默认接收目录'}</small>
                      <button className="btn small" onClick={() => pickAutoReceiveDir(row.deviceId)}>选择目录</button>
                    </div>
                    <div className="task-field-row" style={{ flexWrap: 'wrap', gap: 6 }}>
                      <small>单文件上限：</small>
                      {[0, 100, 500, 2048].map((val) => (
                        <button
                          key={val}
                          className={`btn small ${Number(rule.maxSizeMB ?? 500) === val ? 'primary' : ''}`}
                          onClick={() => updateAutoReceive({ deviceId: row.deviceId, enabled: Boolean(rule.enabled), dir: rule.dir, maxSizeMB: val })}
                        >
                          {val === 0 ? '不限' : val >= 1024 ? `${val / 1024} GB` : `${val} MB`}
                        </button>
                      ))}
                      <input
                        className="text-input"
                        type="number"
                        min="0"
                        max="102400"
                        aria-label={`${row.name}自动接收上限 MB`}
                        style={{ width: 92, flex: '0 0 92px' }}
                        value={rule.maxSizeMB ?? 500}
                        onChange={(e) => updateAutoReceive({
                          deviceId: row.deviceId,
                          enabled: Boolean(rule.enabled),
                          dir: rule.dir,
                          maxSizeMB: Math.max(0, Math.min(102400, Math.floor(Number(e.target.value) || 0))),
                        })}
                      />
                      <small>MB</small>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </>
  );

  return (
    <section className="app-page-surface transfer-page-unified">
      <div className="page-tabs" role="tablist" aria-label="P2P 传输">
        <button type="button" role="tab" aria-selected={section === 'send'} className={`page-tab ${section === 'send' ? 'active' : ''}`} onClick={() => setSection('send')}>发送</button>
        <button type="button" role="tab" aria-selected={section === 'receive'} className={`page-tab ${section === 'receive' ? 'active' : ''}`} onClick={() => setSection('receive')}>
          接收{pendingOfferCount > 0 && <span className="page-tab-count">{pendingOfferCount}</span>}
        </button>
        <button type="button" role="tab" aria-selected={section === 'settings'} className={`page-tab ${section === 'settings' ? 'active' : ''}`} onClick={() => setSection('settings')}>传输设置</button>
        <div className="page-tabs-meta">
          <span className={`transfer-service-dot ${info?.port ? 'online' : ''}`}>{info?.port ? '服务在线' : '服务离线'}</span>
        </div>
      </div>

      {section === 'send' ? sendWorkspace : section === 'receive' ? receiveWorkspace : settingsWorkspace}
      {error && <p className="settings-hint warn-text">{error}</p>}
      {msg && <div className={`toast ${msg.ok ? '' : 'err'}`}>{msg.text}</div>}
    </section>
  );
}
