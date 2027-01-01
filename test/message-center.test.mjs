import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createMessageCenter } = require('../electron/message-center');
const { registerNotifications } = require('../electron/notification-bridge');
const { startTransferServer } = require('../electron/transfer-server');
const { createManifest } = require('../core/transfer');

function tempFile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-messages-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'notifications.json');
}

function setupBridge(t, options = {}) {
  const file = tempFile(t);
  const handlers = new Map();
  const bridge = registerNotifications({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    file, pairing: () => null, transfer: () => null, trustedKey: () => 'key', ...options });
  return { bridge, file, invoke: (name, ...args) => handlers.get(`notifications:${name}`)(null, ...args) };
}

test('同一请求去重，已读与处理分开，重启保留历史并标记已丢失的待处理会话', (t) => {
  const file = tempFile(t);
  const now = () => 100;
  const center = createMessageCenter({ file, now });
  const request = { id: 'a', type: 'pairing.request', subjectId: 'session', title: '请求', expiresAt: 200, code: '123456' };
  center.publish(request);
  center.markRead('a');
  center.publish(request);
  assert.equal(center.list().items.length, 1);
  assert.equal(center.get('a').readAt, 100);
  assert.equal(center.get('a').status, 'pending');
  assert.equal(fs.readFileSync(file, 'utf8').includes('123456'), false);
  const restored = createMessageCenter({ file, now });
  assert.equal(restored.get('a').readAt, 100);
  assert.equal(restored.get('a').status, 'expired');
});

test('请求过期后不再返回操作入口，撤销信任会使同步邀请失效', (t) => {
  let time = 100;
  let key = 'key';
  const f = setupBridge(t, { now: () => time, trustedKey: () => key });
  f.bridge.pairRequest({ sessionId: 'pair', fromDeviceName: 'Windows', expiresAt: 101 });
  time = 101;
  assert.equal(f.invoke('open', 'pairing.request:pair').ok, false);
  assert.equal(f.invoke('list').items[0].status, 'expired');
  const invitation = { invitationId: 'device_ABC234', pairKey: 'ABC234', peerDeviceId: 'peer', taskName: '照片' };
  f.bridge.syncState({ invitation });
  f.bridge.syncState({ invitation });
  const item = f.invoke('list').items.find((entry) => entry.type === 'sync.invite');
  assert.equal(f.invoke('list').items.filter((entry) => entry.type === 'sync.invite').length, 1);
  assert.equal(f.invoke('open', item.id).invitation.pairKey, 'ABC234');
  assert.equal(fs.readFileSync(f.file, 'utf8').includes('ABC234'), false);
  key = 'changed-key';
  assert.equal(f.invoke('open', item.id).ok, false);
  assert.equal(f.invoke('list').items.find((entry) => entry.id === item.id).status, 'expired');
});

test('同步失败按任务合并，恢复后下一次失败重新提醒', (t) => {
  let time = 100;
  const f = setupBridge(t, { now: () => time });
  const emit = (error) => f.bridge.syncState({ tasks: [{ id: 'task', name: '照片', status: { lastError: error } }] });
  emit('超时');
  f.invoke('readAll');
  time = 200;
  emit('超时');
  assert.equal(f.invoke('list').items[0].readAt, 100);
  emit('');
  emit('超时');
  assert.equal(f.invoke('list').items.length, 1);
  assert.equal(f.invoke('list').items[0].readAt, null);
  assert.equal(f.invoke('open', 'sync.failed:task').taskId, 'sync:task');
});

