const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { evaluateDiskSpace, summarizeDiagnostics } = require('../core/diagnostics');
const { verifyTlsBinding } = require('../core/tls-identity');
const { peerTransport, connectSocks5 } = require('./peer-transport');

function probeTcp({ host, port, timeoutMs = 2500 }) {
  const targetHost = String(host || '').trim();
  const targetPort = Number(port);
  if (!targetHost || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    return Promise.resolve({ ok: false, rttMs: null, error: '地址或端口无效' });
  }
  const startedAt = Date.now();
  if (peerTransport.shouldProxyHost(targetHost)) {
    return connectSocks5({
      proxyHost: '127.0.0.1',
      proxyPort: peerTransport.getProxyConfig().socksPort,
      targetHost,
      targetPort,
      timeoutMs,
    }).then((socket) => {
      const rttMs = Date.now() - startedAt;
      socket.destroy();
      return { ok: true, rttMs, error: '', viaProxy: true };
    }).catch((err) => ({ ok: false, rttMs: null, error: String(err?.message || err), viaProxy: true }));
  }
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: targetHost, port: targetPort });
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(result);
    };
    socket.once('connect', () => finish({ ok: true, rttMs: Date.now() - startedAt, error: '', viaProxy: false }));
    socket.once('error', (err) => finish({ ok: false, rttMs: null, error: err.code || err.message, viaProxy: false }));
    socket.setTimeout(timeoutMs, () => finish({ ok: false, rttMs: null, error: '连接超时', viaProxy: false }));
  });
}

