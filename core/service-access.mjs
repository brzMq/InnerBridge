// Network prerequisites are separate from pairing and individual service health.
export function networkContext(addresses = [], overlay) {
  const lan = addresses.some(item => {
    const ip = item.address || item.ip;
    return ip && ip !== overlay?.address && !/^(127\.|0\.)/.test(ip) &&
      !/^(utun|tun|tap|easytier|tailscale|wg\d|lo\d)/i.test(item.interfaceName || item.iface || '');
  });
  const connected = overlay?.state === 'Running' && !!overlay.address;
  const tunnel = connected && overlay.mode === 'tun';
  const peers = connected ? (overlay.peers || []).filter(p => p.online !== false) : [];
  return { lan, tunnel, peers, connected, mode: connected ? overlay.mode : '' };
}

export function deviceRouteBlocker(device, network) {
  if (!device.presence?.online || device.trust?.state === 'local') return '';
  if (device.presence.source === 'easytier') {
    return network.peers.some(peer => peer.address === device.network?.preferredAddress)
      ? '' : 'EasyTier 链路已断开，等待对端重新上线。';
  }
  if (device.presence.source === 'lan' && !network.lan && !network.tunnel) {
    return '局域网接口已断开，请恢复网络或通过 EasyTier 连接。';
  }
  return '';
}

export function mountBlocker(host, overlay) {
  if (overlay?.mode !== 'no-tun' || !host) return '';
  const target = String(host).trim();
  if (!overlay.peers?.some(peer => peer.address === target)) return '';
  return '该地址通过 no-tun 连接，可拉取清单。系统挂载请使用局域网地址或切换到 TUN。';
}

export function serviceRequirements(sys, network) {
  const win = sys.platform === 'win32';
  const elevated = win && sys.isAdmin;
  const remote = network.peers.length > 0;
  const appRoute = network.lan && remote ? '局域网 / EasyTier' : network.lan ? '有局域网接口' :
    remote ? 'EasyTier' : network.connected ? '等待对端' : '等待网络';
  const rows = [
    ['日志、任务记录与缓存管理', false, 'local', '本机可用', true],
    ['局域网发现、远程唤醒', false, 'lan', network.lan ? '有局域网接口' : '等待局域网', network.lan],
    ['EasyTier · no-tun', false, 'overlay', network.mode === 'no-tun' ? '已获取地址' : '未连接', network.mode === 'no-tun'],
    ['EasyTier · TUN', true, 'overlay', network.tunnel ? '已获取地址' :
      win && !elevated ? '需管理员启动' : win ? '未连接' : '启动时授权', network.tunnel],
    ['设备配对、传输、同步与远程文件', false, 'app', appRoute, network.lan || remote],
    ['跨设备群聊、共享清单', false, 'app', appRoute, network.lan || remote],
    win ? ['创建、删除 SMB 共享与重置密码', true, 'local', elevated ? '可管理' : '需管理员启动', elevated] :
      ['Finder / SMB 挂载', false, 'system', network.tunnel ? 'TUN' : network.lan ? '有局域网接口' : '等待系统网络', network.lan || network.tunnel],
  ];
  return rows.map(([label, admin, route, state, ready]) => ({ label, admin, route, state, ready }));
}

export function deviceLayout(devices, selected) {
  const preferred = devices.find(d => d.trust?.state !== 'local' && d.presence?.online) || devices[0];
  const expanded = selected === '' || (selected === null && devices.length < 4) || devices.length < 2;
  const focus = expanded ? '' :
    (devices.find(d => d.deviceId === selected) || preferred)?.deviceId;
  const ordered = [...devices].sort((a, b) =>
    Number(b.deviceId === focus) - Number(a.deviceId === focus) ||
    Number(!!b.presence?.online) - Number(!!a.presence?.online));
  return { focus, ordered };
}
