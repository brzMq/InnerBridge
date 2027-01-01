import React, { useState } from 'react';
import EmptyState from './EmptyState.jsx';
import { messageCounts, messageTone, needsMessageAction } from '../lib/message-presentation.js';

const statusLabels = { pending: '待处理', handled: '已处理', expired: '已失效', dismissed: '已忽略' };
const toneLabels = { error: '需要检查', request: '待处理', success: '已完成', notice: '通知' };
const isDismissibleInfo = (item) => item.status === 'info' && ['transfer.failed', 'sync.failed', 'sync.review'].includes(item.type);

export default function MessageCenter({ items, error, onOpen, onReadAll, onRead }) {
  const [filter, setFilter] = useState('all');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const counts = messageCounts(items);
  const dismissibleItems = items.filter(isDismissibleInfo);
  const shown = items.filter((item) => filter === 'all' || (filter === 'pending' ? needsMessageAction(item) : item.readAt === null));
  const act = async (action) => {
    setBusy(true);
    setActionError('');
    try { await action(); } catch (failure) { setActionError(String(failure.message || failure)); }
    finally { setBusy(false); }
  };

  return (
    <section className="app-page-surface message-center">
      <div className="page-tabs message-center-tabs" role="tablist" aria-label="消息筛选">
        {[['all', '全部', items.length], ['pending', '待处理', counts.pending], ['unread', '未读', counts.unread]].map(([key, title, count]) => (
          <button
            type="button"
            role="tab"
            aria-selected={filter === key}
            key={key}
            className={`page-tab ${filter === key ? 'active' : ''}`}
            onClick={() => setFilter(key)}
          >
            {title} · {count}
          </button>
        ))}
        <div className="page-tabs-meta">
          {dismissibleItems.length > 0 && (
            <button type="button" className="btn small ghost" disabled={busy} onClick={() => act(() => Promise.all(dismissibleItems.map((item) => window.api.notifications.dismiss(item.id))))}>忽略全部待检查</button>
          )}
          <button type="button" className="btn small" disabled={busy || !counts.unread} onClick={() => act(onReadAll)}>全部标为已读</button>
        </div>
      </div>
      {(actionError || error) && <p role="alert" className="warn-text">{actionError || error}</p>}
      {!shown.length && <EmptyState icon="bell" title={`暂无${filter === 'all' ? '' : filter === 'pending' ? '待处理' : '未读'}消息`} hint="配对请求、文件接收请求和重要异常会显示在这里。" />}
      {shown.map((item) => {
        const unavailable = ['expired', 'dismissed'].includes(item.status);
        const handledInvite = item.type === 'sync.invite' && item.status === 'handled';
        const tone = messageTone(item);
        const unread = item.readAt === null;
        return (
          <article key={item.id} className={`message-row tone-${tone} ${unread ? 'is-unread' : ''}`}>
            <span className="message-indicator" aria-hidden="true">{tone === 'error' ? '!' : tone === 'request' ? '!' : tone === 'success' ? '✓' : '·'}</span>
            <div className="message-copy">
              <div className="message-title"><strong>{item.title}</strong>
                <span className="message-status">{item.status === 'info' ? toneLabels[tone] : statusLabels[item.status]}</span>
                {unread && <span className="message-unread-dot" aria-label="未读" />}
              </div>
              <p className="message-detail">{item.message}</p>
              <time className="message-time" dateTime={new Date(item.createdAt).toISOString()}>{new Date(item.createdAt).toLocaleString()}</time>
            </div>
            <div className="task-center-actions">
              {!unavailable && !handledInvite && <button className="btn small" disabled={busy} onClick={() => act(() => onOpen(item.id))}>{item.type === 'chat.unread' ? '打开群聊' : item.status === 'pending' ? '查看请求' : '查看详情'}</button>}
              {unread && <button className="btn small ghost" disabled={busy} onClick={() => act(() => onRead(item.id))}>标为已读</button>}
              {isDismissibleInfo(item) && <button className="btn small ghost" disabled={busy} onClick={() => act(() => window.api.notifications.dismiss(item.id))}>忽略</button>}
              {item.type === 'sync.invite' && item.status === 'pending' && <button className="btn small ghost" disabled={busy} onClick={() => act(() => window.api.notifications.dismiss(item.id))}>忽略邀请</button>}
            </div>
          </article>
        );
      })}
    </section>
  );
}
