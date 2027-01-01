const { peerFetch } = require('./peer-transport');

function sanitizeShare(share) {
  if (!share || typeof share !== 'object') return share;
  const { password: _password, ...rest } = share;
  return rest;
}

module.exports = function registerShares(context) {
  const {
    ipcMain, loadShares, IS_WIN, isAdmin, logEvent, fs, assertLocalPath, cleanShareName,
    toShareName, verifyUserCredentials, grantDir, createShare, runCmd, crypto, saveShares,
    diagnoseShareAccess, removeShare, removeUser, genPassword, os,
    loadOrCreateIdentity, path, DATA_DIR, normalizeServicePorts, demoteUntrusted,
    deviceIdByHost, signChallenge,
  } = context;
  // ---- 共享管理（Windows） ----
  ipcMain.handle('share:list', () => loadShares().map(sanitizeShare));

  ipcMain.handle('share:add', (e, payload) => {
    let diagnosticDirPath = '';
    try {
    // 入口提权守卫：非管理员直接抛带 code 的错误，前端按 code 精确判断
    // （不再依赖 icacls/net share 的 stderr 文本，避免把"路径/ACL 等拒绝访问"误判为非管理员）
    if (IS_WIN && !isAdmin()) {
      logEvent('warn', 'share', '新建共享被拒：当前进程非管理员');
      const err = new Error('需要管理员权限');
      err.code = 'NEED_ADMIN';
      throw err;
    }
    const {
      dirPath: rawDirPath,
      shareName,
      account,
      password,
    } = payload || {};
    // 防御：去除首尾空白（含全角空格 U+3000）。手动输入路径时极易误带尾随空格，
    // 会导致 fs.existsSync 直接 false 而报"文件夹不存在"；裁剪后大概率能命中真实路径。
    const dirPath = String(rawDirPath == null ? '' : rawDirPath).replace(
      /^[\s\u3000]+|[\s\u3000]+$/g,
      ''
    );
    diagnosticDirPath = dirPath;
    const dirPathTrimChanged = dirPath !== String(rawDirPath == null ? '' : rawDirPath);
    if (!dirPath || !fs.existsSync(dirPath)) {
      // 区分"路径不存在"和"路径存在但当前进程无访问权限"（ACL 拒绝时 existsSync 也返回 false）
      let accessCode = null;
      try {
        fs.accessSync(dirPath, fs.constants.R_OK);
      } catch (e) {
        accessCode = e && e.code ? e.code : null;
      }
      // 诊断：同时输出 raw（原始）与 dirPath（裁剪后）的字符码位，便于区分
      // "路径本身乱码"还是"输入误带空白/不可见字符"
      const esc = (s) =>
        s
          ? Array.from(s)
              .map((c) =>
                c.charCodeAt(0) > 127
                  ? '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
                  : c
              )
              .join('')
          : s;
      logEvent(
        'warn',
        'share',
        `路径诊断: raw=${JSON.stringify(rawDirPath)} dirPath=${JSON.stringify(dirPath)} ` +
          `rawLen=${rawDirPath ? rawDirPath.length : 0} len=${dirPath.length} ` +
          `trimChanged=${dirPathTrimChanged} accessCode=${accessCode} ` +
          `esc=${esc(dirPath).slice(0, 200)} fs.existsSync=false`
      );
      if (accessCode === 'EACCES' || accessCode === 'EPERM') {
        throw new Error(
          `文件夹无访问权限（ACL 被拒绝）: ${dirPath}。` +
            '请在资源管理器里右键该文件夹 → 属性 → 安全 → 高级 → 修改所有者/权限，' +
            '或用 PowerShell 执行 takeown + icacls 修复。'
        );
      }
      throw new Error('文件夹不存在: ' + dirPath);
    }
    if (!fs.statSync(dirPath).isDirectory()) throw new Error('不是文件夹: ' + dirPath);
    assertLocalPath(dirPath);

    const shares = loadShares();
    // 共享名统一清洗（用户手动输入也可能含非法字符）
    const finalShare = cleanShareName(shareName || toShareName(dirPath));
    if (shares.some((s) => s.shareName === finalShare)) {
      throw new Error(`共享名 "${finalShare}" 已存在`);
    }

    const finalAccount = String(account || '').trim();
    const finalPassword = String(password || '').trim();
    verifyUserCredentials(finalAccount, finalPassword);
    const grantWarnings = grantDir(dirPath, finalAccount);
    createShare(finalShare, dirPath, finalAccount);
    // 记录 grantDir 的降级步骤（不阻断共享，但要让用户在日志里看到）
    grantWarnings.forEach((w) => logEvent('warn', 'share', w));

    const item = {
      id: crypto.randomUUID(),
      dirPath,
      shareName: finalShare,
      account: finalAccount,
      autoAccount: false,
      createdAt: new Date().toISOString(),
    };
    shares.push(item);
    saveShares(shares);
    logEvent('info', 'share', `新建共享「${finalShare}」`);
    return sanitizeShare(item);
    } catch (err) {
      logEvent('error', 'share', '新建共享失败: ' + (err.message || err));
      // 当错误像"系统错误 5 / 拒绝访问"时，自动对该目录跑一次 ACL 诊断
      if (/系统错误 5|拒绝访问|denied|denied\.|access is denied/i.test(err.message || '')) {
        logEvent('info', 'share', diagnoseShareAccess(diagnosticDirPath));
      }
      throw err;
    }
  });

  ipcMain.handle('share:remove', (e, id) => {
    try {
      if (IS_WIN && !isAdmin()) throw new Error('管理 Windows 共享需要管理员权限');
      const shares = loadShares();
      const idx = shares.findIndex((s) => s.id === id);
      if (idx < 0) throw new Error('共享不存在');
      const s = shares[idx];
      removeShare(s.shareName);
      // 自动生成的账号一并删除，手动指定的保留
      if (s.autoAccount) removeUser(s.account);
      shares.splice(idx, 1);
      saveShares(shares);
      logEvent('info', 'share', `删除共享「${s.shareName}」`);
      return shares.map(sanitizeShare);
    } catch (err) {
      logEvent('error', 'share', '删除共享失败: ' + (err.message || err));
      throw err;
    }
  });

  ipcMain.handle('share:resetPassword', (e, { id, password }) => {
    try {
      if (IS_WIN && !isAdmin()) throw new Error('管理 Windows 共享需要管理员权限');
      const shares = loadShares();
      const s = shares.find((x) => x.id === id);
      if (!s) throw new Error('共享不存在');
      const currentUser = (() => {
        try { return os.userInfo().username || ''; } catch { return ''; }
      })();
      if (currentUser && String(s.account || '').toLowerCase() === currentUser.toLowerCase()) {
        logEvent('warn', 'share', `已拒绝重置当前 Windows 登录账号密码：共享「${s.shareName}」`);
        throw new Error('当前共享使用 Windows 登录账号，不能在此直接重置（请在 Windows 设置中修改登录密码）');
      }
      const newPwd = String(password || '').trim() || genPassword();
      runCmd('net', ['user', s.account, newPwd]);
      if ('password' in s) {
        delete s.password;
        saveShares(shares);
      }
      logEvent('info', 'share', `重置共享「${s.shareName}」密码`);
      return { ...sanitizeShare(s), newPassword: newPwd };
    } catch (err) {
      logEvent('error', 'share', '重置共享密码失败: ' + (err.message || err));
      throw err;
    }
  });

  // ---- 轻量 API 同步共享清单 ----
  /** 拉取指定主机的共享清单（复用：手动拉取 + 自动挂载轮询共用） */
  const lastManifest = new Map();
  async function pullSharesFromHost(host, port = 7890, { automatic = false } = {}) {
    if (!host) throw new Error('请输入 Windows 主机地址');
    const identity = loadOrCreateIdentity(path.join(DATA_DIR, 'device.json'), {});
    const endpoint = normalizeServicePorts({ chat: port }).chat;
    const base = `http://${host}:${endpoint}`;
    const post = async (url, payload) => {
      const response = await peerFetch(`${base}${url}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: globalThis.AbortSignal.timeout(15000),
      });
      const body = await response.json().catch(() => ({}));
      return { ok: response.ok, status: response.status, body };
    };
    // 1) 取挑战：对端只对已配对设备下发，未配对时这里就会拿到 403
    const challenge = await post('/api/shares/challenge', { requesterId: identity.deviceId });
    if (!challenge.ok || !challenge.body.challengeId) {
      // 403 表示对端已不信任本机（很可能是它单方面解除了配对而通知没送达）
      if (challenge.status === 403) demoteUntrusted(deviceIdByHost(host), '共享清单同步');
      throw new Error(challenge.body.error || '获取认证挑战失败：请先在设备中心完成配对');
    }
    // 2) 用本机 Ed25519 私钥签名挑战，再换清单
    const signed = signChallenge(
      challenge.body,
      fs.readFileSync(path.join(DATA_DIR, 'device.json.private.pem'), 'utf8')
    );
    const manifest = await post('/api/shares/manifest', { signed, requesterId: identity.deviceId });
    if (!manifest.ok) {
      if (manifest.status === 403) demoteUntrusted(deviceIdByHost(host), '共享清单同步');
      throw new Error(manifest.body.error || '轻量 API 认证失败');
    }
    const shares = manifest.body.shares || [];
    const summary = JSON.stringify(shares.map(s => [s.shareName, s.account]).sort());
    const changed = lastManifest.get(base) !== summary;
    lastManifest.set(base, summary);
    if (!automatic || changed) logEvent('info', 'sync', `已从 ${host} 拉取 ${shares.length} 个共享（轻量 API）`);
    return shares;
  }
  ipcMain.handle('share:apiPull', (_e, { host, port } = {}) => pullSharesFromHost(host, port));
  return pullSharesFromHost;
};
