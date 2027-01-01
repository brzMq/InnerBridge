import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createAttachmentSelections } = require('../electron/chat-attachments');
function setup(t, collect = () => []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-attachments-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, selections: createAttachmentSelections(collect) };
}

test('小附件可读且凭据一次性使用', (t) => {
  const f = setup(t); const file = path.join(f.root, 'test.txt'); fs.writeFileSync(file, 'hello');
  const token = f.selections.select([file])[0].files[0].token;
  assert.equal(f.selections.read(token).toString(), 'hello');
  assert.throws(() => f.selections.read(token), /失效/);
  assert.throws(() => f.selections.forTransfer(file), /失效/);
});

test('大文件移交 P2P 不读取内容，并保留原路径和大小', (t) => {
  const f = setup(t); const file = path.join(f.root, 'large.bin');
  const fd = fs.openSync(file, 'w'); fs.ftruncateSync(fd, 201 * 1024 * 1024); fs.closeSync(fd);
  const token = f.selections.select([file])[0].files[0].token;
  t.mock.method(fs, 'readFileSync', () => { throw new Error('must not read'); });
  const selected = f.selections.forTransfer(token);
  assert.equal(selected.path, file); assert.equal(selected.size, 201 * 1024 * 1024); assert.equal(selected.kind, 'file');
  assert.throws(() => f.selections.forTransfer(token), /失效/);
});

test('选择后增大的文件不能被聊天接口读入内存', (t) => {
  const f = setup(t); const file = path.join(f.root, 'growing.bin'); fs.writeFileSync(file, 'a');
  const token = f.selections.select([file])[0].files[0].token;
  const fd = fs.openSync(file, 'r+'); fs.ftruncateSync(fd, 201 * 1024 * 1024); fs.closeSync(fd);
  assert.throws(() => f.selections.read(token), /P2P/);
});

test('超限文件夹可转 P2P，但权限错误不会伪装成超限', (t) => {
  const f = setup(t, () => { throw Object.assign(new Error('limit'), { code: 'CHAT_FOLDER_LIMIT' }); });
  const item = f.selections.select([f.root])[0];
  assert.equal(item.kind, 'p2p-folder'); assert.equal(f.selections.forTransfer(item.transferToken).kind, 'folder');
  const denied = createAttachmentSelections(() => { throw new Error('permission denied'); });
  assert.throws(() => denied.select([f.root]), /permission denied/);
});

test('过期附件凭据不能移交 P2P', (t) => {
  const f = setup(t); const file = path.join(f.root, 'file'); fs.writeFileSync(file, 'a');
  const token = f.selections.select([file])[0].files[0].token;
  const now = Date.now(); t.mock.method(Date, 'now', () => now + 300001);
  assert.throws(() => f.selections.forTransfer(token), /失效/);
});

test('Windows 与 Mac 使用同一附件入口，文件和文件夹各只调用一次系统选择器', async t => {
  const f = setup(t, require('../electron/chat-folder').collectChatAttachmentFiles);
  const file = path.join(f.root, '数据.custom');
  const folder = path.join(f.root, '资料');
  fs.writeFileSync(file, 'data');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'hello.txt'), 'hello');
  for (const IS_WIN of [true, false]) {
    const handlers = {};
    const calls = [];
    require('../electron/ipc-chat')({
      ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
      path, IS_WIN, chatAttachmentSelections: f.selections,
      dialog: { showOpenDialog: async opts => {
        calls.push(opts);
        return { filePaths: [opts.properties.includes('openFile') ? file : folder] };
      } },
    });
    const select = handlers['chat:selectAttachments'];
    const [selected] = await select(null, 'any');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].filters, undefined);
    assert.ok(calls[0].properties.includes('openFile'));
    assert.ok(calls[0].properties.includes('multiSelections'));
    assert.equal(calls[0].properties.includes('openDirectory'), !IS_WIN);
    assert.equal(selected.name, '数据.custom');
    await select(null, 'folder');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].properties, ['openDirectory', 'multiSelections']);
    const dropped = handlers['chat:selectDroppedAttachments'](null, [file, folder]);
    assert.equal(dropped[0].name, selected.name);
    assert.equal(dropped[1].kind, 'folder');
    assert.equal(calls.length, 2);
  }
});
