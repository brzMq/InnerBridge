const services = {
  transfer: { endpoint: 'transfer', capability: 'fileReceive', label: '接收服务' },
  share: { endpoint: 'chat', label: '共享清单服务' },
  sync: { endpoint: 'sync', capability: 'shareSync', label: '同步服务' },
  remoteFs: { endpoint: 'pairing', label: '远程文件服务' },
};

export function workflowBlocker(kind, device, { revoked = false, pairing = false } = {}) {
  if (!device) return { message: '先选择要协作的设备。' };
  if (!device.presence?.online) return { message: '这台设备离线。请在对端打开 InnerBridge，并确认两台设备处于同一局域网或 EasyTier 私网。' };
  if (device.trust?.state === 'identity_changed') return { message: '设备身份已变化。请核对这台设备，在下方设备卡片处理原配对后重新配对。' };
  if (!device.network?.preferredAddress) return { message: '尚未取得对端地址。请检查网络连接并刷新设备列表。' };
  if (pairing) return { message: '配对正在进行。请按上方配对提示核对验证码并确认。' };
  if (revoked || device.trust?.state !== 'trusted') return { message: '先配对。请在两台设备上核对同一个六位验证码，由接收请求的一端确认。', canPair: true };
  const { endpoint, capability, label } = services[kind];
  const state = capability && device.capabilities?.[capability];
  if (state?.supported === false) return { message: `这台设备不支持${label}，请选择另一台设备。` };
  if (state?.available === false || device.services?.[endpoint] === false) {
    return { message: `对端${label}未就绪。请在对端打开「服务设置」，检查服务和防火墙，再刷新设备列表。` };
  }
  return null;
}
