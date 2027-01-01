// Opt-in integration probe. Requires official, independently verified EasyTier binaries.
// Uses loopback listeners and no-tun; does not install services or modify host routes.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFile, spawn } from 'node:child_process';
import { promisify, parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import transfer from '../electron/transfer-server.js';
import protocol from '../core/transfer.js';
import discovery from '../electron/discovery-service.js';

const run = promisify(execFile);
const { values: options } = parseArgs({ options: { 'bin-dir': { type: 'string' }, report: { type: 'string' }, help: { type: 'boolean' } } });
if (options.help || !options['bin-dir']) {
  console.log('Usage: node scripts/verify-easytier.mjs --bin-dir /absolute/path [--report /absolute/report.json]');
  process.exit(options.help ? 0 : 1);
}
const bin = path.resolve(options['bin-dir']);
const suffix = process.platform === 'win32' ? '.exe' : '';
const core = path.join(bin, `easytier-core${suffix}`);
const cli = path.join(bin, `easytier-cli${suffix}`);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'innerbridge-easytier-probe-'));
const networkName = `innerbridge-probe-${crypto.randomUUID()}`;
const secret = crypto.randomBytes(32).toString('hex');
const wrongSecret = crypto.randomBytes(32).toString('hex');
const token = crypto.randomBytes(32).toString('hex');
const children = new Set();
const nodes = [];
let interrupted = false;
const interrupt = () => { interrupted = true; for (const child of children) child.kill('SIGTERM'); };
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ET_')));
env.NO_COLOR = '1';
env.RUST_LOG = 'error';
let receiver;
let udp;
const report = { platform: `${process.platform}/${process.arch}`, mode: 'loopback/no-tun', checks: {} };

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function until(check, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let failure;
  do {
    if (interrupted) throw new Error('Probe interrupted');
    try { const result = await check(); if (result) return result; } catch (error) { failure = error; }
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}${failure ? ` (${failure.message})` : ''}`);
}
async function status(node) {
  const { stdout } = await run(cli, ['--rpc-portal', `127.0.0.1:${node.rpc}`, '--output', 'json', 'peer'], { env, timeout: 2500, maxBuffer: 1024 * 1024 });
  const peers = JSON.parse(stdout);
  assert.ok(Array.isArray(peers), 'peer JSON must be an array');
  return peers;
}
async function start(node) {
  node.output = '';
  const child = spawn(core, ['--config-file', node.config, '--rpc-portal', `127.0.0.1:${node.rpc}`, '--disable-env-parsing'], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  child.on('error', (error) => { node.output += error.message; });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { node.output = (node.output + chunk.toString()).slice(-10000); });
  children.add(child);
  node.child = child;
  await until(async () => {
    if (child.exitCode !== null) throw new Error(`core exited (${child.exitCode})`);
    return await status(node);
  }, `${node.name} RPC`);
}
async function stop(node) {
  const child = node.child;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([ended, delay(2000)]);
  if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await ended; }
  children.delete(child);
}
async function makeNode(name, address, peers = [], password = secret, forward = '') {
  const node = { name, address, rpc: await freePort(), listen: await freePort(), socks: await freePort() };
  node.config = path.join(root, `${name}.toml`);
  await fs.writeFile(node.config, `instance_name = "${name}"
instance_id = "${crypto.randomUUID()}"
hostname = "${name}"
ipv4 = "${address}/24"
listeners = ["tcp://127.0.0.1:${node.listen}"]
socks5_proxy = "socks5://127.0.0.1:${node.socks}"
stun_servers = []
stun_servers_v6 = []
${peers.map((peer) => `[[peer]]\nuri = "tcp://127.0.0.1:${peer.listen}"`).join('\n')}
${forward}
[network_identity]
network_name = "${networkName}"
network_secret = "${password}"
[flags]
no_tun = true
enable_ipv6 = false
disable_p2p = true
disable_udp_hole_punching = true
disable_tcp_hole_punching = true
disable_upnp = true
private_mode = true
`, { mode: 0o600 });
  nodes.push(node);
  await start(node);
  return node;
}
const peerAt = (peers, address) => peers.find((peer) => peer.ipv4 === address || peer.cidr?.split('/')[0] === address);

async function request(node, address, pathname, { body, headers = {}, authorization = token } = {}) {
  if (interrupted) throw new Error('Probe interrupted');
  // Explicit proxy and empty no-proxy override host proxy exclusions for private IPs.
  const params = ['--silent', '--show-error', '--fail-with-body', '--max-time', '5', '--noproxy', '',
    '--proxy', `socks5h://127.0.0.1:${node.socks}`, '-H', `Authorization: Bearer ${authorization}`];
  for (const [key, value] of Object.entries(headers)) params.push('-H', `${key}: ${value}`);
  if (body !== undefined) {
    const file = path.join(root, `body-${crypto.randomUUID()}`);
    await fs.writeFile(file, body, { mode: 0o600 });
    params.push('--data-binary', `@${file}`);
  }
  params.push(`http://${address}:${receiver.port}${pathname}`);
  const { stdout } = await run('curl', params, { env, timeout: 7000, maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout);
}
async function send(node, address, name) {
  const content = crypto.randomBytes(1024 * 1024 + 17);
  const manifest = protocol.createManifest({ senderId: node.name, receiverId: 'receiver', name,
    size: content.length, sha256: crypto.createHash('sha256').update(content).digest('hex'), chunkSize: 256 * 1024 });
  await request(node, address, '/api/transfer/offer', { body: JSON.stringify({ manifest }) });
  assert.equal(receiver.decide(manifest.transferId, true, root, token).ok, true);
  for (let index = 0; index < manifest.chunkCount; index++) {
    await request(node, address, `/transfer/${manifest.transferId}/chunk`, {
      headers: { 'X-Chunk-Index': String(index) }, body: content.subarray(index * manifest.chunkSize, (index + 1) * manifest.chunkSize),
    });
  }
  const state = receiver.getSession(manifest.transferId);
  assert.equal(state.state, 'completed');
  assert.deepEqual(await fs.readFile(state.targetFile), content);
  return { transferId: manifest.transferId, bytes: content.length, chunks: manifest.chunkCount, sha256Matched: true };
}

try {
  report.version = (await run(core, ['--version'], { env, timeout: 5000 })).stdout.trim();
  report.cliVersion = (await run(cli, ['--version'], { env, timeout: 5000 })).stdout.trim();
  receiver = await transfer.startTransferServer({ port: 0, host: '127.0.0.1', root, authorize: (_manifest, supplied) => supplied === token });
  udp = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => { udp.once('error', reject); udp.bind(0, '127.0.0.1', resolve); });
  const udpForward = await freePort();
  const hub = await makeNode('hub', '10.203.231.1', [], secret, `[[port_forward]]\nbind_addr = "127.0.0.1:${udpForward}"\ndst_addr = "10.203.231.2:${udp.address().port}"\nproto = "udp"`);
  const a = await makeNode('node-a', '10.203.231.2', [hub]);
  const b = await makeNode('node-b', '10.203.231.3', [hub]);
  const direct = await until(async () => peerAt(await status(hub), a.address), 'direct peer');
  const relayed = await until(async () => peerAt(await status(a), b.address), 'relayed peer');
  report.checks.structuredStatus = true;
  report.checks.routes = { direct: direct.cost, relay: relayed.cost };
  assert.equal(direct.cost, 'p2p');
  assert.notEqual(relayed.cost, 'p2p');
  console.log('EasyTier peers and relay route ready');
  report.checks.directTransfer = await send(hub, a.address, '直连校验.bin');
  report.checks.relayTransfer = await send(a, b.address, '中继校验.bin');
  await assert.rejects(() => request(hub, a.address, `/api/transfer/status/${report.checks.directTransfer.transferId}`, { authorization: 'invalid-probe-token' }),
    (error) => error.code === 22 && JSON.parse(error.stdout).error === '传输状态未获授权或会话已失效');
  report.checks.applicationRejectsInvalidToken = true;

  const announcement = discovery.minimalAnnouncement({ deviceId: 'probe-device', deviceName: 'InnerBridge probe', identity: { fingerprint: 'probe' } });
  const received = new Promise((resolve) => udp.once('message', (data) => resolve(JSON.parse(data.toString()))));
  udp.send(Buffer.from(JSON.stringify(announcement)), udpForward, '127.0.0.1');
  const result = await Promise.race([received, delay(5000).then(() => { throw new Error('UDP announcement timeout'); })]);
  assert.equal(result.deviceId, announcement.deviceId);
  report.checks.udpAnnouncementViaForward = true;

  const outsider = await makeNode('wrong-secret', '10.203.231.4', [hub], wrongSecret);
  await delay(1000);
  assert.equal(peerAt(await status(hub), outsider.address), undefined);
  await assert.rejects(() => request(outsider, a.address, `/api/transfer/status/${report.checks.directTransfer.transferId}`));
  report.checks.wrongSecretExcluded = true;
  await stop(b);
  await assert.rejects(() => request(a, b.address, `/api/transfer/status/${report.checks.relayTransfer.transferId}`));
  report.checks.disconnectedRequestFails = true;
  await start(b);
  await until(async () => {
    const info = await request(a, b.address, `/api/transfer/status/${report.checks.relayTransfer.transferId}`);
    return info;
  }, 'restarted node reachable');
  report.checks.reconnectedTransfer = await send(a, b.address, '重连校验.bin');
  report.ok = true;
} catch (error) {
  report.ok = false;
  report.error = error.message;
  report.logs = nodes.map((node) => ({ name: node.name, tail: node.output.slice(-2500) }));
  process.exitCode = 1;
} finally {
  for (const node of nodes) await stop(node);
  for (const child of children) child.kill('SIGKILL');
  udp?.close();
  await receiver?.close();
  await fs.rm(root, { recursive: true, force: true });
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
}
const output = JSON.stringify(report, null, 2).replaceAll(secret, '[redacted]').replaceAll(wrongSecret, '[redacted]').replaceAll(token, '[redacted]');
if (options.report) await fs.writeFile(path.resolve(options.report), output + '\n', { mode: 0o600 });
console.log(output);
