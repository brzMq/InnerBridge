import assert from 'node:assert/strict';
import test from 'node:test';
import { chatHosts, initialChatOrigin, addChatMessage, emptyChatActivity, normalizeChatOrigin, restoreChatHistory, loadChatHistory, loadChatCursor, saveChatCursor } from '../src/lib/chat-activity.js';
import { uploadChatAttachment, createChatPublisher } from '../src/lib/chat-upload.js';
import { MAX_ATTACHMENT_BYTES, partitionChatAttachments } from '../src/lib/chat-attachment-batch.js';

const background = { watching: false, myId: 'local' };
const message = (id, requesterId = 'peer') => ({ id, ts: 1000 + id, nick: '同名用户', requesterId });

test('群聊地址在用户确认后按服务源解析', () => {
  assert.equal(normalizeChatOrigin(' 192.168.5.50:7890/ '), 'http://192.168.5.50:7890');
  assert.equal(normalizeChatOrigin('https://[::1]:7890'), 'https://[::1]:7890');
  for (const value of ['http://user:secret@host', 'file:///tmp/chat', 'host:7890/other', 'host?x=1']) {
    assert.throws(() => normalizeChatOrigin(value));
  }
});

test('后台群聊按设备身份计未读，同名的其他设备仍计入，重复事件只计一次', () => {
  const own = addChatMessage(emptyChatActivity, message(1, 'local'), background);
  const outside = addChatMessage(own, message(2), background);
  const duplicate = addChatMessage(outside, message(2), background);
  const visible = addChatMessage(duplicate, message(3), { ...background, watching: true });
  assert.deepEqual(visible.messages.map((item) => item.id), [1, 2, 3]);
  assert.deepEqual(visible.unread.map((item) => item.id), [2]);
});

test('群聊历史补齐断线消息并与实时消息去重，首次加载和删除历史不产生未读', () => {
  const first = restoreChatHistory(emptyChatActivity, [message(1)], [], { ...background, cursor: null });
  assert.equal(first.unread.length, 0);
  const live = message(4);
  const received = addChatMessage(first, live, background);
  const resumed = restoreChatHistory(received, [message(1), message(2), message(3, 'local'), message(4)], [live, message(5, 'local')], {
    ...background, cursor: first.messages.at(-1),
  });
  assert.deepEqual(resumed.messages.map((item) => item.id), [1, 2, 3, 4, 5]);
  assert.deepEqual(resumed.unread.map((item) => item.id), [2, 4]);
  const afterDelete = restoreChatHistory(resumed, [message(1), message(3, 'local'), message(4), message(5, 'local')], [], {
    ...background, cursor: null,
  });
  assert.deepEqual(afterDelete.unread.map((item) => item.id), [4]);
});

function stubUpload() {
  return {
    upload: {},
    open(method, url) { this.method = method; this.url = url; },
    setRequestHeader(name, value) { this.contentType = value; },
    send(body) { this.body = body; },
  };
}

test('群聊附件上报字节，上传请求体结束后等待服务端确认', async () => {
  const request = stubUpload();
  const states = [];
  const file = { size: 12, type: 'application/zip' };
  const result = uploadChatAttachment('http://host/api/upload', file, (sent) => states.push(sent), () => states.push('saving'), () => request);
  assert.equal(request.method, 'POST');
  assert.equal(request.contentType, 'application/zip');
  assert.equal(request.body, file);
  request.upload.onprogress({ loaded: 9 });
  request.upload.onload();
  assert.deepEqual(states, [9, 'saving']);
  request.status = 200;
  request.response = { ok: true, url: '/file/test.zip' };
  request.onload();
  assert.equal((await result).url, '/file/test.zip');
});

test('群聊附件保留服务端拒绝原因并区分请求超时', async () => {
  const rejected = stubUpload();
  const response = uploadChatAttachment('http://host/api/upload', { size: 12 }, () => {}, () => {}, () => rejected);
  rejected.status = 413;
  rejected.response = { error: '文件过大' };
  rejected.onload();
  await assert.rejects(response, /文件过大/);
  const timeout = stubUpload();
  const stalled = uploadChatAttachment('http://host/api/upload', { size: 12 }, () => {}, () => {}, () => timeout);
  timeout.ontimeout();
  await assert.rejects(stalled, /上传超时/);
});

test('已读位置按服务器保存，重连后只将位置之后的他人消息计为未读', () => {
  const values = new Map();
  const storage = { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) };
  const a = 'http://192.168.1.20:7890';
  const b = 'http://192.168.1.21:7890';
  saveChatCursor(storage, a, { ...message(2), text: '聊天正文' });
  saveChatCursor(storage, b, message(7));
  const cursor = loadChatCursor(storage, a);
  assert.deepEqual(cursor, { id: 2, ts: 1002 });
  assert.equal(loadChatCursor(storage, b).id, 7);
  assert.equal(loadChatCursor(storage, 'http://other'), null);
  const restored = restoreChatHistory(emptyChatActivity, [message(1), message(2), message(3), message(4, 'local')], [], { ...background, cursor });
  assert.deepEqual(restored.unread.map((item) => item.id), [3]);
  assert.doesNotMatch([...values.values()].join(''), /聊天正文/);
});

