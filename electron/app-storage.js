const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { createCredentialStore } = require('../core/credential-store');
const { createTaskJournal } = require('./transfer-journal');

const LOG_BUFFER_MAX = 2000;
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const CACHE_DEFAULTS = { chat: 5120, transfer: 51200, versions: 10240 };

function createAppStorage({ app, BrowserWindow, safeStorage, IS_WIN, logMaxBytes = LOG_MAX_BYTES }) {
  /** 执行系统命令，正确处理 Windows GBK 输出 */
  function runCmd(cmd, args, opts = {}) {
    const res = spawnSync(cmd, args, {
      encoding: 'buffer',
      windowsHide: true,
      timeout: 30000,
      ...opts,
    });
    const decode = (buf) => {
      if (!buf) return '';
      try {
        // Windows 中文系统 cmd 输出为 GBK，macOS 为 UTF-8
        return new TextDecoder(IS_WIN ? 'gbk' : 'utf-8').decode(buf);
      } catch {
        return buf.toString('utf-8');
      }
    };
    const stdout = decode(res.stdout).trim();
    const stderr = decode(res.stderr).trim();
    if (res.error) throw new Error(res.error.message);
    if (res.status !== 0) {
      throw new Error(stderr || stdout || `命令失败(${cmd} ${args.join(' ')})`);
    }
    return stdout;
  }

  // ---------- 数据存储 ----------
  const DATA_DIR = app.getPath('userData');
  const LEGACY_DATA_DIR = path.join(app.getPath('appData'), 'InnerNet 内网共享');
  const LOG_DIR = path.join(DATA_DIR, 'logs');
  const LOG_FILE = path.join(LOG_DIR, 'app.log');
  const LOG_PREV_FILE = path.join(LOG_DIR, 'app.prev.log');

  // ---------- 运行日志（持久化到磁盘，带时间戳，实时推送渲染进程） ----------
  const logBuffer = [];
  let logSeq = 0;

  function loadPersistedLogs() {
    if (!fs.existsSync(LOG_FILE)) return;
    try {
      const lines = fs.readFileSync(LOG_FILE, 'utf-8').split('\n').filter(Boolean);
      const tail = lines.slice(-LOG_BUFFER_MAX);
      for (const line of tail) {
        try {
          const item = JSON.parse(line);
          if (!item || typeof item.message !== 'string') continue;
          const level = item.level === 'error' || item.level === 'warn' ? item.level : 'info';
          logBuffer.push({
            seq: ++logSeq,
            ts: typeof item.ts === 'string' ? item.ts : new Date().toISOString(),
            level,
            source: String(item.source || 'app'),
            message: item.message.slice(0, 4000),
          });
        } catch { /* 跳过损坏行 */ }
      }
    } catch { /* 忽略读取失败 */ }
  }

  function persistLogLine(entry) {
    try {
      fs.mkdirSync(LOG_DIR, { recursive: true });
      try {
        const st = fs.statSync(LOG_FILE);
        if (st.size >= logMaxBytes) {
          fs.renameSync(LOG_FILE, LOG_PREV_FILE);
        }
      } catch (err) {
        if (err.code !== 'ENOENT') return;
      }
      fs.appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n', { encoding: 'utf-8', mode: 0o600 });
    } catch { /* 磁盘异常不影响主流程 */ }
  }

  /** 推送给所有渲染窗口（窗口销毁时跳过） */
  function emitLog(entry) {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) {
        try {
          w.webContents.send('log:event', entry);
        } catch { /* ignore */ }
      }
    }
  }

  /**
   * 记录一条运行日志
   * @param {string} level   info | warn | error
   * @param {string} source  模块/过程名（如 chat / share / mount / sync / app）
   * @param {string} message 日志内容（自动附带 ISO 时间戳）
   */
  function logEvent(level, source, message) {
    const safeLevel = level === 'error' || level === 'warn' ? level : 'info';
    const safeSource = String(source || 'app').slice(0, 40);
    const safeMessage = String(message ?? '').slice(0, 4000);
    const entry = {
      seq: ++logSeq,
      ts: new Date().toISOString(),
      level: safeLevel,
      source: safeSource,
      message: safeMessage,
    };
    logBuffer.push(entry);
    if (logBuffer.length > LOG_BUFFER_MAX) logBuffer.shift();
    persistLogLine({ ts: entry.ts, level: entry.level, source: entry.source, message: entry.message });
    emitLog(entry);
    const fn = safeLevel === 'error' ? console.error : safeLevel === 'warn' ? console.warn : console.log;
    fn(`[${safeSource}] ${safeMessage}`);
  }

  // 0.2.0 起产品名改为 InnerBridge。首次运行时只复制旧目录中尚未迁移的文件，
  // 不删除旧数据，确保 Windows/macOS 上的设备身份、配对、共享和同步配置可延续使用。
  function migrateLegacyUserData() {
    const legacyDir = LEGACY_DATA_DIR;
    if (path.resolve(legacyDir) === path.resolve(DATA_DIR) || !fs.existsSync(legacyDir)) return;
    const entriesToMigrate = [
      'device.json', 'device.json.private.pem', 'shares.json', 'mounts.json', 'settings.json',
      'messages.jsonl', 'chat-images', 'chat-files', 'transfer', 'transfer-history.json',
      'trusted-devices.json', 'host-credentials.json', 'access-log.json', 'wol-targets.json',
      'sync.json', 'sync-tasks.json', 'sync-history.json', 'sync-index', 'Local Storage',
    ];
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      for (const entry of entriesToMigrate) {
        const source = path.join(legacyDir, entry);
        const target = path.join(DATA_DIR, entry);
        if (fs.existsSync(source) && !fs.existsSync(target)) {
          fs.cpSync(source, target, { recursive: true, errorOnExist: false });
        }
      }
    } catch (error) {
      console.warn(`[migration] 旧版用户数据迁移失败，将使用新目录: ${error.message || error}`);
    }
  }
  migrateLegacyUserData();
  loadPersistedLogs();

  /**
   * macOS safeStorage 的钥匙串服务可能随产品名变化。先用旧名称解密旧凭据，再用
   * InnerBridge 名称重新加密到新目录；任一条失败只跳过该条，用户仍可重新配对/填密码。
   */
  function migrateLegacyCredentials() {
    const marker = path.join(DATA_DIR, '.innerbridge-credentials-migrated');
    if (!fs.existsSync(LEGACY_DATA_DIR) || fs.existsSync(marker)) return;
    const names = ['trusted-devices.json', 'host-credentials.json'];
    try {
      const values = new Map();
      app.setName('InnerNet 内网共享');
      for (const name of names) {
        const store = createCredentialStore(path.join(LEGACY_DATA_DIR, name), { safeStorage });
        const entries = [];
        for (const key of store.list()) {
          try { entries.push([key, store.get(key)]); } catch { /* 单条旧凭据不可解密 */ }
        }
        values.set(name, entries);
      }
      app.setName('InnerBridge');
      for (const [name, entries] of values) {
        const store = createCredentialStore(path.join(DATA_DIR, name), { safeStorage });
        for (const [key, value] of entries) store.set(key, value);
      }
      fs.writeFileSync(marker, new Date().toISOString(), { mode: 0o600 });
    } catch (error) {
      console.warn(`[migration] 旧版加密凭据迁移失败: ${error.message || error}`);
    } finally {
      app.setName('InnerBridge');
    }
  }

  const SHARES_FILE = path.join(DATA_DIR, 'shares.json');
  const MOUNTS_FILE = path.join(DATA_DIR, 'mounts.json');
  const CHAT_MESSAGES_FILE = path.join(DATA_DIR, 'messages.jsonl');
  const CHAT_IMAGES_DIR = path.join(DATA_DIR, 'chat-images');
  const CHAT_FILES_DIR = path.join(DATA_DIR, 'chat-files');
  const TRANSFER_DIR = path.join(DATA_DIR, 'transfer');
  const TRANSFER_HISTORY_FILE = path.join(DATA_DIR, 'transfer-history.json');
  const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

  function loadJSON(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch {
      return fallback;
    }
  }
  function saveJSON(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8');
  }
  const loadShares = () => loadJSON(SHARES_FILE, []);
  const saveShares = (s) => saveJSON(SHARES_FILE, s);
  const loadMounts = () => loadJSON(MOUNTS_FILE, []);
  const saveMounts = (mounts) => saveJSON(
    MOUNTS_FILE,
    (Array.isArray(mounts) ? mounts : []).map(({ mounted: _mounted, ...mount }) => mount)
  );

  /**
   * 供局域网同步的共享清单：只保留挂载所需字段。
   * 绝不外发 password 与 dirPath —— 轻量 API 走明文 HTTP，口令一旦出网等于明文泄露。
   */
  const shareManifestForSync = () =>
    loadShares().map((s) => ({
      shareName: s.shareName,
      account: s.account || '',
    }));

  const loadSettings = () => loadJSON(SETTINGS_FILE, {});
  const saveSettings = (s) => saveJSON(SETTINGS_FILE, s);

  let cacheLimits = CACHE_DEFAULTS;
  const loadCacheLimits = () => {
    cacheLimits = {
      ...CACHE_DEFAULTS,
      ...Object.fromEntries(Object.entries(loadSettings().cacheLimits || {}).filter(([key, value]) =>
        Object.hasOwn(CACHE_DEFAULTS, key) && Number.isSafeInteger(value) && value >= 0 && value <= 1048576)),
    };
    return cacheLimits;
  };
  const getCacheLimits = () => cacheLimits;
  const setCacheLimits = (next) => { cacheLimits = next; };
  const cacheLimit = (key) => cacheLimits[key] * 1024 * 1024;

  const normalizeAutoReceive = (raw) => {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [deviceId, rule] of Object.entries(raw)) {
      const id = String(deviceId || '').trim();
      if (!id || !rule || typeof rule !== 'object') continue;
      const dir = rule.dir ? path.resolve(String(rule.dir)) : '';
      let maxSizeMB = 500;
      if (rule.maxSizeMB !== undefined && rule.maxSizeMB !== null && rule.maxSizeMB !== '') {
        const parsed = Math.floor(Number(rule.maxSizeMB));
        maxSizeMB = Number.isFinite(parsed) ? Math.max(0, Math.min(102400, parsed)) : 500;
      }
      out[id] = {
        enabled: Boolean(rule.enabled && dir),
        dir,
        maxSizeMB,
      };
    }
    return out;
  };

  const transferSettings = () => {
    const settings = loadSettings();
    const rawSpeed = Number(settings.transferSpeedLimitMBps);
    const speedLimitMBps = Number.isFinite(rawSpeed) && rawSpeed > 0 ? Math.min(1000, rawSpeed) : 0;
    return {
      compressFolders: settings.transferCompressFolders === true,
      cacheDir: path.resolve(String(settings.transferCacheDir || TRANSFER_DIR)),
      speedLimitMBps,
      autoResume: settings.transferAutoResume !== false,
      autoReceive: normalizeAutoReceive(settings.transferAutoReceive),
    };
  };

  function transferJournal(direction) {
    if (!safeStorage.isEncryptionAvailable()) return null;
    return createTaskJournal(path.join(DATA_DIR, 'transfer-sessions', direction), {
      pattern: direction === 'chat' ? /^attachment_[a-z0-9-]{8,64}$/i : undefined,
      seal: (text) => safeStorage.encryptString(text),
      unseal: (bytes) => safeStorage.decryptString(bytes),
    });
  }

  return {
    runCmd,
    LOG_BUFFER_MAX,
    logBuffer,
    emitLog,
    logEvent,
    DATA_DIR,
    LEGACY_DATA_DIR,
    LOG_DIR,
    LOG_FILE,
    SHARES_FILE,
    MOUNTS_FILE,
    CHAT_MESSAGES_FILE,
    CHAT_IMAGES_DIR,
    CHAT_FILES_DIR,
    TRANSFER_DIR,
    TRANSFER_HISTORY_FILE,
    SETTINGS_FILE,
    CACHE_DEFAULTS,
    migrateLegacyUserData,
    migrateLegacyCredentials,
    loadJSON,
    saveJSON,
    loadShares,
    saveShares,
    loadMounts,
    saveMounts,
    shareManifestForSync,
    loadSettings,
    saveSettings,
    transferSettings,
    normalizeAutoReceive,
    transferJournal,
    loadCacheLimits,
    getCacheLimits,
    setCacheLimits,
    cacheLimit,
  };
}

module.exports = { createAppStorage, CACHE_DEFAULTS, LOG_BUFFER_MAX };
