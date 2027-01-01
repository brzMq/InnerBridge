import assert from 'node:assert/strict';
import test from 'node:test';
import { formatIpcError, ignoreRuleForFile, mergeIgnoreRules, parentDirOf } from '../src/lib/sync-ignore.js';

test('formatIpcError 去除 Electron remote method 前缀', () => {
  assert.equal(
    formatIpcError(new Error("Error invoking remote method 'sync:task:preview': Error: 校验期间源文件已变化，请重新预览")),
    '校验期间源文件已变化，请重新预览'
  );
  assert.equal(formatIpcError('普通错误'), '普通错误');
});

test('ignoreRuleForFile 支持文件和父目录粒度并标准化分隔符', () => {
  assert.equal(ignoreRuleForFile('.git\\index.lock', 'file'), '.git/index.lock');
  assert.equal(ignoreRuleForFile('.git\\index.lock', 'dir'), '.git/');
  assert.equal(ignoreRuleForFile('a/b/c.tmp', 'dir'), 'a/b/');
  assert.equal(ignoreRuleForFile('top.log', 'dir'), 'top.log');
  assert.equal(parentDirOf('top.log'), '');
  assert.equal(parentDirOf('./src/tmp/file.js'), 'src/tmp');
});

test('mergeIgnoreRules 去重保序并统计新增数量', () => {
  const result = mergeIgnoreRules('node_modules\ndist\n', ['dist', '.git/', '  *.tmp  ', '.git/']);
  assert.equal(result.added, 2);
  assert.equal(result.text, 'node_modules\ndist\n.git/\n*.tmp');
  assert.deepEqual(result.rules, ['node_modules', 'dist', '.git/', '*.tmp']);
});
