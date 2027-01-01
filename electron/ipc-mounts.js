const { mountBlocker } = require('../core/service-access.mjs');
module.exports = function registerMounts(context) {
  const {
    ipcMain, logBuffer, LOG_DIR, LOG_FILE, shell, mountsWithRuntimeStatus, saveMounts, path, os, fs, loadMounts,
    resolveMountPassword, applyAutofs, runCmd, isMountPointMounted, logEvent, mountOne,
    unmountPoint, IS_WIN, loadOrCreateIdentity, DATA_DIR, pullSharesFromHost,
    hostCredentialStore, IS_MAC,
  } = context;
  // ---- 运行日志与数据目录 ----
  ipcMain.handle('log:history', () => logBuffer.slice());
  ipcMain.handle('log:info', () => ({ dataDir: DATA_DIR, logDir: LOG_DIR, logFile: LOG_FILE }));
  ipcMain.handle('log:report', (_event, payload = {}) => {
    const level = payload.level === 'error' || payload.level === 'warn' ? payload.level : 'info';
    const source = String(payload.source || 'renderer').slice(0, 40);
    const message = String(payload.message || '').trim().slice(0, 2000);
    if (message) logEvent(level, source, message);
    return { ok: true };
  });
  ipcMain.handle('log:openDataDir', async () => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const err = await shell.openPath(DATA_DIR);
    return err ? { ok: false, error: err } : { ok: true };
  });
  ipcMain.handle('log:openLogDir', async () => {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const err = await shell.openPath(LOG_DIR);
    return err ? { ok: false, error: err } : { ok: true };
  });

  // ---- 挂载管理（macOS） ----
  ipcMain.handle('mount:list', () => mountsWithRuntimeStatus());

  ipcMain.handle('mount:save', (e, mounts) => { const next = Array.isArray(mounts) ? mounts : []; saveMounts(next); if (!next.length) { const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', 'cn.brz.innernet.automount.plist'); try { if (fs.existsSync(plist)) fs.unlinkSync(plist); } catch { /* ignore */ } } return mountsWithRuntimeStatus(); });

  ipcMain.handle('mount:applyAutofs', async (e, mounts) => {
    try {
      const home = os.homedir();
      const normalized = (mounts || loadMounts()).map((m) => {
        // 静态脚本里要把口令写进去，所以这里必须把主机密码解析出来
        const withPassword = resolveMountPassword(m);
        return { ...withPassword, mountPoint: withPassword.mountPoint || path.join(home, 'Shared', withPassword.shareName) };
      });
      const overlay = context.getOverlay?.();
      const blocked = normalized.find(m => mountBlocker(m.host, overlay));
      if (blocked) throw new Error(mountBlocker(blocked.host, overlay));
      const body = applyAutofs(normalized);
      let mountOutput = '';
      try { mountOutput = runCmd('/sbin/mount', []); } catch { /* ignore status probe */ }
      const mounted = normalized
        .filter((m) => isMountPointMounted(mountOutput, m.mountPoint))
        .map((m) => m.shareName);
      const pending = normalized.filter((m) => !mounted.includes(m.shareName)).map((m) => m.shareName);
      saveMounts(normalized);
      if (body.firstRunError) {
        logEvent('warn', 'mount', `自动挂载部分失败（后台将重试）: ${body.firstRunError}`);
      }
      logEvent('info', 'mount', `应用 autofs 配置，${normalized.length} 个共享`);
      return { autoSmb: body, mounts: mountsWithRuntimeStatus(normalized), mounted, pending };
    } catch (err) {
      logEvent('error', 'mount', '应用 autofs 配置失败: ' + (err.message || err));
      throw err;
    }
  });

  ipcMain.handle('mount:mountOne', (e, mount) => {
    try {
      const home = os.homedir();
      const stored = loadMounts().find((item) =>
        (mount?.id && item.id === mount.id) ||
        (mount?.host && mount?.shareName && item.host === mount.host && item.shareName === mount.shareName)
      );
      const effective = stored
        ? { ...stored, ...mount, password: stored.password || mount?.password || '' }
        : mount;
      // 优先使用磁盘最新密码，缺失时回退到主机统一密码（不修改原始记录）
      const reason = mountBlocker(effective.host, context.getOverlay?.());
      if (reason) throw new Error(reason);
      const result = mountOne(resolveMountPassword(effective), home);
      if (result.alreadyMounted) {
        logEvent('info', 'mount', `「${mount.shareName}」已经挂载，无需重复操作`);
      } else {
        logEvent('info', 'mount', `挂载「${mount.shareName}」→ ${result.mountPoint}`);
      }
      return result;
    } catch (err) {
      logEvent('error', 'mount', `挂载「${mount && mount.shareName}」失败: ${err.message || err}`);
      throw err;
    }
  });

  ipcMain.handle('mount:unmount', (e, mountPoint) => {
    try {
      const result = unmountPoint(mountPoint);
      logEvent('info', 'mount', `卸载 ${mountPoint}`);
      return result;
    } catch (err) {
      logEvent('error', 'mount', `卸载 ${mountPoint} 失败: ${err.message || err}`);
      throw err;
    }
  });

  // ---- 自动挂载（macOS）：Windows 端新共享自动挂载，无需手动操作 ----
  // 每 60 秒轮询已配对在线设备拉共享清单，新增共享自动挂载（需已配置主机统一密码）；
  // 全部过程写入运行日志，UI 侧在聚合挂载页有说明提示。
  const nextPull = new Map();
  async function autoMountOnce() {
    if (IS_WIN || !context.discoveryService) return;
    const localId = loadOrCreateIdentity(path.join(DATA_DIR, 'device.json'), {}).deviceId;
    const devs = context.discoveryService.list() || [];
    const overlay = context.getOverlay?.();
    for (const dev of devs) {
      const ip = dev?.network?.preferredAddress;
      if (!ip || mountBlocker(ip, overlay) || dev.deviceId === localId || dev.platform !== 'win32' || !dev.presence?.online ||
          !dev.services?.chat?.port || !context.trustedDevicePublicKey(dev.deviceId)) {
        nextPull.delete(dev.deviceId);
        continue;
      }
      const previous = nextPull.get(dev.deviceId);
      if (previous?.ip === ip && previous.until > Date.now()) continue;
      let cred;
      try { cred = JSON.parse(hostCredentialStore?.get(ip) || '{}'); } catch { continue; }
      if (!cred.password) continue;
      nextPull.set(dev.deviceId, { ip, until: Date.now() + 300000 });
      let shares;
      try {
        shares = await pullSharesFromHost(ip, dev.services.chat.port, { automatic: true });
      } catch (error) {
        // 离线/未配对/无共享服务的设备跳过，避免每轮刷屏
        const failures = (previous?.failures || 0) + 1;
        nextPull.set(dev.deviceId, { ip, failures, until: Date.now() + Math.min(1800000, 300000 * 2 ** failures) });
        if (failures > 1 || String(error?.message || error).includes('离线')) continue;
        logEvent('warn', 'mount', `自动挂载轮询 ${ip} 共享清单失败: ${String(error?.message || error).slice(0, 140)}`);
        continue;
      }
      const known = new Set(loadMounts().map((m) => `${m.host}/${m.shareName}`));
      for (const s of shares || []) {
        if (known.has(`${ip}/${s.shareName}`)) continue;
        const mount = {
          host: ip,
          shareName: s.shareName,
          account: s.account || '',
          password: cred.password,
          mountPoint: path.join(os.homedir(), 'Shared', s.shareName),
        };
        try {
          mountOne(mount, os.homedir());
          saveMounts([...loadMounts(), { host: ip, shareName: s.shareName, account: mount.account, mountPoint: mount.mountPoint }]);
          logEvent('info', 'mount', `已自动挂载 ${ip}/${s.shareName}（Windows 共享自动同步）`);
        } catch (error) {
          logEvent('warn', 'mount', `自动挂载 ${ip}/${s.shareName} 失败: ${String(error?.message || error).slice(0, 140)}`);
        }
      }
    }
  }

  // 启动自动挂载轮询（首次 8 秒后，之后每 60 秒；仅 macOS）
  if (IS_MAC) {
    setTimeout(() => autoMountOnce().catch(() => {}), 8000);
    context.autoMountTimer = setInterval(() => autoMountOnce().catch(() => {}), 60000);
  }

  // ---- 主机账号（按 host 维护的 SMB 统一密码） ----
  // 列表聚合：所有出现过的主机 + 各自是否已设统一密码与更新时间
  ipcMain.handle('host:list', () => {
    const map = new Map();
    try {
      for (const host of hostCredentialStore?.list() || []) {
        if (!host) continue;
        let saved = null;
        try { saved = JSON.parse(hostCredentialStore.get(host) || '{}'); } catch { saved = null; }
        map.set(host, { host, hasPassword: Boolean(saved.password), updatedAt: saved.updatedAt || null });
      }
    } catch { /* 损坏的存储不影响展示 */ }
    for (const m of loadMounts()) {
      if (!m.host) continue;
      if (!map.has(m.host)) map.set(m.host, { host: m.host, hasPassword: false, updatedAt: null });
    }
    return [...map.values()].sort((a, b) => a.host.localeCompare(b.host));
  });

  // 设置/更新主机密码，并按用户选择把该主机的所有现有共享密码也覆盖上
  ipcMain.handle('host:set', (_e, { host, password, propagateToShares = true } = {}) => {
    const target = String(host || '').trim();
    const pwd = String(password || '');
    if (!target) return { ok: false, reasonCode: 'HOST_REQUIRED' };
    if (!pwd) return { ok: false, reasonCode: 'PASSWORD_REQUIRED' };
    hostCredentialStore.set(target, JSON.stringify({ password: pwd, updatedAt: new Date().toISOString() }));
    let propagated = 0;
    if (propagateToShares) {
      const mounts = loadMounts();
      const next = mounts.map((m) => {
        if (m.host !== target) return m;
        if (m.password === pwd) return m;
        propagated += 1;
        return { ...m, password: pwd };
      });
      if (propagated > 0) saveMounts(next);
    }
    logEvent('info', 'mount', `已为 ${target} 设置统一密码${propagated ? `，覆盖 ${propagated} 个共享` : ''}`);
    return { ok: true, propagated };
  });

  ipcMain.handle('host:remove', (_e, { host } = {}) => {
    const target = String(host || '').trim();
    if (!target) return { ok: false, reasonCode: 'HOST_REQUIRED' };
    hostCredentialStore.remove(target);
    const mounts = loadMounts();
    let cleared = 0;
    const next = mounts.map((m) => {
      if (m.host !== target || !m.password) return m;
      cleared += 1;
      return { ...m, password: '' };
    });
    if (cleared > 0) saveMounts(next);
    logEvent('info', 'mount', `已移除 ${target} 的统一密码${cleared ? `，并清理 ${cleared} 个共享的旧密码` : ''}`);
    return { ok: true, cleared };
  });
};
