const fs = require('fs');
const path = require('path');
const wol = require('../core/wol');
const { wake } = require('./wol-service');

module.exports = function registerWol({ ipcMain, DATA_DIR, listPhysicalNics, getDiscovery, logEvent, chatPort }) {
  // 目标配置按 deviceId 存本机（MAC/广播地址非机密，但只存发起端，不进发现广播）
  const wolConfigFile = path.join(DATA_DIR, 'wol-targets.json');
  const loadWolTargets = () => { try { return JSON.parse(fs.readFileSync(wolConfigFile, 'utf8')); } catch { return {}; } };
  const saveWolTargets = (data) => { fs.mkdirSync(path.dirname(wolConfigFile), { recursive: true }); fs.writeFileSync(wolConfigFile, JSON.stringify(data, null, 2)); };

  ipcMain.handle('wol:localNics', () => {
    return listPhysicalNics();
  });
  ipcMain.handle('wol:list', () => {
    const targets = loadWolTargets();
    return Object.fromEntries(Object.entries(targets).map(([id, c]) => [id, { ...c, state: wol.wolState(c).state }]));
  });
  ipcMain.handle('wol:saveTarget', (_e, { deviceId, targetMac, broadcastAddresses, verified } = {}) => {
    const id = String(deviceId || '').trim();
    if (!id) return { ok: false, reasonCode: 'DEVICE_ID_REQUIRED' };
    const normalizedMac = wol.normalizeMac(targetMac);
    if (!normalizedMac) return { ok: false, reasonCode: 'MAC_INVALID' };
    const targets = loadWolTargets();
    const previous = targets[id] || {};
    targets[id] = {
      targetMac: normalizedMac,
      broadcastAddresses: (broadcastAddresses || []).map((a) => String(a).trim()).filter(Boolean),
      configuredAt: previous.configuredAt || new Date().toISOString(),
      verified: Boolean(verified ?? previous.verified),
      verifiedAt: verified ? new Date().toISOString() : previous.verifiedAt || null,
    };
    saveWolTargets(targets);
    logEvent('info', 'wol', `已保存设备 ${id} 的远程唤醒配置`);
    return { ok: true, target: targets[id] };
  });
  ipcMain.handle('wol:removeTarget', (_e, { deviceId } = {}) => {
    const targets = loadWolTargets();
    delete targets[String(deviceId || '')];
    saveWolTargets(targets);
    return { ok: true };
  });
  ipcMain.handle('wol:send', async (_e, { deviceId } = {}) => {
    const targets = loadWolTargets();
    const config = targets[String(deviceId || '')];
    if (!config) throw new Error('该设备尚未配置远程唤醒');
    const device = getDiscovery()?.list().find((d) => d.deviceId === deviceId);
    const peerIp = device?.network?.preferredAddress || '';
    const broadcasts = config.broadcastAddresses.length ? config.broadcastAddresses : peerIp ? [wol.broadcastAddress(peerIp, 24)] : [];
    logEvent('info', 'wol', `正在唤醒 ${device?.deviceName || deviceId}（广播 ${broadcasts.join(', ')}）`);
    const result = await wake({ ...config, broadcastAddresses: broadcasts, address: peerIp, port: chatPort() }, { probeMs: 30000 });
    if (result.online) {
      targets[String(deviceId)] = { ...config, verified: true, verifiedAt: new Date().toISOString() };
      saveWolTargets(targets);
      logEvent('info', 'wol', `${device?.deviceName || deviceId} 已唤醒上线，WOL 配置标记为已验证`);
    } else {
      logEvent('warn', 'wol', `唤醒包已发送但 ${device?.deviceName || deviceId} 暂未上线，需用户检查电源/BIOS/网卡设置`);
    }
    return result;
  });
};
