export function needsMessageAction(item) {
  return item.status === 'pending' || (item.status === 'info' && ['sync.review', 'sync.failed', 'transfer.failed'].includes(item.type));
}

export function messageTone(item) {
  if (item.status === 'info' && ['sync.failed', 'transfer.failed'].includes(item.type)) return 'error';
  if (needsMessageAction(item)) return 'request';
  if (item.type === 'transfer.result' || item.type === 'mobile.upload' || item.type === 'mobile.text') return 'success';
  return 'notice';
}

export function visibleMessages(items) {
  const results = new Map(items.filter((item) => ['transfer.result', 'transfer.failed'].includes(item.type) && item.taskId?.startsWith('receive:'))
    .map((item) => [item.subjectId, item]));
  return items.filter((item) => item.type !== 'transfer.offer' || item.status === 'pending' || !results.has(item.subjectId))
    .sort((a, b) => Number(needsMessageAction(b)) - Number(needsMessageAction(a)) ||
      Number(b.readAt === null) - Number(a.readAt === null) || b.createdAt - a.createdAt);
}

export function notificationReminderKey(item) {
  if (!item) return '';
  if (needsMessageAction(item)) return item.id;
  if (item.sourceKey) return String(item.sourceKey);
  if (['mobile.chat', 'mobile.upload', 'mobile.text'].includes(item.type)) {
    const msg = String(item.message || '');
    const colonIdx = msg.indexOf('：');
    const dotIdx = msg.indexOf(' · ');
    const sender = item.type === 'mobile.chat' && colonIdx > 0
      ? msg.slice(0, colonIdx).trim()
      : dotIdx > 0
        ? msg.slice(0, dotIdx).trim()
        : '';
    if (sender) return `mobile:${sender}`;
  }
  return item.id;
}

export function messageCounts(items) {
  const pendingItems = items.filter(needsMessageAction);
  const unreadKeys = new Set(
    items.filter((item) => item.readAt === null).map(notificationReminderKey)
  );
  const attentionKeys = new Set([
    ...pendingItems.map((item) => item.id),
    ...unreadKeys,
  ]);
  return {
    pending: pendingItems.length,
    unread: unreadKeys.size,
    attention: attentionKeys.size,
  };
}
