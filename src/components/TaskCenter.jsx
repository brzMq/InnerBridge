/* global setInterval, clearInterval */
import { diagnoseTask } from '../lib/task-diagnostics.js';
import React, { useCallback, useEffect, useState } from 'react';
import EmptyState from './EmptyState.jsx';

import { labels, matchesFilter, taskActions, taskRows } from '../lib/task-model.js';

const fileActions = { push: '推送', receive: '接收', trash: '回收' };

function SyncFileDetails({ task }) {
  const history = task.history?.filter((entry) => entry.path && fileActions[entry.kind]) || [];
  const retryFiles = task.status.retryFiles || [];
  const remaining = task.status.pendingRetry || 0;
  return <>
    {task.status.review && <p className="warn-text">待确认覆盖 {task.status.review.overwrites} 项、回收 {task.status.review.trash} 项</p>}
    {remaining > 0 && <p className="warn-text">{remaining} 个文件等待重试</p>}
    {(task.status.currentFile || remaining > 0 || history.length > 0) && (
      <details className="task-file-details">
        <summary>同步文件明细</summary>
        {task.status.currentFile && <p>正在推送 {task.status.currentFile} · 本轮剩余 {task.status.pending} 个推送文件</p>}
        {retryFiles.length > 0 && <><strong>待重试</strong><ul>{retryFiles.map((entry) => (
          <li key={`${entry.kind}:${entry.path}`} className="warn-text">{fileActions[entry.kind]} · {entry.path} · {entry.message}</li>
        ))}</ul>{remaining > retryFiles.length && <p className="hint">另有 {remaining - retryFiles.length} 个文件待重试</p>}</>}
        {history.length > 0 && <><strong>最近文件记录</strong><ul>{history.map((entry, index) => (
          <li key={`${entry.at}:${entry.kind}:${entry.path}:${index}`} className={entry.ok ? '' : 'warn-text'}>
            {fileActions[entry.kind]} · {entry.path} · {entry.ok ? '成功' : entry.message || '失败'} · {new Date(entry.at).toLocaleTimeString()}
          </li>
        ))}</ul></>}
      </details>
    )}
  </>;
}

