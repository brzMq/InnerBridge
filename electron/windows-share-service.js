const path = require('path');
const os = require('os');
const crypto = require('crypto');
const {
  hasFullAllowAccess,
  normalizeWindowsPrincipal,
  parseAccessJson,
} = require('./windows-share-acl');

/** 生成随机密码（去掉易混字符） */
function genPassword(len = 12) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#%';
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += chars[bytes[i] % chars.length];
  return out;
}

/**
 * 共享名清洗
 * - 替换 net share 非法字符（半角：" / \ [ ] : | < > + = ; , ? *）
 * - 替换全角标点/全角括号/全角空格，避免在 net share 命令行解析上出意外
 * - 统一各种破折号为半角 -，去尾部连续 . 和空格（Windows 共享名不允许）
 * - 限制 80 字符
 */
function cleanShareName(name) {
  const cleaned = String(name || '')
    .replace(/[*?\/\\|:<>"+=;,\[\]()（）]/g, '_') // 半角非法字符 + 全角括号
    .replace(/[—–]+/g, '-')                       // 全/半破折号统一
    .replace(/[\s\u3000]+/g, ' ')                  // 全角空格 → 半角空格
    .replace(/[。，、！？：；]/g, '_')              // 全角标点 → _
    .replace(/[.\s]+$/, '')                        // 去尾部连续 . 与空格
    .trim()
    .slice(0, 80);
  return cleaned || 'share';
}

/** 目录名 → 合法共享名 */
function toShareName(dirPath) {
  const base = path.basename(dirPath);
  if (/^\d+$/.test(base)) return 's_' + base; // 纯数字非法
  return cleanShareName(base);
}

/** 校验本地盘符路径（net share 不支持 UNC/网络路径） */
function assertLocalPath(dirPath) {
  if (!/^[a-zA-Z]:[\\/]/.test(dirPath)) {
    throw new Error(`不支持该路径（仅支持本地盘符路径，如 D:\\文件夹）：${dirPath}`);
  }
}

function psString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function createWindowsShareService({ IS_WIN, runCmd, loadSettings, saveSettings, loadShares, logEvent }) {
  function isAdmin() {
    if (!IS_WIN) return null;
    try {
      runCmd('net', ['session']);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 目录授权：仅为共享账号添加 NTFS 显式授权，保留/恢复继承。
   * - `icacls /grant` 是共享必须的 NTFS 权限，失败必须抛错。
   * - 不再使用 `icacls /inheritance:r`：移除继承会把文件夹 ACL 改坏，导致用户
   *   在资源管理器里需要重新授权才能进入（即便共享最终失败也已损坏目录）。
   * - 额外 `icacls /inheritance:e` 确保继承开启：可修复历史上被 /inheritance:r
   *   破坏过的文件夹（再操作一次即自愈），对正常文件夹是无害的 no-op。
   * @returns {string[]} warnings
   */
  function grantDir(dirPath, account) {
    const warnings = [];
    try {
      runCmd('icacls', [dirPath, '/grant', `${account}:(OI)(CI)F`, '/T', '/C']);
    } catch (e) {
      throw new Error(`icacls /grant 失败 (${dirPath}): ${e.message}`);
    }
    try {
      runCmd('icacls', [dirPath, '/inheritance:e']);
    } catch {
      // 继承已开启或无需调整时该命令可能报错，忽略（不影响共享与文件夹访问）
    }
    return warnings;
  }

  /** Read SMB share-level ACL through the structured PowerShell API. */
  function getSmbShareAccess(shareName) {
    const script =
      `$items = @(Get-SmbShareAccess -Name ${psString(shareName)} -ErrorAction Stop | ForEach-Object { ` +
      `[PSCustomObject]@{ accountName = [string]$_.AccountName; ` +
      `isFull = ($_.AccessRight.ToString() -eq 'Full'); ` +
      `isAllow = ($_.AccessControlType.ToString() -eq 'Allow') } }); ` +
      `ConvertTo-Json -InputObject $items -Compress`;
    return parseAccessJson(runCmd('powershell.exe', ['-NoProfile', '-Command', script]));
  }

  /** Rebuild a damaged SMB share security descriptor while preserving its path/description. */
  function rebuildSmbShareAccess(shareName, principal) {
    const script =
      `$old = Get-SmbShare -Name ${psString(shareName)} -ErrorAction Stop; ` +
      `$sharePath = [string]$old.Path; $description = [string]$old.Description; ` +
      `Remove-SmbShare -Name ${psString(shareName)} -Force -Confirm:$false -ErrorAction Stop; ` +
      `try { ` +
      `  if ($description) { ` +
      `    New-SmbShare -Name ${psString(shareName)} -Path $sharePath -Description $description ` +
      `      -FullAccess ${psString(principal)} -ErrorAction Stop | Out-Null ` +
      `  } else { ` +
      `    New-SmbShare -Name ${psString(shareName)} -Path $sharePath ` +
      `      -FullAccess ${psString(principal)} -ErrorAction Stop | Out-Null ` +
      `  } ` +
      `} catch { ` +
      `  $original = $_; ` +
      `  New-SmbShare -Name ${psString(shareName)} -Path $sharePath -ErrorAction SilentlyContinue | Out-Null; ` +
      `  throw $original ` +
      `}`;
    runCmd('powershell.exe', ['-NoProfile', '-Command', script]);
  }

  /** Ensure a valid Full/Allow ACE; rebuild damaged shares when Grant fails. */
  function ensureSmbShareAccess(shareName, account) {
    const principal = normalizeWindowsPrincipal(account, os.hostname());
    let entries = getSmbShareAccess(shareName);
    if (hasFullAllowAccess(entries, principal)) {
      return { principal, repaired: false, repairMode: null, entries };
    }

    const script =
      `Grant-SmbShareAccess -Name ${psString(shareName)} -AccountName ${psString(principal)} ` +
      `-AccessRight Full -Force -ErrorAction Stop | Out-Null`;
    let grantError = null;
    try {
      runCmd('powershell.exe', ['-NoProfile', '-Command', script]);
      entries = getSmbShareAccess(shareName);
      if (hasFullAllowAccess(entries, principal)) {
        return { principal, repaired: true, repairMode: 'grant', entries };
      }
    } catch (e) {
      grantError = e;
    }

    rebuildSmbShareAccess(shareName, principal);
    entries = getSmbShareAccess(shareName);
    if (!hasFullAllowAccess(entries, principal)) {
      const actual = entries.map((x) => x.accountName || '?').join(', ') || '(空)';
      const grantInfo = grantError ? `；Grant 失败: ${grantError.message}` : '';
      throw new Error(`重建后共享级 ACL 验证失败：期望 ${principal}, 实际 ${actual}${grantInfo}`);
    }
    return {
      principal,
      repaired: true,
      repairMode: 'rebuild',
      entries,
      grantError: grantError ? grantError.message : null,
    };
  }

  /**
   * 启动自愈（仅 Windows）。NTFS 历史修复只跑一次；SMB 共享级 ACL 每次启动都校验。
   */
  function healExistingShareAcls() {
    if (!IS_WIN) return;
    try {
      if (!isAdmin()) {
        logEvent('warn', 'share', '启动 ACL 检查跳过：当前进程非管理员');
        return;
      }
      const settings = loadSettings();
      const needsNtfsHeal = !settings.aclSelfHealV1;
      const shares = loadShares();
      for (const s of shares) {
        if (!s.dirPath || !s.account) continue;
        if (needsNtfsHeal) {
          try {
            runCmd('icacls', [s.dirPath, '/inheritance:e', '/T', '/C']);
            runCmd('icacls', [s.dirPath, '/grant', `${s.account}:(OI)(CI)F`, '/T', '/C']);
            logEvent('info', 'share', `启动自愈：修复共享目录 ACL「${s.shareName}」(${s.dirPath})`);
          } catch (e) {
            logEvent('warn', 'share', `NTFS ACL 自愈跳过「${s.shareName}」: ${e.message}`);
          }
        }
        try {
          const result = ensureSmbShareAccess(s.shareName, s.account);
          if (result.repaired) {
            const action = result.repairMode === 'rebuild' ? '已重建共享并修复' : '已追加授权并修复';
            logEvent('info', 'share', `共享级 ACL ${action}「${s.shareName}」→ ${result.principal}`);
          }
        } catch (e) {
          logEvent('warn', 'share', `共享级 ACL 检查失败「${s.shareName}」: ${e.message}`);
        }
      }
      if (needsNtfsHeal) {
        try {
          settings.aclSelfHealV1 = true;
          saveSettings(settings);
        } catch (e) {
          logEvent('warn', 'share', `启动自愈标记写入失败（下次启动重试）: ${e.message}`);
        }
      }
    } catch (e) {
      logEvent('error', 'share', `启动自愈异常: ${e.message}`);
    }
  }

  /** 建共享（一步带授权 + 回滚） */
  function createShare(shareName, dirPath, account) {
    const grantTarget = normalizeWindowsPrincipal(account, os.hostname());
    try {
      runCmd('net', ['share', `${shareName}=${dirPath}`, `/grant:${grantTarget},FULL`]);
      // net.exe exit 0 is insufficient: affected systems can silently create "BRZ\" empty ACE.
      ensureSmbShareAccess(shareName, grantTarget);
    } catch (e) {
      try {
        runCmd('net', ['share', shareName, '/delete']);
      } catch { /* 回滚失败也不影响主错误抛出 */ }
      throw new Error(`net share 失败 (${shareName}=${dirPath}, ${grantTarget}): ${e.message}`);
    }
    return runCmd('net', ['share', shareName]);
  }

  /** 删共享（不删文件） */
  function removeShare(shareName) {
    runCmd('net', ['share', shareName, '/delete']);
  }

  /**
   * 共享失败时对目录做一次 ACL 诊断（仅当错误像"系统错误 5 / 拒绝访问"才调）
   * 列出关键 ACE + 高亮 DENY 规则 / 缺失 SYSTEM 全权
   */
  function diagnoseShareAccess(dirPath) {
    try {
      const out = runCmd('icacls', [dirPath]);
      const lines = out.split('\n').filter(Boolean);
      const head = lines.slice(0, 20);
      const deny = /(DENY)/i.test(out);
      const sysFull = /SYSTEM:[^,\n]*F/i.test(out);
      const admFull = /BUILTIN\\Administrators:[^,\n]*F|\\Administrators:[^,\n]*F/i.test(out);
      const headTxt = head.map((l) => '  ' + l).join('\n');
      const tips = [];
      if (deny) tips.push('发现 (DENY) 规则 → 该目录对某些账号显式拒绝访问，net share 内部 token 命中会被拒');
      if (!sysFull) tips.push('缺少 SYSTEM: (F) → net share 内部使用 SYSTEM token 创建共享，可能因此被拒');
      if (!admFull) tips.push('缺少 BUILTIN\\Administrators: (F) → 管理员对该目录权限不足');
      const tipTxt = tips.length ? '\n  提示:\n    - ' + tips.join('\n    - ') : '';
      return `ACL 诊断 (${dirPath}):\n${headTxt}${tipTxt}`;
    } catch (e) {
      return 'ACL 诊断失败: ' + (e.message || e);
    }
  }

  /** 删账号 */
  function removeUser(account) {
    try {
      runCmd('net', ['user', account, '/delete']);
    } catch { /* 忽略删除失败 */ }
  }

  function verifyUserCredentials(account, password) {
    const name = String(account || '').trim();
    const pwd = String(password || '');
    if (!name || !pwd) throw new Error('请输入已存在的本地 Windows 用户名和密码');
    const list = runCmd('net', ['user']);
    const localName = name.includes('\\') ? name.split('\\').pop() : name;
    if (!list.toLowerCase().includes(localName.toLowerCase())) {
      throw new Error(`Windows 本地用户不存在：${name}，请先在系统中创建用户`);
    }
    if (IS_WIN) {
      const checkScript =
        `try { ` +
        `  if (Get-Command Get-LocalUser -ErrorAction SilentlyContinue) { ` +
        `    $u = Get-LocalUser -Name ${psString(localName)} -ErrorAction Stop; ` +
        `    if ($u -and -not $u.Enabled) { Write-Output 'IB_DISABLED'; exit 0 } ` +
        `  } ` +
        `  try { ` +
        `    Add-Type -AssemblyName System.DirectoryServices.AccountManagement -ErrorAction Stop; ` +
        `    $ctx = New-Object System.DirectoryServices.AccountManagement.PrincipalContext([System.DirectoryServices.AccountManagement.ContextType]::Machine); ` +
        `    $ok = $ctx.ValidateCredentials(${psString(localName)}, ${psString(pwd)}); ` +
        `    if (-not $ok) { Write-Output 'IB_INVALID'; exit 0 } ` +
        `  } catch { } ` +
        `  Write-Output 'IB_OK' ` +
        `} catch { Write-Output 'IB_SKIP' }`;
      try {
        const result = runCmd('powershell.exe', ['-NoProfile', '-Command', checkScript]);
        if (result.includes('IB_DISABLED')) {
          throw new Error(`Windows 本地账号「${localName}」已被禁用，请先在管理员终端执行 net user ${localName} /active:yes`);
        }
        if (result.includes('IB_INVALID')) {
          throw new Error(`Windows 本地账号「${localName}」密码不正确、账号已锁定或勾选了“下次登录时须更改密码”`);
        }
      } catch (err) {
        if (/已被禁用|密码不正确/.test(String(err.message || ''))) throw err;
      }
    }
    return name;
  }

  return {
    isAdmin,
    grantDir,
    getSmbShareAccess,
    rebuildSmbShareAccess,
    ensureSmbShareAccess,
    healExistingShareAcls,
    createShare,
    removeShare,
    diagnoseShareAccess,
    removeUser,
    verifyUserCredentials,
  };
}

module.exports = {
  createWindowsShareService,
  genPassword,
  cleanShareName,
  toShareName,
  assertLocalPath,
  psString,
};