test('聊天主机重启且消息编号回退时，用时间补齐新消息', () => {
  const cursor = message(20);
  const newer = { ...message(1), ts: 2000 };
  const restored = restoreChatHistory(emptyChatActivity, [newer], [], { ...background, cursor });
  assert.deepEqual(restored.unread, [newer]);
});

test('附件批量选择分别保留正常项、可转 P2P 的超限项和读取错误', () => {
  const small = { name: 'ok.txt', files: [{ size: 0, token: 'small' }] };
  const large = { name: 'big.bin', files: [{ size: MAX_ATTACHMENT_BYTES + 1, token: 'disk' }] };
  const folder = { name: 'big folder', kind: 'p2p-folder', transferToken: 'dir' };
  const clipboard = { name: 'pasted.png', file: { size: MAX_ATTACHMENT_BYTES + 1 } };
  const error = { name: 'invalid.txt', error: '权限不足' };
  const trailing = { name: 'later.txt', file: { size: 14 } };
  const result = partitionChatAttachments([small, large, folder, clipboard, error, trailing]);
  assert.deepEqual(result.ready, [small, trailing]);
  assert.deepEqual(result.limited.map((item) => item.token), ['disk', 'dir', undefined]);
  assert.deepEqual(result.errors, [error]);
});

test('取消群聊上传时中止 XHR 请求', async () => {
  const request = stubUpload();
  request.abort = () => request.onabort();
  const controller = new globalThis.AbortController();
  const response = uploadChatAttachment('http://host/api/upload', { size: 12 }, () => {}, () => {}, () => request, controller.signal);
  controller.abort();
  await assert.rejects(response, /上传已中断/);
});

test('群聊发布重试使用原附件 URL 和消息 ID', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    if (requests.length === 1) throw new Error('响应丢失');
    return { ok: true, json: async () => ({ ok: true, msg: { id: 1 } }) };
  });
  const payload = { clientId: 'original_client_id', file: { url: '/file/attachment.zip' } };
  const publish = createChatPublisher({ origin: 'http://host', payload, kind: 'folder', addSentMessage: () => {} });
  let retry;
  const context = { update: () => {}, retryWith: (mode, run) => { assert.equal(mode, 'publish'); retry = run; } };
  await assert.rejects(publish(context), /响应丢失/);
  assert.equal(await retry(context), 'folder');
  assert.deepEqual(requests, [{ url: 'http://host/api/msg', body: payload }, { url: 'http://host/api/msg', body: payload }]);
});


test('离线未读超过一页时向前补齐，兼容忽略分页参数的旧主机', async () => {
  const messages = Array.from({ length: 470 }, (_, index) => message(index + 1));
  const cursor = message(21);
  const getPage = async (before = Infinity) => messages.filter((item) => item.id < before).slice(-200);
  const history = await loadChatHistory(getPage, cursor);
  const restored = restoreChatHistory(emptyChatActivity, history, [], { ...background, cursor });
  assert.equal(restored.unread.length, 449);
  assert.equal(restored.unread[0].id, 22);
  assert.equal(restored.unread.at(-1).id, 470);
  assert.equal((await loadChatHistory(() => getPage(), cursor)).length, 200);
});

test('Windows 恢复上次的远程房间，本机端口变化时使用实际监听地址', () => {
  const local = 'http://127.0.0.1:7900';
  assert.equal(initialChatOrigin('', local), local);
  assert.equal(initialChatOrigin('http://127.0.0.1:7890', local), local);
  assert.equal(initialChatOrigin('file:///tmp/chat', local), local);
  assert.equal(initialChatOrigin('192.168.5.50:7890', local), 'http://192.168.5.50:7890');
});

test('群聊只列出在线且有聊天服务的其他主机，过滤身份变化与重复地址', () => {
  const host = { deviceId: 'win', deviceName: '工作站', presence: { online: true },
    services: { chat: { port: 7890 } }, network: { preferredAddress: '192.168.5.50' } };
  const other = { ...host, network: { preferredAddress: '192.168.5.51' } };
  assert.deepEqual(chatHosts([host, host, { ...other, deviceId: 'self' },
    { ...other, presence: { online: false } }, { ...other, services: {} },
    { ...other, trust: { state: 'identity_changed' } }], 'self'),
  [{ name: '工作站', origin: 'http://192.168.5.50:7890' }]);
});
