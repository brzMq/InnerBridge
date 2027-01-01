const EASYTIER_VERSION = 'v2.6.4';
const EASYTIER_RELEASE_DATE = '2026-05-12';
const EASYTIER_LICENSE = 'LGPL-3.0';
const EASYTIER_RELEASE_URL = `https://github.com/EasyTier/EasyTier/releases/tag/${EASYTIER_VERSION}`;
const EASYTIER_SOURCE_URL = 'https://github.com/EasyTier/EasyTier';
const EASYTIER_DOWNLOAD_BASE = `https://github.com/EasyTier/EasyTier/releases/download/${EASYTIER_VERSION}/`;
const COMMUNITY_RELAY_DEFAULT = 'tcp://public.easytier.cn:11010';
const EASYTIER_FALLBACK_MIRRORS = [
  'https://ghfast.top',
  'https://hk.gh-proxy.org',
  'https://cdn.gh-proxy.org',
  'https://edgeone.gh-proxy.org',
];

const ARTIFACTS = {
  'darwin/arm64': {
    filename: `easytier-macos-aarch64-${EASYTIER_VERSION}.zip`,
    sha256: '4be1882d1aa36d31c1d6ba0596f2cf8a097e371f8da124212324b2e0f8df7e4b',
  },
  'darwin/x64': {
    filename: `easytier-macos-x86_64-${EASYTIER_VERSION}.zip`,
    sha256: '89fc28a6e6995259d76ce3f11775220e8a21c760e94df91a6a9db30a69b6982e',
  },
  'win32/x64': {
    filename: `easytier-windows-x86_64-${EASYTIER_VERSION}.zip`,
    sha256: '27af91e270e554709b048bd32327fefd2dfce5062ae1e8701af7550c6f525f84',
  },
};

function selectEasyTierArtifact(platform = process.platform, arch = process.arch) {
  const key = `${platform}/${arch}`;
  const entry = ARTIFACTS[key];
  if (!entry) {
    throw new Error(`当前平台（${key}）暂无预锁定校验清单的 EasyTier ${EASYTIER_VERSION} 安装包`);
  }
  return {
    platform,
    arch,
    version: EASYTIER_VERSION,
    releaseDate: EASYTIER_RELEASE_DATE,
    license: EASYTIER_LICENSE,
    releaseUrl: EASYTIER_RELEASE_URL,
    sourceUrl: EASYTIER_SOURCE_URL,
    filename: entry.filename,
    url: `${EASYTIER_DOWNLOAD_BASE}${entry.filename}`,
    sha256: entry.sha256,
  };
}

function getManifestMeta(platform = process.platform, arch = process.arch) {
  try {
    return selectEasyTierArtifact(platform, arch);
  } catch {
    return {
      platform,
      arch,
      version: EASYTIER_VERSION,
      releaseDate: EASYTIER_RELEASE_DATE,
      license: EASYTIER_LICENSE,
      releaseUrl: EASYTIER_RELEASE_URL,
      sourceUrl: EASYTIER_SOURCE_URL,
      filename: '',
      url: '',
      sha256: '',
    };
  }
}

function resolveDownloadUrl(artifact, mirrorPrefix = '') {
  const raw = String(mirrorPrefix || '').trim();
  if (!raw) return artifact.url;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('下载加速镜像前缀必须是有效的 https:// 地址');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('下载加速镜像前缀仅支持 https:// 协议');
  }
  const prefix = raw.replace(/\/+$/, '');
  return `${prefix}/${artifact.url}`;
}

function resolveDownloadCandidates(artifact, mirrorPrefix = '') {
  const raw = String(mirrorPrefix || '').trim();
  if (raw) return [resolveDownloadUrl(artifact, raw)];
  return [
    artifact.url,
    ...EASYTIER_FALLBACK_MIRRORS.map((mirror) => resolveDownloadUrl(artifact, mirror)),
  ];
}

function isValidIpv4(value) {
  if (typeof value !== 'string' || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value.trim())) return false;
  const parts = value.trim().split('.').map(Number);
  if (!parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) return false;
  if (parts[0] === 0 || parts[0] === 127 || parts[0] >= 224) return false;
  return true;
}

