/* global setInterval, clearInterval */
import React, { useEffect, useState, useCallback, useRef } from 'react';

const fmtSize = (n) => {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024 * 1024) return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(2)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${v} B`;
};

const SEND_STATE = { queued: '排队中', waiting: '等待接收', sending: '传输中', reconnecting: '正在重连', paused: '等待续传', checking: '正在确认接收结果', unconfirmed: '接收结果待确认', done: '已完成', error: '失败', cancelled: '已取消' };
const RECEIVE_STATE = { accepted: '等待发送', transferring: '正在接收', verifying: '正在校验', completed: '接收完成', indeterminate: '需核对落盘结果', failed: '接收失败' };

export default function TransferPage({ intent, onIntentHandled, onViewTask }) {
  const [info, setInfo] = useState(null);
  const [ports, setPorts] = useState(null);
  const [devices, setDevices] = useState([]);
  const [file, setFile] = useState(null);
  const [target, setTarget] = useState('');
  const [sends, setSends] = useState([]);
  const [offers, setOffers] = useState([]);
  const [receiving, setReceiving] = useState({}); // transferId -> {state, targetDir}
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [section, setSection] = useState('send');
  const [focusedOffer, setFocusedOffer] = useState('');
  const [focusedSend, setFocusedSend] = useState('');
  const focusRef = useRef(null);
  const didFocus = useRef(false);
  const [offersLoaded, setOffersLoaded] = useState(false);
  const [transferPrefs, setTransferPrefs] = useState({ compressFolders: false, cacheDir: '', speedLimitMBps: 0, autoResume: true });

  useEffect(() => {
    if (!intent) return;
    if (intent.file) setFile(intent.file);
    if (intent.device) setTarget(intent.device.deviceId);
    didFocus.current = false;
    setFocusedOffer(intent.offerId || '');
    setFocusedSend(intent.sendId || '');
    setSection(intent.offerId ? 'receive' : 'send');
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
      const [sd, of, allDevices] = await Promise.all([
        window.api.transfer.sends().catch(() => []),
        window.api.transfer.listOffers(),
        window.api.discovery.list(),
      ]);
      setDevices((allDevices || []).filter((d) => d.trust?.state === 'trusted' && d.presence?.online));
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
    window.api.transfer.getSettings().then(setTransferPrefs).catch(() => {});
    window.api.services.ports().then(setPorts).catch(() => setPorts({ transfer: 49152, pairing: 7891 }));
    window.api.discovery.list().then((all) => setDevices((all || []).filter((d) => d.trust?.state === 'trusted' && d.presence?.online))).catch(() => setDevices([]));
    refresh();
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [refresh]);

  const send = async () => {
    if (!file) return show('请先选择要发送的文件或文件夹', false);
    if (!target) return show('请选择接收设备', false);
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
      });
      show(result.restartRequired ? '设置已保存，缓存目录将在重启应用后完全生效' : '传输设置已保存');
    } catch (e) { show(String(e.message || e), false); }
  };

  const chooseCacheDir = async () => {
    const selected = await window.api.transfer.selectCacheDir();
    if (selected) await saveTransferPrefs({ cacheDir: selected });
  };

  const tPort = Number(ports?.transfer) || 49152;
  const pendingOfferCount = offers.filter((offer) => {
    const state = receiving[offer.transferId]?.state || offer.state;
    return state === 'offered';
  }).length;

  const sendWorkspace = (
    <>
      <div className="transfer-workspace-head">
        <div><span className="transfer-kicker">发送文件</span><h2>选择要发送的内容</h2><p>文件将在已配对设备之间直接传输，使用签名认证和完整性校验；当前传输内容未加密。</p></div>
        <span className={`transfer-service-dot ${info?.port ? 'online' : ''}`}>{info?.port ? '服务在线' : '服务未启动'}</span>
      </div>

      <div className="transfer-picker-grid">
        <button className="transfer-picker" onClick={() => pickFile('file')}><span>▤</span><strong>文件</strong><small>选择单个文件</small></button>
        <button className="transfer-picker" onClick={() => pickFile('folder')}><span>▰</span><strong>文件夹</strong><small>{transferPrefs.compressFolders ? '打包压缩为 ZIP' : '保持目录结构，不压缩'}</small></button>
      </div>

      {file ? (
        <div className="transfer-selection">
          <span className="transfer-file-icon">{file.kind === 'folder' ? '▰' : '▤'}</span>
          <div><strong>{file.name}</strong><span>{file.kind === 'folder' ? `文件夹 · ${transferPrefs.compressFolders ? '发送前压缩' : '不压缩传输'}` : fmtSize(file.size)}</span></div>
          <button className="btn small ghost" onClick={() => setFile(null)}>移除</button>
        </div>
      ) : <div className="transfer-empty-line">尚未选择内容</div>}

      <div className="transfer-device-section">
        <div className="transfer-section-title"><div><span className="transfer-kicker">选择设备</span><h3>可信设备</h3><p>仅显示在线且已配对的设备</p></div><span>{devices.length} 台可用</span></div>
        {devices.length ? (
          <div className="transfer-device-grid">
            {devices.map((d) => (
              <button key={d.deviceId} className={`transfer-device ${target === d.deviceId ? 'selected' : ''}`} onClick={() => setTarget(d.deviceId)}>
                <span className="transfer-device-avatar">{String(d.deviceName || '设').slice(0, 1).toUpperCase()}</span>
                <span><strong>{d.deviceName || d.deviceId.slice(0, 8)}</strong><small>{d.network?.preferredAddress || '地址未知'}</small></span>
                <i>{target === d.deviceId ? '✓' : '›'}</i>
              </button>
            ))}
          </div>
        ) : <div className="transfer-big-empty"><span>⌁</span><strong>没有可用设备</strong><p>请确认对端在线，并先在设备中心完成配对。</p></div>}
      </div>

      {(file || target) && <div className="transfer-sendbar"><span>{file && target ? `准备向 ${devices.find((d) => d.deviceId === target)?.deviceName || '所选设备'}发送「${file.name}」` : '请选择内容和接收设备'}</span><button className="btn primary" disabled={!file || !target} onClick={send}>发送</button></div>}

      {focusedSend && offersLoaded && !sends.some((send) => send.transferId === focusedSend) && <p role="status" className="hint">该发送记录已移除。</p>}
      {sends.length > 0 && <div className="transfer-history"><div className="transfer-section-title"><div><h3>最近发送</h3><p>默认展示最近 5 条传输记录</p></div></div>{[...sends].sort((a, b) => Number(b.transferId === focusedSend) - Number(a.transferId === focusedSend)).slice(0, 5).map((s) => <div className={`transfer-task ${s.transferId === focusedSend ? 'notification-focus' : ''}`} ref={s.transferId === focusedSend ? focusRef : null} key={s.transferId}><span className="transfer-file-icon">▤</span><div><strong>{s.name}</strong><span>{s.state === 'done' ? fmtSize(s.total) : `${fmtSize(s.sent)} / ${fmtSize(s.total)}`}{s.error ? ` · ${s.error}` : ''}{s.state === 'sending' && s.bytesPerSecond > 0 ? ` · ${fmtSize(s.bytesPerSecond)}/s · 剩余约 ${Math.ceil(s.remainingSeconds)} 秒` : ''}</span><div className="transfer-progress"><i style={{ width: `${s.total ? Math.min(100, (s.sent / s.total) * 100) : 0}%` }} /></div></div><em className={s.state === 'error' ? 'error' : ''}>{s.state === 'paused' ? (s.pauseReason === 'manual' ? '已手动暂停' : '等待自动续传') : (SEND_STATE[s.state] || s.state)}</em>{['waiting', 'sending', 'reconnecting'].includes(s.state) && <button className="btn small" onClick={() => controlSend(s.transferId, 'pause')}>暂停</button>}{['queued', 'waiting', 'sending', 'reconnecting', 'paused'].includes(s.state) && <button className="btn small" onClick={() => controlSend(s.transferId, 'cancel')}>取消</button>}{s.canResume && <button className="btn small" onClick={() => controlSend(s.transferId, 'resume')}>继续传输</button>}{s.canCheckResult && <button className="btn small" onClick={() => controlSend(s.transferId, 'checkResult')}>查询接收结果</button>}{['error', 'cancelled'].includes(s.state) && s.canRetry && <button className="btn small" onClick={() => controlSend(s.transferId, 'retry')}>重新发送</button>}<button className="transfer-history-delete" disabled={!['done', 'error', 'cancelled', 'unconfirmed'].includes(s.state)} title={['done', 'error', 'cancelled', 'unconfirmed'].includes(s.state) ? '删除记录' : '传输完成后可删除'} onClick={() => removeSend(s.transferId)}>删除</button></div>)}</div>}
    </>
  );

  const receiveWorkspace = (
    <>
      <div className="transfer-workspace-head"><div><span className="transfer-kicker">接收文件</span><h2>等待附近设备发送</h2><p>每次传输都需要你确认，文件校验完成后才会写入所选目录。</p></div>{pendingOfferCount > 0 && <span className="transfer-count-badge">{pendingOfferCount} 个请求</span>}</div>
      {focusedOffer && offersLoaded && !offers.some((offer) => offer.transferId === focusedOffer) && <p role="status" className="hint">所选请求已失效或已取消。</p>}
      {offers.length === 0 ? <div className="transfer-big-empty fill"><span>⌁</span><strong>正在等待传输</strong><p>保持 InnerBridge 运行，来自已配对设备的请求会出现在这里。</p></div> : <div className="transfer-offer-list">{[...offers].sort((a, b) => Number(b.transferId === focusedOffer) - Number(a.transferId === focusedOffer)).map((o) => { const state = receiving[o.transferId]?.state || o.state; return <div key={o.transferId} ref={o.transferId === focusedOffer ? focusRef : null} className={`transfer-offer-card ${o.transferId === focusedOffer ? 'notification-focus' : ''}`}><span className="transfer-file-icon">{o.kind === 'folder' ? '▰' : '▤'}</span><div><strong>{o.name}</strong><span>来自 {o.senderName} · {o.kind === 'folder' ? '文件夹' : fmtSize(o.size)}</span></div>{state !== 'offered' ? <em className={state === 'failed' ? 'error' : ''}>{RECEIVE_STATE[state] || state}</em> : <div className="transfer-offer-actions"><button className="btn small danger" onClick={() => decide(o, false)}>拒绝</button><button className="btn small primary" onClick={() => decide(o, true)}>接受</button></div>}{state !== 'offered' && <button className="btn small" onClick={() => onViewTask?.(`receive:${o.transferId}`)}>查看任务</button>}</div>; })}</div>}
    </>
  );

  const settingsWorkspace = (
    <>
      <div className="transfer-workspace-head"><div><span className="transfer-kicker">传输设置</span><h2>本机传输服务</h2><p>查看监听状态、端口和临时缓存位置。</p></div></div>
      <div className="transfer-settings-grid">
        <div><span>传输服务</span><strong className={info?.port ? 'ok-text' : 'warn-text'}>{info?.port ? '运行正常' : '未启动'}</strong><small>接收来自可信设备的传输请求</small></div>
        <div><span>监听地址</span><strong className="mono">{info?.host || '0.0.0.0'}:{info?.port || tPort}</strong><small>Windows 防火墙需允许此 TCP 端口</small></div>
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
      </div>
    </>
  );

  return (
    <section className="transfer-page">
      <aside className="transfer-sidebar">
        <div className="transfer-sidebar-brand"><div><strong>P2P 传输</strong><small>可信设备直连</small></div></div>
        <nav aria-label="P2P 传输功能">
          <button className={section === 'receive' ? 'active' : ''} onClick={() => setSection('receive')}><span>⌁</span>接收{pendingOfferCount > 0 && <i>{pendingOfferCount}</i>}</button>
          <button className={section === 'send' ? 'active' : ''} onClick={() => setSection('send')}><span>➤</span>发送</button>
          <button className={section === 'settings' ? 'active' : ''} onClick={() => setSection('settings')}><span>⚙</span>设置</button>
        </nav>
        <div className="transfer-sidebar-status"><i className={info?.port ? 'online' : ''} /><span>{info?.port ? '本机可被发现' : '传输服务离线'}</span></div>
      </aside>
      <main className="transfer-workspace">
        {section === 'send' ? sendWorkspace : section === 'receive' ? receiveWorkspace : settingsWorkspace}
        {error && <p className="settings-hint warn-text">{error}</p>}
      </main>

      {msg && <div className={`toast ${msg.ok ? '' : 'err'}`}>{msg.text}</div>}
    </section>
  );
}
