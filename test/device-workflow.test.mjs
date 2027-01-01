import assert from 'node:assert/strict';
import test from 'node:test';
import { workflowBlocker } from '../src/lib/device-workflow.js';

const peer = {
  presence: { online: true },
  network: { preferredAddress: '192.0.2.10' },
  trust: { state: 'trusted' },
};

test('操作引导不对离线或身份变化的设备开放配对和文件操作', () => {
  for (const kind of ['transfer', 'share', 'sync']) {
    assert.match(workflowBlocker(kind, { ...peer, presence: { online: false } }).message, /离线/);
    const changed = workflowBlocker(kind, { ...peer, trust: { state: 'identity_changed' } });
    assert.match(changed.message, /身份已变化/);
    assert.equal(changed.canPair, undefined);
    assert.equal(workflowBlocker(kind, peer, { revoked: true }).canPair, true);
    assert.equal(workflowBlocker(kind, peer, { pairing: true }).canPair, undefined);
  }
});

test('对端在线且可信时仍按所选操作检查不同的服务', () => {
  const noShareService = { ...peer, services: { chat: false, sync: { port: 7892 } } };
  assert.match(workflowBlocker('share', noShareService).message, /共享清单服务未就绪/);
  assert.equal(workflowBlocker('sync', noShareService), null);
  assert.match(workflowBlocker('transfer', { ...peer, capabilities: { fileReceive: { supported: true, available: false } } }).message, /接收服务未就绪/);
  assert.match(workflowBlocker('sync', { ...peer, services: { sync: false } }).message, /同步服务未就绪/);
});