function sanitizePeerUri(uri) {
  const trimmed = String(uri || '').trim();
  if (!trimmed) return '';
  if (/[\r\n\0"']/.test(trimmed)) return '';
  if (!/^(?:tcp|udp|wg|ws|wss):\/\/[A-Za-z0-9.\-:\[\]]+(?:\/.*)?$/i.test(trimmed)) return '';
  return trimmed.slice(0, 260);
}

function tomlString(value) {
  return `"${String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n\0]/g, '')}"`;
}

function buildEasyTierConfig({
  instanceName = 'innerbridge',
  instanceId,
  hostname = 'innerbridge',
  virtualIp = '',
  mode = 'no-tun',
  networkName = '',
  networkSecret = '',
  relayPeers = [],
  listenPort = 11010,
  socksPort = 10808,
} = {}) {
  if (!networkName || !String(networkName).trim()) throw new Error('请填写 EasyTier 网络名称');
  if (!networkSecret || !String(networkSecret).trim()) throw new Error('请填写 EasyTier 网络密钥');
  const normalizedMode = mode === 'tun' ? 'tun' : 'no-tun';
  const cleanIp = String(virtualIp || '').trim().split('/')[0];
  if (cleanIp && !isValidIpv4(cleanIp)) throw new Error(`虚拟 IP 格式无效：${cleanIp}`);
  const peers = (Array.isArray(relayPeers) ? relayPeers : [])
    .map(sanitizePeerUri)
    .filter(Boolean);

  const lines = [
    `instance_name = ${tomlString(instanceName)}`,
    ...(instanceId ? [`instance_id = ${tomlString(instanceId)}`] : []),
    `hostname = ${tomlString(hostname)}`,
    cleanIp ? `ipv4 = ${tomlString(`${cleanIp}/24`)}` : 'dhcp = true',
    `listeners = [${tomlString(`tcp://0.0.0.0:${listenPort}`)}, ${tomlString(`udp://0.0.0.0:${listenPort}`)}]`,
  ];
  if (normalizedMode === 'no-tun') {
    lines.push(`socks5_proxy = ${tomlString(`socks5://127.0.0.1:${socksPort}`)}`);
  }
  lines.push('');
  for (const peer of peers) {
    lines.push('[[peer]]', `uri = ${tomlString(peer)}`, '');
  }
  lines.push(
    '[network_identity]',
    `network_name = ${tomlString(String(networkName).trim())}`,
    `network_secret = ${tomlString(String(networkSecret).trim())}`,
    '',
    '[flags]',
    `no_tun = ${normalizedMode === 'no-tun' ? 'true' : 'false'}`,
    'enable_ipv6 = false',
    'private_mode = false',
    ''
  );
  return lines.join('\n');
}

function extractIpv4(entry) {
  const candidates = [
    entry?.ipv4,
    entry?.cidr,
    entry?.virtual_ipv4,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const ip = candidate.trim().split('/')[0];
    if (isValidIpv4(ip)) return ip;
  }
  return '';
}

function localEasyTierAddress(raw) {
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.peers) ? raw.peers : []);
  return extractIpv4(list.find(entry => String(entry?.cost ?? entry?.route_cost).toLowerCase() === 'local'));
}

function summarizeEasyTierPeers(raw, selfIpv4 = '') {
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.peers) ? raw.peers : []);
  const selfClean = String(selfIpv4 || '').trim().split('/')[0];
  const out = [];
  for (const entry of list) {
    const address = extractIpv4(entry);
    if (!address) continue;
    if (selfClean && address === selfClean) continue;
    const costRaw = String(entry?.cost ?? entry?.route_cost ?? '').toLowerCase();
    if (costRaw === 'local' || entry.online === false || out.some(p => p.address === address)) continue;
    const isDirect = costRaw === 'p2p' || costRaw === '1' || Number(entry?.cost) === 1;
    const latencyNum = Number(entry?.lat_ms ?? entry?.latency_ms);
    out.push({
      id: String(entry?.id ?? entry?.peer_id ?? address),
      name: String(entry?.hostname || entry?.inst_name || address).slice(0, 120),
      address,
      online: true,
      connection: isDirect ? 'direct' : 'relay',
      cost: costRaw || (isDirect ? 'p2p' : 'relay'),
      latencyMs: Number.isFinite(latencyNum) ? Math.round(latencyNum * 10) / 10 : null,
      tunnelProto: String(entry?.tunnel_proto || '').slice(0, 24),
    });
  }
  return out;
}

module.exports = {
  EASYTIER_VERSION,
  EASYTIER_RELEASE_DATE,
  EASYTIER_LICENSE,
  EASYTIER_RELEASE_URL,
  EASYTIER_SOURCE_URL,
  COMMUNITY_RELAY_DEFAULT,
  EASYTIER_FALLBACK_MIRRORS,
  ARTIFACTS,
  selectEasyTierArtifact,
  getManifestMeta,
  resolveDownloadUrl,
  resolveDownloadCandidates,
  isValidIpv4,
  sanitizePeerUri,
  buildEasyTierConfig,
  localEasyTierAddress,
  summarizeEasyTierPeers,
};
