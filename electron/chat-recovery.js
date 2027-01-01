// Only store the message needed to retry publication. Browser File objects,
// selection capabilities and chat authorization never cross a restart.
const key = id => String(id).replace(/^chat-upload:/, 'attachment_');

function normalize(row) {
  if (!/^chat-upload:[a-z0-9-]{8,64}$/i.test(row?.id)) throw new Error('附件任务无效');
  const url = new globalThis.URL(row.origin);
  if (url.origin !== row.origin || !['http:', 'https:'].includes(url.protocol)) throw new Error('群聊地址无效');
  const record = { id: row.id, origin: row.origin, name: String(row.name || '').slice(0, 255), at: Date.now() };
  if (row.payload) {
    const { clientId, requesterId, nick, text, replyTo, image, file } = row.payload;
    const resource = image || file?.url;
    if (!clientId || !resource || !/^\/(?!\/)[^?#]+$/.test(resource)) throw new Error('附件发布记录无效');
    record.payload = { clientId, requesterId, nick, text, replyTo: replyTo && { id: replyTo.id },
      image, file: file && { url: file.url, name: file.name, kind: file.kind, size: file.size } };
    record.kind = row.kind;
  }
  if (JSON.stringify(record).length > 65536) throw new Error('附件记录过大');
  return record;
}

function registerChatRecovery(ipcMain, journal) {
  ipcMain.handle('chat:recoverJobs', () => {
    const rows = journal?.load() || [];
    return rows.sort((a, b) => b.at - a.at).slice(0, 50);
  });
  ipcMain.handle('chat:checkpointJob', (_event, row) => {
    if (!journal) return false;
    const data = normalize(row);
    journal.save(key(data.id), data);
    return true;
  });
  ipcMain.handle('chat:forgetJob', (_event, id) => journal?.remove(key(id)));
}
module.exports = { registerChatRecovery };
