const size = (bytes) => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.round((bytes || 0) / 1024)} KB`;
export const labels = { preparing: '读取附件', packing: '压缩中', saving: '等待服务器保存', publishing: '正在发布到群聊', queued: '排队中', waiting: '等待接收', sending: '发送中', reconnecting: '正在重连', paused: '等待续传', checking: '正在确认接收结果', unconfirmed: '接收结果待确认', uploading: '上传中', downloading: '下载中', done: '已完成', error: '失败', cancelled: '已取消', offered: '等待你确认', accepted: '接收中', verifying: '校验中', completed: '已完成', indeterminate: '需核对落盘结果', failed: '失败', running: '同步中', watching: '自动同步已启用', stopped: '已停止', review: '角色交换待确认', batchReview: '批量变更待确认' };
const activeStates = new Set(['preparing', 'packing', 'saving', 'publishing', 'uploading', 'downloading', 'queued', 'waiting', 'sending', 'reconnecting', 'checking', 'offered', 'accepted', 'verifying', 'running', 'watching', 'review']);

export function matchesFilter(task, filter) {
  if (filter === 'all') return true;
  if (filter === 'active') return activeStates.has(task.state);
  return ['error', 'failed', 'review', 'batchReview', 'unconfirmed', 'paused', 'indeterminate'].includes(task.state) || task.status?.pendingRetry > 0;
}

export function taskRows(sends, receives, sync, jobs, remoteSnapshot = null) {
  const remoteSeen = new Set();
  const remoteRows = [];
  for (const row of [...(remoteSnapshot?.active || []), ...(remoteSnapshot?.history || [])]) {
    if (!row || (row.kind !== 'remote-dl' && row.kind !== 'remote-ul') || remoteSeen.has(row.id)) continue;
    remoteSeen.add(row.id);
    const direction = row.kind === 'remote-dl' ? '下载' : '上传';
    const state = row.state === 'running' ? (row.kind === 'remote-dl' ? 'downloading' : 'uploading') : row.state;
    const deviceName = row.meta?.deviceName || '';
    remoteRows.push({
      id: row.id,
      type: '远程文件',
      remoteKind: row.kind,
      name: row.name || (row.kind === 'remote-dl' ? '远程下载' : '远程上传'),
      state,
      peerDeviceId: row.meta?.deviceId || '',
      peerName: deviceName,
      page: 'remoteFs',
      hasDestPath: Boolean(row.meta?.destPath),
      done: Number(row.done) || 0,
      total: Number(row.total) || 0,
      sent: Number(row.done) || 0,
      error: row.error || '',
      detail: `${direction}${deviceName ? ` · ${deviceName}` : ''}${row.total ? ` · ${size(row.done)} / ${size(row.total)}` : ''}`,
    });
  }
  return [
    ...jobs.map((job) => ({
      ...job, type: '群聊附件', peerDeviceId: job.origin, peerName: job.origin, page: 'chat',
      detail: `${job.origin}${job.total ? ` · ${size(job.sent)} / ${size(job.total)}` : ''}`,
    })),
    ...remoteRows,
    ...sends.map((s) => ({ ...s, id: `send:${s.transferId}`, type: '发送', page: 'transfer', detail: `${s.peerName ? `${s.peerName} · ` : ''}${size(s.sent)} / ${size(s.total)}${s.state === 'sending' && s.bytesPerSecond ? ` · ${size(s.bytesPerSecond)}/s · 约 ${Math.ceil(s.remainingSeconds)} 秒` : ''}` })),
    ...receives.map((s) => ({ ...s, id: `receive:${s.transferId}`, type: '接收', peerDeviceId: s.senderId, peerName: s.senderName, page: 'transfer', detail: `${s.senderName} · ${['accepted', 'verifying'].includes(s.state) ? `${size(s.received)} / ` : ''}${size(s.size)}` })),
    ...(sync?.tasks || []).map((s) => ({ ...s, id: `sync:${s.id}`, taskId: s.id, type: '同步', peerName: s.peerDeviceName || s.peerAddress, page: 'sync', state: s.pendingRoleSwap ? 'review' : s.status.initializing || s.status.running ? 'running' : s.status.review ? 'batchReview' : s.status.lastError ? 'error' : s.enabled ? 'watching' : 'stopped', detail: `${s.role === 'master' ? (s.syncPolicy === 'backup' ? '主端备份 → 从端' : '主端 → 从端') : '从端接收'} · ${s.peerAddress || '未设置对端'}`, error: s.status.lastError })),
  ].map(task => {
    const progress = task.status?.verification || (task.type === '接收'
      ? { done: task.received, total: task.size }
      : task.type === '远程文件' ? { done: task.done, total: task.total }
      : task.state === 'packing' ? { done: task.progress, total: 100 }
      : { done: task.sent, total: task.total });
    return { ...task, progressInfo: progress.total > 0 && ['sending', 'accepted', 'verifying', 'packing', 'uploading', 'downloading', 'running'].includes(task.state) ? progress : null };
  });
}

export function taskActions(task) {
  switch (task.type) {
    case '群聊附件': {
      if (['uploading', 'saving'].includes(task.state)) return [['cancel', '取消上传']];
      const actions = [];
      if (task.retryMode) actions.push(['retry', task.retryMode === 'publish' ? '重新发布' : '重新上传']);
      if (['error', 'cancelled'].includes(task.state)) actions.push(['remove', '移除']);
      return actions;
    }
    case '远程文件':
      if (['downloading', 'uploading', 'running'].includes(task.state)) return [['cancel', '取消']];
      if (task.remoteKind === 'remote-dl' && task.state === 'done' && task.hasDestPath) return [['revealFile', '打开所在目录']];
      return [];
    case '同步':
      return task.enabled || task.status.initializing ? [['stop', '停止']] : [];
    case '接收':
      if (task.state === 'completed') return [['openReceiveFolder', '打开接收目录']];
      return ['offered', 'accepted'].includes(task.state) ? [['cancelReceive', '取消接收']] : [];
    case '发送': {
      const actions = [];
      if (['waiting', 'sending', 'reconnecting'].includes(task.state)) actions.push(['pause', '暂停']);
      if (['queued', 'waiting', 'sending', 'reconnecting', 'paused'].includes(task.state)) actions.push(['cancel', '取消']);
      if (task.canResume) actions.push(['resume', '继续传输']);
      if (task.canCheckResult) actions.push(['checkResult', '查询接收结果']);
      if (['error', 'cancelled'].includes(task.state) && task.canRetry) actions.push(['retry', '重新发送']);
      return actions;
    }
    default: return [];
  }
}
