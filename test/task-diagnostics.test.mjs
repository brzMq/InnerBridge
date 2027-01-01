import assert from 'node:assert/strict';
import test from 'node:test';
import { diagnoseTask } from '../src/lib/task-diagnostics.js';

test('网络、信任、磁盘和预览错误导向对应排查入口', () => {
  assert.equal(diagnoseTask('fetch failed').page, 'settings');
  assert.equal(diagnoseTask('设备未获信任 403').page, 'devices');
  assert.equal(diagnoseTask('ENOSPC').title, '检查磁盘空间');
  assert.equal(diagnoseTask('目录已变更，请重新预览后确认').page, 'sync');
});
test('角色交换、权限和文件错误提供具体建议', () => {
  assert.equal(diagnoseTask('角色交换待确认').title, '完成角色交换');
  assert.equal(diagnoseTask('EACCES').title, '检查目录权限');
  assert.equal(diagnoseTask('源文件不存在').page, 'transfer');
});
test('未知错误保留日志入口，空错误不生成建议', () => {
  assert.equal(diagnoseTask('unusual failure').page, 'log');
  assert.equal(diagnoseTask(''), null);
});
