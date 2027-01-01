const fs = require('fs');
const path = require('path');

function createMessageCenter({ file, onChange = () => {}, onPublish = () => {}, onError = () => {}, now = Date.now }) {
  let revision = 0;
  let records = [];
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(saved)) records = saved;
  } catch (error) {
    if (error.code !== 'ENOENT') onError(error);
  }
  // Pairing, receive offers and invitation handles live in this process.
  records = records.filter((item) => item && typeof item.id === 'string' && typeof item.title === 'string'
    && typeof item.message === 'string' && Number.isFinite(item.createdAt)).slice(0, 200).map((item) => ({
    id: item.id, type: item.type, subjectId: item.subjectId, taskId: item.taskId,
    sourceKey: typeof item.sourceKey === 'string' ? item.sourceKey.slice(0, 120) : undefined,
    title: item.title, message: item.message, createdAt: item.createdAt,
    readAt: ['pending', 'handled', 'expired', 'dismissed'].includes(item.status) ? item.readAt ?? now() : item.readAt ?? null,
    status: item.status === 'pending' ? 'expired' : item.status, expiresAt: item.expiresAt,
  }));

  function snapshot() {
    return { revision, items: records.map((item) => ({ ...item })) };
  }

  function commit() {
    const pending = records.filter((item) => item.status === 'pending');
    const history = records.filter((item) => item.status !== 'pending').slice(0, 200);
    records = [...pending, ...history];
    revision += 1;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(records), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (error) { onError(error); }
    try { onChange(snapshot()); } catch (error) { onError(error); }
  }

  function expire() {
    const time = now();
    let changed = false;
    for (const item of records) {
      if (item.status !== 'pending' || item.expiresAt > time) continue;
      item.status = 'expired';
      item.readAt ??= time;
      changed = true;
    }
    if (changed) commit();
  }

  function find(id) { return records.find((item) => item.id === id); }

  function finish(id, status = 'handled') {
    const item = find(id);
    if (!item || ['handled', 'expired', 'dismissed'].includes(item.status)) return;
    item.status = status;
    item.readAt ??= now();
    commit();
  }

  return {
    publish({ id, type, subjectId, title, message, expiresAt, taskId, sourceKey }) {
      expire();
      const previous = find(id);
      const pending = Number.isFinite(expiresAt);
      if (pending && expiresAt <= now()) return;
      const pendingLimit = type === 'pairing.request' ? 40 : 200;
      if (pending && records.filter((item) => item.status === 'pending' && item.type === type).length >= pendingLimit) return;
      if (pending && previous && !(type === 'sync.invite' && ['expired', 'dismissed'].includes(previous.status))) return;
      const text = String(message || '').slice(0, 420);
      if (!pending && ['info', 'dismissed'].includes(previous?.status) && previous.message === text && previous.type === type) return;
      const ongoingIssue = !pending && previous?.status === 'info' && previous.type === type &&
        ['sync.failed', 'transfer.failed', 'sync.review'].includes(type);
      if (ongoingIssue) {
        previous.title = String(title || '').slice(0, 120);
        previous.message = text;
        commit();
        return;
      }
      records = records.filter((item) => item.id !== id);
      records.unshift({
        id, type, subjectId, title: String(title || '').slice(0, 120), message: text,
        taskId,
        sourceKey: typeof sourceKey === 'string' && sourceKey ? sourceKey.slice(0, 120) : undefined,
        createdAt: now(), readAt: null, expiresAt: pending ? expiresAt : null, status: pending ? 'pending' : 'info',
      });
      commit();
      try { onPublish({ ...find(id) }); } catch (error) { onError(error); }
    },
    get(id) { expire(); const item = find(id); return item ? { ...item } : null; },
    list() { expire(); return snapshot(); },
    markRead(id) {
      const item = find(id);
      if (item && item.readAt === null) { item.readAt = now(); commit(); }
    },
    readAll() {
      expire();
      const unread = records.filter((item) => item.readAt === null);
      if (unread.length) { for (const item of unread) item.readAt = now(); commit(); }
    },
    finish,
    expire,
  };
}

module.exports = { createMessageCenter };
