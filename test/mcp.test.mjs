/* global Buffer, process */
import test from 'node:test';
import { URL } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createMcpDispatcher, buildClientSnippets, MCP_PROTOCOL_VERSION } = require('../core/mcp-protocol');
const { createMcpService, isLoopbackHostHeader, isLoopbackOriginHeader } = require('../electron/mcp-server');
const { createDeviceMetricsService } = require('../electron/device-metrics');
const { startPairingServer } = require('../electron/security/pairing-service');

function createMemorySecretStore() {
  const map = new Map();
  return {
    get: (k) => map.get(k) || null,
    set: (k, v) => { map.set(k, v); },
    remove: (k) => { map.delete(k); },
  };
}

function httpRequest({ url, method = 'POST', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('mcp-protocol dispatcher handles initialize, notifications, batch, and write gating', async () => {
  let allowWrite = false;
  const calls = [];
  const dispatcher = createMcpDispatcher({
    serverInfo: { name: 'InnerBridge', version: '0.2.0' },
    allowWrite: () => allowWrite,
    onCall: (entry) => calls.push(entry),
    tools: [
      {
        name: 'read_tool',
        description: 'read',
        write: false,
        inputSchema: { type: 'object', properties: {} },
        handler: async () => ({ ok: true }),
      },
      {
        name: 'write_tool',
        description: 'write',
        write: true,
        inputSchema: { type: 'object', properties: {} },
        handler: async () => ({ wrote: true }),
      },
    ],
  });

  const init = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'InnerBridge');

  const initFallback = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'initialize',
    params: { protocolVersion: '1999-01-01' },
  });
  assert.equal(initFallback.result.protocolVersion, MCP_PROTOCOL_VERSION);

  assert.equal(await dispatcher.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.deepEqual(await dispatcher.handleMessage({ jsonrpc: '2.0', id: 3, method: 'ping' }), { jsonrpc: '2.0', id: 3, result: {} });

  const listReadOnly = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
  assert.deepEqual(listReadOnly.result.tools.map((t) => t.name), ['read_tool']);

  const blocked = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'write_tool' } });
  assert.equal(blocked.result.isError, true);
  assert.equal(calls.at(-1).blocked, true);

  allowWrite = true;
  const listAll = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/list' });
  assert.deepEqual(listAll.result.tools.map((t) => t.name), ['read_tool', 'write_tool']);

  const allowed = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'write_tool' } });
  assert.equal(allowed.result.isError, false);
  assert.deepEqual(JSON.parse(allowed.result.content[0].text), { wrote: true });

  const unknownTool = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'missing' } });
  assert.equal(unknownTool.error.code, -32602);

  const unknownMethod = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 9, method: 'nope/method' });
  assert.equal(unknownMethod.error.code, -32601);

  const batch = await dispatcher.handleMessage([
    { jsonrpc: '2.0', method: 'notifications/cancelled' },
    { jsonrpc: '2.0', id: 10, method: 'ping' },
  ]);
  assert.equal(batch.length, 1);
  assert.equal(batch[0].id, 10);

  const snippets = buildClientSnippets({ port: 7893, token: 'mcp_abc', stdioScriptPath: '/tmp/mcp-stdio.js' });
  assert.equal(snippets.httpUrl, 'http://127.0.0.1:7893/mcp');
  assert.match(snippets.httpConfigJson, /Bearer mcp_abc/);
  assert.match(snippets.stdioConfigJson, /INNERBRIDGE_MCP_TOKEN/);
});

test('loopback header validators reject non-loopback hosts and origins', () => {
  assert.equal(isLoopbackHostHeader('127.0.0.1:7893'), true);
  assert.equal(isLoopbackHostHeader('localhost:7893'), true);
  assert.equal(isLoopbackHostHeader('[::1]:7893'), true);
  assert.equal(isLoopbackHostHeader('evil.example.com:7893'), false);
  assert.equal(isLoopbackHostHeader(''), false);

  assert.equal(isLoopbackOriginHeader(''), true);
  assert.equal(isLoopbackOriginHeader('http://127.0.0.1:5173'), true);
  assert.equal(isLoopbackOriginHeader('http://localhost:3000'), true);
  assert.equal(isLoopbackOriginHeader('https://evil.example.com'), false);
  assert.equal(isLoopbackOriginHeader('null'), false);
});