async function readDiskFreeBytes(targetDir) {
  let current = path.resolve(String(targetDir || '.'));
  for (let i = 0; i < 6; i += 1) {
    try {
      const stat = await fs.promises.statfs(current);
      return stat.bavail * stat.bsize;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return null;
}

function createDiagnosticsService({
  isWin = false,
  isMac = false,
  isAdmin = () => null,
  getDiscovery = () => null,
  getEasyTier = () => null,
  getTransferServer = () => null,
  getSyncService = () => null,
  getTrustedStore = () => null,
  getHostCredentialStore = () => null,
  getShares = () => [],
  getTransferSettings = () => ({ cacheDir: '.' }),
  getPorts = () => ({ pairing: 7891, transfer: 49152, sync: 7892 }),
  logEvent = () => {},
} = {}) {
  async function diagnoseDevice(target = {}) {
    const deviceId = String(target.deviceId || '');
    const live = getDiscovery()?.list().find((item) => item.deviceId === deviceId) || target;
    const deviceName = live.deviceName || target.deviceName || deviceId || '未知设备';
    const address = String(live.network?.preferredAddress || target.network?.preferredAddress || '').trim();
    const source = live.presence?.source || target.presence?.source || 'lan';
    const online = Boolean(live.presence?.online);
    const ports = getPorts();
    const pairingPort = Number(live.services?.pairing?.port) || ports.pairing || 7891;
    const transferPort = Number(live.services?.transfer?.port) || ports.transfer || 49152;
    const syncPort = Number(live.services?.sync?.port) || ports.sync || 7892;
    const easyTierStatus = getEasyTier()?.status?.() || null;
    const easyTierPeer = easyTierStatus?.peers?.find((item) => item.address === address) || null;

    // 1. Online check
    let onlineCheck;
    if (online) {
      const via = source === 'easytier'
        ? (easyTierPeer?.connection === 'direct' ? 'EasyTier 直连' : 'EasyTier 中继')
        : '局域网在线';
      onlineCheck = { id: 'online', label: '设备在线状态', status: 'ok', value: via, advice: '' };
    } else {
      onlineCheck = {
        id: 'online',
        label: '设备在线状态',
        status: 'error',
        value: '离线',
        advice: source === 'easytier'
          ? '请确认对端 InnerBridge 与 EasyTier 已启动，并在「异地连接」检查中继与密钥。'
          : '请确认对端已开机、与本机在同一局域网且 InnerBridge 正在运行。',
        actionPage: source === 'easytier' ? 'easytier' : 'devices',
      };
    }

    // 2. Pairing check
    let savedTrust = null;
    try {
      const raw = deviceId ? getTrustedStore()?.get(deviceId) : null;
      if (raw) savedTrust = JSON.parse(raw);
    } catch { savedTrust = null; }
    let pairingCheck;
    if (!savedTrust?.fingerprint) {
      pairingCheck = {
        id: 'pairing',
        label: '设备配对状态',
        status: 'warn',
        value: '未配对',
        advice: '文件传输、同步和共享清单同步需先在「设备中心」完成配对。',
        actionPage: 'devices',
      };
    } else if (live.identity?.fingerprint && savedTrust.fingerprint !== live.identity.fingerprint) {
      pairingCheck = {
        id: 'pairing',
        label: '设备配对状态',
        status: 'error',
        value: '身份指纹已变化',
        advice: '对端设备身份可能已重置，请在「设备中心」解除旧配对并重新核对配对码。',
        actionPage: 'devices',
      };
    } else {
      pairingCheck = { id: 'pairing', label: '设备配对状态', status: 'ok', value: '已配对', advice: '' };
    }

    const cacheDir = getTransferSettings().cacheDir;
    const [netProbe, transferProbe, syncProbe, smbProbe, freeBytes] = await Promise.all([
      address ? probeTcp({ host: address, port: pairingPort }) : Promise.resolve({ ok: false, rttMs: null, error: '无有效地址' }),
      address ? probeTcp({ host: address, port: transferPort }) : Promise.resolve({ ok: false, rttMs: null, error: '无有效地址' }),
      address ? probeTcp({ host: address, port: syncPort }) : Promise.resolve({ ok: false, rttMs: null, error: '无有效地址' }),
      isMac && address && !(source === 'easytier' && easyTierStatus?.mode === 'no-tun')
        ? probeTcp({ host: address, port: 445 })
        : Promise.resolve(null),
      readDiskFreeBytes(cacheDir),
    ]);

    // 3. Network connectivity
    const networkCheck = netProbe.ok
      ? {
          id: 'network',
          label: '网络连通性',
          status: netProbe.rttMs !== null && netProbe.rttMs > 250 ? 'warn' : 'ok',
          value: `${netProbe.viaProxy ? '代理隧道 · ' : ''}${netProbe.rttMs ?? 0} ms`,
          advice: netProbe.rttMs !== null && netProbe.rttMs > 250 ? '当前延迟较高，可能正在经过异地中继转发。' : '',
        }
      : {
          id: 'network',
          label: '网络连通性',
          status: 'error',
          value: netProbe.error || '不可达',
          advice: `无法连通 ${address || '目标'}:${pairingPort}，请检查防火墙入站规则或 EasyTier 连接状态。`,
          actionPage: source === 'easytier' ? 'easytier' : 'settings:ports',
        };

    // 4. Transfer service
    const localTransferPort = getTransferServer()?.port || 0;
    const transferCheck = !localTransferPort
      ? {
          id: 'transfer',
          label: '文件传输服务',
          status: 'error',
          value: '本机未启动',
          advice: '本机 P2P 传输服务未启动，请在「服务设置」检查端口占用。',
          actionPage: 'settings:ports',
        }
      : transferProbe.ok
        ? { id: 'transfer', label: '文件传输服务', status: 'ok', value: `正常（${transferPort}）`, advice: '' }
        : {
            id: 'transfer',
            label: '文件传输服务',
            status: 'error',
            value: `对端端口 ${transferPort} 不可达`,
            advice: `请确认对端传输服务已启动且防火墙放行 TCP ${transferPort}。`,
            actionPage: 'transfer',
          };

    // 5. Sync service
    const localSyncPort = getSyncService()?.port?.() || 0;
    const syncCheck = !localSyncPort
      ? {
          id: 'sync',
          label: '同步服务',
          status: 'warn',
          value: '本机未监听',
          advice: '本机同步服务尚未启动，可在「文件同步」检查任务配置。',
          actionPage: 'sync',
        }
      : syncProbe.ok
        ? { id: 'sync', label: '同步服务', status: 'ok', value: `正常（${syncPort}）`, advice: '' }
        : {
            id: 'sync',
            label: '同步服务',
            status: 'error',
            value: `对端端口 ${syncPort} 不可达`,
            advice: `请确认对端同步服务已运行且防火墙放行 TCP ${syncPort}。`,
            actionPage: 'sync',
          };

    // 6. SMB check
    let smbCheck;
    if (isMac) {
      if (source === 'easytier' && easyTierStatus?.mode === 'no-tun') {
        smbCheck = {
          id: 'smb',
          label: 'SMB 共享',
          status: 'warn',
          value: '需切换 TUN 模式',
          advice: '当前 EasyTier 为 no-tun 应用内代理模式，不支持系统 SMB 挂载；如需挂载请在「异地连接」切换 TUN 模式。',
          actionPage: 'easytier',
        };
      } else {
        let hasCred = false;
        try { hasCred = Boolean(JSON.parse(getHostCredentialStore()?.get(address) || '{}').password); } catch { hasCred = false; }
        if (!smbProbe?.ok) {
          smbCheck = {
            id: 'smb',
            label: 'SMB 共享',
            status: 'error',
            value: '445 端口不可达',
            advice: '请确认 Windows 文件共享已开启，且防火墙允许 TCP 445 入站。',
            actionPage: 'main',
          };
        } else if (!hasCred) {
          smbCheck = {
            id: 'smb',
            label: 'SMB 共享',
            status: 'warn',
            value: '需要配置密码',
            advice: '445 端口已通，但本机尚未保存该主机的 SMB 统一密码，请前往「聚合挂载」设置。',
            actionPage: 'main',
          };
        } else {
          smbCheck = { id: 'smb', label: 'SMB 共享', status: 'ok', value: '端口可达且已配密码', advice: '' };
        }
      }
    } else if (isWin) {
      const shareCount = (getShares() || []).length;
      if (!isAdmin()) {
        smbCheck = {
          id: 'smb',
          label: 'SMB 共享',
          status: 'warn',
          value: '当前非管理员运行',
          advice: '创建或修复 SMB 共享需要管理员权限，请右键以管理员身份运行 InnerBridge。',
          actionPage: 'main',
        };
      } else if (!shareCount) {
        smbCheck = {
          id: 'smb',
          label: 'SMB 共享',
          status: 'warn',
          value: '暂无共享目录',
          advice: '尚未创建 SMB 共享，可在「共享文件夹」添加目录供 macOS 挂载。',
          actionPage: 'main',
        };
      } else {
        smbCheck = { id: 'smb', label: 'SMB 共享', status: 'ok', value: `已配置 ${shareCount} 个共享`, advice: '' };
      }
    } else {
      smbCheck = { id: 'smb', label: 'SMB 共享', status: 'ok', value: '不适用', advice: '' };
    }

    // 7. Disk space check
    const diskEval = evaluateDiskSpace(freeBytes);
    const diskCheck = {
      id: 'disk',
      label: '磁盘剩余空间',
      status: diskEval.status,
      value: diskEval.value,
      advice: diskEval.advice,
      ...(diskEval.status !== 'ok' ? { actionPage: 'transfer' } : {}),
    };

    // 2.5. TLS encryption & certificate pinning check
    let tlsCheck;
    if (!live.services?.tls?.enabled) {
      tlsCheck = {
        id: 'tls',
        label: '传输加密 (TLS)',
        status: 'warn',
        value: '未启用 TLS',
        advice: '对端为旧版本或未开启 TLS，建议升级后启用加密传输。',
      };
    } else if (savedTrust?.publicKey && live.services.tls.binding) {
      let valid = false;
      try {
        valid = verifyTlsBinding(live.services.tls.binding, crypto.createPublicKey(savedTrust.publicKey), {
          deviceId,
          certFingerprint: live.services.tls.certFingerprint,
        });
      } catch { valid = false; }
      if (valid) {
        const fp = String(live.services.tls.certFingerprint || '');
        tlsCheck = {
          id: 'tls',
          label: '传输加密 (TLS)',
          status: 'ok',
          value: `TLS 证书已固定（${fp.slice(0, 19)}…）`,
          advice: '',
        };
      } else {
        tlsCheck = {
          id: 'tls',
          label: '传输加密 (TLS)',
          status: 'error',
          value: '证书身份绑定异常',
          advice: '对端 TLS 证书签名与已信任身份不符，请检查网络或重新配对。',
          actionPage: 'devices',
        };
      }
    } else if (savedTrust?.tlsCertFingerprint) {
      tlsCheck = {
        id: 'tls',
        label: '传输加密 (TLS)',
        status: 'ok',
        value: 'TLS 证书已固定',
        advice: '',
      };
    } else {
      tlsCheck = {
        id: 'tls',
        label: '传输加密 (TLS)',
        status: 'warn',
        value: 'TLS 可用（待配对固定）',
        advice: '配对后将自动固定对端 TLS 证书指纹以防中间人攻击。',
        actionPage: 'devices',
      };
    }

    const checks = [onlineCheck, networkCheck, pairingCheck, tlsCheck, transferCheck, syncCheck, smbCheck, diskCheck];
    const summary = summarizeDiagnostics(checks);
    const issues = checks.filter((c) => c.status !== 'ok').map((c) => `${c.label}:${c.value}`).join('，');
    logEvent(
      summary.overall === 'ok' ? 'info' : 'warn',
      'diagnostics',
      `已完成「${deviceName}」连接诊断：${summary.overall}${issues ? `（${issues}）` : ''}`
    );
    return {
      deviceId,
      deviceName,
      address,
      source,
      checkedAt: new Date().toISOString(),
      overall: summary.overall,
      advice: summary.advice,
      checks,
    };
  }

  return { diagnoseDevice, probeTcp };
}

module.exports = { createDiagnosticsService, probeTcp };
