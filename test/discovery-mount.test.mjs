import test from 'node:test';
import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import dgram from 'node:dgram';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import identity from '../core/device-identity.js';
import discovery from '../electron/discovery-service.js';
import registerMounts from '../electron/ipc-mounts.js';

test('Windows discovery broadcasts to the interface subnet and replies once per peer', t => {
  const sent = [];
  const socket = Object.assign(new EventEmitter(), {
    bind(port, host, ready) { ready(); },
    send(...args) { sent.push(args); },
    setBroadcast() {}, close() {},
  });
  t.mock.method(dgram, 'createSocket', () => socket);
  const service = discovery.startDiscovery({
    deviceId: 'win', platform: 'win32',
    network: { addresses: [{ address: '192.168.5.10', netmask: '255.255.240.0' }] },
  });
  t.after(() => service.close());
  assert.ok(sent.some(args => args[4] === '192.168.15.255'));
  assert.equal(discovery.broadcastAddress('192.168.5.10', '255.255.255.255'), null);
  const remote = { address: '192.168.5.50', port: service.port };
  const packet = Buffer.from(JSON.stringify({ deviceId: 'mac', requestReply: true }));
  sent.length = 0;
  socket.emit('message', packet, remote);
  socket.emit('message', packet, remote);
  assert.equal(service.list().find(d => d.deviceId === 'mac').presence.online, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][2], remote.address);
  assert.equal(JSON.parse(sent[0][0]).requestReply, undefined);
});

test('automatic share pulls skip offline hosts, throttle success and back off failures', async t => {
  let now = Date.now(), poll, calls = 0, warnings = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', () => {});
  t.mock.method(globalThis, 'setInterval', fn => { poll = fn; });
  const peer = {
    deviceId: 'win', platform: 'win32', presence: { online: false },
    network: { preferredAddress: '192.168.5.50' }, services: { chat: { port: 7890 } },
  };
  registerMounts({
    ipcMain: { handle() {} }, IS_MAC: true, path, DATA_DIR: '.',
    loadOrCreateIdentity: () => ({ deviceId: 'mac' }),
    discoveryService: { list: () => [peer] }, trustedDevicePublicKey: () => 'key',
    hostCredentialStore: { get: () => JSON.stringify({ password: 'pwd' }) },
    loadMounts: () => [], logEvent: () => warnings++,
    pullSharesFromHost: async () => {
      if (++calls > 1) throw new Error('timeout');
      return [];
    },
  });
  await poll();
  assert.equal(calls, 0);
  peer.presence.online = true;
  await poll();
  now += 240000;
  await poll();
  assert.equal(calls, 1);
  now += 60000;
  await poll();
  now += 300000;
  await poll();
  assert.equal(calls, 2);
  now += 300000;
  await poll();
  assert.equal(calls, 3);
  assert.equal(warnings, 1);
  peer.presence.online = false;
  await poll();
  peer.presence.online = true;
  await poll();
  assert.equal(calls, 4);
});

test('重复读取未变化身份不重写文件，设备名变化仍能持久化', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-device-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'device.json');
  const first = identity.loadOrCreateIdentity(file, { deviceName: 'A' });
  const writes = t.mock.method(fs, 'renameSync');
  for (let i = 0; i < 10; i++) assert.equal(identity.loadOrCreateIdentity(file).deviceId, first.deviceId);
  assert.equal(writes.mock.callCount(), 0);
  identity.loadOrCreateIdentity(file, { deviceName: 'B' });
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).deviceName, 'B');
});