test('接收请求在中心精确定位，重发不会重置接收状态，校验完成后跳到任务', async (t) => {
  let transfer;
  const f = setupBridge(t, { transfer: () => transfer });
  const root = path.dirname(f.file);
  transfer = await startTransferServer({ port: 0, host: '127.0.0.1', root,
    authorize: (_m, token) => token === 'token', onOffer: f.bridge.transferOffer, onOfferResolved: f.bridge.transferResolved,
    onResult: (state) => f.bridge.transferResult('receive', state.manifest.transferId, state.manifest.name, state.error),
  });
  t.after(() => transfer.close());
  const manifest = createManifest({ senderId: 'sender', receiverId: 'receiver', name: 'file.txt', size: 4, chunkSize: 65536,
    sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08' });
  const base = `http://127.0.0.1:${transfer.port}`;
  const offer = () => fetch(`${base}/api/transfer/offer`, { method: 'POST', headers: { Authorization: 'Bearer token' }, body: JSON.stringify({ manifest }) });
  assert.equal((await offer()).status, 200);
  const id = `transfer.offer:${manifest.transferId}`;
  assert.deepEqual(f.invoke('open', id), { ok: true, page: 'transfer', offerId: manifest.transferId });
  assert.equal(transfer.decide(manifest.transferId, true, root, 'token').ok, true);
  assert.equal((await (await offer()).json()).state, 'accepted');
  assert.equal(f.invoke('list').items[0].status, 'handled');
  const result = await fetch(`${base}/transfer/${manifest.transferId}/chunk`, { method: 'POST', headers: { Authorization: 'Bearer token', 'X-Chunk-Index': '0' }, body: 'test' });
  assert.equal(result.status, 200);
  assert.equal(transfer.getSession(manifest.transferId).receivedBytes, 4);
  assert.equal(f.invoke('open', id).taskId, `receive:${manifest.transferId}`);
  assert.equal(f.invoke('list').items.filter((item) => item.id === id).length, 1);
  assert.equal(f.invoke('list').items[0].title, '文件已校验并保存');
});

test('过期 P2P 请求即使直接调用接收端也无法接受', async (t) => {
  const file = tempFile(t);
  const manifest = createManifest({ senderId: 'sender', receiverId: 'receiver', name: 'file.txt', size: 4, chunkSize: 65536, sha256: 'a'.repeat(64) });
  const session = { manifest, expiresAt: 1, state: 'offered' };
  const service = await startTransferServer({ port: 0, host: '127.0.0.1', root: path.dirname(file), sessions: new Map([[manifest.transferId, session]]), authorize: () => true });
  t.after(() => service.close());
  assert.equal(service.decide(manifest.transferId, true, path.dirname(file), 'token').reasonCode, 'OFFER_EXPIRED');
  assert.equal(session.state, 'expired');
});

test('处理和过期清除未读，持续失败更新原因而不重复提醒', (t) => {
  let time = 100;
  const published = [];
  const center = createMessageCenter({ file: tempFile(t), now: () => time, onPublish: (item) => published.push(item) });
  center.publish({ id: 'offer', type: 'transfer.offer', title: '接收', expiresAt: 200 });
  center.finish('offer');
  assert.equal(center.get('offer').readAt, 100);
  center.publish({ id: 'pair', type: 'pairing.request', title: '配对', expiresAt: 200 });
  time = 201;
  assert.equal(center.get('pair').readAt, 201);
  const failure = { id: 'sync.failed:1', type: 'sync.failed', title: '同步失败' };
  center.publish({ ...failure, message: '连接超时' });
  center.markRead(failure.id);
  time = 300;
  center.publish({ ...failure, message: '连接被拒绝' });
  assert.equal(center.get(failure.id).readAt, 201);
  assert.equal(center.get(failure.id).message, '连接被拒绝');
  assert.equal(published.filter((item) => item.id === failure.id).length, 1);
  center.finish(failure.id);
  center.publish({ ...failure, message: '连接被拒绝' });
  assert.equal(center.get(failure.id).readAt, null);
  assert.equal(published.filter((item) => item.id === failure.id).length, 2);
});


test('删除同步任务后清除遗留的失败和批量确认提醒', (t) => {
  const f = setupBridge(t);
  f.bridge.syncState({ tasks: [{ id: 'task', name: '照片', status: { lastError: '超时', review: { overwrites: 20, trash: 1 } } }] });
  assert.equal(f.invoke('list').items.filter((item) => item.status === 'info').length, 2);
  f.bridge.syncState({ tasks: [] });
  assert.equal(f.invoke('list').items.every((item) => item.status === 'handled' && item.readAt !== null), true);
});

test('忽略失败和待确认提醒后不会因相同错误立即复活，移除传输失败记录也会消除提醒', (t) => {
  const f = setupBridge(t);
  const uploadId = 'chat-upload:12345678-abcd-ef01';
  f.bridge.chatAttachmentState({ id: uploadId, name: 'image.png', state: 'error', error: '上传连接中断' });
  f.bridge.syncState({ tasks: [{ id: 'task-1', name: '文档', status: { lastError: '超时', review: { overwrites: 5, trash: 2 } } }] });

  const chatKey = `chat.failed:${uploadId}`;
  const syncFailKey = 'sync.failed:task-1';
  const syncReviewKey = 'sync.review:task-1';

  f.invoke('dismiss', chatKey);
  f.invoke('dismiss', syncFailKey);
  f.invoke('dismiss', syncReviewKey);

  for (const id of [chatKey, syncFailKey, syncReviewKey]) {
    const item = f.invoke('list').items.find((entry) => entry.id === id);
    assert.equal(item.status, 'dismissed');
    assert.notEqual(item.readAt, null);
  }

  // Re-emitting the exact same sync error should not resurrect a dismissed alert
  f.bridge.syncState({ tasks: [{ id: 'task-1', name: '文档', status: { lastError: '超时', review: { overwrites: 5, trash: 2 } } }] });
  assert.equal(f.invoke('list').items.find((entry) => entry.id === syncFailKey).status, 'dismissed');

  // Transfer failure cleared by dismissTransferFailure
  f.bridge.transferResult('send', 'tx-1', 'big.zip', '连接失败');
  assert.equal(f.invoke('list').items.find((entry) => entry.id === 'transfer.result:send:tx-1').status, 'info');
  f.bridge.dismissTransferFailure('send', 'tx-1');
  assert.equal(f.invoke('list').items.find((entry) => entry.id === 'transfer.result:send:tx-1').status, 'dismissed');
});
