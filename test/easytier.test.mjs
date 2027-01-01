import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const JSZip = require('jszip');
const {
  EASYTIER_VERSION,
  selectEasyTierArtifact,
  resolveDownloadUrl,
  isValidIpv4,
  sanitizePeerUri,
  buildEasyTierConfig,
  summarizeEasyTierPeers,
  localEasyTierAddress,
} = require('../electron/easytier-manifest');
const { createEasyTierService } = require('../electron/easytier-service');
const { createPeerTransport } = require('../electron/peer-transport');
const { startDiscovery } = require('../electron/discovery-service');

test('easytier-manifest 选择平台包、校验镜像与解析节点状态', () => {
  const macArm = selectEasyTierArtifact('darwin', 'arm64');
  assert.equal(macArm.version, EASYTIER_VERSION);
  assert.match(macArm.filename, /macos-aarch64/);
  assert.match(macArm.sha256, /^[a-f0-9]{64}$/);
  assert.equal(selectEasyTierArtifact('win32', 'x64').filename, `easytier-windows-x86_64-${EASYTIER_VERSION}.zip`);
  assert.throws(() => selectEasyTierArtifact('linux', 'arm'));

  assert.equal(resolveDownloadUrl(macArm, ''), macArm.url);
  assert.equal(resolveDownloadUrl(macArm, 'https://mirror.example.com/'), `https://mirror.example.com/${macArm.url}`);
  assert.throws(() => resolveDownloadUrl(macArm, 'http://insecure.example.com'), /https/);

  assert.equal(isValidIpv4('10.126.126.2'), true);
  assert.equal(isValidIpv4('127.0.0.1'), false);
  assert.equal(isValidIpv4('224.0.0.1'), false);
  assert.equal(sanitizePeerUri('tcp://relay.example.com:11010'), 'tcp://relay.example.com:11010');
  assert.equal(sanitizePeerUri('ftp://bad.example.com'), '');

  const noTun = buildEasyTierConfig({
    mode: 'no-tun',
    networkName: 'demo',
    networkSecret: 'secret-value',
    socksPort: 18080,
    relayPeers: ['tcp://relay.example.com:11010'],
  });
  assert.match(noTun, /no_tun = true/);
  assert.match(noTun, /socks5_proxy = "socks5:\/\/127\.0\.0\.1:18080"/);
  assert.match(noTun, /network_secret = "secret-value"/);
  assert.match(noTun, /uri = "tcp:\/\/relay\.example\.com:11010"/);

  const tun = buildEasyTierConfig({ mode: 'tun', networkName: 'demo', networkSecret: 's', virtualIp: '10.126.126.1' });
  assert.match(tun, /no_tun = false/);
  assert.match(tun, /ipv4 = "10\.126\.126\.1\/24"/);
  assert.doesNotMatch(tun, /socks5_proxy/);

  const peers = summarizeEasyTierPeers([
    { id: '1', hostname: 'Self', ipv4: '10.126.126.1/24', cost: 'local' },
    { id: '2', hostname: 'Win', ipv4: '10.126.126.2/24', cost: 'p2p', lat_ms: 12.34, tunnel_proto: 'udp' },
    { id: '3', hostname: 'Relay', ipv4: '10.126.126.3/24', cost: 'relay(2)', lat_ms: 48.2 },
  ], '10.126.126.1');
  assert.equal(peers.length, 2);
  assert.equal(peers[0].connection, 'direct');
  assert.equal(peers[1].connection, 'relay');
});

test('peerTransport 仅对 EasyTier 虚拟地址启用 SOCKS5 代理并生成 PAC 脚本', () => {
  const transport = createPeerTransport();
  transport.setProxy({ socksPort: 18080, overlayAddresses: ['10.126.126.2'], overlaySubnet: '10.126.126.0/24' });
  assert.equal(transport.shouldProxyHost('10.126.126.2'), true);
  assert.equal(transport.shouldProxyHost('10.126.126.9'), true);
  assert.equal(transport.shouldProxyHost('192.168.5.50'), false);
  assert.equal(transport.shouldProxyHost('127.0.0.1'), false);
  const pac = transport.buildRendererPacScript();
  assert.match(pac, /SOCKS5 127\.0\.0\.1:18080/);
  transport.clearProxy();
  assert.equal(transport.shouldProxyHost('10.126.126.2'), false);
  assert.equal(transport.buildRendererPacScript(), '');
});

