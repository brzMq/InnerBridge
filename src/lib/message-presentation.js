export function needsMessageAction(item) {
  return item.status === 'pending' || (item.status === 'info' && ['sync.review', 'sync.failed', 'transfer.failed'].includes(item.type));
}

export function messageTone(item) {
  if (item.status === 'info' && ['sync.failed', 'transfer.failed'].includes(item.type)) return 'error';
  if (needsMessageAction(item)) return 'request';
  if (item.type === 'transfer.result') return 'success';
  return 'notice';
}

export function visibleMessages(items) {
  const results = new Map(items.filter((item) => ['transfer.result', 'transfer.failed'].includes(item.type) && item.taskId?.startsWith('receive:'))
    .map((item) => [item.subjectId, item]));
  return items.filter((item) => item.type !== 'transfer.offer' || item.status === 'pending' || !results.has(item.subjectId))
    .sort((a, b) => Number(needsMessageAction(b)) - Number(needsMessageAction(a)) ||
      Number(b.readAt === null) - Number(a.readAt === null) || b.createdAt - a.createdAt);
}

export function messageCounts(items) {
  return {
    pending: items.filter(needsMessageAction).length,
    unread: items.filter((item) => item.readAt === null).length,
    attention: items.filter((item) => needsMessageAction(item) || item.readAt === null).length,
  };
}
