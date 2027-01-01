const crypto = require('crypto');
const { createMessageCenter } = require('./message-center');
const INVITE_TTL_MS = 10 * 60 * 1000;

function registerNotifications({ ipcMain, file, onChange, onPublish, onError, pairing, transfer, trustedKey, now = Date.now }) {
  const inbox = createMessageCenter({ file, onChange, onPublish, onError, now });
  const invitations = new Map();
  const requestId = (kind, id) => `${kind}:${id}`;
  const unavailable = (id) => {
    inbox.finish(id, 'expired');
    return { ok: false, error: '请求已过期、已处理或设备信任已变化' };
  };

  function activeInvitation(id) {
    const entry = invitations.get(id);
    const item = inbox.get(requestId('sync.invite', id));
    if (item?.status === 'pending' && entry && entry.publicKey === trustedKey(entry.invitation.peerDeviceId)) return entry.invitation;
    invitations.delete(id);
    inbox.finish(requestId('sync.invite', id), 'expired');
    return null;
  }

  ipcMain.handle('notifications:list', () => inbox.list());
  ipcMain.handle('notifications:read', (_event, id) => inbox.markRead(id));
  ipcMain.handle('notifications:readAll', () => inbox.readAll());
  ipcMain.handle('notifications:dismiss', (_event, id) => {
    const item = inbox.get(id);
    if (item?.type !== 'sync.invite' || item.status !== 'pending') return;
    invitations.delete(item.subjectId);
    inbox.markRead(id);
    inbox.finish(id, 'dismissed');
  });
  ipcMain.handle('notifications:open', (_event, id) => {
    const item = inbox.get(id);
    if (!item) return { ok: false, error: '消息不存在' };
    inbox.markRead(id);
    if (item.status === 'expired' || item.status === 'dismissed') return unavailable(id);
    switch (item.type) {
      case 'pairing.request': {
        if (item.status !== 'pending') return { ok: true, page: 'devices' };
        const request = pairing()?.pending().find((pending) => pending.sessionId === item.subjectId);
        return request ? { ok: true, page: 'devices', pairingId: request.sessionId } : unavailable(id);
      }
      case 'transfer.offer': {
        const server = transfer();
        const state = server?.getSession(item.subjectId);
        if (!state || ['expired', 'cancelled'].includes(state.state)) return unavailable(id);
        if (state.state !== 'offered') return { ok: true, page: 'tasks', taskId: `receive:${item.subjectId}` };
        if (!server.canAccept(item.subjectId)) return unavailable(id);
        return { ok: true, page: 'transfer', offerId: item.subjectId };
      }
      case 'sync.invite': {
        const invitation = activeInvitation(item.subjectId);
        return invitation ? { ok: true, page: 'sync', invitation } : unavailable(id);
      }
      case 'pairing.revoked': return { ok: true, page: 'devices' };
      default: return { ok: true, page: 'tasks', taskId: item.taskId };
    }
  });

  return {
    activeInvitation,
    sweep() {
      inbox.expire();
      for (const id of invitations.keys()) {
        if (inbox.get(requestId('sync.invite', id))?.status !== 'pending') invitations.delete(id);
      }
    },
    pairRequest(request) {
      inbox.publish({ id: requestId('pairing.request', request.sessionId), type: 'pairing.request', subjectId: request.sessionId,
        title: '收到配对请求', message: request.fromDeviceName || request.fromDeviceId, expiresAt: request.expiresAt });
    },
    pairResolved(id) { inbox.finish(requestId('pairing.request', id)); },
    revoked(id, name) {
      inbox.publish({ id: requestId('pairing.revoked', crypto.randomUUID()), type: 'pairing.revoked', subjectId: id, title: '对端已解除配对', message: name || id });
    },
    transferOffer(offer) {
      const size = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(offer.manifest.size / (1024 * 1024));
      inbox.publish({ id: requestId('transfer.offer', offer.transferId), type: 'transfer.offer', subjectId: offer.transferId,
        title: '收到文件接收请求', message: `${offer.senderName} · ${offer.manifest.name} · ${size} MB`, expiresAt: offer.expiresAt });
    },
    transferResolved(id, status) { inbox.finish(requestId('transfer.offer', id), status); },
    transferResult(direction, id, name, error) {
      const taskId = `${direction}:${id}`;
      const request = direction === 'receive' ? inbox.get(requestId('transfer.offer', id)) : null;
      if (request) inbox.finish(request.id);
      const detail = error ? `${name} · ${error}` : name;
      const message = request ? `${request.message.split(' · ')[0]} · ${detail}` : detail;
      inbox.publish({ id: requestId('transfer.result', taskId), type: error ? 'transfer.failed' : 'transfer.result', subjectId: id, taskId,
        title: error ? '文件传输失败' : direction === 'receive' ? '文件已校验并保存' : '文件已发送', message });
    },
    chatAttachmentState({ id, name, state, error } = {}) {
      if (typeof id !== 'string' || !/^chat-upload:[a-z0-9-]{8,64}$/i.test(id)) return;
      const key = requestId('chat.failed', id);
      if (state === 'error') inbox.publish({ id: key, type: 'transfer.failed', taskId: id,
        title: '群聊附件发送失败', message: `${String(name || '')} · ${String(error || '')}` });
      else if (state === 'done' || state === 'cancelled') inbox.finish(key);
    },
    syncState(state) {
      const { invitation, notice } = state;
      if (invitation) {
        const subjectId = crypto.createHash('sha256').update(invitation.invitationId).digest('hex');
        const id = requestId('sync.invite', subjectId);
        const current = inbox.get(id);
        const publicKey = trustedKey(invitation.peerDeviceId);
        if (publicKey && (!current || ['expired', 'dismissed'].includes(current.status))) {
          inbox.publish({ id, type: 'sync.invite', subjectId, title: '收到同步邀请',
            message: `${invitation.peerDeviceName || invitation.peerDeviceId} · ${invitation.taskName}`, expiresAt: now() + INVITE_TTL_MS });
          if (inbox.get(id)?.status === 'pending') invitations.set(subjectId, { publicKey, invitation: { ...invitation, invitationId: subjectId } });
        }
      }
      if (notice?.taskId) {
        inbox.publish({ id: requestId(notice.type, notice.eventId || crypto.randomUUID()), type: 'sync.notice', subjectId: notice.taskId, taskId: `sync:${notice.taskId}`,
          title: notice.type === 'sync-role-swapped' ? '同步角色已交换' : '同步任务通知', message: notice.message });
      }
      if (Array.isArray(state.tasks)) {
        const liveTasks = new Set(state.tasks.map((task) => `sync:${task.id}`));
        for (const item of inbox.list().items) {
          if (['sync.failed', 'sync.review'].includes(item.type) && item.status === 'info' && !liveTasks.has(item.taskId)) inbox.finish(item.id);
        }
      }
      for (const task of state.tasks || []) {
        if (task.status.running) continue;
        const reviewId = requestId('sync.review', task.id);
        if (task.status.review) {
          const { overwrites, trash } = task.status.review;
          inbox.publish({ id: reviewId, type: 'sync.review', taskId: `sync:${task.id}`,
            title: '批量同步变更待确认', message: `${task.name} · 覆盖 ${overwrites} 项 · 回收 ${trash} 项` });
        } else inbox.finish(reviewId);
        const id = requestId('sync.failed', task.id);
        const error = task.status.lastError || (task.status.pendingRetry > 0 ? `${task.status.pendingRetry} 个文件等待重试` : '');
        if (!error) { inbox.finish(id); continue; }
        inbox.publish({ id, type: 'sync.failed', subjectId: task.id, taskId: `sync:${task.id}`,
          title: '同步任务需要检查', message: `${task.name} · ${error}` });
      }
    },
    completeInvitation(id) { invitations.delete(id); inbox.finish(requestId('sync.invite', id)); },
  };
}

module.exports = { registerNotifications };
