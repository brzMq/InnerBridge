import assert from 'node:assert/strict';
import test from 'node:test';
import { messageCounts, visibleMessages } from '../src/lib/message-presentation.js';

test('请求与接收结果合并展示，未读待处理只计算一次且优先展示', () => {
  const request = { id: 'offer', type: 'transfer.offer', subjectId: 'a', status: 'handled', readAt: 2, createdAt: 1 };
  const result = { id: 'result', type: 'transfer.result', subjectId: 'a', taskId: 'receive:a', status: 'info', readAt: null, createdAt: 2 };
  const pending = { id: 'pair', type: 'pairing.request', status: 'pending', readAt: null, createdAt: 0 };
  const review = { id: 'review', type: 'sync.review', status: 'info', readAt: 5, createdAt: 5 };
  const items = visibleMessages([request, result, pending, review]);
  assert.equal(items.length, 3);
  assert.equal(items[0].id, pending.id);
  assert.equal(items[1].id, review.id);
  assert.deepEqual(messageCounts(items), { pending: 2, unread: 2, attention: 3 });
});

test('同设备多条未读消息保留完整记录，但提醒数合并计为 1', () => {
  const m1 = { id: 'mobile.chat:1', type: 'mobile.chat', sourceKey: 'mobile:mob_1', message: 'oppo findx：你好', status: 'info', readAt: null, createdAt: 10 };
  const m2 = { id: 'mobile.chat:2', type: 'mobile.chat', sourceKey: 'mobile:mob_1', message: 'oppo findx：第二条', status: 'info', readAt: null, createdAt: 11 };
  const m3 = { id: 'mobile.upload:3', type: 'mobile.upload', sourceKey: 'mobile:mob_1', message: 'oppo findx · photo.png', status: 'info', readAt: null, createdAt: 12 };
  const legacy1 = { id: 'mobile.chat:4', type: 'mobile.chat', message: '访客297：你好', status: 'info', readAt: null, createdAt: 13 };
  const legacy2 = { id: 'mobile.chat:5', type: 'mobile.chat', message: '访客297：在吗', status: 'info', readAt: null, createdAt: 14 };
  const req = { id: 'mobile.pair.request:r1', type: 'mobile.pair.request', message: '新手机请求', status: 'pending', readAt: null, createdAt: 15 };
  const items = visibleMessages([m1, m2, m3, legacy1, legacy2, req]);
  assert.equal(items.length, 6);
  // 2 个独立设备（mob_1 + 访客297）+ 1 个待处理请求 = 3 未读提醒，1 待处理，3 需关注
  assert.deepEqual(messageCounts(items), { pending: 1, unread: 3, attention: 3 });
});
