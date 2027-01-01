import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { registerChatRecovery } = require('../electron/chat-recovery');
const { createTaskJournal } = require('../electron/transfer-journal');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-chat-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const journal = createTaskJournal(root, {
    pattern: /^attachment_[a-z0-9-]{8,64}$/i,
    seal: (text) => globalThis.Buffer.from(text),
    unseal: (bytes) => bytes.toString(),
  });
  const handlers = new Map();
  registerChatRecovery({ handle: (channel, fn) => handlers.set(channel, fn) }, journal);
  return { handlers, journal };
}

test('聊天恢复检查点支持保存、按时间排序恢复、遗忘与 50 条截断', async (t) => {
  const { handlers } = setup(t);
  const checkpoint = handlers.get('chat:checkpointJob');
  const recover = handlers.get('chat:recoverJobs');
  const forget = handlers.get('chat:forgetJob');

  assert.equal(checkpoint(null, {
    id: 'chat-upload:12345678-abcd',
    origin: 'http://127.0.0.1:7890',
    name: 'doc.pdf',
    kind: 'file',
    payload: {
      clientId: 'cid-1',
      requesterId: 'dev-1',
      nick: 'Mac',
      text: '',
      replyTo: { id: 10, extra: 'dropped' },
      file: { url: '/file/123.pdf', name: 'doc.pdf', kind: 'file', size: 12 },
    },
  }), true);

  const recovered = recover();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].name, 'doc.pdf');
  assert.deepEqual(recovered[0].payload.replyTo, { id: 10 });

  forget(null, 'chat-upload:12345678-abcd');
  assert.equal(recover().length, 0);

  for (let i = 0; i < 55; i += 1) {
    checkpoint(null, {
      id: `chat-upload:job-${String(i).padStart(6, '0')}`,
      origin: 'http://127.0.0.1:7890',
      name: `file-${i}.txt`,
    });
  }
  assert.equal(recover().length, 50);
});

test('聊天恢复拒绝非法 ID、源地址、资源路径与超大记录', (t) => {
  const { handlers } = setup(t);
  const checkpoint = handlers.get('chat:checkpointJob');

  assert.throws(() => checkpoint(null, { id: 'bad', origin: 'http://127.0.0.1:7890' }), /附件任务无效/);
  assert.throws(() => checkpoint(null, { id: 'chat-upload:12345678', origin: 'http://127.0.0.1:7890/extra' }), /群聊地址无效/);
  assert.throws(() => checkpoint(null, {
    id: 'chat-upload:12345678',
    origin: 'http://127.0.0.1:7890',
    payload: { clientId: 'c1', file: { url: 'https://evil.example/x' } },
  }), /附件发布记录无效/);
  assert.throws(() => checkpoint(null, {
    id: 'chat-upload:12345678',
    origin: 'http://127.0.0.1:7890',
    payload: { clientId: 'c1', text: 'x'.repeat(70000), image: '/img/a.png' },
  }), /附件记录过大/);
});

test('无 journal 时聊天恢复安全降级', () => {
  const handlers = new Map();
  registerChatRecovery({ handle: (channel, fn) => handlers.set(channel, fn) }, null);
  assert.deepEqual(handlers.get('chat:recoverJobs')(), []);
  assert.equal(handlers.get('chat:checkpointJob')(null, { id: 'chat-upload:12345678', origin: 'http://127.0.0.1:7890' }), false);
  assert.equal(handlers.get('chat:forgetJob')(null, 'chat-upload:12345678'), undefined);
});
