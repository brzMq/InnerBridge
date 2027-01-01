import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { evaluateDeletionGuard, buildTargetPlan } = require('../core/sync-plan');
const { createPeerDirectory, endpointOf } = require('../electron/peer-directory');

test('evaluateDeletionGuard covers EMPTY_SOURCE, HIGH_DELETE_RATIO, slave-only exclusion, and BATCH_LIMIT', () => {
  const index8 = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}.txt`, { size: 1, mtimeMs: 1 }]));

  // Approved bypasses all guards
  assert.equal(evaluateDeletionGuard({
    approved: true,
    plan: { toPush: [], toTrash: ['f0.txt'], existing: new Set(['f0.txt']) },
    index: index8,
    currentSize: 0,
    limit: 1,
  }), null);

  // Empty source tripwire
  const emptyGuard = evaluateDeletionGuard({
    plan: { toPush: [], toTrash: ['f0.txt'], existing: new Set(['f0.txt']) },
    index: index8,
    currentSize: 0,
    limit: 100,
  });
  assert.equal(emptyGuard?.reason, 'EMPTY_SOURCE');
  assert.equal(emptyGuard?.review.trash, 1);

  // Small baseline (2 synced, 1 deleted = 50%) does NOT trigger high-ratio guard
  const smallGuard = evaluateDeletionGuard({
    plan: { toPush: [], toTrash: ['a.txt'], existing: new Set(['a.txt']) },
    index: { 'a.txt': {}, 'b.txt': {} },
    currentSize: 1,
    limit: 100,
  });
  assert.equal(smallGuard, null);

  // Slave-only files do NOT inflate delete ratio (only 1 synced deleted, 6 slave-only)
  const slaveOnlyGuard = evaluateDeletionGuard({
    plan: {
      toPush: [],
      toTrash: ['f0.txt', 's1', 's2', 's3', 's4', 's5', 's6'],
      existing: new Set(['f0.txt', 's1', 's2', 's3', 's4', 's5', 's6']),
    },
    index: index8,
    currentSize: 7,
    limit: 100,
  });
  assert.equal(slaveOnlyGuard, null);

  // High-ratio deletion guard (5 of 8 synced deleted = 62.5%)
  const ratioGuard = evaluateDeletionGuard({
    plan: {
      toPush: [],
      toTrash: ['f0.txt', 'f1.txt', 'f2.txt', 'f3.txt', 'f4.txt'],
      existing: new Set(['f0.txt', 'f1.txt', 'f2.txt', 'f3.txt', 'f4.txt']),
    },
    index: index8,
    currentSize: 3,
    limit: 100,
  });
  assert.equal(ratioGuard?.reason, 'HIGH_DELETE_RATIO');
  assert.equal(ratioGuard?.review.deleted, 5);
  assert.equal(ratioGuard?.review.deleteRatio, 62.5);

  // Existing batch limit preserves { overwrites, trash, limit } shape
  const batchGuard = evaluateDeletionGuard({
    plan: {
      toPush: ['a.txt'],
      toTrash: ['b.txt'],
      existing: new Set(['a.txt', 'b.txt']),
    },
    index: { 'b.txt': {}, 'c.txt': {}, 'd.txt': {} },
    currentSize: 2,
    limit: 2,
  });
  assert.equal(batchGuard?.reason, 'BATCH_LIMIT');
  assert.deepEqual(batchGuard?.review, { overwrites: 1, trash: 1, limit: 2 });
});

test('buildTargetPlan skips trash in backup mode', () => {
  const current = new Map([['keep.txt', { size: 1, mtimeMs: 1 }]]);
  const index = { 'keep.txt': { size: 1, mtimeMs: 1 }, 'deleted.txt': { size: 1, mtimeMs: 1 } };
  const response = {
    checkedAliases: true,
    files: [
      { path: 'keep.txt', size: 1, mtimeMs: 1 },
      { path: 'deleted.txt', size: 1, mtimeMs: 1 },
    ],
  };
  const mirror = buildTargetPlan(current, index, response, () => false, true, { backup: false });
  assert.deepEqual(mirror.toTrash, ['deleted.txt']);
  const backup = buildTargetPlan(current, index, response, () => false, true, { backup: true });
  assert.deepEqual(backup.toTrash, []);
});

test('peer-directory resolves devices by id/IP/name, enforces trust/online, and builds endpoints', () => {
  const devices = [
    {
      deviceId: 'dev-1',
      deviceName: 'WinStation',
      platform: 'win32',
      presence: { online: true },
      network: { preferredAddress: '192.168.5.50', addresses: [{ address: '192.168.5.50' }] },
      services: { pairing: { port: 7891 }, tls: true },
    },
    {
      deviceId: 'dev-2',
      deviceName: 'WinLaptop',
      platform: 'win32',
      presence: { online: false },
      network: { preferredAddress: '192.168.5.51', addresses: [{ address: '192.168.5.51' }] },
      services: { pairing: { port: 7891 } },
    },
    {
      deviceId: 'dev-3',
      deviceName: 'GuestMac',
      platform: 'darwin',
      presence: { online: true },
      network: { preferredAddress: '192.168.5.52', addresses: [{ address: '192.168.5.52' }] },
      services: {},
    },
  ];
  const dir = createPeerDirectory({
    getDiscovery: () => ({ list: () => devices }),
    getTrustedStore: () => ({
      get: (id) => (id === 'dev-1' || id === 'dev-2' ? JSON.stringify({ publicKey: 'PUB' }) : null),
    }),
  });

  assert.equal(dir.resolveDevice('dev-1').deviceId, 'dev-1');
  assert.equal(dir.resolveDevice('192.168.5.50').deviceId, 'dev-1');
  assert.equal(dir.resolveDevice('winstation').deviceId, 'dev-1');
  assert.equal(dir.resolveDevice('guest').deviceId, 'dev-3');
  assert.throws(() => dir.resolveDevice('win'), /匹配到多台设备/);
  assert.throws(() => dir.resolveDevice('unknown'), /未找到设备/);

  assert.equal(dir.resolveTrustedOnline('WinStation').deviceId, 'dev-1');
  assert.throws(() => dir.resolveTrustedOnline('WinLaptop'), /不在线/);
  assert.throws(() => dir.resolveTrustedOnline('GuestMac'), /尚未配对信任/);
  assert.deepEqual(dir.listTrustedOnline().map((d) => d.deviceId), ['dev-1']);

  assert.deepEqual(endpointOf(devices[0], 'pairing', 7899), { host: '192.168.5.50', port: 7891 });
  assert.deepEqual(endpointOf(devices[2], 'pairing', 7899), { host: '192.168.5.52', port: 7899 });
  assert.throws(() => endpointOf({}, 'pairing', 7891), /设备地址为空/);
});