test('mcp-server enforces auth, origin, write gating, image stripping, sync capping, and stdio bridge', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-mcp-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const secretStore = createMemorySecretStore();
  const trustedDevice = {
    deviceId: 'peer-win',
    deviceName: 'DESKTOP-TEST',
    platform: 'win32',
    presence: { online: true },
    network: { preferredAddress: '192.168.5.50', addresses: [{ address: '192.168.5.50' }] },
    services: { chat: { port: 7890 }, pairing: { port: 7891 }, transfer: { port: 49152 }, sync: { port: 7892 }, tls: true },
  };
  let savedConfig = { enabled: true, port: 0, allowWrite: false };
  const downloadCalls = [];

  const service = createMcpService({
    dataDir: tmpDir,
    appVersion: '0.2.0',
    secretStore,
    loadConfig: () => savedConfig,
    saveConfig: (next) => { savedConfig = next; },
    stdioScriptPath: path.resolve('electron/mcp-stdio.js'),
    toolsDeps: {
      getLocalDevice: () => ({
        deviceId: 'self-mac',
        deviceName: 'MacBook',
        platform: 'darwin',
        network: { addresses: [{ address: '192.168.5.8' }] },
        services: {},
      }),
      getDiscovery: () => ({ list: () => [trustedDevice] }),
      getTrustedStore: () => ({
        get: (id) => (id === 'peer-win' ? JSON.stringify({ publicKey: 'PUBKEY' }) : null),
      }),
      getRemoteFs: () => ({
        previewRemote: async () => ({
          ok: true,
          previewable: true,
          kind: 'image',
          mime: 'image/png',
          size: 1234,
          dataUrl: 'data:image/png;base64,AAAA',
        }),
        downloadRemoteFile: async (_device, _rootId, _relPath, destPath) => {
          downloadCalls.push(destPath);
          fs.writeFileSync(destPath, 'downloaded');
          return { ok: true, destPath, bytes: 10 };
        },
      }),
      getSyncService: () => ({
        getState: () => ({
          serverPort: 7892,
          tasks: [{ id: 't1', name: 'Docs', role: 'master' }],
        }),
        previewTask: async () => ({
          additions: Array.from({ length: 120 }, (_, i) => `add_${i}.txt`),
          overwrites: ['a.txt'],
          trash: [],
          fingerprint: 'fp1',
          _snapshot: { huge: true },
        }),
      }),
      peerFetchImpl: async () => ({
        status: 401,
        ok: false,
        json: async () => ({ code: 'CHAT_ACCESS_REQUIRED', error: '需要访问码' }),
      }),
      getLogBuffer: () => [
        { seq: 1, source: 'sync', level: 'info', message: 'sync ok' },
        { seq: 2, source: 'mcp', level: 'warn', message: 'mcp warn' },
      ],
    },
  });

  const started = await service.start();
  t.after(() => service.stop());
  const url = started.url;
  const token = service.getToken();
  assert.match(token, /^mcp_[a-f0-9]{32}$/);

  // 401 without token / bad token
  assert.equal((await httpRequest({ url, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 401);
  assert.equal((await httpRequest({ url, headers: { Authorization: 'Bearer wrong' }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 401);

  // 403 bad Host / Origin
  assert.equal((await httpRequest({ url, headers: { Authorization: `Bearer ${token}`, Host: 'evil.com' }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 403);
  assert.equal((await httpRequest({ url, headers: { Authorization: `Bearer ${token}`, Origin: 'https://evil.com' }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 403);

  // 405 GET / 200 DELETE / 202 notification
  assert.equal((await httpRequest({ url, method: 'GET', headers: { Authorization: `Bearer ${token}` } })).status, 405);
  assert.equal((await httpRequest({ url, method: 'DELETE', headers: { Authorization: `Bearer ${token}` } })).status, 200);
  assert.equal((await httpRequest({ url, headers: { Authorization: `Bearer ${token}` }, body: { jsonrpc: '2.0', method: 'notifications/initialized' } })).status, 202);

  // list_devices
  const devRes = await httpRequest({
    url,
    headers: { Authorization: `Bearer ${token}` },
    body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_devices' } },
  });
  assert.equal(devRes.status, 200);
  const devPayload = JSON.parse(devRes.json.result.content[0].text);
  assert.equal(devPayload.devices[0].deviceId, 'peer-win');
  assert.equal(devPayload.devices[0].trusted, true);

  // remote_preview strips image base64 dataUrl
  const prevRes = await httpRequest({
    url,
    headers: { Authorization: `Bearer ${token}` },
    body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'remote_preview', arguments: { device: 'DESKTOP-TEST', rootId: 'r1', relPath: 'pic.png' } } },
  });
  const prevPayload = JSON.parse(prevRes.json.result.content[0].text);
  assert.equal(prevPayload.dataUrl, undefined);
  assert.equal(prevPayload.dataUrlOmitted, true);

  // sync_preview caps at 100 and omits _snapshot
  const syncRes = await httpRequest({
    url,
    headers: { Authorization: `Bearer ${token}` },
    body: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'sync_preview', arguments: { taskId: 'Docs' } } },
  });
  const syncPayload = JSON.parse(syncRes.json.result.content[0].text);
  assert.equal(syncPayload.additions.length, 100);
  assert.equal(syncPayload.totals.additions, 120);
  assert.equal(syncPayload.truncated, true);
  assert.equal(syncPayload._snapshot, undefined);

  // list_tasks_and_logs filters source
  const logRes = await httpRequest({
    url,
    headers: { Authorization: `Bearer ${token}` },
    body: { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_tasks_and_logs', arguments: { source: 'mcp' } } },
  });
  const logPayload = JSON.parse(logRes.json.result.content[0].text);
  assert.equal(logPayload.logs.length, 1);
  assert.equal(logPayload.logs[0].source, 'mcp');

  // write tool blocked when allowWrite=false
  const existingFile = path.join(tmpDir, 'exists.txt');
  fs.writeFileSync(existingFile, 'old');
  const blockedDl = await httpRequest({
    url,
    headers: { Authorization: `Bearer ${token}` },
    body: { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'remote_download', arguments: { device: 'peer-win', rootId: 'r1', relPath: 'a.txt', destPath: existingFile } } },
  });
  assert.equal(blockedDl.json.result.isError, true);
  assert.equal(downloadCalls.length, 0);

  // Enable allowWrite dynamically
  await service.configure({ allowWrite: true });

  // remote_download refuses overwrite by default
  const overwriteErr = await httpRequest({
    url,
    headers: { Authorization: `Bearer ${token}` },
    body: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'remote_download', arguments: { device: 'peer-win', rootId: 'r1', relPath: 'a.txt', destPath: existingFile } } },
  });
  assert.equal(overwriteErr.json.result.isError, true);
  assert.equal(fs.readFileSync(existingFile, 'utf8'), 'old');

  // remote_download succeeds with overwrite: true
  const overwriteOk = await httpRequest({
    url,
    headers: { Authorization: `Bearer ${token}` },
    body: { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'remote_download', arguments: { device: 'peer-win', rootId: 'r1', relPath: 'a.txt', destPath: existingFile, overwrite: true } } },
  });
  assert.equal(overwriteOk.json.result.isError, false);
  assert.equal(fs.readFileSync(existingFile, 'utf8'), 'downloaded');

  // chat_send reports restricted chat clearly
  const chatErr = await httpRequest({
    url,
    headers: { Authorization: `Bearer ${token}` },
    body: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'chat_send', arguments: { text: 'hello' } } },
  });
  assert.equal(chatErr.json.result.isError, true);
  assert.match(chatErr.json.result.content[0].text, /受限模式/);

  // stdio bridge end-to-end
  const stdioReplies = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve('electron/mcp-stdio.js')], {
      env: { ...process.env, INNERBRIDGE_MCP_URL: url, INNERBRIDGE_MCP_TOKEN: token },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`stdio exited with ${code}: ${stderr}`));
      else resolve(stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)));
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MCP_PROTOCOL_VERSION } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_devices' } })}\n`);
    child.stdin.end();
  });
  assert.equal(stdioReplies.length, 2);
  const stdioById = new Map(stdioReplies.map((r) => [r.id, r]));
  assert.equal(stdioById.get(1).result.serverInfo.name, 'InnerBridge');
  assert.equal(JSON.parse(stdioById.get(2).result.content[0].text).devices[0].deviceId, 'peer-win');

  // Token rotation invalidates old token
  const rotated = service.rotateToken();
  assert.notEqual(rotated.token, token);
  assert.equal((await httpRequest({ url, headers: { Authorization: `Bearer ${token}` }, body: { jsonrpc: '2.0', id: 10, method: 'ping' } })).status, 401);
  assert.equal((await httpRequest({ url, headers: { Authorization: `Bearer ${rotated.token}` }, body: { jsonrpc: '2.0', id: 11, method: 'ping' } })).status, 200);
});