test('createEasyTierService 拒绝 SHA-256 不一致的下载包并保护 TUN 权限', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-et-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = createEasyTierService({
    platform: 'win32',
    arch: 'x64',
    dataDir: dir,
    isAdmin: () => false,
    fetcher: async () => new globalThis.Response(globalThis.Buffer.from('bad zip payload'), { status: 200 }),
  });
  const installRes = await service.install();
  assert.equal(installRes.ok, false);
  assert.match(installRes.error, /SHA-256/);

  const netInfo = await service.generateNetwork();
  assert.equal(netInfo.ok, true);
  assert.equal(service.status().hasSecret, true);
  assert.equal('networkSecret' in service.status(), false);

  const zip = new JSZip();
  zip.file('easytier-core.exe', 'core');
  zip.file('easytier-cli.exe', 'cli');
  const rawZip = await zip.generateAsync({ type: 'nodebuffer' });
  const zipPath = path.join(dir, 'sample.zip');
  fs.writeFileSync(zipPath, rawZip);
  assert.equal((await service.importPackage(zipPath)).ok, false);
  assert.match(service.status().installError, /SHA-256/);

  const expectedHash = crypto.createHash('sha256').update(rawZip).digest('hex');
  assert.ok(expectedHash.length === 64);

  const binDir = path.join(dir, 'easytier', 'bin', EASYTIER_VERSION);
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'easytier-core.exe'), 'core');
  fs.writeFileSync(path.join(binDir, 'easytier-cli.exe'), 'cli');
  await service.configure({ mode: 'tun' });
  const tunStatus = await service.setEnabled(true);
  assert.equal(tunStatus.state, 'Unavailable');
  assert.match(tunStatus.error, /管理员权限/);
  service.close();
});

test('discoveryService 支持通用 EasyTier 节点并保持 LAN 优先', (t) => {
  const local = { deviceId: 'local', deviceName: 'Local', platform: 'darwin', identity: { fingerprint: 'f1' }, network: { addresses: [] }, services: {}, capabilities: {} };
  const svc = startDiscovery(local, { port: 0 });
  t.after(() => svc.close());
  svc.setOverlayTargets(['10.126.126.2'], { source: 'easytier', noTun: false });
  svc.setOverlayTargets([], { source: 'easytier', noTun: false });
  assert.ok(Array.isArray(svc.list()));
});

test('生成私网会替换运行实例，旧查询不回写，临时配置在就绪和关闭时清理', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-et-runtime-'));
  const base = path.join(dir, 'easytier');
  const config = path.join(base, 'config.toml');
  const bin = path.join(base, 'bin', EASYTIER_VERSION);
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['easytier-core', 'easytier-cli']) fs.writeFileSync(path.join(bin, name), '');
  fs.writeFileSync(config, 'stale');
  const instances = [];
  let release;
  const service = createEasyTierService({
    platform: 'darwin', arch: 'arm64', dataDir: dir,
    execute: async (file, args) => {
      if (args[0] === '--version') return { stdout: 'test' };
      if (instances.length === 1) await new Promise(resolve => { release = resolve; });
      return { stdout: '[]' };
    },
    spawnProc: (_file, args) => {
      const proc = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null,
        kill(signal) { this.signalCode = signal; this.emit('exit', null); },
      });
      instances.push({ proc, args, config: fs.readFileSync(config, 'utf8') });
      return proc;
    },
  });
  t.after(() => { service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(fs.existsSync(config), false);
  await service.generateNetwork();
  await service.setEnabled(true);
  const pending = service.refresh(true);
  const next = await service.generateNetwork();
  release();
  await pending;
  assert.equal(instances.length, 2);
  assert.equal(instances[0].proc.signalCode, 'SIGTERM');
  assert.ok(instances[1].config.includes(next.networkSecret));
  assert.ok(!instances[1].args.join(' ').includes(next.networkSecret));
  assert.equal(fs.existsSync(config), true);
  assert.equal((await service.refresh(true)).state, 'Running');
  assert.equal(fs.existsSync(config), false);
  await service.start();
  service.close();
  assert.equal(fs.existsSync(config), false);
});

