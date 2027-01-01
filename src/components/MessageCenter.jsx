import React, { useState } from 'react';
import { messageCounts, messageTone, needsMessageAction } from '../lib/message-presentation.js';

const statusLabels = { pending: '待处理', handled: '已处理', expired: '已失效', dismissed: '已忽略' };
const toneLabels = { error: '需要检查', request: '待处理', success: '已完成', notice: '通知' };

export default function MessageCenter({ items, error, onOpen, onReadAll, onRead }) {
  const [filter, setFilter] = useState('all');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const counts = messageCounts(items);
  const shown = items.filter((item) => filter === 'all' || (filter === 'pending' ? needsMessageAction(item) : item.readAt === null));
  const act = async (action) => {
    setBusy(true);
    setActionError('');
    try { await action(); } catch (failure) { setActionError(String(failure.message || failure)); }
    finally { setBusy(false); }
  };

  return (
    <section className="app-page-surface message-center">
      <div className="task-center-head">
        <div><h2>消息中心</h2><p className="hint">{counts.pending ? `${counts.pending} 条需要处理` : '暂无待处理事项'} · {counts.unread} 条未读</p></div>
        <button className="btn small" disabled={busy || !counts.unread} onClick={() => act(onReadAll)}>全部标为已读</button>
      </div>
      <div className="message-filters">
        {[['all', '全部', items.length], ['pending', '待处理', counts.pending], ['unread', '未读', counts.unread]].map(([key, title, count]) => (
          <button key={key} className={`btn small ${filter === key ? 'primary' : ''}`} aria-pressed={filter === key} onClick={() => setFilter(key)}>{title}<span>{count}</span></button>
        ))}
      </div>
      {(actionError || error) && <p role="alert" className="warn-text">{actionError || error}</p>}
      {!shown.length && <p className="empty">暂无{filter === 'all' ? '' : filter === 'pending' ? '待处理' : '未读'}消息</p>}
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
              {item.type === 'sync.invite' && item.status === 'pending' && <button className="btn small ghost" disabled={busy} onClick={() => act(() => window.api.notifications.dismiss(item.id))}>忽略邀请</button>}
            </div>
          </article>
        );
      })}
    </section>
  );
}
