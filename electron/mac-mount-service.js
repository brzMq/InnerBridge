const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  buildAutoMountScript,
  buildLaunchAgentPlist,
  buildSmbDomainUrl,
  buildSmbUrl,
  isMountPointMounted,
  redactMountError,
  validateMount,
} = require('./smb-mount');

function createMacMountService({ IS_MAC, DATA_DIR, runCmd, loadMounts }) {
  /** 按系统当前 mount 表生成瞬时状态；状态不写入清单，避免下次启动显示过期结果。 */
  function mountsWithRuntimeStatus(mounts = loadMounts()) {
    let mountOutput = '';
    if (IS_MAC) {
      try { mountOutput = runCmd('/sbin/mount', []); } catch { /* 状态探测失败时按未挂载展示 */ }
    }
    const home = os.homedir();
    return mounts.map((mount) => {
      const mountPoint = mount.mountPoint || path.join(home, 'Shared', mount.shareName);
      return {
        ...mount,
        mountPoint,
        mounted: Boolean(IS_MAC && isMountPointMounted(mountOutput, mountPoint)),
      };
    });
  }

  /**
   * 配置用户级自动挂载任务。
   * macOS 26 + SIP 禁止管理员脚本追加 /etc/auto_master，因此不再修改系统 autofs
   * 文件；改用 LaunchAgent 登录启动 + 每 30 秒重试，效果等价且无需管理员密码。
   */
  function applyAutofs(mounts) {
    const label = 'cn.brz.innernet.automount';
    const taskDir = path.join(DATA_DIR, 'automount');
    const scriptPath = path.join(taskDir, 'mount-shares.sh');
    const stdoutPath = path.join(taskDir, 'automount.log');
    const stderrPath = path.join(taskDir, 'automount-error.log');
    const agentsDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
    const plistPath = path.join(agentsDir, `${label}.plist`);
    fs.mkdirSync(taskDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(scriptPath, buildAutoMountScript(mounts), { encoding: 'utf-8', mode: 0o700 });
    fs.chmodSync(scriptPath, 0o700);
    fs.writeFileSync(
      plistPath,
      buildLaunchAgentPlist({ label, scriptPath, stdoutPath, stderrPath }),
      { encoding: 'utf-8', mode: 0o600 }
    );
    fs.chmodSync(plistPath, 0o600);

    // Run once synchronously. A partial failure must not prevent installing the retry job;
    // keep a redacted warning while successfully mounted shares remain available.
    let firstRunError = '';
    try {
      runCmd('/bin/sh', [scriptPath], { timeout: Math.max(30000, mounts.length * 15000) });
    } catch (e) {
      firstRunError = String(e && e.message ? e.message : e);
      for (const mount of mounts) firstRunError = redactMountError(firstRunError, mount);
    }

    const uid = typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid;
    const domain = `gui/${uid}`;
    try {
      runCmd('/bin/launchctl', ['bootout', domain, plistPath]);
    } catch { /* first install / not loaded */ }
    runCmd('/bin/launchctl', ['bootstrap', domain, plistPath]);
    return { mode: 'launchagent', label, firstRunError };
  }

  /** 在触发认证/管理员弹窗前确认 SMB 服务可达，避免离线时反复要求用户输入密码。 */
  function assertSmbReachable(host) {
    try {
      runCmd('/usr/bin/nc', ['-z', '-w', '3', host, '445'], { timeout: 5000 });
    } catch {
      throw new Error(
        `无法连接 Windows 主机 ${host}:445。请确认 Windows 电脑已开机、两台设备在同一局域网，` +
          '并在 Mac 端更新为 Windows 当前 IP；本次未进入密码认证。'
      );
    }
  }

  /** 手动挂载单个共享；凭据通过 spawn 参数传递，不启动 shell，也不触发交互密码框。 */
  function mountOne(m, home) {
    const mp = m.mountPoint || path.join(home, 'Shared', m.shareName);
    if (IS_MAC) {
      const normalized = validateMount({ ...m, mountPoint: mp });
      const mountedNow = () => {
        try {
          return isMountPointMounted(runCmd('/sbin/mount', []), normalized.mountPoint);
        } catch {
          return false;
        }
      };
      // Repeated clicks are idempotent. Check before the network/authentication path so an
      // existing mount never turns into a misleading SMB/ACL failure.
      if (mountedNow()) return { mountPoint: mp, alreadyMounted: true };
      assertSmbReachable(normalized.host);
      runCmd('mkdir', ['-p', mp]);
      const isAuthError = (err) => /Authentication error|failed with 68/i.test(String(err?.message || err));
      let mountError = null;
      try {
        // Apple recommends the system mount command instead of invoking mount_smbfs directly.
        runCmd('/sbin/mount', ['-t', 'smbfs', buildSmbUrl(normalized), mp]);
      } catch (e1) {
        mountError = e1;
        if (!mountedNow() && isAuthError(e1)) {
          // Retry with a fresh SMB session to avoid stale cached or guest sessions on macOS.
          try {
            runCmd('/sbin/mount', ['-t', 'smbfs', '-o', 'forcenewsession', buildSmbUrl(normalized), mp]);
            mountError = null;
          } catch (e2) {
            mountError = e2;
            const domainUrl = !mountedNow() && isAuthError(e2) ? buildSmbDomainUrl(normalized) : null;
            if (domainUrl) {
              try {
                runCmd('/sbin/mount', ['-t', 'smbfs', '-o', 'forcenewsession', domainUrl, mp]);
                mountError = null;
              } catch (e3) {
                mountError = e3;
              }
            }
          }
        }
      }
      if (mountError) {
        // Cover a race with the LaunchAgent or another click between the pre-check and mount.
        if (mountedNow()) return { mountPoint: mp, alreadyMounted: true };
        const message = redactMountError(mountError, normalized);
        if (/Authentication error|failed with 68/i.test(message)) {
          throw new Error(
            `Windows 主机 ${normalized.host} 拒绝了账号「${normalized.account}」的 SMB 认证（错误 68）。请检查：\n` +
              `1. Mac 端密码与 Windows 本地账号「${normalized.account}」的实际密码是否一致；\n` +
              `2. Windows 该账号是否已启用且未勾选“下次登录时须更改密码”（管理员终端执行 net user ${normalized.account} /active:yes /logonpasswordchg:no）；\n` +
              '3. 请使用 Windows 本地账号而非 Microsoft 联机账号。'
          );
        }
        if (/Permission denied/i.test(message)) {
          throw new Error(
            `Windows 共享「${normalized.shareName}」拒绝访问（错误 64）。` +
              `请在 Windows 执行 Get-SmbShareAccess 检查共享级 ACL；账号应为 ` +
              `“Windows机器名\\${normalized.account}”对应的有效 Windows 用户，不能是“机器名\\”空用户名。`
          );
        }
        throw new Error(message);
      }
    } else {
      throw new Error('仅 macOS 支持挂载');
    }
    return { mountPoint: mp, alreadyMounted: false };
  }

  /** 卸载 */
  function unmountPoint(mp) {
    if (IS_MAC) {
      // 非递归删除：只有真正空目录才会被删掉，用户文件绝不会被清理。
      // 同时回报未删除的原因，便于界面区分「已清理 / 目录非空需手动处理 / 本来就不存在」。
      const removeEmptyMountPoint = () => {
        if (!mp || path.parse(mp).root === mp) return { mountPointRemoved: false, mountPointRemovalReason: 'invalid' };
        try {
          fs.rmdirSync(mp);
          return { mountPointRemoved: true, mountPointRemovalReason: 'removed' };
        } catch (e) {
          if (e && e.code === 'ENOENT') return { mountPointRemoved: false, mountPointRemovalReason: 'missing' };
          if (e && ['ENOTEMPTY', 'EEXIST', 'EBUSY'].includes(e.code)) return { mountPointRemoved: false, mountPointRemovalReason: 'not-empty' };
          throw e;
        }
      };
      try {
        runCmd('umount', [mp]);
        return { ok: true, ...removeEmptyMountPoint() };
      } catch (e1) {
        try {
          runCmd('diskutil', ['unmount', 'force', mp]);
          return { ok: true, ...removeEmptyMountPoint() };
        } catch (e2) {
          // 未挂载时给友好提示，不抛错（离线设备的记录也要能走完卸载流程）
          const msg = String(e1.message || e1) + ' ' + String(e2.message || e2);
          if (/Unable to find disk|not currently mounted|not mounted|No such file/i.test(msg)) {
            return { ok: false, reason: 'not-mounted', ...removeEmptyMountPoint() };
          }
          throw new Error(msg.trim());
        }
      }
    } else {
      throw new Error('仅 macOS 支持卸载');
    }
  }

  return {
    mountsWithRuntimeStatus,
    applyAutofs,
    assertSmbReachable,
    mountOne,
    unmountPoint,
  };
}

module.exports = { createMacMountService };