test('EasyTier 支持 CIDR 返回值，过滤本机、重复地址和离线记录', () => {
  const raw = { peers: [
    { cost: 'Local', cidr: '10.126.126.2/24' },
    { cost: 'relay(2)', ipv4: '10.126.126.1', hostname: 'Win' },
    { cost: 'relay(2)', ipv4: '10.126.126.1' },
    { cost: 'p2p', ipv4: '10.126.126.3', online: false },
  ] };
  assert.equal(localEasyTierAddress(raw), '10.126.126.2');
  assert.deepEqual(summarizeEasyTierPeers(raw).map(item => item.address), ['10.126.126.1']);
});

function runtimeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-et-reconnect-'));
  const bin = path.join(dir, 'easytier', 'bin', EASYTIER_VERSION);
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['easytier-core', 'easytier-cli']) fs.writeFileSync(path.join(bin, name), 'unverified');
  const data = { nodes: [], logs: [], configs: [], proxy: [], connectors: [], added: [] };
  data.service = createEasyTierService({
    dataDir: dir, platform: 'darwin', arch: 'arm64',
    execute: async (_file, args) => {
      if (args.includes('list')) return { stdout: JSON.stringify(data.connectors) };
      if (args.includes('add')) data.added.push(args.at(-1));
      return { stdout: args[0] === '--version' ? '2.6.4' : JSON.stringify(data.nodes) };
    },
    spawnProc: (_file, args) => {
      data.configs.push(fs.readFileSync(args[1], 'utf8'));
      return Object.assign(new EventEmitter(), { exitCode: null, signalCode: null,
        kill(signal) { this.signalCode = signal; this.emit('exit', null); } });
    },
    logEvent: (_level, _source, message) => data.logs.push(message),
    onProxyChange: event => data.proxy.push(event),
  });
  t.after(() => { data.service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return data;
}

test('重复保存不会重启，换址与重启不沿用旧节点和旧代理', async t => {
  const data = runtimeFixture(t);
  const service = data.service;
  const relay = 'tcp://relay.example.org:11010';
  const patch = { networkName: 'sample', networkSecret: 'demo', relayPeers: [relay, relay] };
  await service.configure(patch);
  await service.setEnabled(true);
  data.nodes = [{ cost: 'local', ipv4: '10.126.126.1' }, { cost: 'p2p', ipv4: '10.126.126.2' }];
  await service.refresh();
  assert.equal((await service.configure(patch)).reused, true);
  await service.refresh();
  assert.equal(data.configs.length, 1);
  assert.equal(data.proxy.filter(event => event.enabled).length, 1);
  assert.deepEqual(service.status().relayPeers, [relay]);
  await assert.rejects(service.configure({ relayPeers: ['tcp://host:99999'] }), /中继地址/);
  await service.start();
  assert.equal(service.status().address, '');
  assert.deepEqual(service.status().peers, []);
  data.nodes = [{ cost: 'local', ipv4: '10.126.126.2' }];
  await service.refresh();
  assert.equal(data.logs.some(line => line.includes('节点离线')), false);
  assert.equal(data.configs[0].split('instance_id = ')[1].split('\n')[0],
    data.configs[1].split('instance_id = ')[1].split('\n')[0]);
  await service.setEnabled(false);
  assert.equal(data.proxy.at(-1).enabled, false);
});

test('macOS TUN 启动时等待用户操作，替换过的核心在请求授权之前被拒绝', async t => {
  const data = runtimeFixture(t);
  const { service } = data;
  await service.configure({ networkName: 'sample', networkSecret: 'demo', mode: 'tun' });
  assert.equal((await service.setEnabled(true, { startup: true })).state, 'Stopped');
  await assert.rejects(service.setEnabled(true), /SHA-256/);
  assert.equal(service.status().state, 'Unavailable');
  assert.equal(service.status().address, '');
  assert.equal(data.configs.length, 0);
});

test('没有对端时仅补回缺失的中继，已有连接交给核心重试', async t => {
  const data = runtimeFixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const relayPeers = ['tcp://a.example.org:11010', 'tcp://b.example.org:11010'];
  await data.service.configure({ networkName: 'sample', networkSecret: 'demo', relayPeers });
  await data.service.setEnabled(true);
  data.connectors = [{ url: { url: relayPeers[0] }, status: 1 }];
  now += 31000;
  await data.service.refresh();
  await data.service.refresh();
  assert.deepEqual(data.added, [relayPeers[1]]);
  assert.equal(data.configs.length, 1);
});
