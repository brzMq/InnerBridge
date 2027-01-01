import assert from 'node:assert/strict';
import test from 'node:test';
import { TaskManager, createTaskId, transientFailure, retryTask } from '../core/task-manager.mjs';

test('createTaskId 统一生成带类型前缀的编号', () => {
  assert.equal(createTaskId('send', 'abc'), 'send:abc');
  assert.equal(createTaskId('receive', '123'), 'receive:123');
  assert.equal(createTaskId('sync', 't1'), 'sync:t1');
});

test('TaskManager 支持元数据、自动百分比、重复启动拒绝和历史淘汰', () => {
  const manager = new TaskManager();
  const events = [];
  const unsubscribe = manager.subscribe((event) => events.push(`${event.type}:${event.record.id}:${event.record.state}`));

  const handle = manager.begin(createTaskId('send', 't1'), { state: 'waiting', name: 'video.mp4', total: 200, done: 50 });
  assert.equal(handle.record.kind, 'send');
  assert.equal(handle.record.percent, 25);
  assert.throws(() => manager.begin('send:t1'), /请勿重复启动/);

  handle.update({ state: 'sending', done: 100 });
  assert.equal(manager.snapshot('send:t1').percent, 50);
  handle.finish('done');
  assert.equal(manager.get('send:t1'), undefined);
  assert.equal(manager.snapshot('send:t1').percent, 100);
  assert.equal(manager.list({ activeOnly: true }).length, 0);
  assert.equal(manager.history(10)[0].id, 'send:t1');

  assert.deepEqual(events, [
    'begin:send:t1:waiting',
    'update:send:t1:sending',
    'finish:send:t1:done',
  ]);
  unsubscribe();

  for (let i = 0; i < 110; i += 1) {
    const h = manager.begin(createTaskId('sync', `item_${i}`), 'running');
    h.finish('done');
  }
  assert.equal(manager.history(200).length, 100);
  assert.equal(manager.history(10, { kind: 'send' }).length, 0);
  manager.clearHistory();
  assert.equal(manager.history(10).length, 0);
});

test('TaskManager 区分 pause 与 cancel 并隔离监听器异常', () => {
  const manager = new TaskManager();
  manager.subscribe(() => { throw new Error('listener boom'); });

  const h1 = manager.begin('send:p1', 'sending');
  assert.equal(manager.pause('send:p1', '手动暂停'), true);
  assert.equal(h1.isPaused(), true);
  assert.equal(h1.signal.aborted, true);
  assert.equal(h1.signal.reason.paused, true);
  h1.finish('paused');

  const h2 = manager.begin('send:c1', 'sending');
  assert.equal(manager.cancel('send:c1', new Error('取消')), true);
  assert.equal(h2.isPaused(), false);
  assert.equal(h2.signal.aborted, true);
  h2.finish('cancelled');

  assert.equal(manager.pause('send:missing'), false);
  assert.equal(manager.cancel('send:missing'), false);
});

test('transientFailure 与 retryTask 正确处理重试、直抛和中止', async () => {
  assert.equal(transientFailure(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), true);
  assert.equal(transientFailure(Object.assign(new Error('busy'), { code: 'EBUSY' })), true);
  assert.equal(transientFailure(Object.assign(new Error('bad'), { status: 400 })), false);
  assert.equal(transientFailure(Object.assign(new Error('rate'), { status: 429 })), true);
  assert.equal(transientFailure(Object.assign(new Error('cancelled'), { cancelled: true })), false);

  let count = 0;
  const value = await retryTask(async () => {
    count += 1;
    if (count < 3) throw Object.assign(new Error('temp'), { status: 503 });
    return 'ok';
  }, { attempts: 3, delay: () => 1 });
  assert.equal(value, 'ok');
  assert.equal(count, 3);

  let nonRetryCount = 0;
  await assert.rejects(() => retryTask(async () => {
    nonRetryCount += 1;
    throw Object.assign(new Error('forbidden'), { status: 403 });
  }, { attempts: 3, delay: () => 1 }), /forbidden/);
  assert.equal(nonRetryCount, 1);

  const controller = new globalThis.AbortController();
  controller.abort(new Error('stop'));
  await assert.rejects(() => retryTask(async () => 'never', { signal: controller.signal }), /stop/);
});
