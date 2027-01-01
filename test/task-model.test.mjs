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
  assert.deepEqual(
    taskActions({ type: '群聊附件', state: 'error', retryMode: 'upload' }),
    [['retry', '重新上传'], ['remove', '移除']],
  );
  assert.deepEqual(
    taskActions({ type: '群聊附件', state: 'error', retryMode: null }),
    [['remove', '移除']],
  );
  assert.deepEqual(
    taskActions({ type: '群聊附件', state: 'cancelled' }),
    [['remove', '移除']],
  );
});

test('任务中心纳入远程文件上传下载并提供取消与打开所在目录操作', () => {
  const rows = taskRows([], [], null, [], {
    active: [
      { id: 'remote-dl:1', kind: 'remote-dl', name: 'paper.pdf', state: 'running', done: 50, total: 100, meta: { deviceId: 'w1', deviceName: 'WIN', destPath: '/tmp/paper.pdf' } },
    ],
    history: [
      { id: 'remote-dl:2', kind: 'remote-dl', name: 'done.csv', state: 'done', done: 20, total: 20, meta: { deviceId: 'w1', deviceName: 'WIN', destPath: '/tmp/done.csv' } },
      { id: 'remote-ul:3', kind: 'remote-ul', name: 'up.bin', state: 'done', done: 10, total: 10, meta: { deviceId: 'w1', deviceName: 'WIN' } },
      { id: 'send:ignored', kind: 'send', name: 'dup', state: 'done', done: 1, total: 1 },
    ],
  });
  assert.equal(rows.length, 3);
  const [dlActive, dlDone, ulDone] = rows;
  assert.equal(dlActive.type, '远程文件');
  assert.equal(dlActive.state, 'downloading');
  assert.equal(dlActive.progressInfo.done, 50);
  assert.equal(matchesFilter(dlActive, 'active'), true);
  assert.deepEqual(taskActions(dlActive), [['cancel', '取消']]);
  assert.deepEqual(taskActions(dlDone), [['revealFile', '打开所在目录']]);
  assert.deepEqual(taskActions(ulDone), []);
});