test('mcp new tools cover remote_search, chat_history, device_metrics (local+remote), and sync_run_now', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-mcp-ext-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const clientKeys = crypto.generateKeyPairSync('ed25519');
  const serverKeys = crypto.generateKeyPairSync('ed25519');
  const clientPubPem = clientKeys.publicKey.export({ type: 'spki', format: 'pem' });
  const serverPubPem = serverKeys.publicKey.export({ type: 'spki', format: 'pem' });

  const serverMetrics = createDeviceMetricsService({
    deviceId: 'peer-win',
    deviceName: 'WIN-BOX',
    privateKey: serverKeys.privateKey,
    lookupTrustedPublicKey: (id) => (id === 'self-mac' ? clientPubPem : null),
    getDiskPath: () => tmpDir,
    sampleMs: 0,
  });
  const pairing = await startPairingServer({
    port: 0,
    deviceId: 'peer-win',
    extraHandlers: [(req, res, url) => serverMetrics.handleRoute(req, res, url)],
  });
  t.after(() => new Promise((resolve) => pairing.server.close(resolve)));

  const clientMetrics = createDeviceMetricsService({
    deviceId: 'self-mac',
    deviceName: 'MAC-BOOK',
    privateKey: clientKeys.privateKey,
    lookupTrustedPublicKey: (id) => (id === 'peer-win' ? serverPubPem : null),
    getPairingPort: () => pairing.port,
    getDiskPath: () => tmpDir,
    sampleMs: 0,
  });

  const peerDevice = {
    deviceId: 'peer-win',
    deviceName: 'WIN-BOX',
    platform: 'win32',
    presence: { online: true },
    network: { preferredAddress: '127.0.0.1', addresses: [{ address: '127.0.0.1' }] },
    services: { chat: { port: 7890 }, pairing: { port: pairing.port } },
  };

  let chatMode = 'open';
  const syncCalls = [];
  const service = createMcpService({
    dataDir: tmpDir,
    appVersion: '0.2.0',
    secretStore: createMemorySecretStore(),
    loadConfig: () => ({ enabled: true, port: 0, allowWrite: false }),
    saveConfig: () => {},
    toolsDeps: {
      getLocalDevice: () => ({
        deviceId: 'self-mac',
        deviceName: 'MAC-BOOK',
        platform: 'darwin',
        network: { addresses: [{ address: '127.0.0.1' }] },
        services: {},
      }),
      getDiscovery: () => ({ list: () => [peerDevice] }),
      getTrustedStore: () => ({
        get: (id) => (id === 'peer-win' ? JSON.stringify({ publicKey: serverPubPem }) : null),
      }),
      getDeviceMetrics: () => clientMetrics,
      getRemoteFs: () => ({
        searchRemote: async (_dev, rootId, opts) => ({ ok: true, rootId, query: opts.query, matches: [{ relPath: 'notes.md', matchedBy: ['content'] }] }),
        searchAllDevices: async (peers, opts) => ({
          ok: true,
          query: opts.query,
          mode: opts.mode,
          totalMatches: peers.length,
          truncated: false,
          devices: peers.map((p) => ({ deviceId: p.deviceId, ok: true, matchCount: 1 })),
          matches: peers.map((p) => ({ deviceId: p.deviceId, name: 'found.pdf', relPath: 'found.pdf' })),
        }),
      }),
      getSyncService: () => ({
        getState: () => ({
          tasks: [
            { id: 'stopped-task', name: 'Stopped', enabled: false, role: 'master' },
            { id: 'peer-stopped-task', name: 'PeerStopped', enabled: false, role: 'master' },
            { id: 'live-task', name: 'Live', enabled: true, role: 'master' },
          ],
        }),
        previewTask: async (id) => ({ additions: ['a.txt'], overwrites: [], trash: [], fingerprint: 'fp', token: `tok_${id}` }),
        runOnceReviewed: async (id, tok) => {
          syncCalls.push({ kind: 'once', id, tok });
          if (id === 'peer-stopped-task') return { ok: false, peerStopped: true, error: '对端已停止' };
          return { ok: true };
        },
        runReviewed: async (id, tok) => { syncCalls.push({ kind: 'reviewed', id, tok }); return { ok: true }; },
        runNow: async (id) => { syncCalls.push({ kind: 'now', id }); return { ok: true }; },
      }),
      peerFetchImpl: async (targetUrl) => {
        if (chatMode === 'restricted') {
          return { status: 401, ok: false, json: async () => ({ code: 'CHAT_ACCESS_REQUIRED', error: '受限' }) };
        }
        assert.match(targetUrl, /\/api\/msg\?limit=5&q=hi/);
        return {
          status: 200,
          ok: true,
          json: async () => ({ messages: [{ id: 7, nick: 'Alice', text: 'hi there', ts: 1234 }] }),
        };
      },
    },
  });

  const started = await service.start();
  t.after(() => service.stop());
  const url = started.url;
  const auth = { Authorization: `Bearer ${service.getToken()}` };
  const callTool = (id, name, args = {}) => httpRequest({
    url,
    headers: auth,
    body: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
  });

  // remote_search
  const searchRes = await callTool(1, 'remote_search', { device: 'WIN-BOX', rootId: 'r1', query: 'alpha' });
  assert.equal(searchRes.json.result.isError, false);
  assert.equal(JSON.parse(searchRes.json.result.content[0].text).matches[0].relPath, 'notes.md');

  // device_metrics local + remote
  const localMetricsRes = await callTool(2, 'device_metrics');
  assert.equal(localMetricsRes.json.result.isError, false);
  assert.equal(JSON.parse(localMetricsRes.json.result.content[0].text).deviceId, 'self-mac');

  const remoteMetricsRes = await callTool(3, 'device_metrics', { device: 'WIN-BOX' });
  assert.equal(remoteMetricsRes.json.result.isError, false);
  const remoteMetrics = JSON.parse(remoteMetricsRes.json.result.content[0].text);
  assert.equal(remoteMetrics.deviceId, 'peer-win');
  assert.ok(remoteMetrics.memory.totalBytes > 0);
  assert.ok(remoteMetrics.cpu.cores >= 1);

  // chat_history open + restricted
  const histOk = await callTool(4, 'chat_history', { limit: 5, query: 'hi' });
  assert.equal(histOk.json.result.isError, false);
  assert.equal(JSON.parse(histOk.json.result.content[0].text).messages[0].nick, 'Alice');

  chatMode = 'restricted';
  const histBlocked = await callTool(5, 'chat_history', { limit: 5, query: 'hi' });
  assert.equal(histBlocked.json.result.isError, true);
  assert.match(histBlocked.json.result.content[0].text, /受限模式/);

  // sync_preview returns previewToken
  const prevRes = await callTool(6, 'sync_preview', { taskId: 'stopped-task' });
  const prevPayload = JSON.parse(prevRes.json.result.content[0].text);
  assert.equal(prevPayload.previewToken, 'tok_stopped-task');

  // sync_run_now blocked when allowWrite=false
  const blockedSync = await callTool(7, 'sync_run_now', { taskId: 'live-task' });
  assert.equal(blockedSync.json.result.isError, true);

  await service.configure({ allowWrite: true });

  // stopped task requires previewToken
  const noTok = await callTool(8, 'sync_run_now', { taskId: 'stopped-task' });
  assert.equal(noTok.json.result.isError, true);
  assert.match(noTok.json.result.content[0].text, /previewToken/);

  // stopped task runs via runOnceReviewed (does not enable continuous watcher)
  const withTok = await callTool(9, 'sync_run_now', { taskId: 'stopped-task', previewToken: 'tok_stopped-task' });
  assert.equal(withTok.json.result.isError, false);
  assert.deepEqual(syncCalls[0], { kind: 'once', id: 'stopped-task', tok: 'tok_stopped-task' });

  // peer stopped propagates structured PEER_TASK_STOPPED
  const peerStopped = await callTool(10, 'sync_run_now', { taskId: 'peer-stopped-task', previewToken: 'tok_peer-stopped-task' });
  const peerStoppedPayload = JSON.parse(peerStopped.json.result.content[0].text);
  assert.equal(peerStoppedPayload.ok, false);
  assert.equal(peerStoppedPayload.code, 'PEER_TASK_STOPPED');

  // enabled task runs directly
  const liveRun = await callTool(11, 'sync_run_now', { taskId: 'live-task' });
  assert.equal(liveRun.json.result.isError, false);
  assert.deepEqual(syncCalls[2], { kind: 'now', id: 'live-task' });

  // search_all_devices (all online trusted + single device filter)
  const searchAllRes = await callTool(12, 'search_all_devices', { query: 'found' });
  assert.equal(searchAllRes.json.result.isError, false);
  const searchAllPayload = JSON.parse(searchAllRes.json.result.content[0].text);
  assert.equal(searchAllPayload.totalMatches, 1);
  assert.equal(searchAllPayload.matches[0].deviceId, 'peer-win');

  const searchOneRes = await callTool(13, 'search_all_devices', { query: 'found', device: 'WIN-BOX' });
  assert.equal(searchOneRes.json.result.isError, false);
  assert.equal(JSON.parse(searchOneRes.json.result.content[0].text).devices[0].deviceId, 'peer-win');
});
