const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  createChallenge,
  signRequest,
  verifyRequest,
  createChallengeLedger,
} = require('../core/light-auth');
const { readJson } = require('./http-json');
const { peerFetch } = require('./peer-transport');
const { endpointOf } = require('./peer-directory');

function sendJson(res, status, body) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function cpuTotals(cpus) {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus || []) {
    const times = cpu.times || {};
    idle += Number(times.idle) || 0;
    total += (Number(times.user) || 0)
      + (Number(times.nice) || 0)
      + (Number(times.sys) || 0)
      + (Number(times.irq) || 0)
      + (Number(times.idle) || 0);
  }
  return { idle, total };
}

async function sampleCpuUsage(sampleMs = 150) {
  const first = os.cpus() || [];
  if (!first.length || sampleMs <= 0) return null;
  const t1 = cpuTotals(first);
  await new Promise((resolve) => setTimeout(resolve, sampleMs));
  const t2 = cpuTotals(os.cpus() || []);
  const deltaTotal = t2.total - t1.total;
  const deltaIdle = t2.idle - t1.idle;
  if (deltaTotal <= 0) return 0;
  const busy = Math.max(0, Math.min(1, (deltaTotal - deltaIdle) / deltaTotal));
  return Math.round(busy * 1000) / 10;
}

async function readDiskMetrics(targetDir) {
  let current = path.resolve(String(targetDir || os.homedir()));
  for (let i = 0; i < 6; i += 1) {
    try {
      const stat = await fs.promises.statfs(current);
      const bsize = Number(stat.bsize) || 0;
      const totalBytes = (Number(stat.blocks) || 0) * bsize;
      const freeBytes = (Number(stat.bfree) || 0) * bsize;
      const availableBytes = (Number(stat.bavail) || 0) * bsize;
      const usedPercent = totalBytes > 0
        ? Math.round(((totalBytes - availableBytes) / totalBytes) * 1000) / 10
        : null;
      return {
        path: current,
        totalBytes,
        freeBytes,
        availableBytes,
        usedPercent,
      };
    } catch {
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return null;
}

async function collectLocalMetrics({
  diskPath = os.homedir(),
  deviceId = '',
  deviceName = os.hostname(),
  sampleMs = 150,
} = {}) {
  const cpus = os.cpus() || [];
  const [usagePercent, disk] = await Promise.all([
    sampleCpuUsage(sampleMs),
    readDiskMetrics(diskPath),
  ]);
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const usedPercent = totalBytes > 0
    ? Math.round((usedBytes / totalBytes) * 1000) / 10
    : null;
  const loadAvg = os.loadavg().map((v) => Math.round(v * 100) / 100);

  return {
    deviceId: String(deviceId || ''),
    deviceName: String(deviceName || os.hostname()),
    hostname: os.hostname(),
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    uptimeSeconds: Math.round(os.uptime()),
    cpu: {
      cores: cpus.length,
      model: cpus[0]?.model || '',
      usagePercent,
      loadAvg,
    },
    memory: {
      totalBytes,
      freeBytes,
      usedBytes,
      usedPercent,
    },
    disk,
    collectedAt: new Date().toISOString(),
  };
}

function createDeviceMetricsService({
  deviceId,
  deviceName = os.hostname(),
  privateKeyPath = '',
  privateKey: injectedPrivateKey = null,
  lookupTrustedPublicKey = () => null,
  getPairingPort = () => 7891,
  getDiskPath = () => os.homedir(),
  sampleMs = 150,
  logEvent = () => {},
} = {}) {
  const ledger = createChallengeLedger();

  function loadPrivateKey() {
    if (injectedPrivateKey) return injectedPrivateKey;
    if (!privateKeyPath) throw new Error('未配置本机私钥路径');
    return crypto.createPrivateKey(fs.readFileSync(privateKeyPath, 'utf8'));
  }

  function resolvePublicKey(id) {
    const stored = typeof lookupTrustedPublicKey === 'function' ? lookupTrustedPublicKey(String(id || '')) : null;
    if (!stored) return null;
    try {
      return typeof stored === 'string' ? crypto.createPublicKey(stored) : stored;
    } catch {
      return null;
    }
  }

  function authorizePayload(body, route) {
    const { signed, ...payload } = body || {};
    const requesterId = String(payload.requesterId || '');
    const publicKey = resolvePublicKey(requesterId);
    if (!requesterId || !publicKey || !signed) return { ok: false, payload };
    try {
      const verified = verifyRequest(
        signed,
        publicKey,
        { deviceId, requesterId },
        'POST',
        route,
        payload
      ) && ledger.consume(signed.challenge);
      return { ok: verified, payload };
    } catch {
      return { ok: false, payload };
    }
  }

  async function getLocalMetrics() {
    return collectLocalMetrics({
      diskPath: getDiskPath(),
      deviceId,
      deviceName,
      sampleMs,
    });
  }

  async function handleRoute(req, res, url) {
    if (req.method !== 'POST') return false;
    if (url.pathname !== '/api/metrics/challenge' && url.pathname !== '/api/metrics/snapshot') {
      return false;
    }

    if (url.pathname === '/api/metrics/challenge') {
      try {
        const body = await readJson(req, 16 * 1024);
        const requesterId = String(body.requesterId || '');
        if (!requesterId || !resolvePublicKey(requesterId)) {
          sendJson(res, 403, { error: '设备未获信任' });
          return true;
        }
        const challenge = ledger.issue(createChallenge({ deviceId, requesterId }));
        sendJson(res, 200, { ok: true, challenge });
      } catch (error) {
        sendJson(res, 400, { error: String(error.message || error) });
      }
      return true;
    }

    try {
      const body = await readJson(req, 32 * 1024);
      const { ok } = authorizePayload(body, '/api/metrics/snapshot');
      if (!ok) {
        logEvent('warn', 'metrics', '拒绝未通过认证的设备运行态查询请求');
        sendJson(res, 403, { error: '设备运行态查询认证失败' });
        return true;
      }
      const metrics = await getLocalMetrics();
      sendJson(res, 200, { ok: true, metrics });
    } catch (error) {
      sendJson(res, 500, { error: String(error.message || error) });
    }
    return true;
  }

  async function getRemoteMetrics(device) {
    const { host, port } = endpointOf(device, 'pairing', getPairingPort?.() || 7891);
    const chRes = await peerFetch(`http://${host}:${port}/api/metrics/challenge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requesterId: deviceId }),
    });
    const chData = await chRes.json().catch(() => ({}));
    if (!chRes.ok || !chData?.challenge) {
      throw new Error(chData?.error || `获取认证挑战失败（HTTP ${chRes.status}）`);
    }
    const payload = { requesterId: deviceId };
    const signed = signRequest(chData.challenge, loadPrivateKey(), 'POST', '/api/metrics/snapshot', payload);
    const res = await peerFetch(`http://${host}:${port}/api/metrics/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, signed }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.metrics) {
      throw new Error(data?.error || `获取设备运行态失败（HTTP ${res.status}）`);
    }
    return data.metrics;
  }

  return {
    handleRoute,
    getLocalMetrics,
    getRemoteMetrics,
  };
}

module.exports = {
  collectLocalMetrics,
  createDeviceMetricsService,
};
