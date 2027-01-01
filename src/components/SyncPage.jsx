/* global setInterval, clearInterval */
import React, { useEffect, useState, useCallback, useRef } from 'react';
import { formatIpcError, ignoreRuleForFile, mergeIgnoreRules, parentDirOf } from '../lib/sync-ignore.js';
import EmptyState from './EmptyState.jsx';
import { LockIcon } from './Icons.jsx';

function Modal({ title, onClose, className = '', children }) {
  return (
    <div className="modal-mask" onClick={onClose}>
      <div className={`modal ${className}`.trim()} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="icon-btn" onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

const ROLE_LABEL = { master: '主端', slave: '从端' };

function TaskStatusBadge({ task }) {
  const s = task.status || {};
  if (s.verification) return <span className="badge ok">内容校验 {s.verification.done} / {s.verification.total}</span>;
  if (s.initializing) return <span className="badge ok">首次同步中{s.currentFile && `：${s.currentFile}`}</span>;
  if (!s.started && !s.running) {
    return <span className="badge warn-text">已停止</span>;
  }
  if (s.review && !s.running) {
    const label = s.review.reason === 'EMPTY_SOURCE'
      ? '空目录保护已暂停'
      : s.review.reason === 'HIGH_DELETE_RATIO'
        ? `高比例删除待确认（${s.review.deleteRatio}%）`
        : '批量变更待确认';
    return <span className="badge warn-text">{label}</span>;
  }
  if (s.peerStopped) return <span className="badge warn-text">对端已停止</span>;
  if (s.running) return (
    <span className="badge ok">同步中{s.currentFile ? `：${s.currentFile}` : ''}</span>
  );
  return (
    <span className="badge ok">
      运行中
      <span className="hint" style={{ marginLeft: 6 }}>
        {s.lastError ? `最近错误：${s.lastError}` : '监听中，等待变更或下一轮全量校验'}
      </span>
    </span>
  );
}

/** 新建/编辑任务表单（Modal 内，grid 对齐）。编辑时角色不可改（同步语义由角色决定）。 */
function TaskForm({ task, peers, onDone, onError }) {
  const editing = Boolean(task?.id);
  const invited = Boolean(task?.invitationId);
  const [form, setForm] = useState({
    name: task?.name || '',
    role: task?.role || 'master',
    localRoot: task?.localRoot || '',
    pairKey: task?.pairKey || '',
    peerDeviceId: task?.peerDeviceId || '',
    peerDeviceName: task?.peerDeviceName || '',
    peerAddress: task?.peerAddress || '',
    peerPort: task?.peerPort || 7892,
    trashRetentionDays: task?.trashRetentionDays ?? 7,
    syncMode: task?.syncMode || 'smart',
    syncPolicy: task?.syncPolicy === 'backup' ? 'backup' : 'mirror',
    batchReviewLimit: task?.batchReviewLimit ?? 20,
    ignore: task?.ignore || '',
    cleanupIgnoredOnSlave: Boolean(task?.cleanupIgnoredOnSlave),
  });
  const [pickOpen, setPickOpen] = useState(false); // 忽略项选择器
  const [entries, setEntries] = useState([]);
  const [checked, setChecked] = useState({});
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  const pickDir = async () => {
    const dir = await window.api.sync.pickDir();
    if (dir) set('localRoot', dir);
  };

  const pickPeerDevice = (deviceId) => {
    const d = peers.find((x) => x.deviceId === deviceId);
    set('peerDeviceId', deviceId);
    set('peerDeviceName', d?.deviceName || '');
    if (d?.network?.preferredAddress) set('peerAddress', d.network.preferredAddress);
  };

  const openIgnorePicker = async () => {
    const list = await window.api.sync.listDir(form.localRoot);
    setEntries(list);
    setChecked({});
    setPickOpen(true);
  };

  // 勾选生成规则：文件夹 → name/（仅目录），文件 → name；追加进 ignore 文本（去重）
  const applyIgnorePick = () => {
    const rules = Object.entries(checked)
      .filter(([, on]) => on)
      .map(([name]) => `${name}${entries.find((e) => e.name === name)?.isDir ? '/' : ''}`);
    if (!rules.length) { setPickOpen(false); return; }
    const merged = mergeIgnoreRules(form.ignore, rules);
    set('ignore', merged.text);
    setPickOpen(false);
  };

  const submit = async () => {
    if (!form.name.trim()) return onError('请填写任务名称');
    if (!form.localRoot) return onError('请选择本端目录');
    if (form.role === 'slave' && !form.pairKey.trim()) return onError('从端任务需要填写主端显示的「配对码」，用于两端关联同一条同步');
    if (form.role === 'master' && (!Number.isSafeInteger(form.batchReviewLimit) || form.batchReviewLimit < 0 || form.batchReviewLimit > 10000)) return onError('批量确认阈值须为 0–10000 的整数');
    if (!form.peerDeviceId || !form.peerAddress) return onError('请选择从端设备并确认地址');
    try {
      if (editing) {
        await window.api.sync.updateTask(task.id, form);
        onDone('任务已更新');
      } else {
        const created = await window.api.sync.addTask(form, task?.invitationId);
        const invite = created?.invitation;
        onDone(form.role === 'master' && invite
          ? invite.delivered
            ? '主端任务已创建，已通知从端填写保存目录'
            : `主端任务已创建，但邀请未送达：${invite.error || '对端同步服务不可用'}`
          : '任务已创建，点击「启动」开始同步');
      }
    } catch (e) {
      onError(formatIpcError(e));
    }
  };

  return (
    <div className="task-form">
      {invited && (
        <div className="sync-invite-banner">
          <span>↘</span>
          <div>
            <strong>收到主端同步邀请</strong>
            <p>任务关联信息已自动填写，请只选择本机的从端目录，然后创建任务。</p>
          </div>
        </div>
      )}
      <span className="k">任务名称</span>
      <input className="text-input" value={form.name}
        onChange={(e) => set('name', e.target.value)} placeholder="如：项目代码同步到工作机" />

      <span className="k">角色</span>
      <div>
        <div className="seg">
          {['master', 'slave'].map((r) => (
            <button key={r} disabled={editing || invited} className={form.role === r ? 'on' : ''} onClick={() => set('role', r)}>
              {ROLE_LABEL[r]}
            </button>
          ))}
        </div>
        <p className="hint" style={{ marginTop: 4 }}>
          {form.role === 'master' ? '主端：本端目录变更推送到从端' : '从端：接收主端推送'}
        </p>
      </div>

      <span className="k">{form.role === 'master' ? '主端目录' : '从端目录'}</span>
      <div style={{ display: 'flex', gap: 8 }}>
        <input className="text-input" style={{ flex: 1 }} value={form.localRoot} readOnly placeholder="点击右侧按钮选择目录" />
        <button className="btn small" onClick={pickDir}>选择</button>
      </div>

      <span className="k">配对码</span>
      {form.role === 'slave' ? (
        <div>
          <input className="text-input" style={{ width: 140 }} value={form.pairKey}
            readOnly={invited}
            onChange={(e) => set('pairKey', e.target.value.toUpperCase().trim())}
            placeholder="如 AB3XY9" maxLength={6} />
          <p className="hint" style={{ marginTop: 4 }}>填主端任务卡片上显示的 6 位码，两端靠它关联同一条同步</p>
        </div>
      ) : (
        <p className="hint">
          <code className="mono" style={{ fontSize: 15, marginRight: 8 }}>{task?.pairKey || '创建后自动生成'}</code>
          对端新建从端任务时填这个码即可关联
        </p>
      )}

      <span className="k">{form.role === 'master' ? '从端设备' : '主端设备'}</span>
      <div>
        <select className="text-input" style={{ width: '100%' }} value={form.peerDeviceId} disabled={invited} onChange={(e) => pickPeerDevice(e.target.value)}>
          <option value="">选择已配对设备…</option>
          {form.peerDeviceId && !peers.some((d) => d.deviceId === form.peerDeviceId) && (
            <option value={form.peerDeviceId}>{task?.peerDeviceName || form.peerDeviceId}</option>
          )}
          {peers.map((d) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.deviceName || d.name || d.deviceId}{d.network?.preferredAddress ? `（${d.network.preferredAddress}）` : ''}
            </option>
          ))}
        </select>
        {!peers.length && <p className="hint" style={{ marginTop: 4 }}>设备中心暂无已配对设备，请先完成配对</p>}
      </div>

      <span className="k">{form.role === 'master' ? '从端地址' : '主端地址'}</span>
      <div className="task-field-row">
        <input className="text-input" style={{ flex: '1 1 180px' }} value={form.peerAddress}
          readOnly={invited}
          onChange={(e) => set('peerAddress', e.target.value.trim())} placeholder="如 192.168.5.50" />
        <span className="k">端口</span>
        <input className="text-input" type="number" style={{ width: 88, flex: '0 0 88px' }} value={form.peerPort}
          readOnly={invited}
          onChange={(e) => set('peerPort', Number(e.target.value))} />
      </div>

      {form.role === 'master' && (
        <>
          <span className="k">同步策略</span>
          <div>
            <div className="seg">
              <button type="button" className={form.syncPolicy === 'backup' ? 'on' : ''}
                onClick={() => set('syncPolicy', 'backup')}>单向备份</button>
              <button type="button" className={form.syncPolicy !== 'backup' ? 'on' : ''}
                onClick={() => set('syncPolicy', 'mirror')}>镜像同步</button>
            </div>
            <p className="hint" style={{ marginTop: 6 }}>
              {form.syncPolicy === 'backup'
                ? '单向备份：源目录删除文件时，目标目录仍保留副本（修改覆盖保留 30 天历史版本）。'
                : '镜像同步：目标目录跟随源目录变化，多余文件将移入回收区；遇空目录或高比例删除会自动暂停确认。'}
            </p>
          </div>

          <details className="settings-details sync-advanced-details">
            <summary>高级参数（校验方式、忽略规则、回收与批量确认）</summary>
            <div className="task-form sync-advanced-form">
              <span className="k">同步模式</span>
              <div className="task-field-col">
                <select className="text-input" aria-label="同步模式" value={form.syncMode} onChange={e => set('syncMode', e.target.value)}>
                  <option value="fast">快速 · 比较大小和修改时间</option>
                  <option value="smart">智能 · 定期校验内容（默认）</option>
                  <option value="strict">严格 · 每轮校验内容</option>
                </select>
                <span className="hint">{form.syncMode === 'fast' ? '可能遗漏大小和时间都未变的内容修改。' : form.syncMode === 'smart' ? '启动、手动同步及自动运行每满一小时校验 SHA-256。' : '每轮读取两端文件，大目录耗时较长。'}</span>
              </div>

              <span className="k">回收保留</span>
              <div className="task-field-row">
                <input className="text-input" type="number" style={{ width: 88, flex: '0 0 88px' }} value={form.trashRetentionDays}
                  onChange={(e) => set('trashRetentionDays', Number(e.target.value))} />
                <span className="hint" style={{ flex: '1 1 200px' }}>天；主端删除的文件在从端先入回收区，超期自动清理</span>
              </div>

              <span className="k">批量确认阈值</span>
              <div className="task-field-row">
                <input className="text-input" aria-label="批量确认阈值" type="number" min="0" max="10000" style={{ width: 92, flex: '0 0 92px' }}
                  value={form.batchReviewLimit} onChange={(e) => set('batchReviewLimit', e.target.value === '' ? '' : Number(e.target.value))} />
                <span className="hint" style={{ flex: '1 1 200px' }}>每轮覆盖和回收合计达到该数即暂停待确认。0 为关闭。</span>
              </div>

              <span className="k">忽略规则</span>
              <div>
                <div className="task-field-row" style={{ marginBottom: 6 }}>
                  <button type="button" className="btn small ghost" onClick={openIgnorePicker} disabled={!form.localRoot}
                    title="从本端目录勾选要忽略的文件/文件夹，自动生成规则">从目录选择…</button>
                  <span className="hint" style={{ flex: '1 1 180px' }}>勾选生成规则；也可手写，每行一条 gitignore 风格</span>
                </div>
                <textarea className="text-input" style={{ width: '100%', minHeight: 64, fontFamily: 'ui-monospace, monospace', resize: 'vertical' }}
                  value={form.ignore} onChange={(e) => set('ignore', e.target.value)}
                  placeholder={'node_modules\ndist\n*.log\ntmp/'} />
              </div>

              <span className="k">排除项处理</span>
              <div>
                <div className="seg">
                  <button type="button" className={!form.cleanupIgnoredOnSlave ? 'on' : ''}
                    onClick={() => set('cleanupIgnoredOnSlave', false)}>从端保留</button>
                  <button type="button" className={form.cleanupIgnoredOnSlave ? 'on' : ''}
                    onClick={() => set('cleanupIgnoredOnSlave', true)}>标记失效并清理</button>
                </div>
                <p className={`hint ${form.cleanupIgnoredOnSlave ? 'warn-text' : ''}`} style={{ marginTop: 6 }}>
                  {form.cleanupIgnoredOnSlave
                    ? '命中忽略规则且已存在于从端的内容，会在下次全量同步时移入从端回收区。'
                    : '命中忽略规则的内容不再同步，但从端已有文件会保留不动。'}
                </p>
              </div>
            </div>
          </details>
        </>
      )}

      {pickOpen && (
        <div className="modal-mask" onClick={() => setPickOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>选择要忽略的内容</h3>
              <button className="icon-btn" onClick={() => setPickOpen(false)}>✕</button>
            </div>
            <div className="modal-body">
              <p className="hint" style={{ marginBottom: 8 }}>目录：{form.localRoot}</p>
              {entries.length === 0 ? (
                <p className="empty">目录为空或不可读</p>
              ) : (
                <div className="trash-list">
                  {entries.map((e) => (
                    <label key={e.name} className="trash-item" style={{ cursor: 'pointer' }}>
                      <input type="checkbox" checked={Boolean(checked[e.name])}
                        onChange={(ev) => setChecked((c) => ({ ...c, [e.name]: ev.target.checked }))} />
                      <code className="mono">{e.isDir ? `${e.name}/` : e.name}</code>
                    </label>
                  ))}
                </div>
              )}
            </div>
            <div className="modal-foot">
              <button className="btn" onClick={() => setPickOpen(false)}>取消</button>
              <button className="btn primary" onClick={applyIgnorePick}>加入忽略规则</button>
            </div>
          </div>
        </div>
      )}

      <div className="modal-foot task-form-foot">
        <button className="btn" onClick={() => onDone()}>取消</button>
        <button className="btn primary" onClick={submit}>{editing ? '保存' : '创建任务'}</button>
      </div>
    </div>
  );
}

export default function SyncPage({ focusId, initialDevice, onDeviceHandled, invitation = null, onInvitationHandled = () => {} }) {
  const [state, setState] = useState({ tasks: [] });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [peers, setPeers] = useState([]);
  const [formTask, setFormTask] = useState(null); // null | {} 新建 | task 编辑
  const [trashTask, setTrashTask] = useState(null); // 查看回收区的任务
  const [trash, setTrash] = useState([]);
  const [integrity, setIntegrity] = useState(null);
  const [checkingIntegrity, setCheckingIntegrity] = useState('');
  const [previewing, setPreviewing] = useState(null);
  const [preview, setPreview] = useState(null);
  const [versions, setVersions] = useState(null);
  const [confirmReset, setConfirmReset] = useState(null); // 待确认清空索引的任务
  const [changeConflict, setChangeConflict] = useState(null);
  const [changeSelected, setChangeSelected] = useState({});
  const [changeMode, setChangeMode] = useState({});
  const [expandedIds, setExpandedIds] = useState({});
  const toggleExpand = (id) => setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));

  const CHANGE_LABEL = {
    local: { added: '本端新增', missing: '本端缺失', modified: '本端已修改', changed: '本端已变化' },
    remote: { added: '从端新增', missing: '从端缺失', modified: '从端已修改', changed: '从端变更' },
  };

  const openChangeConflict = (task, action, result) => {
    const files = Array.isArray(result.changedFiles) ? result.changedFiles : [];
    const selected = {};
    const modes = {};
    files.forEach((item) => {
      const key = `${item.side}:${item.path}`;
      selected[key] = true;
      modes[key] = 'file';
    });
    setChangeSelected(selected);
    setChangeMode(modes);
    setChangeConflict({
      task,
      action,
      error: result.error || '校验期间源文件已变化，请重新预览',
      changedFiles: files,
      configChanged: Boolean(result.configChanged),
    });
  };

  const show = useCallback((text, ok = true) => {
    setMsg({ text, ok });
    setTimeout(() => setMsg(null), 4000);
  }, []);

  const refresh = useCallback(async () => {
    try {
      setState(await window.api.sync.state());
    } catch (e) {
      show(formatIpcError(e), false);
    }
  }, [show]);

  useEffect(() => {
    refresh();
    const off = window.api.sync.onState((s) => setState(s));
    const timer = setInterval(refresh, 3000);
    return () => { clearInterval(timer); off?.(); };
  }, [refresh]);

  useEffect(() => {
    let alive = true;
    window.api.discovery?.list?.()
      .then((all) => { if (alive) setPeers((all || []).filter((d) => d.trust?.state === 'trusted')); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!initialDevice || invitation) return;
    setFormTask({ role: 'master', peerDeviceId: initialDevice.deviceId, peerDeviceName: initialDevice.deviceName, peerAddress: initialDevice.network?.preferredAddress || '', peerPort: initialDevice.services?.sync?.port || 7892 });
    onDeviceHandled?.();
  }, [initialDevice, invitation, onDeviceHandled]);

  useEffect(() => {
    if (!invitation) return;
    setFormTask({
      invitationId: invitation.invitationId,
      name: invitation.taskName || '同步任务',
      role: 'slave',
      localRoot: '',
      pairKey: invitation.pairKey || '',
      peerDeviceId: invitation.peerDeviceId || '',
      peerDeviceName: invitation.peerDeviceName || '',
      peerAddress: invitation.peerAddress || '',
      peerPort: Number(invitation.peerPort) || 7892,
    });
    onInvitationHandled();
  }, [invitation, onInvitationHandled]);

  const guard = async (fn, okMsg) => {
    setBusy(true);
    try {
      await fn();
      if (okMsg) show(okMsg);
      refresh();
    } catch (e) {
      show(formatIpcError(e), false);
    } finally {
      setBusy(false);
    }
  };

  const prepare = (t, action) => guard(async () => {
    if (action === 'start' && t.role === 'slave') return window.api.sync.start(t.id);
    setPreviewing(t);
    try {
      const result = await window.api.sync.preview(t.id);
      if (result?.ok === false && result.code === 'SYNC_SOURCE_CHANGED') {
        openChangeConflict(t, action, result);
        return;
      }
      setPreview({ ...result, action });
    } finally { setPreviewing(null); }
  });
  const start = (t) => prepare(t, 'start');
  const stop = (t) => guard(() => window.api.sync.stop(t.id), `「${t.name}」已停止${t.role === 'master' ? '，对端将收到通知' : ''}`);
  const swapRoles = (t) => {
    if (!t.pendingRoleSwap && !confirm('交换主从需要两端任务都停止。新主端将成为唯一来源，从端多余文件会移入回收区。交换后不会自动启动，是否继续？')) return;
    return guard(() => window.api.sync.swapRoles(t.id));
  };
  const checkIntegrity = async (task) => {
    setCheckingIntegrity(task.id);
    try { setIntegrity({ name: task.name, ...await window.api.sync.checkIntegrity(task.id) }); }
    catch (error) { show(formatIpcError(error), false); }
    finally { setCheckingIntegrity(''); }
  };
  const runNow = (t) => prepare(t, 'runNow');
  const openVersions = (t) => guard(async () => setVersions({ task: t, files: await window.api.sync.versions(t.id) }));
  const restoreOldVersion = (file) => guard(async () => {
    await window.api.sync.restoreVersion(versions.task.id, file.id, file.path);
    setVersions({ task: versions.task, files: await window.api.sync.versions(versions.task.id) });
    show('已恢复旧版本，恢复前的内容也已保存');
  });
  const removeTask = (t) => guard(() => window.api.sync.removeTask(t.id), `「${t.name}」已删除`);
  const resetIndex = (t) => guard(() => window.api.sync.resetIndex(t.id), '已清空索引，下次同步将全量比对');
  const invitePeer = (t) => guard(async () => {
    const result = await window.api.sync.invite(t.id);
    if (!result?.ok) throw new Error(result?.error || '邀请未送达，请确认从端在线且同步服务可访问');
  }, `已向从端重新发送「${t.name}」同步邀请`);

  const openTrash = async (t) => {
    try {
      setTrash(await window.api.sync.trash(t.id));
      setTrashTask(t);
    } catch (e) {
      show(formatIpcError(e), false);
    }
  };

  const restore = async (stamp, rel) => {
    try {
      await window.api.sync.restore(trashTask.id, { stamp, path: rel });
      show(`已恢复 ${rel}`);
      setTrash(await window.api.sync.trash(trashTask.id));
    } catch (e) {
      show(formatIpcError(e), false);
    }
  };

  const purgeAll = async () => {
    try {
      const r = await window.api.sync.purgeTrash(trashTask.id, { all: true });
      show(`已清理 ${r.purged.length} 个回收批次`);
      setTrash(await window.api.sync.trash(trashTask.id));
    } catch (e) {
      show(formatIpcError(e), false);
    }
  };

  const applyIgnoredChangesAndRetry = async () => {
    if (!changeConflict) return;
    const { task, action, changedFiles } = changeConflict;
    const rules = [];
    for (const item of changedFiles) {
      const key = `${item.side}:${item.path}`;
      if (!changeSelected[key]) continue;
      const rule = ignoreRuleForFile(item.path, changeMode[key] || 'file');
      if (rule && !rules.includes(rule)) rules.push(rule);
    }
    if (!rules.length) {
      show('请至少勾选一项要忽略的变化', false);
      return;
    }
    setBusy(true);
    try {
      const res = await window.api.sync.appendIgnore(task.id, rules);
      setChangeConflict(null);
      show(`已加入 ${res?.added ?? rules.length} 条忽略规则，正在重新预览…`);
      await refresh();
      setPreviewing(task);
      try {
        const nextPreview = await window.api.sync.preview(task.id);
        if (nextPreview?.ok === false && nextPreview.code === 'SYNC_SOURCE_CHANGED') {
          openChangeConflict(task, action, nextPreview);
          return;
        }
        setPreview({ ...nextPreview, action });
      } finally {
        setPreviewing(null);
      }
    } catch (e) {
      show(formatIpcError(e), false);
    } finally {
      setBusy(false);
    }
  };

  const tasks = state.tasks || [];
  const focusRef = useRef(null);
  const focusAvailable = tasks.some((task) => task.id === focusId);
  useEffect(() => {
    if (focusAvailable && focusId) {
      setExpandedIds((prev) => (prev[focusId] ? prev : { ...prev, [focusId]: true }));
      focusRef.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [focusId, focusAvailable]);

  return (
    <div className="app-page-surface">
      <div className="sync-page-bar">
        <p className="hint">一次配置 = 一条同步任务；支持多条任务并存，运行中的任务不可修改配置。</p>
        <button type="button" className="btn primary" onClick={() => setFormTask({})}>新建同步任务</button>
      </div>

      {tasks.length === 0 && (
        <EmptyState
          icon="sync"
          title="还没有同步任务"
          hint="选好角色、目录和对端设备后即可启动同步。"
          action={{ label: '新建同步任务', onClick: () => setFormTask({}) }}
        />
      )}

      <div className="device-list sync-list">
        {[...tasks].sort((a, b) => Number(b.id === focusId) - Number(a.id === focusId)).map((t) => {
          const s = t.status || {};
          const running = Boolean(s.initializing || s.started || s.running);
          const syncActive = Boolean(s.running || s.initializing);
          const peerLinked = Boolean(t.peerLinkedAt || s.lastSyncAt);
          const expanded = Boolean(expandedIds[t.id]);
          const ignoreCount = t.ignore ? t.ignore.split('\n').filter(Boolean).length : 0;
          const modeLabel = { fast: '快速同步', smart: '智能同步', strict: '严格同步' }[t.syncMode] || '智能同步';
          const policyLabel = t.syncPolicy === 'backup' ? '单向备份' : '镜像同步';
          const lastSyncText = s.lastSyncAt ? `最近同步 ${new Date(s.lastSyncAt).toLocaleTimeString()}` : '';
          return (
            <div key={t.id} className={`device-row-group sync-row-group ${t.id === focusId ? 'notification-focus' : ''}`} ref={t.id === focusId ? focusRef : null}>
              <div className={`device-row sync-row ${running ? '' : 'is-offline'}`}>
                <div className="device-row-icon" aria-hidden="true">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    {t.role === 'master'
                      ? <><path d="M12 19V5" /><path d="m5 12 7-7 7 7" /></>
                      : <><path d="M12 5v14" /><path d="m19 12-7 7-7-7" /></>}
                  </svg>
                </div>
                <div className="device-row-copy">
                  <div className="device-row-title">
                    <strong>{t.name || '未命名任务'}</strong>
                    <span className="badge">{ROLE_LABEL[t.role]}</span>
                    {t.role === 'master' && (
                      <span className="badge" title={t.syncPolicy === 'backup' ? '单向备份：从端不回收删除项，覆盖仍保留历史版本' : '镜像同步：保持从端与主端一致'}>
                        {policyLabel}
                      </span>
                    )}
                    <TaskStatusBadge task={t} />
                    {running && t.role === 'master' && (
                      <span className="hint" title="停止后才能修改配置"><LockIcon /> 已锁定</span>
                    )}
                  </div>
                  <small className="mono">
                    {t.localRoot || '未配置'} → {t.peerAddress || '未配置'}:{t.peerPort}
                    {lastSyncText ? ` · ${lastSyncText}` : ''}
                    {Number(s.pendingRetry) > 0 ? ` · 待补偿 ${s.pendingRetry} 项` : ''}
                  </small>
                  {s.review && (
                    <small className="warn-text">覆盖 {s.review.overwrites} 项，回收 {s.review.trash} 项，已达到 {s.review.limit} 项的确认阈值。</small>
                  )}
                  {s.lastError && !running && (
                    <small className="warn-text">最近错误：{s.lastError}</small>
                  )}
                </div>
                <div className="device-row-actions">
                  {running ? (
                    <>
                      {t.role === 'master' ? (
                        <button
                          type="button"
                          className={`btn small ${syncActive && !s.review ? '' : 'primary'}`}
                          onClick={() => runNow(t)}
                          disabled={busy || (syncActive && !s.review)}
                          title={syncActive ? '正在执行同步，请等待本轮完成' : '预览本轮新增、覆盖和回收文件后执行'}
                        >
                          {syncActive && !s.review ? '同步中…' : (s.review ? '查看变更' : '预览并同步')}
                        </button>
                      ) : (
                        <button type="button" className="btn small" onClick={() => openTrash(t)} disabled={busy}>回收区</button>
                      )}
                      <button type="button" className="btn small danger" onClick={() => stop(t)} disabled={busy && !s.initializing}>停止</button>
                    </>
                  ) : (
                    <>
                      <button type="button" className="btn small primary" onClick={() => start(t)} disabled={busy || !!t.pendingRoleSwap}>
                        {t.role === 'master' ? '预览并启动' : '启动'}
                      </button>
                      <button type="button" className="btn small" onClick={() => setFormTask(t)} disabled={busy || !!t.pendingRoleSwap}>编辑</button>
                    </>
                  )}
                  <button
                    type="button"
                    className="btn small ghost"
                    aria-expanded={expanded}
                    onClick={() => toggleExpand(t.id)}
                  >
                    {expanded ? '收起 ▴' : '更多 ▾'}
                  </button>
                </div>
              </div>

              {expanded && (
                <div className="device-detail-panel">
                  <div className="device-detail-grid">
                    <div>
                      <span>{t.role === 'master' ? '主端目录' : '从端目录'}</span>
                      <strong className="mono">{t.localRoot || '未配置'}</strong>
                    </div>
                    <div>
                      <span>对端地址</span>
                      <strong className="mono">{t.peerAddress || '未配置'}:{t.peerPort}</strong>
                    </div>
                    {t.role === 'master' && (
                      <div>
                        <span>同步方式</span>
                        <strong title={s.lastVerifiedAt ? '上次内容校验 ' + new Date(s.lastVerifiedAt).toLocaleString() : '本次运行尚未完成内容校验'}>
                          {policyLabel} · {modeLabel}
                        </strong>
                      </div>
                    )}
                    <div>
                      <span>忽略规则</span>
                      <strong>
                        {ignoreCount > 0 ? `${ignoreCount} 条` : '无'}
                        {t.role === 'master' && ignoreCount > 0 && (
                          <span className={t.cleanupIgnoredOnSlave ? 'warn-text' : 'hint'}>
                            {` · ${t.cleanupIgnoredOnSlave ? '从端失效后回收' : '从端保留'}`}
                          </span>
                        )}
                      </strong>
                    </div>
                    {t.role === 'master' && t.pairKey && (
                      <div>
                        <span>配对码（对端从端任务填此码关联）</span>
                        <div className="sync-pair-inline">
                          <code className="mono">{t.pairKey}</code>
                          <button
                            type="button"
                            className="btn small ghost"
                            onClick={() => { navigator.clipboard?.writeText(t.pairKey); show('配对码已复制'); }}
                          >
                            复制
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="device-detail-actions">
                    {t.role === 'master' && (
                      <button
                        type="button"
                        className="btn small"
                        onClick={() => invitePeer(t)}
                        disabled={busy || peerLinked}
                        title={peerLinked ? `已于 ${new Date(t.peerLinkedAt || s.lastSyncAt).toLocaleString()} 与从端建立同步关联` : '通知从端创建对应同步任务'}
                      >
                        {peerLinked ? '从端已关联' : '邀请从端'}
                      </button>
                    )}
                    {t.role === 'master' && (checkingIntegrity === t.id
                      ? <button type="button" className="btn small" onClick={() => window.api.sync.cancelIntegrity(t.id)}>取消内容校验</button>
                      : <button type="button" className="btn small" disabled={busy || syncActive || !!checkingIntegrity} onClick={() => checkIntegrity(t)}>校验文件内容</button>)}
                    {running ? (
                      <>
                        {t.role === 'master' && (
                          <button
                            type="button"
                            className="btn small ghost"
                            onClick={() => setConfirmReset(t)}
                            disabled={busy || syncActive}
                            title="清空该任务的同步索引；下次同步将全量比对推送所有文件"
                          >
                            清空索引
                          </button>
                        )}
                        <span className="hint" title="运行中的任务不可修改配置或删除，请先停止">编辑 / 删除需先停止</span>
                      </>
                    ) : (
                      <>
                        <button type="button" className="btn small" onClick={() => openVersions(t)} disabled={busy}>历史版本</button>
                        <button type="button" className="btn small" onClick={() => swapRoles(t)} disabled={busy}>
                          {t.pendingRoleSwap ? '重试角色交换' : '交换主从'}
                        </button>
                        {t.role === 'slave' && (
                          <button type="button" className="btn small" onClick={() => openTrash(t)} disabled={busy}>回收区</button>
                        )}
                        <button type="button" className="btn small danger" onClick={() => removeTask(t)} disabled={busy || !!t.pendingRoleSwap}>删除</button>
                      </>
                    )}
                  </div>

                  {(t.history || []).length > 0 && (
                    <div className="sync-history-list">
                      {(t.history || []).slice(0, 5).map((h, i) => (
                        <span key={i} className={`hint ${h.kind === 'notify' ? 'warn-text' : ''}`} title={new Date(h.at).toLocaleString()}>
                          {h.kind === 'notify' ? '通知' : h.ok ? '✓' : '✗'} {h.message || h.path}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {formTask && (
        <Modal className="sync-task-modal" title={formTask.id ? '编辑同步任务' : formTask.invitationId ? '接受主端同步邀请' : '新建同步任务'} onClose={() => setFormTask(null)}>
          <TaskForm
            task={formTask}
            peers={peers}
            onDone={(m) => { setFormTask(null); if (m) show(m); refresh(); }}
            onError={(m) => show(m, false)}
          />
        </Modal>
      )}

      {trashTask && (
        <Modal title={`回收区 — ${trashTask.name}`} onClose={() => setTrashTask(null)}>
          {trash.length === 0 ? (
            <p className="empty">回收区为空</p>
          ) : (
            <>
              <div className="modal-foot" style={{ justifyContent: 'flex-start', marginBottom: 12 }}>
                <button className="btn small danger" onClick={purgeAll}>清空全部</button>
              </div>
              <div className="trash-list">
                {trash.map((batch) => (
                  <div key={batch.stamp} className="trash-batch">
                    <div className="trash-batch-head">
                      <strong>{new Date(batch.at).toLocaleString()}</strong>
                      <span className="hint">{batch.count} 个文件</span>
                    </div>
                    {batch.files.map((rel) => (
                      <div key={rel} className="trash-item">
                        <code className="mono">{rel}</code>
                        <button className="btn small" onClick={() => restore(batch.stamp, rel)}>恢复</button>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </>
          )}
        </Modal>
      )}

      {integrity && <Modal title={`内容校验 · ${integrity.name}`} onClose={() => setIntegrity(null)}>
        <p>比较两端共有文件 {integrity.checked} 项，发现内容差异 {integrity.differences} 项。</p>
        <p className="hint">校验仅报告两端共有路径的内容差异，保留现有文件。</p>
        <div className="sync-preview-files">{integrity.paths.map((rel) => <div className="mono" key={rel}>{rel}</div>)}</div>
        {integrity.differences > integrity.paths.length && <p className="hint">列表仅显示前 200 项。</p>}
      </Modal>}

      {previewing && (() => {
        const livePreview = tasks.find((item) => item.id === previewing.id)?.status?.preview;
        const phaseText = livePreview?.phase === 'verifying'
          ? `正在校验文件内容 ${livePreview.done || 0} / ${livePreview.total || 0}`
          : livePreview?.phase === 'listing'
            ? '正在获取对端目录清单…'
            : '正在扫描本端目录…';
        return (
          <Modal title={`正在生成预览 · ${previewing.name}`} onClose={() => window.api.sync.cancelPreview(previewing.id)}>
            <p className="hint">{phaseText}</p>
            {livePreview?.phase === 'verifying' && livePreview.total > 0 && (
              <progress
                max={livePreview.total}
                value={livePreview.done || 0}
                style={{ width: '100%', marginTop: 10, accentColor: 'var(--accent)' }}
              />
            )}
            <p className="hint" style={{ marginTop: 10 }}>大目录首次逐文件校验耗时较长；如需只按大小和修改时间快速比对，可在编辑任务中切换为「快速同步」。</p>
            <div className="modal-foot"><button className="btn" onClick={() => window.api.sync.cancelPreview(previewing.id)}>取消预览</button></div>
          </Modal>
        );
      })()}

      {preview && (
        <Modal title={`同步变更预览 — ${preview.taskName}`} onClose={() => !busy && setPreview(null)}>
          <p>方向：本机主端 → 指定从端。确认后{preview.action === 'start' ? '启动自动同步' : '执行一轮同步'}；之后自动同步会继续按此方向运行。</p>
          <p className="hint">覆盖前保存旧版本，默认保留 30 天；回收文件按任务回收区规则保留。执行前会检查目录变化，变化后需重新预览。</p>
          <div className="sync-preview-summary">
            <strong>新增 {preview.additions.length}</strong><strong>覆盖 {preview.overwrites.length}</strong><strong>回收 {preview.trash.length}</strong>
          </div>
          <div className="sync-preview-files">
            {[['新增', preview.additions], ['覆盖', preview.overwrites], ['回收', preview.trash]].map(([label, files]) => (
              <div key={label}><h4>{label}（{files.length}）</h4>{files.slice(0, 200).map((file) => <div className="mono" key={file}>{file}</div>)}{files.length > 200 && <p className="hint">仅展示前 200 项，总数见上方。</p>}</div>
            ))}
          </div>
          <div className="modal-foot">
            <button className="btn" disabled={busy} onClick={() => setPreview(null)}>取消</button>
            <button className="btn primary" disabled={busy} onClick={() => guard(async () => {
              const approved = preview;
              setPreview(null);
              const result = await window.api.sync[approved.action === 'start' ? 'start' : 'runNow'](approved.taskId, approved.token);
              if (result?.ok === false && result.code === 'SYNC_SOURCE_CHANGED') {
                const targetTask = tasks.find((item) => item.id === approved.taskId) || { id: approved.taskId, name: approved.taskName };
                openChangeConflict(targetTask, approved.action, result);
                return;
              }
              if (!result?.ok) throw new Error(result?.error || '同步未执行');
              show(approved.action === 'start' ? '任务已启动' : '同步已执行');
            })}>确认{preview.action === 'start' ? '并启动自动同步' : '执行本轮同步'}</button>
          </div>
        </Modal>
      )}

      {versions && (
        <Modal title={`历史版本 — ${versions.task.name}`} onClose={() => !busy && setVersions(null)}>
          <p className="hint">任务停止时可恢复。恢复前的当前文件也会保存为一个版本；旧版本默认保留 30 天。</p>
          {!versions.files.length ? <p className="empty">暂无被覆盖文件的历史版本</p> : <div className="sync-preview-files">
            {versions.files.map((file) => <div className="trash-item" key={`${file.id}/${file.path}`}><div><code className="mono">{file.path}</code><p className="hint">{new Date(file.at).toLocaleString()} · {file.size} 字节</p></div><button className="btn small" disabled={busy} onClick={() => restoreOldVersion(file)}>恢复此版本</button></div>)}
          </div>}
        </Modal>
      )}

      {changeConflict && (() => {
        const { task, action, error, changedFiles, configChanged } = changeConflict;
        const allChecked = changedFiles.length > 0 && changedFiles.every((item) => changeSelected[`${item.side}:${item.path}`]);
        const selectedCount = changedFiles.filter((item) => changeSelected[`${item.side}:${item.path}`]).length;
        const toggleAll = () => {
          const next = {};
          changedFiles.forEach((item) => { next[`${item.side}:${item.path}`] = !allChecked; });
          setChangeSelected(next);
        };
        return (
          <Modal className="sync-task-modal" title={`检测到文件变化 — ${task.name || '同步任务'}`} onClose={() => !busy && setChangeConflict(null)}>
            <p>{error}</p>
            {configChanged && <p className="hint warn-text" style={{ marginTop: 6 }}>任务配置在预览后发生变化，建议直接重新预览。</p>}
            {changedFiles.length > 0 ? (
              <>
                <div className="sync-change-toolbar">
                  <span className="hint">共检测到 {changedFiles.length} 项变化，已选 {selectedCount} 项</span>
                  <button className="btn small ghost" onClick={toggleAll}>{allChecked ? '取消全选' : '全选'}</button>
                </div>
                <div className="sync-change-list">
                  {changedFiles.map((item) => {
                    const key = `${item.side}:${item.path}`;
                    const parent = parentDirOf(item.path);
                    const mode = changeMode[key] || 'file';
                    const reasonText = CHANGE_LABEL[item.side]?.[item.reason] || (item.side === 'remote' ? '从端变更' : '本端已变化');
                    return (
                      <div className="sync-change-item" key={key}>
                        <input
                          type="checkbox"
                          checked={Boolean(changeSelected[key])}
                          onChange={(ev) => setChangeSelected((prev) => ({ ...prev, [key]: ev.target.checked }))}
                        />
                        <code className="mono sync-change-path">{item.path}</code>
                        <span className="badge">{reasonText}</span>
                        {parent && (
                          <button
                            className="btn small ghost"
                            title={mode === 'dir' ? '点击改为仅忽略此文件' : `点击改为忽略整个目录 ${parent}/`}
                            onClick={() => setChangeMode((prev) => ({ ...prev, [key]: mode === 'dir' ? 'file' : 'dir' }))}
                          >
                            {mode === 'dir' ? `忽略目录 ${parent}/` : '仅忽略此文件'}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
                <p className="hint">将高频变动文件或目录（如临时文件、缓存、日志、<code>.git/</code>）加入忽略规则后，可继续正常同步。</p>
              </>
            ) : (
              <p className="hint" style={{ marginTop: 8 }}>未定位到具体变动文件，可直接点击「仅重新预览」重试。</p>
            )}
            <div className="modal-foot">
              <button className="btn" disabled={busy} onClick={() => setChangeConflict(null)}>取消</button>
              <button className="btn" disabled={busy} onClick={() => { setChangeConflict(null); prepare(task, action); }}>仅重新预览</button>
              {changedFiles.length > 0 && (
                <button className="btn primary" disabled={busy || selectedCount === 0} onClick={applyIgnoredChangesAndRetry}>
                  加入忽略规则并重新预览
                </button>
              )}
            </div>
          </Modal>
        );
      })()}

      {confirmReset && (
        <Modal title={`确认清空索引 — ${confirmReset.name}`} onClose={() => setConfirmReset(null)}>
          <p>清空索引会删除该任务对主端目录<strong>已同步文件的记录</strong>（文件大小 + 修改时间快照）。</p>
          <p>之后下一轮同步将<strong>忘记之前同步过什么</strong>，改为<strong>全量重新比对并推送所有文件</strong>给从端。</p>
          <ul className="reset-warn">
            <li>不会删除任何真实文件，也不动从端现有文件；</li>
            <li>主端已删除的文件，因记忆被清空，将<strong>不再触发从端回收</strong>；</li>
            <li>大目录全量重推较慢，<strong>日常同步无需此操作</strong>，仅用于索引异常或强制全量重推。</li>
          </ul>
          <div className="modal-foot">
            <button className="btn" onClick={() => setConfirmReset(null)}>取消</button>
            <button className="btn danger" onClick={() => { const t = confirmReset; setConfirmReset(null); resetIndex(t); }}>确认清空</button>
          </div>
        </Modal>
      )}

      {msg && <div className={`toast ${msg.ok ? '' : 'err'}`}>{msg.text}</div>}
    </div>
  );
}
