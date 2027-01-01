import { longTextFile, MAX_TEXT } from '../core/chat-text.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TextEncoder } from 'node:util';
import { after, before, test } from 'node:test';
import chatServer from '../electron/chat-server.js';

const { startChatServer } = chatServer;
let info;
let tempDir;

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-net-chat-test-'));
  info = await startChatServer(0, {
    host: '127.0.0.1',
    file: path.join(tempDir, 'messages.jsonl'),
    imagesDir: path.join(tempDir, 'images'),
    filesDir: path.join(tempDir, 'files'),
  });
});

after(async () => {
  if (info && info.server) await new Promise((resolve) => info.server.close(resolve));
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

async function postMessage(body) {
  const response = await fetch(`${info.url}/api/msg`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { response, data: await response.json() };
}

test('消息接口支持幂等发送、可信回复快照和搜索', async () => {
  const firstBody = {
    clientId: 'client_msg_0001',
    requesterId: 'dev_chat_tester_00000000000000000000000',
    nick: 'Alice',
    text: '部署完成',
  };
  const first = await postMessage(firstBody);
  assert.equal(first.response.status, 200);
  assert.equal(first.data.msg.id, 1);

  const duplicate = await postMessage(firstBody);
  assert.equal(duplicate.data.duplicate, true);
  assert.equal(duplicate.data.msg.id, 1);
  assert.equal(info.messages.length, 1);

  const reply = await postMessage({
    clientId: 'client_msg_0002',
    requesterId: 'dev_chat_tester_00000000000000000000000',
    nick: 'Bob',
    text: '收到',
    replyTo: { id: 1, nick: '不能信任的昵称' },
  });
  assert.deepEqual(reply.data.msg.reply, { id: 1, nick: 'Alice', text: '部署完成' });

  const search = await fetch(`${info.url}/api/msg?q=${encodeURIComponent('收到')}&limit=10`).then((r) => r.json());
  assert.deepEqual(search.messages.map((message) => message.id), [2]);
  const older = await fetch(`${info.url}/api/msg?before=2&limit=1`).then((r) => r.json());
  assert.deepEqual(older.messages.map((message) => message.id), [1]);
});

test('压缩文件上传保留类型、名称和大小元数据', async () => {
  const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
  const uploadResponse = await fetch(`${info.url}/api/upload?name=${encodeURIComponent('项目资料.zip')}&requesterId=dev_chat_tester_00000000000000000000000`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: bytes,
  });
  const upload = await uploadResponse.json();
  assert.equal(uploadResponse.status, 200);
  assert.equal(upload.kind, 'archive');
  assert.equal(upload.name, '项目资料.zip');
  assert.equal(upload.size, bytes.length);

  const sent = await postMessage({
    clientId: 'client_archive_0001',
    requesterId: 'dev_chat_tester_00000000000000000000000',
    nick: 'Alice',
    text: '',
    file: { url: upload.url, name: upload.name, kind: upload.kind, size: upload.size },
  });
  assert.deepEqual(sent.data.msg.file, {
    url: upload.url,
    name: '项目资料.zip',
    kind: 'archive',
    size: bytes.length,
  });
});

test('普通二进制文件可以作为聊天附件上传和发送', async () => {
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  const response = await fetch(`${info.url}/api/upload?name=${encodeURIComponent('使用说明.pdf')}&requesterId=dev_chat_tester_00000000000000000000000`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/pdf' },
    body: bytes,
  });
  const upload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(upload.kind, 'file');
  assert.equal(upload.name, '使用说明.pdf');

  const sent = await postMessage({
    clientId: 'client_file_0001',
    requesterId: 'dev_chat_tester_00000000000000000000000',
    nick: 'Alice',
    text: '',
    file: { url: upload.url, name: upload.name, kind: upload.kind, size: upload.size },
  });
  assert.equal(sent.response.status, 200);
  assert.equal(sent.data.msg.file.kind, 'file');
});

test('手机页面使用本地 JSZip，并为消息和上传携带稳定设备身份', async () => {
  const html = await fetch(`${info.url}/`).then((r) => r.text());
  assert.match(html, /inner-net-web-device-id/);
  assert.match(html, /requesterId:\s*requesterId/);
  assert.match(html, /requesterId=' \+ encodeURIComponent\(requesterId\)/);
  const response = await fetch(`${info.url}/vendor/jszip.min.js`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /javascript/);
  assert.match(await response.text(), /JSZip/);
});


for (const [name, type, bytes] of [
  ['设计稿.psd', 'application/octet-stream', new Uint8Array([0x38, 0x42, 0x50, 0x53])],
  ['程序.exe', 'application/octet-stream', new Uint8Array([0x4d, 0x5a, 0, 1])],
  ['无扩展名', 'application/octet-stream', new Uint8Array([0, 1, 2])],
  ['vector.svg', 'image/svg+xml', new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
  ['utf16.txt', 'text/plain', new Uint8Array([0xff, 0xfe, 0x61, 0])],
  ['large.log', 'text/plain', new Uint8Array(1024 * 1024 + 1).fill(0x61)],
  ['large.png', 'image/png', new Uint8Array(5 * 1024 * 1024 + 1).fill(0x61)],
]) {
  test(`群聊保留原始字节发送附件：${name}`, async () => {
    const response = await fetch(`${info.url}/api/upload?name=${encodeURIComponent(name)}&requesterId=tester`, {
      method: 'POST', headers: { 'Content-Type': type }, body: bytes,
    });
    const upload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(upload.kind, 'file');
    assert.equal(upload.name, name);
    const sent = await postMessage({ requesterId: 'tester', nick: 'Tester', file: upload });
    assert.equal(sent.response.status, 200);
    const download = await fetch(`${info.url}${upload.url}`);
    assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
    assert.match(download.headers.get('content-disposition'), /^attachment;/);
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
  });
}

test('空普通文件可以上传、发布和下载，零字节不会当成文件夹 ZIP', async () => {
  const url = `${info.url}/api/upload?requesterId=tester`;
  const body = new Uint8Array(0);
  for (const name of ['empty.bin', 'empty.txt']) {
    const response = await fetch(`${url}&name=${name}`, { method: 'POST', body });
    const uploaded = await response.json();
    assert.equal(response.status, 200);
    assert.equal(uploaded.name, name);
    assert.equal(uploaded.size, 0);
    const sent = await postMessage({ requesterId: 'tester', nick: 'Tester', file: uploaded });
    assert.equal(sent.response.status, 200);
    assert.equal(sent.data.msg.file.size, 0);
    const download = await fetch(`${info.url}${sent.data.msg.file.url}`);
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition'), /^attachment;/);
    assert.equal((await download.arrayBuffer()).byteLength, 0);
  }
  const folder = await fetch(`${url}&name=empty.zip&folder=1`, { method: 'POST', body });
  assert.equal(folder.status, 400);
  const unnamed = await fetch(url, { method: 'POST', body });
  assert.equal(unnamed.status, 400);
});

test('消息上限内正常发送，超限原始消息明确拒绝而不截断', async () => {
  const text = '文'.repeat(MAX_TEXT);
  const sender = { requesterId: 'tester', nick: 'Alice' };
  assert.equal(longTextFile(text), null);
  assert.equal((await postMessage({ ...sender, text })).data.msg.text, text);
  const result = await postMessage({ ...sender, text: text + '末' });
  assert.equal(result.response.status, 413);
  assert.equal(result.data.code, 'CHAT_TEXT_TOO_LONG');
});

test('长文本作为 UTF-8 TXT 发送，保留引用、缩进、换行和表情', async () => {
  const sender = { requesterId: 'tester', nick: 'Alice' };
  const first = await postMessage({ ...sender, text: '请发全文' });
  const original = '  标题\n' + '    中文🙂\n\n'.repeat(15000) + '末尾  \n';
  const file = longTextFile(original);
  assert.match(file.name, /^长文本-\d+\.txt$/);
  const upload = await fetch(info.url + '/api/upload?requesterId=tester&name=' + encodeURIComponent(file.name), {
    method: 'POST', body: file,
  });
  const attachment = await upload.json();
  assert.equal(attachment.ok, true);
  const { data } = await postMessage({ ...sender, text: '', file: attachment, replyTo: { id: first.data.msg.id } });
  assert.equal(data.msg.reply.text, '请发全文');
  assert.equal(data.msg.file.name, file.name);
  assert.equal(data.msg.text, '');
  assert.equal(await (await fetch(info.url + data.msg.file.url)).text(), original);
});
