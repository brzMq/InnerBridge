import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { preserveVersion, listVersions, restoreVersion, purgeVersions } = require('../electron/sync-versions');
const { isInternalPath, scanTree } = require('../core/sync-engine');

function tree(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-version-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'a.txt'), 'old');
  return root;
}

test('覆盖版本唯一且不参与扫描，恢复时保留当前文件副本', (t) => {
  const root = tree(t);
  const first = preserveVersion(root, 'a.txt');
  const second = preserveVersion(root, 'a.txt');
  assert.notEqual(first, second);
  fs.writeFileSync(path.join(root, 'a.txt'), 'latest');
  restoreVersion(root, first, 'a.txt');
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'old');
  assert.equal(listVersions(root).length, 3);
  assert.equal(isInternalPath('.innernet-versions/anything'), true);
  assert.deepEqual([...scanTree(root).keys()], ['a.txt']);
  assert.ok(listVersions(root).some((version) => fs.readFileSync(path.join(root, '.innernet-versions', version.id, version.path), 'utf8') === 'latest'));
});

test('旧副本保存失败时原文件不受影响，恢复写入失败也保留原文件', (t) => {
  const root = tree(t);
  const id = preserveVersion(root, 'a.txt');
  fs.writeFileSync(path.join(root, 'a.txt'), 'latest');
  t.mock.method(fs, 'copyFileSync', () => { throw new Error('disk full'); });
  assert.throws(() => preserveVersion(root, 'a.txt'), /disk full/);
  assert.throws(() => restoreVersion(root, id, 'a.txt'), /disk full/);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'latest');
});

test('版本路径穿越、符号链接和内部目录被拒绝', (t) => {
  const root = tree(t);
  const id = preserveVersion(root, 'a.txt');
  assert.throws(() => restoreVersion(root, '../bad', 'a.txt'));
  assert.throws(() => restoreVersion(root, id, '../outside.txt'));
  assert.throws(() => preserveVersion(root, '.innernet-versions/a.txt'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-version-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
  assert.throws(() => preserveVersion(root, 'link/a.txt'), /路径无效/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('清理仅删除超过 30 天的版本，保留当前文件及未知目录', (t) => {
  const root = tree(t);
  const old = path.join(root, '.innernet-versions', '20200101-000000-0123456789abcdef');
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'old.txt'), 'old');
  const recent = preserveVersion(root, 'a.txt');
  fs.mkdirSync(path.join(root, '.innernet-versions', 'unknown'));
  purgeVersions(root);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(path.join(root, '.innernet-versions', recent)), true);
  assert.equal(fs.existsSync(path.join(root, '.innernet-versions', 'unknown')), true);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'old');
});
