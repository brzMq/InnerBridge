import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { deviceRouteBlocker, networkContext, mountBlocker, serviceRequirements, deviceLayout } from '../core/service-access.mjs';

const overlay = { state: 'Running', mode: 'no-tun', address: '10.126.126.2', peers: [{ address: '10.126.126.1' }] };
const mac = { platform: 'darwin', isAdmin: false };

test('局域网、应用内代理与系统虚拟网卡具有不同的网络条件', () => {
  const isolated = networkContext([{ iface: 'lo0', ip: '127.0.0.1' }]);
  const offline = serviceRequirements(mac, isolated);
  assert.equal(offline.find(s => s.route === 'local').ready, true);
  assert.ok(offline.filter(s => s.route !== 'local').every(s => !s.ready));
  const proxy = networkContext([], overlay);
  const services = serviceRequirements(mac, proxy);
  assert.ok(services.filter(s => s.route === 'app').every(s => s.ready && !s.admin));
  assert.equal(services.find(s => s.route === 'system').ready, false);
  const tun = networkContext([{ interfaceName: 'utun4', address: overlay.address }], { ...overlay, mode: 'tun' });
  assert.equal(tun.lan, false);
  assert.equal(serviceRequirements(mac, tun).find(s => s.route === 'system').ready, true);
  assert.equal(networkContext([{ ip: '192.168.5.8', iface: 'en0' }], overlay).lan, true);
});

test('Windows 普通权限保留本地功能，管理员权限开放共享配置', () => {
  for (const isAdmin of [true, false]) {
    const rows = serviceRequirements({ platform: 'win32', isAdmin }, networkContext([]));
    assert.equal(rows.find(s => s.admin && s.route === 'local').ready, isAdmin);
    assert.ok(rows.some(s => !s.admin && s.ready));
  }
});

test('no-tun 仅拦截已知虚拟地址的 SMB 挂载，保留 LAN 与 TUN', () => {
  const host = overlay.peers[0].address;
  assert.ok(mountBlocker(host, overlay));
  assert.equal(mountBlocker('192.168.5.50', overlay), '');
  assert.equal(mountBlocker(host, { ...overlay, mode: 'tun' }), '');
  const handlers = {};
  createRequire(import.meta.url)('../electron/ipc-mounts')({
    ipcMain: { handle: (key, fn) => { handlers[key] = fn; } },
    getOverlay: () => overlay, os: { homedir: () => '/home' }, loadMounts: () => [],
    logEvent() {}, mountOne() { assert.fail('should not mount'); },
  });
  assert.throws(() => handlers['mount:mountOne'](null, { host, shareName: 'Docs' }), /no-tun/);
});

test('四台设备自动紧凑排列，选择离线设备后仍保持展开，支持全部展开', () => {
  const devices = ['self', 'offline', 'a', 'b'].map(deviceId => ({
    deviceId, trust: { state: deviceId === 'self' ? 'local' : 'trusted' },
    presence: { online: deviceId !== 'offline' },
  }));
  assert.equal(deviceLayout(devices.slice(0, 3), null).focus, '');
  assert.equal(deviceLayout(devices, null).focus, 'a');
  assert.equal(deviceLayout(devices, 'offline').ordered[0].deviceId, 'offline');
  assert.equal(deviceLayout(devices, '').focus, '');
  assert.equal(deviceLayout(devices, '').ordered.at(-1).deviceId, 'offline');
  assert.equal(devices[0].deviceId, 'self');
});

test('设备仍有旧在线标记时，操作入口按设备实际链路判断', () => {
  const peer = { presence: { online: true, source: 'easytier' }, network: { preferredAddress: '10.126.126.1' } };
  const lan = networkContext([{ ip: '192.168.5.1', iface: 'en0' }]);
  assert.match(deviceRouteBlocker(peer, lan), /EasyTier/);
  assert.equal(deviceRouteBlocker(peer, networkContext([], overlay)), '');
  peer.presence.source = 'lan';
  assert.equal(deviceRouteBlocker(peer, lan), '');
  assert.match(deviceRouteBlocker(peer, networkContext([], overlay)), /局域网/);
});
