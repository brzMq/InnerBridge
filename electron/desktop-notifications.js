const defaults = { pairing: true, receive: true, failure: true, sync: true, chat: false };
const groups = {
  'pairing.request': 'pairing',
  'mobile.pair.request': 'pairing',
  'transfer.offer': 'receive',
  'mobile.upload': 'receive',
  'mobile.text': 'receive',
  'sync.invite': 'sync',
  'sync.review': 'sync',
  'sync.failed': 'failure',
  'transfer.failed': 'failure',
  'chat.unread': 'chat',
  'mobile.chat': 'chat',
};

function normalizeNotificationPreferences(input) {
  return Object.fromEntries(Object.entries(defaults).map(([key, fallback]) => [key, typeof input?.[key] === 'boolean' ? input[key] : fallback]));
}

function createDesktopNotifications({ preferences, show, now = Date.now }) {
  const recent = new Map();
  return (item) => {
    const group = groups[item.type];
    if (!group || !preferences()[group]) return;
    const time = now();
    for (const [key, expires] of recent) if (expires <= time) recent.delete(key);
    const merge = ['sync.failed', 'chat.unread', 'mobile.chat', 'mobile.upload', 'mobile.text'].includes(item.type);
    const dedupKey = merge ? (item.sourceKey || item.id) : item.id;
    if (merge && recent.has(dedupKey)) return;
    if (show(item) !== false && merge) recent.set(dedupKey, time + 60000);
  };
}

module.exports = { normalizeNotificationPreferences, createDesktopNotifications };
