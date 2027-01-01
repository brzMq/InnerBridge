import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { evaluateDiskSpace, summarizeDiagnostics, formatGigabytes } = require('../core/diagnostics');
const { createDiagnosticsService } = require('../electron/diagnostics-service');

test('evaluateDiskSpace 与 summarizeDiagnostics 正确分级', () => {
  assert.equal(formatGigabytes(2 * 1024 ** 3), '2.0 GB');
  assert.equal(evaluateDiskSpace(512 * 1024 ** 2).status, 'error');
  assert.equal(evaluateDiskSpace(5 * 1024 ** 3).status, 'warn');
  assert.equal(evaluateDiskSpace(50 * 1024 ** 3).status, 'ok');
  const summary = summarizeDiagnostics([
    { status: 'ok', advice: '' },
    { status: 'warn', advice: '建议配置' },
    { status: 'error', advice: '端口不通' },
  ]);
  assert.equal(summary.overall, 'error');
  assert.deepEqual(summary.advice, ['建议配置', '端口不通']);
});

test('createDiagnosticsService 输出全部 8 项结构化诊断结果', async () => {
  const service = createDiagnosticsService({
    isMac: true,
    getDiscovery: () => ({ list: () => [] }),
    getEasyTier: () => ({ status: () => ({ mode: 'no-tun', peers: [] }) }),
    getTransferServer: () => ({ port: 49152 }),
    getSyncService: () => ({ port: () => 0 }),
    getTrustedStore: () => ({ get: () => null }),
    getHostCredentialStore: () => ({ get: () => null }),
    getTransferSettings: () => ({ cacheDir: os.tmpdir() }),
  });
  const result = await service.diagnoseDevice({
    deviceId: 'dev_remote',
    deviceName: 'WinPC',
    network: { preferredAddress: '10.126.126.2' },
    presence: { online: false, source: 'easytier' },
  });
  assert.equal(result.checks.length, 8);
  assert.equal(result.overall, 'error');
  assert.equal(result.checks.find((c) => c.id === 'online').status, 'error');
  assert.equal(result.checks.find((c) => c.id === 'pairing').status, 'warn');
  assert.equal(result.checks.find((c) => c.id === 'tls').status, 'warn');
  assert.equal(result.checks.find((c) => c.id === 'smb').status, 'warn');
});
