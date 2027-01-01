const HISTORY_LIMIT = 1000;
const PAGE_SIZE = 200;

export const emptyChatActivity = { messages: [], unread: [] };

export function normalizeChatOrigin(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const url = new URL(raw.includes('://') ? raw : `http://${raw}`);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请输入群聊服务的主机地址和端口');
  }
  return url.origin;
}

export function messageKey(message) {
  return `${message.id}:${message.ts}`;
}

function validMessage(message) {
  return Number.isSafeInteger(message?.id) && message.id > 0 && Number.isFinite(message.ts);
}

function mergeActivity(history, incoming, unread, shouldCount) {
  const messages = new Map(history.map((message) => [messageKey(message), message]));
  const nextUnread = new Set(unread);
  for (const message of incoming) {
    if (!validMessage(message)) continue;
    const key = messageKey(message);
    if (messages.has(key)) continue;
    if (shouldCount(message)) nextUnread.add(key);
    messages.set(key, message);
  }
  const recent = [...messages.values()].sort((a, b) => a.id - b.id || a.ts - b.ts).slice(-HISTORY_LIMIT);
  return { messages: recent, unread: recent.filter((message) => nextUnread.has(messageKey(message))) };
}

export function addChatMessage(activity, message, { watching, myId }) {
  const unread = activity.unread.map(messageKey);
  return mergeActivity(activity.messages, [message], unread, (item) => !watching && item.requesterId !== myId);
}

function laterByTime(message, cursor) {
  return message.ts > cursor.ts || (message.ts === cursor.ts && message.id > cursor.id);
}

export async function loadChatHistory(getPage, cursor) {
  let page = await getPage();
  let messages = page;
  while (cursor && page.length === PAGE_SIZE && messages.length < HISTORY_LIMIT) {
    const first = page[0];
    if (!validMessage(first) || first.id <= 1 || !laterByTime(first, cursor)) break;
    const older = await getPage(first.id).catch(() => []);
    // Older servers ignore the optional before cursor.
    page = older.filter((item) => validMessage(item) && item.id < first.id);
    messages = [...page, ...messages];
  }
  return messages.slice(-HISTORY_LIMIT);
}

export function restoreChatHistory(activity, history, live, { cursor, watching, myId }) {
  const seen = new Set(activity.messages.map(messageKey));
  const unread = activity.unread.map(messageKey);
  const cursorPresent = cursor && history.some((message) => validMessage(message) && messageKey(message) === messageKey(cursor));
  const snapshot = mergeActivity([], history, unread, (message) => {
    const newer = cursor && (cursorPresent ? message.id > cursor.id : laterByTime(message, cursor));
    return !watching && cursor && newer && !seen.has(messageKey(message)) && message.requesterId !== myId;
  });
  return mergeActivity(snapshot.messages, live, [...snapshot.unread.map(messageKey), ...unread], () => false);
}


const CURSOR_KEY = 'inner-net-chat-read-cursors';

function readCursors(storage) {
  try {
    const entries = JSON.parse(storage.getItem(CURSOR_KEY));
    return Array.isArray(entries) ? new Map(entries.filter((entry) => Array.isArray(entry) && typeof entry[0] === 'string' &&
      Number.isSafeInteger(entry[1]?.id) && entry[1].id >= 0 && Number.isFinite(entry[1]?.ts))) : new Map();
  } catch { return new Map(); }
}

export function loadChatCursor(storage, origin) {
  return readCursors(storage).get(origin) || null;
}

export function saveChatCursor(storage, origin, message) {
  const cursors = readCursors(storage);
  cursors.delete(origin);
  cursors.set(origin, { id: message?.id || 0, ts: message?.ts || 0 });
  try { storage.setItem(CURSOR_KEY, JSON.stringify([...cursors].slice(-32))); } catch { /* history can still be read */ }
}

export function initialChatOrigin(saved, local = '') {
  try {
    const origin = normalizeChatOrigin(saved);
    if (!origin || ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname)) {
      return local || origin;
    }
    return origin;
  } catch { return local; }
}

export function chatHosts(devices, myId) {
  const hosts = new Map();
  for (const device of devices) {
    const ip = device.network?.preferredAddress;
    const port = device.services?.chat?.port;
    if (!device.presence?.online || device.deviceId === myId || device.trust?.state === 'local' ||
        device.trust?.state === 'identity_changed' || !Number.isInteger(port) || port < 1 || port > 65535 ||
        !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) || ip.split('.').some(n => Number(n) > 255)) continue;
    const origin = normalizeChatOrigin(ip + ':' + port);
    hosts.set(origin, { origin, name: device.deviceName || ip });
  }
  return [...hosts.values()];
}
