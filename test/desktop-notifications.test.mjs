import assert from 'node:assert/strict';
import test from 'node:test';
import desktopNotifications from '../electron/desktop-notifications.js';

const { createDesktopNotifications, normalizeNotificationPreferences } = desktopNotifications;

test('桌面通知按类别开关，成功只留在消息中心，重复同步失败合并', () => {
  let time = 0;
  const shown = [];
  const preferences = normalizeNotificationPreferences({ pairing: false, chat: true });
  const notify = createDesktopNotifications({ preferences: () => preferences, show: (item) => shown.push(item.id), now: () => time });
  notify({ id: 'pair', type: 'pairing.request' });
  notify({ id: 'done', type: 'transfer.result' });
  notify({ id: 'offer', type: 'transfer.offer' });
  notify({ id: 'sync-a', type: 'sync.failed' });
  notify({ id: 'sync-a', type: 'sync.failed' });
  notify({ id: 'sync-b', type: 'sync.failed' });
  notify({ id: 'chat', type: 'chat.unread' });
  notify({ id: 'chat', type: 'chat.unread' });
  assert.deepEqual(shown, ['offer', 'sync-a', 'sync-b', 'chat']);
  time = 60001;
  notify({ id: 'sync-a', type: 'sync.failed' });
  assert.equal(shown.at(-1), 'sync-a');
});
