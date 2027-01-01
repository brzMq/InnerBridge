import test from 'node:test';
import assert from 'node:assert/strict';
import { taskRows, taskActions, matchesFilter } from '../src/lib/task-model.js';

test('任务中心区分同编号的发送、接收和同步，统一进度与操作', () => {
  const [send, receive, sync] = taskRows(
    [{ transferId: '1', state: 'sending', sent: 2, total: 5 }],
    [{ transferId: '1', state: 'accepted', received: 3, size: 5 }],
    { tasks: [{ id: '1', status: { initializing: true, verification: { done: 4, total: 5 } } }] }, []);
  assert.deepEqual([send, receive, sync].map(t => t.id), ['send:1', 'receive:1', 'sync:1']);
  assert.deepEqual([send, receive, sync].map(t => t.progressInfo.done), [2, 3, 4]);
  assert.deepEqual(taskActions(send).map(a => a[0]), ['pause', 'cancel']);
  assert.equal(taskActions(sync)[0][0], 'stop');
  assert.equal(matchesFilter(sync, 'active'), true);
  assert.equal(taskActions({ type: '群聊附件', retryMode: 'publish' })[0][0], 'retry');
});
