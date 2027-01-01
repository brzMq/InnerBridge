const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { macTunArgs } = require('./easytier-mac');
const JSZip = require('jszip');
const {
  EASYTIER_VERSION,
  getManifestMeta,
  selectEasyTierArtifact,
  resolveDownloadCandidates,
  isValidIpv4,
  sanitizePeerUri,
  buildEasyTierConfig,
  localEasyTierAddress,
  summarizeEasyTierPeers,
} = require('./easytier-manifest');

const runFile = promisify(execFile);
const MAX_PACKAGE_BYTES = 128 * 1024 * 1024;
const SECRET_KEY = 'easytier:networkSecret';

function cleanEnv(env = process.env) {
  const next = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('ET_')));
  next.NO_COLOR = '1';
  next.RUST_LOG = 'error';
  return next;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function subnetOf(ipv4) {
  const parts = String(ipv4 || '').trim().split('/')[0].split('.');
  return parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.0/24` : '';
}

function toNodeStream(body) {
  if (body && typeof body.pipe === 'function') return body;
  if (body && typeof body.getReader === 'function') return Readable.fromWeb(body);
  throw new Error('下载响应体不可读');
}

function formatDownloadError(err, aborted) {
  if (aborted) return '下载已取消';
  const causeCode = String(err?.cause?.code || err?.code || '');
  const causeMsg = String(err?.cause?.message || '');
  const msg = String(err?.message || err);
  const detail = causeCode || causeMsg || msg;
  const fallbackHint = '，请检查系统代理/网络，或在下方配置 HTTPS 加速镜像，或点「官方 Release 与源码」下载后导入本地 ZIP';
  if (err?.name === 'TimeoutError' || /timeout|timed_out/i.test(`${causeCode} ${msg}`)) {
    return `连接 GitHub 下载源超时${fallbackHint}`;
  }
  if (/fetch failed|ERR_CONNECTION|ERR_PROXY|ERR_TIMED_OUT|ECONN|ENOTFOUND|EAI_AGAIN|TLS|CERT|socket/i.test(`${causeCode} ${causeMsg} ${msg}`)) {
    return `下载连接失败（${detail}）${fallbackHint}`;
  }
  return msg;
}

function parseRelayEndpoint(uri) {
  try {
    const parsed = new URL(String(uri || '').trim());
    const proto = parsed.protocol.replace(':', '').toLowerCase();
    const port = Number(parsed.port) || (proto === 'wss' ? 443 : proto === 'ws' ? 80 : 11010);
    if (!parsed.hostname || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { uri: String(uri).trim(), proto, host: parsed.hostname.replace(/^\[|\]$/g, ''), port };
  } catch {
    return null;
  }
}

function probeTcp(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(result);
    };
    socket.once('connect', () => finish({ ok: true, rttMs: Date.now() - startedAt, error: '' }));
    socket.once('error', (err) => finish({ ok: false, rttMs: null, error: err.code || err.message || '连接失败' }));
    socket.setTimeout(timeoutMs, () => finish({ ok: false, rttMs: null, error: '连接超时' }));
  });
}

function createEasyTierService({
  platform = process.platform,
  arch = process.arch,
  dataDir,
  isAdmin = () => null,
  execute = runFile,
  spawnProc = spawn,
  fetcher = globalThis.fetch,
  peerFetcher = null,
  getPairingPort = () => 7891,
  loadConfig = () => ({}),
  saveConfig = () => {},
  secretStore = null,
  onPeers = () => {},
  onProxyChange = () => {},
  onChange = () => {},
  logEvent = () => {},
} = {}) {
  const baseDir = path.join(dataDir, 'easytier');
  const binDir = path.join(baseDir, 'bin', EASYTIER_VERSION);
  const configPath = path.join(baseDir, 'config.toml');
  let memorySecret = '';
  let closed = false;
  let lifecycle = Promise.resolve();
  const serialize = operation => (...args) => {
    const result = lifecycle.then(() => {
      if (closed) throw new Error('EasyTier 已关闭');
      return operation(...args);
    });
    lifecycle = result.catch(() => {});
    return result;
  };

  function cleanupConfig() {
    try { fs.unlinkSync(configPath); }
    catch (err) {
      if (err.code !== 'ENOENT') logEvent('warn', 'easytier', '临时配置清理失败，请检查目录权限');
    }
  }
  cleanupConfig();

  async function writeRuntimeConfig(toml) {
    await fs.promises.mkdir(baseDir, { recursive: true, mode: 0o700 });
    // Create and close the empty file before invoking icacls on Windows so no open handle blocks ACL changes.
    const file = await fs.promises.open(configPath, 'wx', 0o600);
    await file.close();
    if (process.platform === 'win32') {
      const { stdout } = await execute('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true, timeout: 5000 });
      const sid = stdout.match(/S-1-[0-9-]+/)?.[0];
      if (!sid) throw new Error('无法确定当前用户的 Windows SID');
      await execute('icacls.exe', [configPath, '/inheritance:r', '/grant:r', '*' + sid + ':F'], { windowsHide: true, timeout: 5000 });
    }
    if (closed) throw new Error('EasyTier 已关闭');
    await fs.promises.writeFile(configPath, toml, 'utf8');
  }
  const suffix = platform === 'win32' ? '.exe' : '';
  const coreBin = path.join(binDir, `easytier-core${suffix}`);
  const cliBin = path.join(binDir, `easytier-cli${suffix}`);
  const manifest = getManifestMeta(platform, arch);

  const normalizeConfig = (raw = {}) => ({
    enabled: raw.enabled === true,
    instanceId: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(raw.instanceId) ? raw.instanceId : crypto.randomUUID(),
    mode: raw.mode === 'tun' ? 'tun' : 'no-tun',
    networkName: String(raw.networkName || '').trim().slice(0, 80),
    virtualIp: String(raw.virtualIp || '').trim().split('/')[0],
    relayPeers: [...new Set((Array.isArray(raw.relayPeers) ? raw.relayPeers : []).map(sanitizePeerUri).filter(Boolean))].slice(0, 16),
    downloadMirror: String(raw.downloadMirror || '').trim(),
  });

  let config = normalizeConfig(loadConfig());
  let child = null;
  let lease = '';
  const releaseTun = () => {
    if (!lease) return;
    try { fs.rmdirSync(lease); } catch (err) {
      if (err.code !== 'ENOENT') logEvent('warn', 'easytier', '无法清理 TUN 运行标记：' + err.code);
    }
    lease = '';
  };
  let rpcPort = 0;
  let socksPort = 0;
  let pollTimer = null;
  let installController = null;
  let installJob = null;
  let refreshJob = null;
  let installedVersion = '';
  let state = 'Disabled'; // Disabled | Checking | NotInstalled | NeedsConfig | Starting | Running | Stopped | Unavailable
  let address = '';
  let peers = [];
  let recoveryTimer;
  let nextRelayCheck = 0;
  let retries = 0;
  let rpcFailures = 0;
  let lastProxy = '';
  let prevRunningAddr = '';
  let prevPeerMap = new Map();
  let lastRefreshErr = '';
  let error = '';
  let installState = '';
  let downloaded = 0;
  let total = 0;
  let installError = '';

  const readSecret = () => {
    try { return secretStore ? secretStore.get(SECRET_KEY) || '' : memorySecret; }
    catch { return ''; }
  };

  const writeSecret = value => {
    if (secretStore) secretStore.set(SECRET_KEY, value);
    else memorySecret = value;
  };

  const isInstalled = () => {
    try {
      return fs.statSync(coreBin).isFile() && fs.statSync(cliBin).isFile();
    } catch {
      return false;
    }
  };

  const snapshot = () => ({
    enabled: config.enabled,
    macTun: platform === 'darwin',
    installed: isInstalled(),
    mode: config.mode,
    state,
    version: EASYTIER_VERSION,
    installedVersion,
    manifest,
    address,
    networkName: config.networkName,
    hasSecret: Boolean(readSecret()),
    virtualIp: config.virtualIp,
    relayPeers: config.relayPeers,
    downloadMirror: config.downloadMirror,
    socksPort: config.mode === 'no-tun' && state === 'Running' ? socksPort : 0,
    peers,
    error,
    installState,
    downloaded,
    total,
    installError,
  });

  const emit = (patch = {}) => {
    if ('state' in patch) state = patch.state;
    if ('address' in patch) address = patch.address;
    if ('peers' in patch) peers = patch.peers;
    if ('error' in patch) error = patch.error;
    if ('installedVersion' in patch) installedVersion = patch.installedVersion;
    if ('installState' in patch) installState = patch.installState;
    if ('downloaded' in patch) downloaded = patch.downloaded;
    if ('total' in patch) total = patch.total;
    if ('installError' in patch) installError = patch.installError;
    const current = snapshot();
    try { onChange(current); } catch { /* UI events do not interrupt operations */ }
    return current;
  };

  const clearOverlay = () => {
    lastProxy = '';
    peers = [];
    address = '';
    prevRunningAddr = '';
    prevPeerMap.clear();
    try { onProxyChange({ enabled: false, socksPort: 0, overlayAddresses: [], overlaySubnet: '' }); } catch { /* ignore */ }
    try { onPeers({ addresses: [], mode: config.mode, socksPort: 0, selfAddress: '' }); } catch { /* ignore */ }
  };

  async function detectInstalledVersion() {
    if (!isInstalled()) {
      installedVersion = '';
      return '';
    }
    try {
      const { stdout } = await execute(coreBin, ['--version'], {
        env: cleanEnv(),
        timeout: 5000,
        windowsHide: true,
      });
      installedVersion = String(stdout || '').trim();
    } catch {
      installedVersion = '';
    }
    return installedVersion;
  }

  async function extractVerifiedZip(zipPath, artifact) {
    const data = await fs.promises.readFile(zipPath);
    const actualHash = crypto.createHash('sha256').update(data).digest('hex');
    if (actualHash !== artifact.sha256.toLowerCase()) {
      throw new Error(`安装包 SHA-256 校验失败（期望 ${artifact.sha256.slice(0, 12)}…，实际 ${actualHash.slice(0, 12)}…）`);
    }
    const zip = await JSZip.loadAsync(data);
    const wanted = new Set([`easytier-core${suffix}`, `easytier-cli${suffix}`]);
    const found = new Map();
    const companions = new Map();
    for (const [entryName, entry] of Object.entries(zip.files)) {
      if (entry.dir) continue;
      const base = path.posix.basename(entryName.replace(/\\/g, '/'));
      if (wanted.has(base)) found.set(base, entry);
      else if (platform === 'win32' && /\.dll$/i.test(base)) companions.set(base, entry);
    }
    if (found.size !== wanted.size) {
      throw new Error('压缩包内缺少 easytier-core 或 easytier-cli 可执行文件');
    }
    await fs.promises.mkdir(binDir, { recursive: true, mode: 0o700 });
    for (const [filename, entry] of [...found.entries(), ...companions.entries()]) {
      const target = path.join(binDir, filename);
      const content = await entry.async('nodebuffer');
      await fs.promises.writeFile(target, content, { mode: platform === 'win32' ? 0o600 : 0o755 });
      if (platform !== 'win32') await fs.promises.chmod(target, 0o755);
    }
    const ver = await detectInstalledVersion();
    if (!ver) throw new Error('EasyTier 二进制校验通过但无法执行 --version');
    return ver;
  }

  async function install() {
    if (installJob) return installJob;
    let artifact;
    try {
      artifact = selectEasyTierArtifact(platform, arch);
    } catch (err) {
      emit({ installState: 'error', installError: err.message });
      return { ok: false, error: err.message };
    }
    installController = new globalThis.AbortController();
    installJob = (async () => {
      let staging;
      let candidates;
      try {
        candidates = resolveDownloadCandidates(artifact, config.downloadMirror);
      } catch (err) {
        const message = String(err?.message || err);
        logEvent('error', 'easytier', `下载 EasyTier 参数无效：${message}`);
        emit({ installState: 'error', installError: message });
        return { ok: false, error: message };
      }
      try {
        await fs.promises.mkdir(baseDir, { recursive: true, mode: 0o700 });
        staging = await fs.promises.mkdtemp(path.join(baseDir, 'dl-'));
        let lastError = null;
        for (let idx = 0; idx < candidates.length; idx += 1) {
          if (installController?.signal?.aborted) {
            throw Object.assign(new Error('下载已取消'), { name: 'AbortError' });
          }
          const url = candidates[idx];
          const sourceLabel = (() => { try { return new URL(url).host; } catch { return url; } })();
          const zipPath = path.join(staging, `attempt-${idx}-${artifact.filename}`);
          const attemptController = new globalThis.AbortController();
          const onCancel = () => attemptController.abort(installController.signal.reason);
          installController.signal.addEventListener('abort', onCancel, { once: true });
          const headerTimer = setTimeout(() => {
            attemptController.abort(Object.assign(new Error('连接下载源超时'), { name: 'TimeoutError' }));
          }, 15000);
          headerTimer.unref?.();
          let bodyTimer = null;
          try {
            logEvent('info', 'easytier', `开始下载 EasyTier ${EASYTIER_VERSION}（${idx + 1}/${candidates.length}，${sourceLabel}）：${url}`);
            emit({ installState: 'downloading', downloaded: 0, total: 0, installError: '' });
            const response = await fetcher(url, {
              signal: attemptController.signal,
              redirect: 'follow',
              headers: { 'User-Agent': 'InnerBridge' },
            });
            clearTimeout(headerTimer);
            if (!response.ok || !response.body) {
              throw new Error(`HTTP ${response.status}`);
            }
            const totalBytes = Number(response.headers?.get?.('content-length')) || 0;
            if (totalBytes > MAX_PACKAGE_BYTES) throw new Error('安装包超过大小限制（128 MB）');
            emit({ downloaded: 0, total: totalBytes });
            bodyTimer = setTimeout(() => {
              attemptController.abort(Object.assign(new Error('下载安装包超时'), { name: 'TimeoutError' }));
            }, 600000);
            bodyTimer.unref?.();
            const hash = crypto.createHash('sha256');
            let bytes = 0;
            let reported = 0;
            const measure = new Transform({
              transform(chunk, _encoding, done) {
                bytes += chunk.length;
                if (bytes > MAX_PACKAGE_BYTES) return done(new Error('安装包超过大小限制（128 MB）'));
                hash.update(chunk);
                if (bytes - reported >= 128 * 1024) {
                  reported = bytes;
                  emit({ downloaded: bytes, total: totalBytes });
                }
                done(null, chunk);
              },
            });
            await pipeline(toNodeStream(response.body), measure, fs.createWriteStream(zipPath, { flags: 'wx', mode: 0o600 }), { signal: attemptController.signal });
            const digest = hash.digest('hex');
            if (digest !== artifact.sha256.toLowerCase()) {
              throw new Error('下载包 SHA-256 与官方锁定清单不一致，已丢弃文件');
            }
            emit({ installState: 'extracting', downloaded: bytes, total: bytes });
            const ver = await extractVerifiedZip(zipPath, artifact);
            logEvent('info', 'easytier', `已安装并校验 EasyTier ${EASYTIER_VERSION}（来源 ${sourceLabel}，${ver}）`);
            emit({ installState: 'installed', installedVersion: ver, installError: '' });
            if (config.enabled) await serialize(start)();
            return { ok: true, version: ver };
          } catch (err) {
            await fs.promises.unlink(zipPath).catch(() => {});
            if (installController?.signal?.aborted) {
              throw Object.assign(new Error('下载已取消'), { name: 'AbortError' });
            }
            lastError = err;
            const reason = formatDownloadError(err, false);
            logEvent('warn', 'easytier', `下载源 ${sourceLabel} 失败：${reason}`);
          } finally {
            clearTimeout(headerTimer);
            if (bodyTimer) clearTimeout(bodyTimer);
            installController?.signal?.removeEventListener('abort', onCancel);
          }
        }
        throw lastError || new Error('所有下载源均失败');
      } catch (err) {
        const message = formatDownloadError(err, installController?.signal?.aborted);
        logEvent('error', 'easytier', `下载 EasyTier 失败：${message}`);
        emit({ installState: 'error', installError: message });
        return { ok: false, error: message };
      } finally {
        if (staging) await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
      }
    })().finally(() => { installJob = null; installController = null; });
    return installJob;
  }

  async function importPackage(zipPath) {
    let artifact;
    try {
      artifact = selectEasyTierArtifact(platform, arch);
      emit({ installState: 'extracting', installError: '' });
      const ver = await extractVerifiedZip(zipPath, artifact);
      logEvent('info', 'easytier', `已从本地包校验并安装 EasyTier ${EASYTIER_VERSION}（${ver}）`);
      emit({ installState: 'installed', installedVersion: ver, installError: '' });
      if (config.enabled) await serialize(start)();
      return { ok: true, version: ver };
    } catch (err) {
      const message = String(err?.message || err);
      emit({ installState: 'error', installError: message });
      return { ok: false, error: message };
    }
  }

  async function queryPeers() {
    if (!child || !rpcPort || !isInstalled()) return null;
    const { stdout } = await execute(cliBin, [
      '--rpc-portal', `127.0.0.1:${rpcPort}`, '--output', 'json', 'peer',
    ], { env: cleanEnv(), timeout: 3000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    return JSON.parse(stdout);
  }

  // The core reconnects existing connectors. Only restore missing registrations,
  // without disturbing DHCP, healthy links or the local SOCKS listener.
  async function restoreRelays(instance) {
    if (config.mode !== 'no-tun' || !config.relayPeers.length || Date.now() < nextRelayCheck) return;
    nextRelayCheck = Date.now() + 60000;
    const base = ['--rpc-portal', '127.0.0.1:' + rpcPort, '--output', 'json', 'connector'];
    const options = { env: cleanEnv(), timeout: 3000, windowsHide: true };
    const { stdout } = await execute(cliBin, [...base, 'list'], options);
    const rows = JSON.parse(stdout);
    if (!Array.isArray(rows)) return;
    const normalize = uri => new URL(uri).href.replace(/\/$/, '');
    const present = new Set(rows.map(row => normalize(row.url?.url || row.url)));
    for (const uri of config.relayPeers) {
      if (closed || child !== instance || peers.length) return;
      if (present.has(normalize(uri))) continue;
      await execute(cliBin, [...base, 'add', uri], options);
      if (child === instance) logEvent('info', 'easytier', '已恢复缺失的中继连接配置');
    }
  }

  async function refresh() {
    if (refreshJob) return refreshJob;
    const instance = child;
    if (!config.enabled || !child) return snapshot();
    refreshJob = (async () => {
      if (!isInstalled()) {
        clearOverlay();
        return emit({ state: 'NotInstalled', peers: [], address: '', error: '' });
      }
      if (!config.networkName || !readSecret()) {
        clearOverlay();
        return emit({ state: 'NeedsConfig', peers: [], address: '', error: '' });
      }
      if (!child) return snapshot();
      try {
        const raw = await queryPeers();
        if (!instance || child !== instance || closed) return snapshot();
        const currentAddr = localEasyTierAddress(raw);
        if (lease && (!currentAddr || !Object.entries(os.networkInterfaces()).some(([name, entries]) =>
          /^utun[0-9]+$/.test(name) && entries.some(entry => entry.address === currentAddr)))) {
          if (address || peers.length) clearOverlay();
          return emit({ state: 'Starting', address: '', peers: [], error: '等待 macOS 虚拟网卡就绪' });
        }
        cleanupConfig();
        rpcFailures = 0;
        if (currentAddr && peers.length) retries = 0;
        const peerList = currentAddr ? summarizeEasyTierPeers(raw, currentAddr) : [];
        const onlineAddresses = peerList.filter((item) => item.online).map((item) => item.address);
        const subnet = subnetOf(currentAddr);
        if (currentAddr && currentAddr !== prevRunningAddr) {
          logEvent('info', 'easytier', `已获取虚拟 IP：${currentAddr}（${config.mode} 模式）`);
          prevRunningAddr = currentAddr;
        }
        const nextPeerMap = new Map();
        for (const item of peerList) {
          nextPeerMap.set(item.address, item);
          const prev = prevPeerMap.get(item.address);
          if (!prev) {
            logEvent('info', 'easytier', `节点上线：${item.name}（${item.address} · ${item.connection === 'direct' ? '直连 P2P' : '中继'}${item.latencyMs !== null ? ` · ${item.latencyMs} ms` : ''}）`);
          } else if (prev.connection !== item.connection) {
            logEvent('info', 'easytier', `节点链路切换：${item.name}（${item.address}）${prev.connection === 'direct' ? '直连' : '中继'} → ${item.connection === 'direct' ? '直连 P2P' : '中继'}`);
          }
        }
        for (const [addr, prev] of prevPeerMap) {
          if (!nextPeerMap.has(addr)) {
            logEvent('warn', 'easytier', `节点离线：${prev.name}（${addr}）`);
          }
        }
        prevPeerMap = nextPeerMap;
        if (lastRefreshErr) {
          logEvent('info', 'easytier', 'EasyTier RPC 查询已恢复');
          lastRefreshErr = '';
        }
        const proxyKey = JSON.stringify([config.mode, socksPort, subnet, [...onlineAddresses].sort()]);
        if (lastProxy !== proxyKey) {
          lastProxy = proxyKey;
          if (config.mode === 'no-tun' && socksPort) {
            onProxyChange({ enabled: true, socksPort, overlayAddresses: onlineAddresses, overlaySubnet: subnet });
          } else {
            onProxyChange({ enabled: false, socksPort: 0, overlayAddresses: [], overlaySubnet: '' });
          }
        }
        onPeers({ addresses: onlineAddresses, mode: config.mode, socksPort: config.mode === 'no-tun' ? socksPort : 0, selfAddress: currentAddr });
        const result = emit({ state: 'Running', address: currentAddr, peers: peerList, error: '' });
        if (!peerList.length) restoreRelays(instance).catch(() => {
          if (child === instance) logEvent('warn', 'easytier', '无法检查中继连接配置，保留核心自身重连机制');
        });
        return result;
      } catch (err) {
        if (child !== instance || closed) return snapshot();
        if (++rpcFailures >= 3 && !fs.existsSync(configPath) && config.mode === 'no-tun') {
          scheduleRecovery('连续三次无法读取核心状态');
        }
        const msg = String(err?.message || err);
        if (msg !== lastRefreshErr) {
          logEvent('warn', 'easytier', `等待 EasyTier 核心响应：${msg}`);
          lastRefreshErr = msg;
        }
        return emit({ state: 'Starting', error: '正在等待 EasyTier 核心响应' });
      }
    })().finally(() => { if (child === instance) refreshJob = null; });
    return refreshJob;
  }

  function scheduleRecovery(reason) {
    if (closed || !config.enabled || recoveryTimer || config.mode !== 'no-tun' || retries >= 4) return;
    const delay = 5000 * 2 ** retries++;
    const instance = child;
    logEvent('warn', 'easytier', reason + '，' + delay / 1000 + ' 秒后重试');
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null;
      serialize(async () => {
        if (config.enabled && child === instance && (!instance || rpcFailures >= 3)) await start();
      })().catch(() => {});
    }, delay);
    recoveryTimer.unref?.();
  }

  async function stopProcess() {
    releaseTun();
    clearTimeout(recoveryTimer);
    recoveryTimer = null;
    refreshJob = null;
    rpcFailures = 0;
    lastRefreshErr = '';
    clearInterval(pollTimer);
    pollTimer = null;
    const proc = child;
    child = null;
    rpcPort = 0;
    socksPort = 0;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      const exited = new Promise((resolve) => proc.once('exit', resolve));
      try { proc.kill('SIGTERM'); } catch { /* already exited */ }
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2000).unref())]);
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGKILL'); } catch { /* already exited */ }
      }
    }
    cleanupConfig();
    clearOverlay();
  }

  async function start() {
    if (closed) return snapshot();
    try { return await launch(); }
    catch (err) {
      releaseTun();
      cleanupConfig();
      const reason = String(err?.message || err);
      logEvent('error', 'easytier', `启动 EasyTier 失败：${reason}`);
      emit({ state: 'Unavailable', error: `无法启动 EasyTier：${reason}` });
      throw err;
    }
  }

  async function launch() {
    await stopProcess();
    if (!config.enabled) return emit({ state: 'Disabled', address: '', peers: [], error: '' });
    if (!isInstalled()) return emit({ state: 'NotInstalled', address: '', peers: [], error: '' });
    const secret = readSecret();
    if (!config.networkName || !secret) {
      return emit({ state: 'NeedsConfig', address: '', peers: [], error: '请先填写或生成网络名称和密钥' });
    }
    if (config.mode === 'tun' && platform === 'win32' && isAdmin() === false) {
      return emit({
        state: 'Unavailable',
        error: 'TUN 模式需要管理员权限以创建虚拟网卡。请以管理员身份运行 InnerBridge，或切换到免管理员的 no-tun 模式。',
      });
    }
    const authorizeTun = config.mode === 'tun' && platform === 'darwin';
    if (!authorizeTun) await detectInstalledVersion();
    rpcPort = await getFreePort();
    const listenPort = await getFreePort();
    socksPort = config.mode === 'no-tun' ? await getFreePort() : 0;
    const toml = buildEasyTierConfig({
      instanceName: 'innerbridge',
      instanceId: config.instanceId,
      hostname: os.hostname().slice(0, 64),
      virtualIp: config.virtualIp,
      mode: config.mode,
      networkName: config.networkName,
      networkSecret: secret,
      relayPeers: config.relayPeers,
      listenPort,
      socksPort,
    });
    if (closed) return snapshot();
    await writeRuntimeConfig(toml);
    if (closed) { cleanupConfig(); return snapshot(); }

    let args;
    if (authorizeTun) {
      lease = fs.mkdtempSync(path.join(baseDir, 'tun-'));
      args = await macTunArgs({ coreBin, configPath, arch, toml, lease, rpcPort });
      if (closed) { releaseTun(); cleanupConfig(); return snapshot(); }
    }
    emit({ state: 'Starting', error: authorizeTun ? '请在 macOS 授权窗口中确认启动 EasyTier' : '', peers: [], address: '' });
    const proc = spawnProc(authorizeTun ? '/usr/bin/osascript' : coreBin, args || [
      '--config-file', configPath,
      '--rpc-portal', `127.0.0.1:${rpcPort}`,
      '--disable-env-parsing',
    ], {
      cwd: baseDir,
      env: cleanEnv(),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderrTail = '';
    const appendStderr = (chunk) => {
      const text = String(chunk || '').replaceAll(secret, '***');
      stderrTail = (stderrTail + text).slice(-600);
    };
    proc.stderr?.on?.('data', appendStderr);
    child = proc;
    nextRelayCheck = Date.now() + 30000;
    proc.once('error', (err) => {
      if (child !== proc) return;
      child = null;
      releaseTun();
      clearInterval(pollTimer);
      cleanupConfig();
      clearOverlay();
      const detail = String(err?.message || err);
      logEvent('error', 'easytier', `EasyTier 核心启动失败：${detail}`);
      emit({ state: 'Unavailable', error: `EasyTier 核心启动失败：${detail}` });
    });
    proc.once('exit', (code) => {
      if (child !== proc) return;
      child = null;
      releaseTun();
      cleanupConfig();
      clearInterval(pollTimer);
      pollTimer = null;
      clearOverlay();
      scheduleRecovery('EasyTier 核心意外退出');
      const tunHint = config.mode === 'tun'
        ? '（TUN 模式需要管理员/root 权限以创建虚拟网卡，可尝试切换到 no-tun 模式）'
        : '';
      const detail = authorizeTun && /-128|cancel/i.test(stderrTail) ? '已取消系统授权' : stderrTail.trim().replace(/\s+/g, ' ').slice(-200);
      if (code !== 0) {
        logEvent('error', 'easytier', `EasyTier 进程退出（${code}）${detail ? `：${detail}` : ''}`);
      }
      emit({
        state: code === 0 ? 'Stopped' : 'Unavailable',
        error: code === 0 ? '' : `EasyTier 进程已退出（${code}）${detail ? `：${detail}` : ''}${tunHint}`,
      });
    });

    logEvent('info', 'easytier', authorizeTun ? '正在请求 macOS 授权启动 TUN' : `已启动 EasyTier（${config.mode} 模式${socksPort ? `，SOCKS5 127.0.0.1:${socksPort}` : ''}）`);
    pollTimer = setInterval(() => refresh(true).catch(() => {}), 8000);
    pollTimer.unref?.();
    for (const delay of [1200, 3000, 5500]) {
      setTimeout(() => { if (child === proc && !peers.length) refresh(true).catch(() => {}); }, delay).unref?.();
    }
    setTimeout(() => {
      if (child !== proc || !fs.existsSync(configPath)) return;
      serialize(async () => {
        if (child !== proc || !fs.existsSync(configPath)) return;
        await stopProcess();
        emit({ state: 'Unavailable', error: '核心启动超时，请检查配置后重新启动' });
        scheduleRecovery('EasyTier 核心启动超时');
      })().catch(() => {});
    }, authorizeTun ? 120000 : 30000).unref?.();
    return snapshot();
  }

  async function setEnabled(value, { startup = false } = {}) {
    if (startup && value && config.mode === 'tun' && platform === 'darwin') {
      config.enabled = true;
      return emit({ state: 'Stopped', error: '请点击「授权启动 TUN」以创建 macOS 虚拟网卡。' });
    }
    if (child && config.enabled && value === true) return refresh();
    retries = 0;
    config.enabled = value === true;
    saveConfig(config);
    logEvent('info', 'easytier', config.enabled ? '用户已启用 EasyTier 异地连接' : '用户已关闭 EasyTier 异地连接');
    if (!config.enabled) {
      await stopProcess();
      prevRunningAddr = '';
      prevPeerMap = new Map();
      lastRefreshErr = '';
      return emit({ state: 'Disabled', address: '', peers: [], error: '' });
    }
    return start();
  }

  async function configure(patch = {}) {
    const nextMode = patch.mode === undefined ? config.mode : (patch.mode === 'tun' ? 'tun' : 'no-tun');
    const nextIp = patch.virtualIp === undefined ? config.virtualIp : String(patch.virtualIp || '').trim().split('/')[0];
    if (nextIp && !isValidIpv4(nextIp)) throw new Error(`虚拟 IP 格式无效：${nextIp}`);
    const nextRelays = patch.relayPeers === undefined
      ? config.relayPeers
      : (Array.isArray(patch.relayPeers) ? patch.relayPeers : String(patch.relayPeers || '').split(/\r?\n/))
        .map(sanitizePeerUri)
        .filter(Boolean)
        .slice(0, 16);
    if (patch.relayPeers !== undefined) {
      const supplied = Array.isArray(patch.relayPeers) ? patch.relayPeers : String(patch.relayPeers || '').split(/\r?\n/);
      if (supplied.filter(item => String(item).trim()).length !== nextRelays.length ||
          nextRelays.some(uri => !parseRelayEndpoint(uri))) throw new Error('中继地址无效或超过 16 个，请检查每行的协议、主机和端口');
    }
    const next = normalizeConfig({
      ...config,
      mode: nextMode,
      networkName: patch.networkName === undefined ? config.networkName : patch.networkName,
      virtualIp: nextIp,
      relayPeers: nextRelays,
      downloadMirror: patch.downloadMirror === undefined ? config.downloadMirror : patch.downloadMirror,
    });
    const secret = typeof patch.networkSecret === 'string' ? patch.networkSecret.trim() : '';
    const secretChanged = Boolean(secret && secret !== readSecret());
    const unchanged = !secretChanged && JSON.stringify(next) === JSON.stringify({ ...config, downloadMirror: next.downloadMirror });
    if (secretChanged) writeSecret(secret);
    retries = 0;
    config = next;
    saveConfig(config);
    logEvent('info', 'easytier', `已保存 EasyTier 配置：mode=${config.mode}，network=${config.networkName || '未填'}，ip=${config.virtualIp || 'dhcp'}，relays=${config.relayPeers.length}`);
    if (config.enabled && child && unchanged) return { ...emit(), reused: true };
    if (config.enabled) return start();
    return emit({});
  }

  async function generateNetwork() {
    const networkName = `innerbridge-${crypto.randomBytes(4).toString('hex')}`;
    const networkSecret = crypto.randomBytes(32).toString('hex');
    writeSecret(networkSecret);
    config = { ...config, networkName };
    saveConfig(config);
    logEvent('info', 'easytier', `已生成新私网：${networkName}`);
    if (config.enabled) await start();
    else emit({});
    return { ok: true, networkName, networkSecret };
  }

  async function testConnectivity() {
    const checks = [];
    const hasSecret = Boolean(readSecret());
    const installed = isInstalled();
    const winNonAdminTun = config.mode === 'tun' && platform === 'win32' && isAdmin() === false;


    // 1. Core & config check
    if (!installed) {
      checks.push({ id: 'core', label: '核心与配置', status: 'error', value: '核心未安装', detail: '请先下载官方校验包或导入本地 ZIP。' });
    } else if (!config.networkName || !hasSecret) {
      checks.push({ id: 'core', label: '核心与配置', status: 'warn', value: '待配置网络', detail: '请填写相同的网络名称和网络密钥。' });
    } else if (winNonAdminTun) {
      checks.push({ id: 'core', label: '核心与配置', status: 'error', value: '缺少管理员权限', detail: 'Windows TUN 模式需要管理员权限，或改用 no-tun 模式。' });
    } else {
      checks.push({ id: 'core', label: '核心与配置', status: 'ok', value: `已就绪（${config.mode} · ${EASYTIER_VERSION}）`, detail: `网络名：${config.networkName}` });
    }

    // 2. Relay nodes TCP reachability
    if (!config.relayPeers.length) {
      checks.push({ id: 'relays', label: '中继节点连通性', status: 'warn', value: '未配置中继', detail: '跨公网无直连地址时双方无法发现，请添加社区公共节点或自建中继后保存配置。' });
    } else {
      const relayResults = await Promise.all(config.relayPeers.map(async (uri) => {
        const ep = parseRelayEndpoint(uri);
        if (!ep) return { uri, ok: false, error: '地址格式无效' };
        if (ep.proto === 'udp' || ep.proto === 'wg') {
          return { uri, ok: null, error: 'UDP 协议无法通过 TCP 探测' };
        }
        const first = await probeTcp(ep.host, ep.port, 4500);
        if (first.ok) return { uri, ...first };
        const retry = await probeTcp(ep.host, ep.port, 6000);
        return { uri, ...retry, retried: true };
      }));
      const okCount = relayResults.filter((r) => r.ok === true).length;
      const failItems = relayResults.filter((r) => r.ok === false);
      const summaryText = relayResults
        .map((r) => `${r.uri} → ${r.ok === true ? `${r.rttMs} ms` : (r.error || '不可达')}`)
        .join('；');
      if (okCount > 0) {
        checks.push({
          id: 'relays',
          label: '中继节点连通性',
          status: failItems.length ? 'warn' : 'ok',
          value: `${okCount}/${relayResults.length} 可达`,
          detail: summaryText,
        });
      } else {
        checks.push({
          id: 'relays',
          label: '中继节点连通性',
          status: relayResults.some((r) => r.ok === null) ? 'warn' : 'error',
          value: relayResults.some(r => r.ok === null) ? '部分协议无法探测' : '两次 TCP 探测均失败',
          detail: summaryText,
        });
      }
    }

    // 3. Runtime & virtual IP / SOCKS5 proxy
    let livePeers = [];
    if (!child) {
      checks.push({ id: 'runtime', label: '运行态与代理', status: 'error', value: '进程未运行', detail: error || '请确认已勾选「启用 EasyTier 异地连接」并点击保存配置。' });
    } else {
      try {
        const current = await refresh(true);
        if (current.state !== 'Running') throw new Error(current.error || '正在等待核心就绪');
        const currentAddr = current.address;
        livePeers = current.peers;
        let socksNote = '';
        let socksOk = true;
        if (config.mode === 'no-tun') {
          if (!socksPort) {
            socksOk = false;
            socksNote = ' · SOCKS5 未分配端口';
          } else {
            const sp = await probeTcp('127.0.0.1', socksPort, 1500);
            socksOk = sp.ok;
            socksNote = sp.ok ? ` · SOCKS5 正常（:${socksPort}）` : ` · SOCKS5 不可达（${sp.error}）`;
          }
        }
        checks.push({
          id: 'runtime',
          label: '运行态与代理',
          status: currentAddr && socksOk ? 'ok' : 'warn',
          value: `${currentAddr || '未分配虚拟 IP'}${socksNote}`,
          detail: `当前发现 ${livePeers.length} 台对端节点`,
        });
      } catch (err) {
        checks.push({
          id: 'runtime',
          label: '运行态与代理',
          status: 'error',
          value: 'RPC 无响应',
          detail: String(err?.message || err),
        });
      }
    }

    // 4. End-to-end InnerBridge peer announcement probe
    if (!livePeers.length) {
      checks.push({
        id: 'peers',
        label: '对端 InnerBridge 探测',
        status: 'warn',
        value: !child ? '核心未启动，跳过探测' : !address ? '等待分配虚拟 IP' : '已获取地址，等待对端',
        detail: !child ? '请先处理核心启动问题。' : '请确认对端在线，两端使用同一网络名、密钥和至少一个共同可用的中继。无需重复保存。',
      });
    } else {
      const doPeerFetch = peerFetcher || require('./peer-transport').peerFetch;
      const pairingPort = Number(getPairingPort?.()) || 7891;
      const peerChecks = await Promise.all(livePeers.map(async (p) => {
        const startedAt = Date.now();
        try {
          const resp = await doPeerFetch(`http://${p.address}:${pairingPort}/api/pair/announcement`, {
            signal: globalThis.AbortSignal.timeout(10000),
          });
          if (!resp.ok) return { address: p.address, name: p.name, ok: false, error: `HTTP ${resp.status}` };
          const info = await resp.json();
          if (!info?.deviceId) throw new Error('未收到有效的 InnerBridge 公告');
          return { address: p.address, name: info?.deviceName || p.name, ok: true, rttMs: Date.now() - startedAt };
        } catch (err) {
          return { address: p.address, name: p.name, ok: false, error: String(err?.message || err) };
        }
      }));
      const okPeers = peerChecks.filter((r) => r.ok);
      const detail = peerChecks.map((r) => `${r.name}(${r.address}) → ${r.ok ? `正常 ${r.rttMs} ms` : r.error}`).join('；');
      checks.push({
        id: 'peers',
        label: '对端 InnerBridge 探测',
        status: okPeers.length === peerChecks.length ? 'ok' : (okPeers.length > 0 ? 'warn' : 'error'),
        value: `${okPeers.length}/${peerChecks.length} 可连通`,
        detail,
      });
    }

    const overall = checks.some((c) => c.status === 'error')
      ? 'error'
      : checks.some((c) => c.status === 'warn')
        ? 'warn'
        : 'ok';
    const logSummary = checks.map((c) => `${c.label}:${c.value}`).join(' | ');
    logEvent(overall === 'ok' ? 'info' : 'warn', 'easytier', `连通性测试（${overall}）：${logSummary}`);
    return { ok: true, overall, checkedAt: new Date().toISOString(), checks };
  }

  const stop = serialize(stopProcess);
  return {
    status: snapshot,
    refresh,
    setEnabled: serialize(setEnabled),
    start: serialize(start),
    stop,
    configure: serialize(configure),
    generateNetwork: serialize(generateNetwork),
    getSecret: () => readSecret(),
    install,
    importPackage,
    testConnectivity,
    cancelInstall: () => installController?.abort(),
    close() {
      closed = true;
      releaseTun();
      clearTimeout(recoveryTimer);
      cleanupConfig();
      installController?.abort();
      clearInterval(pollTimer);
      pollTimer = null;
      const proc = child;
      child = null;
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      }
      clearOverlay();
    },
  };
}

module.exports = { createEasyTierService, cleanEnv };