export default function TaskCenter({ onNavigate, focusId, uploads }) {
  const [{ sends, receives, sync, remoteSnapshot }, setTasks] = useState({ sends: [], receives: [] });
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState(focusId ? 'all' : 'active');
  const [busy, setBusy] = useState(false);
  const [type, setType] = useState('');
  const [peer, setPeer] = useState('');
  const refresh = useCallback(async () => {
    try {
      const [sends, receives, sync, remoteSnapshot] = await Promise.all([
        window.api.transfer.sends(),
        window.api.transfer.listOffers(),
        window.api.sync.state(),
        window.api.tasks?.snapshot?.().catch(() => null),
      ]);
      setTasks({ sends, receives, sync, remoteSnapshot });
      setLoaded(true);
      setError('');
    } catch (e) { setError(`状态刷新失败：${e.message || e}`); }
  }, []);
  useEffect(() => { refresh(); const timer = setInterval(refresh, 2000); return () => clearInterval(timer); }, [refresh]);
  const act = async (task, action) => {
    setBusy(true);
    try {
      const result = task.type === '群聊附件'
        ? await uploads[action](task.id)
        : task.type === '远程文件' ? await window.api.tasks[action](task.id)
        : task.type === '同步' ? await window.api.sync.stop(task.taskId) : await window.api.transfer[action](task.transferId);
      if (!result?.ok) throw new Error(result?.error || '操作未完成');
      await refresh();
    } catch (e) { setError(String(e.message || e)); } finally { setBusy(false); }
  };
  const entries = taskRows(sends, receives, sync, uploads.jobs, remoteSnapshot);
  const peers = new Map(entries.filter((task) => task.peerDeviceId).map((task) => [task.peerDeviceId, task.peerName || task.peerDeviceId]));
  const matching = entries.filter((task) => (!type || task.type === type) && (!peer || task.peerDeviceId === peer));
  const shown = matching.filter((task) => matchesFilter(task, filter));
  return <section className="app-page-surface task-center">
    <div className="page-tabs task-center-tabs" role="tablist" aria-label="任务状态筛选">
      {[['active', '进行中'], ['errors', '需要处理'], ['all', '全部']].map(([key, title]) => (
        <button
          key={key}
          type="button"
          role="tab"
          aria-selected={filter === key}
          className={`page-tab ${filter === key ? 'active' : ''}`}
          onClick={() => setFilter(key)}
        >
          {title} · {matching.filter((task) => matchesFilter(task, key)).length}
        </button>
      ))}
      <div className="page-tabs-meta task-center-controls">
        <select aria-label="按类型筛选" className="text-input" value={type} onChange={(event) => setType(event.target.value)}>
          <option value="">全部类型</option>
          {['发送', '接收', '远程文件', '同步', '群聊附件'].map((value) => <option key={value}>{value}</option>)}
        </select>
        <select aria-label="按设备筛选" className="text-input" value={peer} onChange={(event) => setPeer(event.target.value)}>
          <option value="">全部设备</option>
          {[...peers].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        <button type="button" className="btn small" onClick={refresh}>刷新</button>
      </div>
    </div>
    {error && <p role="alert" className="warn-text">{error}</p>}
    {loaded && focusId && !entries.some((task) => task.id === focusId) && <p role="status" className="hint">该任务已从当前列表移除，结果仍可在消息中心查看。</p>}
    {!shown.length ? <EmptyState icon="list" title={filter === 'errors' ? '暂无需要处理的任务' : '暂无符合条件的任务'} hint="发送文件、下载远程文件或启动同步后，进度会显示在这里。" /> : (
      <div className="task-center-list">
        {[...shown].sort((a, b) => Number(b.id === focusId) - Number(a.id === focusId)).map((task) => {
          const pct = task.progressInfo && task.progressInfo.total > 0
            ? Math.min(100, Math.round(((task.progressInfo.done || 0) / task.progressInfo.total) * 100))
            : null;
          return (
            <article className={`task-center-row ${task.id === focusId ? 'notification-focus' : ''}`} key={task.id}>
              <span className="badge task-center-type">{task.type}</span>
              <div className="task-center-copy">
                <strong>{task.name}</strong>
                <p className="hint">{task.detail}</p>
                {task.error && <p className="warn-text">{task.error}</p>}
                {task.error && task.type !== '群聊附件' && task.state !== 'cancelled' && (() => {
                  const advice = diagnoseTask(task.error);
                  return (
                    <details className="task-diagnostic-details">
                      <summary>排查建议：{advice.title}</summary>
                      <div className="task-diagnostic">
                        <p className="hint">{advice.steps}</p>
                        <button type="button" className="btn small ghost" onClick={() => onNavigate(advice.page, null, task.id)}>前往排查</button>
                      </div>
                    </details>
                  );
                })()}
                {task.progressInfo && (
                  <div className="task-progress-row">
                    <progress max={task.progressInfo.total} value={task.progressInfo.done || 0} aria-label={task.name + '进度'} />
                    {pct !== null && <span className="task-progress-pct mono">{pct}%</span>}
                  </div>
                )}
                {task.type === '同步' && <SyncFileDetails task={task} />}
              </div>
              <span className="task-center-state">{labels[task.state] || task.state}</span>
              <div className="task-center-actions">
                {taskActions(task).map(([action, label]) => (
                  <button type="button" key={action} className="btn small" disabled={busy || (task.type === '群聊附件' && action === 'retry' && uploads.busy)} onClick={() => act(task, action)}>{label}</button>
                ))}
                <button type="button" className="btn small ghost" onClick={() => onNavigate(task.page, task)}>{task.type === '群聊附件' ? '打开群聊' : task.type === '远程文件' ? '远程文件' : '查看详情'}</button>
              </div>
            </article>
          );
        })}
      </div>
    )}
  </section>;
}
