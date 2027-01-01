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
