/**
 * 文件同步的编排层（多任务版）：任务列表、主从角色、目录监听、同步周期、失败补偿、状态上报。
 *
 * 语义：
 * - 一次配置 = 一条同步任务（同步信息）。启动/停止/立即同步/清空索引/忽略规则都是对某条任务的操作。
 * - 运行中的任务不可修改配置（updateTask 拒绝），必须先停止。
 * - 支持多条任务并存：多个主端任务各自监听各自目录；多个从端任务共享一个监听端口（按 taskId 路由）。
 * - 单向主从：主端是唯一事实来源。主端变更推给从端，主端删除的文件在从端移入回收区（可恢复），
 *   从端多出来的文件也在全量校验轮被清进回收区。不做双向合并 —— 主端永远赢，这是刻意的设计取舍。
 * - 停止联动：主端停止任务时主动通知从端；从端停止后主端下一次连接会收到 409「对端已停止」。
 * - 失败补偿：推送失败（重试耗尽）的文件在索引中保留旧快照，下一轮 diff 自动重推。
 */
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { fileJob } = require('./file-jobs');
const { peerFetch } = require('./peer-transport');
const { taskManager, createTaskId } = require('../core/task-manager.mjs');
const { shouldHash, verifyPlan } = require('./sync-integrity');
const { hashFile } = require('../core/transfer');
const { createChallenge, signRequest } = require('../core/light-auth');
const {
  DEFAULT_CHUNK_SIZE, DEFAULT_TRASH_RETENTION_DAYS, TRASH_DIR,
  backoffMs, buildIgnoreMatcher, carryFailures, computePlan, fullSyncPlan, isInternalPath, normalizeRelPath,
  toIndex,
} = require('../core/sync-engine');

const HISTORY_LIMIT = 100;
const FILE_DETAILS_LIMIT = 30;

const DEFAULT_TASK = {
  name: '',
  role: 'master', // master | slave
  localRoot: '',
  pairKey: '', // 跨端配对码：两端靠它关联同一条同步（主端自动生成，从端填主端显示的码）
  peerDeviceId: '',
  peerAddress: '',
  peerPort: 7892,
  trashRetentionDays: DEFAULT_TRASH_RETENTION_DAYS,
  chunkSize: DEFAULT_CHUNK_SIZE,
  debounceMs: 800,
  syncMode: 'smart',
  fullScanMs: 300000,
  maxAttempts: 3,
  ignore: '', // 换行分隔的 gitignore 风格忽略规则
  batchReviewLimit: 20,
  batchReview: null,
  cleanupIgnoredOnSlave: false, // false=从端保留排除项；true=视为失效并移入从端回收区
  peerLinkedAt: null, // 主端成功访问从端任务后写入；已关联时不再重复发送邀请
  enabled: false,
};

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmp, file);
}

async function readChunk(abs, index, chunkSize, size) {
  const start = index * chunkSize;
  const length = Math.min(chunkSize, size - start);
  const buf = Buffer.alloc(length);
  const fd = await fs.promises.open(abs, 'r');
  try {
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await fd.read(buf, offset, length - offset, start + offset);
      if (!bytesRead) throw new Error('读取期间源文件已变化');
      offset += bytesRead;
    }
  } finally {
    await fd.close();
  }
  return buf;
}

function normalizeTask(raw) {
  const task = { ...DEFAULT_TASK, ...raw };
  task.role = task.role === 'slave' ? 'slave' : 'master';
  if (!['fast', 'smart', 'strict'].includes(task.syncMode)) task.syncMode = 'smart';
  task.enabled = Boolean(task.enabled);
  task.cleanupIgnoredOnSlave = Boolean(task.cleanupIgnoredOnSlave);
  const limit = Number(task.batchReviewLimit);
  task.batchReviewLimit = Number.isSafeInteger(limit) && limit >= 0 && limit <= 10000 ? limit : DEFAULT_TASK.batchReviewLimit;
  return task;
}

function createSyncService({
  dataDir,
  deviceId,
  deviceName = '',
  privateKeyPath,
  port: syncPort = 7892,
  startServer,
  lookupTrustedPublicKey,
  logEvent = () => {},
  onState = () => {},
  onAccess = () => {},
  quotaBytes = () => 0,
} = {}) {
  const tasksFile = path.join(dataDir, 'sync-tasks.json');
  const legacyConfigFile = path.join(dataDir, 'sync.json'); // 旧版单任务配置，用于一次性迁移
  const indexDir = path.join(dataDir, 'sync-index');
  const indexFile = (taskId) => path.join(indexDir, `${taskId}.json`);

  // ---------- 任务存储（含旧版单任务迁移） ----------

  function loadTasks() {
    if (fs.existsSync(tasksFile)) {
      const data = loadJson(tasksFile, { tasks: [] });
      return (data.tasks || []).map(normalizeTask);
    }
    // 一次性迁移：旧版 sync.json 的单任务配置 → 一条任务
    const legacy = loadJson(legacyConfigFile, null);
    if (legacy && (legacy.role === 'master' || legacy.role === 'slave')) {
      const task = normalizeTask({
        ...legacy,
        id: newTaskId(),
        name: '迁移的同步任务',
        localRoot: legacy.role === 'master' ? legacy.masterRoot : legacy.slaveRoot,
        enabled: true,
      });
      saveJson(tasksFile, { tasks: [task] });
      logEvent('info', 'sync', '已将旧版单任务同步配置迁移为任务列表');
      return [task];
    }
    return [];
  }

  function newTaskId() {
    return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  }

  /** 6 位跨端配对码（去掉易混淆字符） */
  function newPairKey() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i += 1) code += alphabet[Math.floor(Math.random() * alphabet.length)];
    return code;
  }

  let tasks = loadTasks();
  const persistTasks = () => saveJson(tasksFile, { tasks });

  // ---------- 运行时（每条主端任务独立） ----------

  const runtimes = new Map(); // taskId -> { watcher, debounceTimer, pollTimer, cycleRunning, cycleQueued, index, status, history }
  const historyFile = path.join(dataDir, 'sync-history.json');
  const savedHistory = loadJson(historyFile, {});
  for (const task of tasks) {
    const entries = savedHistory?.[task.id];
    if (Array.isArray(entries)) runtimeFor(task.id).history = entries.slice(0, FILE_DETAILS_LIMIT);
  }
  let historyTimer;
  function flushHistory() {
    clearTimeout(historyTimer);
    historyTimer = null;
    const rows = tasks.map(({ id }) => [id, runtimes.get(id)?.history.slice(0, FILE_DETAILS_LIMIT) || []]);
    try { saveJson(historyFile, Object.fromEntries(rows)); }
    catch (error) { logEvent('warn', 'sync', '无法保存同步历史：' + error.message); }
  }

  const previews = new Map();
  const previewJobs = new Map();
  let slaveServer = null; // 所有从端任务共享一个监听端口

  function freshStatus() {
    return { started: false, running: false, lastSyncAt: null, lastError: null, currentFile: '', fileCount: 0, pending: 0, pendingRetry: 0, retryFiles: [], peerStopped: false };
  }

  function runtimeFor(taskId) {
    let rt = runtimes.get(taskId);
    if (!rt) {
      rt = { watcher: null, debounceTimer: null, pollTimer: null, cycleRunning: false, cycleQueued: false, index: null, status: freshStatus(), history: [] };
      runtimes.set(taskId, rt);
    }
    return rt;
  }

  function loadIndex(taskId) {
    const rt = runtimeFor(taskId);
    if (rt.index === null) rt.index = loadJson(indexFile(taskId), {});
    return rt.index;
  }

  function pushHistory(taskId, entry) {
    const rt = runtimeFor(taskId);
    if (!historyTimer) historyTimer = setTimeout(flushHistory, 1000);
    rt.history.unshift({ ...entry, at: new Date().toISOString() });
    if (rt.history.length > HISTORY_LIMIT) rt.history = rt.history.slice(0, HISTORY_LIMIT);
  }

  function emitState(extra = {}) {
    try {
      onState({ ...getState(), ...extra });
    } catch {
      /* 推送失败不影响同步 */
    }
  }

  async function inviteTask(taskId) {
    const task = findTask(taskId);
    if (!task) return { ok: false, error: '同步任务不存在' };
    if (task.role !== 'master') return { ok: false, error: '只有主端任务可以邀请从端' };
    if (task.peerLinkedAt) return { ok: false, reason: 'ALREADY_LINKED', error: '该任务已与从端建立有效关联，无需重复邀请' };
    if (!task.peerAddress || !task.peerDeviceId) return { ok: false, error: '未指定从端设备' };
    try {
      const result = await post(task, '/api/sync/invite', {
        invite: {
          taskName: task.name || '同步任务',
          pairKey: task.pairKey,
          peerDeviceName: deviceName,
          peerPort: slaveServer?.port || syncPort,
        },
      });
      logEvent('info', 'sync', `已向从端发送同步任务邀请「${task.name || '未命名任务'}」`);
      return { ok: true, delivered: true, ...result };
    } catch (error) {
      logEvent('warn', 'sync', `同步任务已创建，但邀请从端失败：${error.message}`);
      return { ok: false, delivered: false, error: error.message };
    }
  }

  function getState() {
    return {
      tasks: tasks.map((task) => {
        const rt = runtimes.get(task.id);
        return {
          ...task,
          status: { ...(rt ? rt.status : freshStatus()), initializing: Boolean(rt?.initializing), review: task.batchReview },
          history: rt ? rt.history.slice(0, FILE_DETAILS_LIMIT) : [],
        };
      }),
      serverPort: slaveServer ? slaveServer.port : null,
    };
  }

  const findTask = (id) => tasks.find((t) => t.id === id) || null;

  function roleSwapError(message, status = 409) { return Object.assign(new Error(message), { status }); }

  function finishRoleSwap(task, nextRole, requestId) {
    slaveServer?.dropTaskSessions?.(task.id);
    stopRuntime(task.id);
    task.role = nextRole;
    task.batchReview = null;
    task.lastRoleSwapId = requestId;
    task.pendingRoleSwap = null;
    task.peerLinkedAt = null;
    const rt = runtimeFor(task.id);
    rt.index = {};
    rt.status = freshStatus();
    persistIndex(task.id, {});
    persistTasks();
    pushHistory(task.id, { kind: 'role', ok: true, message: `已切换为${nextRole === 'master' ? '主端' : '从端'}，请检查目录后手动启动` });
    emitState();
  }

  function acceptRoleSwap(body) {
    const task = tasks.find((t) => t.pairKey && t.pairKey === body.pairKey);
    if (!task) throw roleSwapError('找不到对应的同步任务', 404);
    if (!task.peerDeviceId || task.peerDeviceId !== body.requesterId) throw roleSwapError('该设备不是任务指定的对端', 403);
    const { requestId, expectedRole, nextRole } = body;
    if (!/^swap_[a-f0-9]{32}$/.test(String(requestId || '')) || !['master', 'slave'].includes(nextRole) || expectedRole !== (nextRole === 'master' ? 'slave' : 'master')) throw roleSwapError('角色交换参数无效', 400);
    // 断网丢失响应后，可用同一操作 ID 重试，不会再次翻转角色。
    if (task.lastRoleSwapId === requestId && task.role === nextRole) return { ok: true, role: task.role, requestId };
    if (task.enabled || runtimeFor(task.id).cycleRunning) throw roleSwapError('对端任务仍在运行，请先停止两端任务并等待当前同步结束');
    if (task.pendingRoleSwap || task.role !== expectedRole) throw roleSwapError('对端角色已变更或也在交换，请先完成原操作');
    finishRoleSwap(task, nextRole, requestId);
    emitState({ notice: { type: 'sync-role-swapped', eventId: requestId, taskId: task.id, taskName: task.name, message: `任务「${task.name}」已交换主从。请检查两端目录后手动启动。` } });
    return { ok: true, role: task.role, requestId };
  }

  async function swapRoles(id) {
    const task = findTask(id);
    if (!task) throw new Error('同步任务不存在');
    assertStopped(task);
    if (!task.pairKey || !task.peerDeviceId || !task.peerAddress) throw new Error('请先配置两端相同的配对码及对端设备');
    if (!task.pendingRoleSwap) {
      task.pendingRoleSwap = { requestId: `swap_${crypto.randomBytes(16).toString('hex')}`, fromRole: task.role, toRole: task.role === 'master' ? 'slave' : 'master' };
      persistTasks();
      emitState();
    }
    const pending = task.pendingRoleSwap;
    try {
      const result = await post(task, '/api/sync/swap-role', { requestId: pending.requestId, expectedRole: pending.toRole, nextRole: pending.fromRole });
      if (!result.ok || result.requestId !== pending.requestId || result.role !== pending.fromRole) throw new Error('对端角色确认无效，请重试交换');
      finishRoleSwap(task, pending.toRole, pending.requestId);
      return { ok: true };
    } catch (error) {
      // 明确的拒绝代表对端未修改角色；网络状态未知时保留操作，禁止启动并允许重试。
      if ([400, 403, 404, 409].includes(error.status) && !pending.uncertain) task.pendingRoleSwap = null;
      else pending.uncertain = true;
      persistTasks();
      emitState();
      throw error;
    }
  }

  // ---------- 主端：与从端通信 ----------

  function baseUrl(task) {
    const port = Number(task.peerPort) || 7892;
    return `http://${task.peerAddress}:${port}`;
  }

  async function post(task, url, payload, signal) {
    // 统一注入跨端关联键：从端按 pairKey（或兜底 taskId）匹配本端任务
    const requestBody = { ...payload, taskId: task.id, pairKey: task.pairKey || task.id };
    requestBody.requesterId = deviceId;
    const challengeResponse = await peerFetch(`${baseUrl(task)}/api/sync/challenge`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: signal ? globalThis.AbortSignal.any([signal, globalThis.AbortSignal.timeout(30000)]) : globalThis.AbortSignal.timeout(30000),
      body: JSON.stringify({ requesterId: deviceId }),
    });
    const challenge = await challengeResponse.json();
    if (!challengeResponse.ok) throw Object.assign(new Error(challenge.error || '获取挑战失败'), { status: challengeResponse.status });
    const signed = signRequest(challenge, fs.readFileSync(privateKeyPath, 'utf8'), 'POST', url, requestBody);
    const response = await peerFetch(`${baseUrl(task)}${url}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...requestBody, signed }),
      signal: signal ? globalThis.AbortSignal.any([signal, globalThis.AbortSignal.timeout(300000)]) : globalThis.AbortSignal.timeout(30000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(body.error || `请求失败（${response.status}）`);
      error.status = response.status;
      throw error;
    }
    return body;
  }

  /** 停止通知（fire-and-forget）：通知失败不影响本端停止 */
  async function notifyPeer(task, event) {
    try {
      await post(task, '/api/sync/notify', { taskId: task.id, event });
    } catch (error) {
      logEvent('warn', 'sync', `通知对端（${event}）失败：${error.message}`);
    }
  }

  function cyclePost(task, url, payload) {
    const job = taskManager.get(createTaskId('sync', task.id));
    const send = () => post(task, url, payload, job.signal);
    // A lost commit response cannot be distinguished from a completed write.
    if (url.endsWith('/commit') || url.endsWith('/begin')) return send();
    return job.retry(send, { attempts: task.maxAttempts, delay: backoffMs });
  }

  function assertTaskActive(task) {
    if (!task.enabled && !runtimes.get(task.id)?.initializing) throw Object.assign(new Error('任务已停止，本轮中止'), { cancelled: true });
  }

  async function pushOne(task, rel, expected) {
    assertTaskActive(task);
    const abs = path.join(task.localRoot, rel);
    const stat = await fs.promises.stat(abs);
    const size = stat.size;
    const sha256 = await hashFile(abs);
    if (expected && sha256 !== expected) throw new Error('源文件内容已变更，请重新预览');
    assertTaskActive(task);
    const begin = await cyclePost(task, '/api/sync/begin', {
        taskId: task.id, path: rel, size, mtimeMs: Math.round(stat.mtimeMs), sha256, chunkSize: Number(task.chunkSize) || DEFAULT_CHUNK_SIZE,
      });
    const transferId = begin.transferId;
    const chunkSize = Number(task.chunkSize) || DEFAULT_CHUNK_SIZE;
    for (let i = 0; i < begin.chunkCount; i += 1) {
      assertTaskActive(task);
      const buf = await readChunk(abs, i, chunkSize, size);
      const result = await cyclePost(task, '/api/sync/chunk', {
          taskId: task.id, transferId, index: i, data: buf.toString('base64'),
        });
      if (!result.ok) throw new Error(`分块 ${i} 未被接受`);
    }
    assertTaskActive(task);
    const commit = await cyclePost(task, '/api/sync/commit', { taskId: task.id, transferId });
    return commit;
  }

  function taskConfigDigest(task) {
    const config = { ...task };
    delete config.enabled;
    delete config.peerLinkedAt;
    delete config.batchReview;
    return crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex');
  }

  function diffPreviewSnapshots(prev, next) {
    if (!prev || !next) return { files: [], configChanged: false };
    const changed = new Map();
    const record = (side, filePath, reason) => {
      const key = `${side}:${filePath}`;
      if (!changed.has(key)) changed.set(key, { path: filePath, side, reason });
    };
    const compareMaps = (side, beforeMap, afterMap, beforeHashes, afterHashes) => {
      for (const [rel, meta] of beforeMap) {
        const current = afterMap.get(rel);
        if (!current) {
          record(side, rel, 'missing');
        } else if (
          current.size !== meta.size ||
          current.mtimeMs !== meta.mtimeMs ||
          (beforeHashes && afterHashes && beforeHashes.has(rel) && afterHashes.has(rel) && beforeHashes.get(rel) !== afterHashes.get(rel))
        ) {
          record(side, rel, 'modified');
        }
      }
      for (const rel of afterMap.keys()) {
        if (!beforeMap.has(rel)) record(side, rel, 'added');
      }
    };
    const toRemoteMap = (list) => new Map((list || []).map((file) => [file.path, file]));
    compareMaps('local', prev.current, next.current, prev.hashes, next.hashes);
    compareMaps('remote', toRemoteMap(prev.remote), toRemoteMap(next.remote), null, null);
    const files = [...changed.values()]
      .sort((a, b) => a.side === b.side ? a.path.localeCompare(b.path) : a.side.localeCompare(b.side))
      .slice(0, 200);
    return { files, configChanged: prev.configDigest !== next.configDigest };
  }

  function createChangeError(message, diff) {
    const error = new Error(message);
    error.code = 'SYNC_SOURCE_CHANGED';
    error.changedFiles = diff?.files || [];
    error.configChanged = Boolean(diff?.configChanged);
    return error;
  }

  function planFingerprint(task, index, current, remote, hashes) {
    const config = { ...task };
    delete config.enabled;
    delete config.peerLinkedAt;
    delete config.batchReview;
    return crypto.createHash('sha256').update(JSON.stringify({
      task: config, index, hashes: hashes && [...hashes], current: [...current].sort(), remote: [...remote].sort((a, b) => a.path.localeCompare(b.path)),
    })).digest('hex');
  }

  function targetPlan(current, index, response, ignore, full = true) {
    const remote = response.files;
    const existing = new Set(remote.map((file) => file.path));
    const plan = full ? fullSyncPlan(current, index, remote, ignore, true) : computePlan(current, index, ignore, true);
    const push = new Set(plan.toPush);
    const renamed = new Set();
    for (const file of remote) {
      if (!file.alias || !current.has(file.alias)) continue;
      existing.add(file.alias);
      renamed.add(file.path);
      // A volume may always return decomposed names. Avoid rewriting them every poll.
      if (file.path.normalize() === file.alias.normalize() && !computePlanForFile(file, current.get(file.alias), index[file.alias])) {
        push.delete(file.alias);
      } else push.add(file.alias);
    }
    const trash = plan.toTrash.filter((rel) => existing.has(rel) && !renamed.has(rel));
    if (!response.checkedAliases && trash.length) throw new Error('请升级从端后再执行回收');
    return { toPush: [...push].sort(), toTrash: trash, existing };
  }

  function computePlanForFile(peer, meta, prev) {
    return !prev || prev.size !== meta.size || prev.mtimeMs !== meta.mtimeMs ||
      peer.size !== meta.size || Math.abs(peer.mtimeMs - meta.mtimeMs) > 2000;
  }

  async function buildPreview(task, signal) {
    if (task.role !== 'master') throw new Error('仅主端可预览同步变更');
    if (task.pendingRoleSwap || runtimeFor(task.id).cycleRunning) throw new Error('请等待角色交换或当前同步结束后预览');
    const rt = runtimeFor(task.id);
    let lastProgressEmit = 0;
    const setPreviewProgress = (phase, done = 0, total = 0, force = false) => {
      rt.status.preview = { phase, done, total };
      const now = Date.now();
      if (force || now - lastProgressEmit >= 150) {
        lastProgressEmit = now;
        emitState();
      }
    };
    try {
      setPreviewProgress('scanning', 0, 0, true);
      const matcher = buildIgnoreMatcher(task.ignore);
      const ignoreFilter = task.cleanupIgnoredOnSlave ? null : matcher;
      const current = await fileJob('scan', { root: task.localRoot, ignore: task.ignore }, signal);
      const index = loadIndex(task.id);
      setPreviewProgress('listing', 0, 0, true);
      const response = await post(task, '/api/sync/preview-list', {
        sourcePaths: [...current.keys()],
        ...(ignoreFilter && task.ignore ? { ignore: task.ignore } : {}),
      }, signal);
      if (!Array.isArray(response.files)) throw new Error('对端预览响应无效，请升级两端应用');
      // 兼容旧版从端：即便对端未按 ignore 跳过扫描，主端也在比对与校验前剔除被忽略的排除项。
      const remote = ignoreFilter ? response.files.filter((file) => !ignoreFilter(file.path, false)) : response.files;
      const plan = targetPlan(current, index, { ...response, files: remote }, ignoreFilter || (() => false));
      const batchSize = Number(response.maxHashBatch) || 32;
      if (task.syncMode !== 'fast') {
        await verifyPlan(task, current, remote, plan, post, signal, (done, total) => {
          setPreviewProgress('verifying', done, total, done >= total || done === 0);
        }, { batchSize });
      }
      const existing = plan.existing;
      const additions = plan.toPush.filter((rel) => !existing.has(rel));
      const overwrites = plan.toPush.filter((rel) => existing.has(rel));
      const fingerprint = planFingerprint(task, index, current, remote, plan.hashes);
      const snapshot = { current, remote, hashes: plan.hashes || null, configDigest: taskConfigDigest(task) };
      return { additions, overwrites, trash: plan.toTrash, fingerprint, _snapshot: snapshot };
    } finally {
      rt.status.preview = null;
      emitState();
    }
  }

  async function checkIntegrity(id) {
    const task = findTask(id);
    if (!task || task.role !== 'master') throw new Error('仅主端可校验同步内容');
    const runtime = runtimeFor(id);
    if (runtime.cycleRunning || runtime.integrity) throw new Error('请等待当前同步或校验结束');
    const controller = new globalThis.AbortController();
    runtime.integrity = controller;
    try {
      const preview = await post(task, '/api/sync/preview-list', {}, controller.signal);
      if (!Array.isArray(preview.files)) throw new Error('对端不支持内容校验，请升级两端应用');
      const remote = new Set(preview.files.map((file) => normalizeRelPath(file.path)));
      const current = await fileJob('scan', { root: task.localRoot, ignore: task.ignore }, controller.signal);
      const common = [...current.keys()].filter((rel) => remote.has(rel));
      let differences = 0;
      const paths = [];
      for (let offset = 0; offset < common.length; offset += 32) {
        controller.signal.throwIfAborted();
        if (findTask(id) !== task) throw new Error('任务配置已变更');
        const batch = common.slice(offset, offset + 32);
        const [local, peer] = await Promise.all([
          fileJob('hashes', { root: task.localRoot, paths: batch }, controller.signal),
          post(task, '/api/sync/content-hashes', { paths: batch }, controller.signal),
        ]);
        if (!Array.isArray(peer.files) || peer.files.length !== batch.length) throw new Error('对端校验响应无效，请升级两端应用');
        controller.signal.throwIfAborted();
        for (const [index, entry] of local.entries()) {
          if (peer.files[index]?.path !== entry.path) throw new Error('对端校验响应无效');
          if (entry.sha256 && entry.sha256 === peer.files[index].sha256) continue;
          differences += 1;
          if (paths.length < 200) paths.push(entry.path);
        }
      }
      return { checked: common.length, differences, paths };
    } finally {
      runtime.integrity = null;
    }
  }

  async function previewTask(id) {
    const task = findTask(id);
    if (!task) throw new Error('同步任务不存在');
    if (previewJobs.has(id)) throw new Error('该任务正在生成预览');
    const controller = new globalThis.AbortController();
    previewJobs.set(id, controller);
    try {
      const result = await buildPreview(task, controller.signal);
      controller.signal.throwIfAborted();
      if (findTask(id) !== task) throw new Error('任务配置已变更，请重新预览');
      const token = crypto.randomBytes(24).toString('hex');
      const { _snapshot, ...publicResult } = result;
      previews.set(id, { token, fingerprint: result.fingerprint, snapshot: _snapshot, expiresAt: Date.now() + 300000 });
      return { ...publicResult, token, taskId: id, taskName: task.name };
    } finally { previewJobs.delete(id); }
  }

  async function runReviewed(id, token, start) {
    const task = findTask(id);
    if (!task) throw new Error('同步任务不存在');
    if (start && task.role === 'slave') return startTask(id);
    const approved = previews.get(id);
    if (!approved || approved.token !== token || approved.expiresAt <= Date.now()) throw new Error('预览已过期，请重新预览');
    previews.delete(id);
    if (start) {
      assertStopped(task);
      const rt = runtimeFor(id);
      const startup = new globalThis.AbortController();
      rt.initializing = startup;
      emitState();
      try {
        const latest = await buildPreview(task, startup.signal);
        if (rt.initializing !== startup || findTask(id) !== task || latest.fingerprint !== approved.fingerprint) {
          throw createChangeError('目录或任务配置已变更，请重新预览后确认', diffPreviewSnapshots(approved.snapshot, latest._snapshot));
        }
        const result = await runCycle(id, { fullScan: true, reason: 'start', approved: approved.fingerprint, approvedSnapshot: approved.snapshot });
        if (!rt.initializing || !result.ok || result.failed || result.skipped || result.queued) {
          if (result.code === 'SYNC_SOURCE_CHANGED') {
            const err = new Error(result.error || '首次同步未完成，请重新预览');
            err.code = result.code;
            err.changedFiles = result.changedFiles || [];
            err.configChanged = Boolean(result.configChanged);
            throw err;
          }
          throw new Error(result.error || '首次同步未完成，请重新预览');
        }
        rt.status = { ...rt.status, started: true };
        startWatcher(task);
        startPolling(task);
        return startTask(id);
      } finally {
        if (rt.initializing === startup) {
          rt.initializing = null;
          if (!task.enabled) stopRuntime(id);
        }
        emitState();
      }
    }
    const latest = await buildPreview(task);
    if (findTask(id) !== task || latest.fingerprint !== approved.fingerprint) {
      throw createChangeError('目录或任务配置已变更，请重新预览后确认', diffPreviewSnapshots(approved.snapshot, latest._snapshot));
    }
    return runCycle(id, { fullScan: true, reason: 'reviewed', approved: approved.fingerprint, approvedSnapshot: approved.snapshot });
  }

  function startTask(id) {
    const task = findTask(id);
    if (!task) throw new Error('同步任务不存在');
    if (task.pendingRoleSwap) throw new Error('角色交换待确认，请先重试完成交换');
    if (runtimeFor(id).restoring) throw new Error('正在恢复历史版本');
    task.enabled = true;
    persistTasks();
    emitState();
    return apply();
  }

  // ---------- 主端：一轮同步 ----------

  async function runCycle(taskId, { fullScan = false, reason = 'manual', approved, approvedSnapshot } = {}) {
    const task = findTask(taskId);
    if (!task) return { ok: false, reason: 'NO_TASK', error: '同步任务不存在' };
    if (task.role !== 'master') return { ok: false, reason: 'NOT_MASTER', error: '仅主端任务可执行同步' };
    if (!task.enabled && !(approved && runtimeFor(taskId).initializing)) return { ok: false, reason: 'TASK_STOPPED', error: '该同步任务未启动' };
    if (task.batchReview && !approved) return { ok: false, reason: 'REVIEW_REQUIRED', error: '批量同步变更待确认' };
    const rt = runtimeFor(taskId);
    if (rt.integrity) return { ok: false, error: '正在校验文件内容，请稍后同步' };
    if (rt.cycleRunning) { rt.cycleQueued = true; return { ok: true, queued: true }; }
    const job = taskManager.begin(createTaskId('sync', taskId), {
      state: 'running',
      kind: 'sync',
      name: task.name || taskId,
    });
    rt.cycleRunning = true;
    rt.scanController = job.controller;
    let outcome = 'error';
    rt.status = { ...rt.status, running: true, currentFile: '', peerStopped: false };

    const summary = { pushed: 0, trashed: 0, failed: 0, skipped: 0, fullScan, reason };
    const failedRels = [];
    const retryFiles = [];
    try {
      if (!task.localRoot) throw new Error('本端目录未配置');
      if (!task.peerAddress || !task.peerDeviceId) throw new Error('未指定从端设备');

      const matcher = buildIgnoreMatcher(task.ignore);
      const ignoreFilter = task.cleanupIgnoredOnSlave ? null : matcher;
      const ignoredDeletionFilter = ignoreFilter || (() => false);
      const scan = () => fileJob('scan', { root: task.localRoot, ignore: task.ignore }, rt.scanController.signal);
      let current = await scan();
      assertTaskActive(task);
      const index = loadIndex(taskId);
      let plan = computePlan(current, index, ignoredDeletionFilter);
      const limit = task.batchReviewLimit;
      let remoteFiles = [];
      const verify = shouldHash(task.syncMode, reason, rt.status.lastVerifiedAt);
      if (verify || fullScan || plan.toPush.length || plan.toTrash.length) {
        const remote = await cyclePost(task, '/api/sync/list', {
          taskId,
          sourcePaths: [...current.keys()],
          ...(ignoreFilter && task.ignore ? { ignore: task.ignore } : {}),
        });
        assertTaskActive(task);
        if (!Array.isArray(remote.files)) throw new Error('对端同步清单无效');
        remoteFiles = ignoreFilter ? remote.files.filter((file) => !ignoreFilter(file.path, false)) : remote.files;
        if (approved) current = await scan();
        plan = targetPlan(current, index, { ...remote, files: remoteFiles }, ignoredDeletionFilter, fullScan || verify);
        if (verify) {
          const batchSize = Number(remote.maxHashBatch) || 32;
          await verifyPlan(task, current, remoteFiles, plan, cyclePost, rt.scanController.signal, (done, total) => {
            job.update({ state: 'verifying', done, total });
            rt.status.verification = { done, total };
            emitState();
          }, { batchSize });
          rt.status.verification = null;
          assertTaskActive(task);
        }
        if (fullScan) summary.extras = plan.toTrash.length;
        if (!task.peerLinkedAt) {
          task.peerLinkedAt = new Date().toISOString();
          persistTasks();
        }
      }

      if (approved && approved !== planFingerprint(task, index, current, remoteFiles, plan.hashes)) {
        const nextSnapshot = { current, remote: remoteFiles, hashes: plan.hashes || null, configDigest: taskConfigDigest(task) };
        throw createChangeError('目录或任务配置已变更，请重新预览后确认', diffPreviewSnapshots(approvedSnapshot, nextSnapshot));
      }
      const toTrash = plan.toTrash;
      if (!approved && limit > 0 && plan.toPush.length + toTrash.length >= limit) {
        const existing = plan.existing;
        const overwrites = plan.toPush.filter((rel) => existing.has(rel)).length;
        if (overwrites + toTrash.length >= limit) {
          task.batchReview = { overwrites, trash: toTrash.length, limit };
          persistTasks();
          rt.status = { ...rt.status, lastError: null };
          pushHistory(taskId, { kind: 'cycle', ok: true, message: `批量变更待确认：覆盖 ${overwrites}，回收 ${toTrash.length}` });
          return { ...summary, ok: false, reason: 'REVIEW_REQUIRED', error: '批量同步变更待确认' };
        }
      }

      for (const [position, rel] of plan.toPush.entries()) {
        // 停止联动：任务被停止时立刻中止本轮，不再继续推送
        assertTaskActive(task);
        job.update({ state: 'sending', done: position, total: plan.toPush.length });
        rt.status = { ...rt.status, currentFile: rel, pending: plan.toPush.length - position };
        emitState();
        try {
          await pushOne(task, rel, plan.hashes?.get(rel));
          summary.pushed += 1;
          pushHistory(taskId, { kind: 'push', path: rel, ok: true });
        } catch (error) {
          if (error.cancelled) throw error;
          // 文件在读取瞬间被删/被占：记一笔，下轮再试，不让整轮崩掉
          if (!fs.existsSync(path.join(task.localRoot, rel))) {
            summary.skipped += 1;
            pushHistory(taskId, { kind: 'push', path: rel, ok: false, message: '文件已不存在，跳过' });
            continue;
          }
          if (error.status === 409) {
            // 对端已停止：整轮中断，保留索引等待补偿
            pushHistory(taskId, { kind: 'cycle', ok: false, message: `对端已停止同步任务：${error.message}` });
            throw error;
          }
          summary.failed += 1;
          failedRels.push(rel);
          const entry = { kind: 'push', path: rel, ok: false, message: error.message };
          if (retryFiles.length < FILE_DETAILS_LIMIT) retryFiles.push(entry);
          pushHistory(taskId, entry);
          logEvent('error', 'sync', `推送 ${rel} 失败：${error.message}`);
        }
      }

      assertTaskActive(task);
      const failedTrashRels = [];
      if (toTrash.length && (summary.failed || summary.skipped)) {
        failedTrashRels.push(...toTrash);
        for (const rel of toTrash.slice(0, FILE_DETAILS_LIMIT - retryFiles.length)) {
          retryFiles.push({ kind: 'trash', path: rel, ok: false, message: '等待本轮未完成的推送成功后再回收' });
        }
      } else if (toTrash.length) {
        rt.status = { ...rt.status, currentFile: '', pending: 0 };
        emitState();
        try {
          const result = await cyclePost(task, '/api/sync/trash', { taskId, paths: toTrash, keep: [...current.keys()] });
          summary.trashed = (result.moved || []).length;
          for (const rel of result.moved || []) pushHistory(taskId, { kind: 'trash', path: rel, ok: true });
        } catch (error) {
          // A stopped peer aborted this cycle. Keep the previous index for the next run.
          if (error.status === 409) throw error;
          summary.failed += toTrash.length;
          for (const rel of toTrash) {
            failedTrashRels.push(rel);
            if (retryFiles.length < FILE_DETAILS_LIMIT) retryFiles.push({ kind: 'trash', path: rel, ok: false, message: error.message });
          }
          logEvent('error', 'sync', `清理从端失效文件失败：${error.message}`);
          pushHistory(taskId, { kind: 'trash', path: `${toTrash.length} 个文件`, ok: false, message: error.message });
        }
      }

      assertTaskActive(task);
      try {
        await cyclePost(task, '/api/sync/purge', { taskId, retentionDays: Number(task.trashRetentionDays) });
      } catch (error) {
        if (error.status !== 409) logEvent('warn', 'sync', `清理从端过期回收区失败（不影响同步）：${error.message}`);
      }

      assertTaskActive(task);
      // 失败补偿：索引只记录真正成功同步过的状态；失败的文件保留旧快照，下轮自动重推
      const nextIndex = carryFailures(toIndex(current), index, failedRels);
      // 删除/回收失败也必须保留待办标记；否则旧路径从索引消失后，下一轮不会再次产生 toTrash。
      for (const rel of failedTrashRels) nextIndex[rel] = index[rel] || { size: -1, mtimeMs: -1 };
      if (verify && !summary.failed && !summary.skipped) rt.status.lastVerifiedAt = Date.now();
      rt.index = nextIndex;
      persistIndex(taskId, nextIndex);
      if (task.batchReview && !summary.failed) {
        task.batchReview = null;
        persistTasks();
      }
      rt.status = { ...rt.status, lastSyncAt: new Date().toISOString(), lastError: null, fileCount: current.size, pendingRetry: failedRels.length + failedTrashRels.length, retryFiles };
      pushHistory(taskId, {
        kind: 'cycle', ok: true,
        message: `推送 ${summary.pushed}，回收 ${summary.trashed}，失败 ${summary.failed}${failedRels.length ? `（待补偿 ${failedRels.length}）` : ''}`,
      });
      logEvent('info', 'sync', `同步完成（${reason}）：推送 ${summary.pushed}，回收 ${summary.trashed}，失败 ${summary.failed}`);
      outcome = summary.failed || summary.skipped ? 'error' : 'done';
      return { ok: true, ...summary };
    } catch (error) {
      const isPeerStopped = error.status === 409;
      const isCancelled = Boolean(error.cancelled);
      if (!isCancelled) {
        rt.status = { ...rt.status, lastError: error.message, peerStopped: isPeerStopped };
        pushHistory(taskId, { kind: 'cycle', ok: false, message: isPeerStopped ? '对端已停止该同步任务' : error.message });
        logEvent('error', 'sync', `同步失败（${reason}）：${error.message}`);
      } else {
        pushHistory(taskId, { kind: 'cycle', ok: true, message: '任务已停止，本轮同步中止' });
        logEvent('info', 'sync', `任务已停止，本轮同步中止（${reason}）`);
      }
      return {
        ok: false,
        error: error.message,
        code: error.code,
        changedFiles: error.changedFiles,
        configChanged: error.configChanged,
        cancelled: isCancelled,
        peerStopped: isPeerStopped,
        ...summary,
      };
    } finally {
      if (outcome === 'error') rt.status.lastVerifiedAt = null;
      job.finish(job.signal.aborted ? 'cancelled' : task.batchReview ? 'review' : outcome, rt.status.lastError || '');
      rt.cycleRunning = false;
      rt.scanController = null;
      rt.status.verification = null;
      rt.status = { ...rt.status, running: false, currentFile: '', pending: 0 };
      emitState();
      if (rt.cycleQueued && task.enabled && !job.signal.aborted) {
        rt.cycleQueued = false;
        setTimeout(() => runCycle(taskId, { fullScan: true, reason: 'queued' }), 200);
      }
    }
  }

  // ---------- 主端：监听与轮询 ----------

  function scheduleCycle(task, fullScan) {
    const rt = runtimeFor(task.id);
    if (rt.debounceTimer) clearTimeout(rt.debounceTimer);
    rt.debounceTimer = setTimeout(() => {
      rt.debounceTimer = null;
      runCycle(task.id, { fullScan, reason: fullScan ? 'full-scan' : 'watch' }).catch(() => {});
    }, Math.max(100, Number(task.debounceMs) || 800));
  }

  function startWatcher(task) {
    stopWatcher(task.id);
    if (!task.localRoot) return;
    const rt = runtimeFor(task.id);
    try {
      rt.watcher = fs.watch(task.localRoot, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const rel = normalizeRelPath(filename);
        // 回收区/暂存区的写入是自己造成的，不能反过来触发同步
        if (!rel || isInternalPath(rel)) return;
        scheduleCycle(task, false);
      });
      logEvent('info', 'sync', `已监听目录「${task.name}」：${task.localRoot}`);
    } catch (error) {
      logEvent('error', 'sync', `监听目录失败：${error.message}（将依赖定时校验）`);
    }
  }

  function stopWatcher(taskId) {
    const rt = runtimes.get(taskId);
    if (!rt) return;
    if (rt.watcher) { try { rt.watcher.close(); } catch { /* 已关闭 */ } rt.watcher = null; }
    if (rt.debounceTimer) { clearTimeout(rt.debounceTimer); rt.debounceTimer = null; }
  }

  function startPolling(task) {
    stopPolling(task.id);
    const rt = runtimeFor(task.id);
    const interval = Math.max(30000, Number(task.fullScanMs) || 300000);
    rt.pollTimer = setInterval(() => runCycle(task.id, { fullScan: true, reason: 'poll' }).catch(() => {}), interval);
  }

  function stopPolling(taskId) {
    const rt = runtimes.get(taskId);
    if (rt && rt.pollTimer) { clearInterval(rt.pollTimer); rt.pollTimer = null; }
  }

  // ---------- 从端：本地回收区维护（按任务） ----------

  function trashRoot(task) {
    return task.localRoot ? path.join(task.localRoot, TRASH_DIR) : '';
  }

  function listTrash(taskId) {
    const task = findTask(taskId);
    if (!task) throw new Error('同步任务不存在');
    const root = trashRoot(task);
    if (!root || !fs.existsSync(root)) return [];
    return fileJob('listTrash', { dir: task.localRoot });
  }

  async function restoreFromTrash(taskId, stamp, rel) {
    const task = findTask(taskId);
    if (!task) throw new Error('同步任务不存在');
    const root = trashRoot(task);
    if (!root) throw new Error('本端目录未配置');
    const source = path.join(root, String(stamp), normalizeRelPath(rel));
    const dest = path.join(task.localRoot, normalizeRelPath(rel));
    const exists = await fs.promises.access(source).then(() => true, () => false);
    if (!exists) throw new Error('回收区中找不到该文件');
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.rename(source, dest);
    logEvent('info', 'sync', `已从回收区恢复 ${rel}`);
    return { ok: true, path: normalizeRelPath(rel) };
  }

  async function purgeTrash(taskId, { all = false, retentionDays } = {}) {
    const task = findTask(taskId);
    if (!task) throw new Error('同步任务不存在');
    const root = trashRoot(task);
    if (!root || !fs.existsSync(root)) return { purged: [] };
    const { purged } = await fileJob('purgeTrash', {
      dir: task.localRoot, all, retentionDays: retentionDays ?? Number(task.trashRetentionDays),
    });
    if (purged.length) logEvent('info', 'sync', `已清理 ${purged.length} 个回收批次`);
    return { purged };
  }

  function persistIndex(taskId, index) {
    saveJson(indexFile(taskId), index);
  }

  // ---------- 生命周期：对齐运行时与任务配置 ----------

  function stopRuntime(taskId) {
    stopWatcher(taskId);
    stopPolling(taskId);
    const rt = runtimes.get(taskId);
    if (rt) {
      rt.integrity?.abort(new Error('校验已取消'));
      rt.cycleQueued = false;
      rt.scanController?.abort(Object.assign(new Error('任务已停止，本轮中止'), { cancelled: true }));
      rt.status = { ...rt.status, started: false, running: false, currentFile: '', pending: 0 };
    }
  }

  async function apply() {
    // 停掉不再启用/角色变化的主端任务运行时（保留 runtime 记录历史，removeTask 才彻底删除）
    for (const [id] of [...runtimes.entries()]) {
      const task = findTask(id);
      if (!task || (!task.enabled && !runtimes.get(id)?.initializing) || task.role !== 'master') stopRuntime(id);
    }
    // 启动启用的主端任务
    for (const task of tasks) {
      if (task.enabled && task.role === 'master' && !runtimes.get(task.id)?.status?.started) {
        const rt = runtimeFor(task.id);
        rt.status = { ...rt.status, started: true, peerStopped: false };
        startWatcher(task);
        startPolling(task);
        runCycle(task.id, { fullScan: true, reason: 'start' }).catch(() => {});
      }
    }
    // 所有运行中的任务共享一个通知监听端口；从端额外在此端口接收文件同步请求。
    // 这样无论主端还是从端停止任务，都能即时通知另一端当前界面。
    if (!slaveServer) {
      slaveServer = await startServer({
        port: syncPort,
        deviceId,
        lookupTrustedPublicKey,
        createChallenge: ({ deviceId: did, requesterId }) => createChallenge({ deviceId: did, requesterId }),
        onEvent: ({ level, message }) => logEvent(level, 'sync', message),
        onFiles: (id, kind, paths) => {
          for (const rel of paths.slice(-HISTORY_LIMIT)) pushHistory(id, { kind, path: rel, ok: true });
          emitState();
        },
        onAccess,
        onRoleSwap: acceptRoleSwap,
        // 对端通知写入任务历史，并带 notice 推送到消息中心。
        onNotify: (key, event) => {
          const t = tasks.find((x) => x.pairKey === key || x.id === key);
          if (!t) return;
          const message = event === 'stopped' ? '对端已停止该同步任务' : `对端通知：${event}`;
          pushHistory(t.id, { kind: 'notify', ok: true, message });
          logEvent('info', 'sync', `任务「${t.name}」${message}`);
          emitState({ notice: { type: `sync-${event}`, taskId: t.id, taskName: t.name, message: `对端已停止同步任务「${t.name || '未命名任务'}」。` } });
        },
        onInvite: (invitation) => {
          logEvent('info', 'sync', `收到来自 ${invitation.peerDeviceName || invitation.peerAddress} 的同步邀请「${invitation.taskName}」`);
          emitState({ invitation });
        },
        getNotifyTask: (key) => {
          const k = String(key || '');
          const hit = tasks.find((t) => t.enabled && ((t.pairKey && t.pairKey === k) || t.id === k));
          return hit ? { name: hit.name || '未命名任务', peerDeviceId: hit.peerDeviceId } : null;
        },
        getPreviewTask: (key) => {
          const task = tasks.find((t) => t.role === 'slave' && ((t.pairKey && t.pairKey === key) || t.id === key));
          return task ? { id: task.id, name: task.name, peerDeviceId: task.peerDeviceId, localRoot: task.localRoot } : null;
        },
        quotaBytes,
        getTask: (key) => {
          const k = String(key || '');
          const slaves = tasks.filter((t) => t.role === 'slave');
          const wrap = (t) => ({ id: t.id, name: t.name, peerDeviceId: t.peerDeviceId, localRoot: t.enabled ? t.localRoot : '', trashRetentionDays: t.trashRetentionDays });
          // 1) 精确配对码 / 任务 ID
          const hit = slaves.find((t) => (t.pairKey && t.pairKey === k) || t.id === k);
          if (hit) return wrap(hit);
          // 2) 兜底：仅一条未设配对码的从端任务时接受任意 key（兼容旧版单任务迁移）
          const unkeyed = slaves.filter((t) => !t.pairKey);
          if (unkeyed.length === 1) return wrap(unkeyed[0]);
          return null;
        },
      });
      logEvent('info', 'sync', `从端同步服务已启动：${slaveServer.port}`);
    }
    // 从端任务的运行时状态对齐（从端无 watcher，仅 started 标志）
    for (const task of tasks) {
      if (task.role === 'slave' && task.enabled) {
        const rt = runtimeFor(task.id);
        rt.status = { ...rt.status, started: true };
      } else if (task.role === 'slave' && !task.enabled) {
        const rt = runtimes.get(task.id);
        if (rt) rt.status = { ...rt.status, started: false };
      }
    }
    persistTasks();
    emitState();
    return { ok: true };
  }

  // ---------- 对外 API ----------

  function assertStopped(task) {
    if (runtimeFor(task.id).restoring) throw new Error('正在恢复历史版本');
    if (runtimeFor(task.id).initializing) throw new Error('首次同步正在进行');
    if (task.enabled || runtimeFor(task.id).cycleRunning) throw new Error('该同步任务正在运行，请先停止并等待本轮结束');
  }

  return {
    listTasks: () => getState().tasks,
    async cacheStats() {
      const roots = [...new Set(tasks.map((task) => task.localRoot).filter(Boolean))];
      const rows = await Promise.all(roots.map(async (root) => {
        try { return { root, used: await fileJob('versionBytes', { root }) }; }
        catch (error) { return { root, error: error.message }; }
      }));
      return { rows, limit: quotaBytes(), ttlDays: 30 };
    },
    async sweepCache() {
      const roots = new Set(tasks.filter((task) => task.localRoot && !runtimes.get(task.id)?.cycleRunning).map((task) => task.localRoot));
      await Promise.all([...roots].map(root => fileJob('purgeVersions', { root }).catch(() => {})));
    },
    addTask: (patch = {}) => {
      const task = normalizeTask({ ...DEFAULT_TASK, ...patch, id: newTaskId(), enabled: false, batchReview: null });
      if (task.role === 'master' && !task.pairKey) task.pairKey = newPairKey();
      tasks.push(task);
      persistTasks();
      emitState();
      return task;
    },
    inviteTask,
    swapRoles,
    appendIgnoreRules: (id, rules = []) => {
      const task = findTask(id);
      if (!task) throw new Error('同步任务不存在');
      const rt = runtimeFor(id);
      if (rt.cycleRunning || rt.initializing || rt.restoring) {
        throw new Error('当前正在执行同步，请稍后再添加忽略规则');
      }
      const existing = String(task.ignore || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const merged = [...existing];
      let added = 0;
      for (const raw of Array.isArray(rules) ? rules : []) {
        const rule = String(raw || '').trim();
        if (!rule || merged.includes(rule)) continue;
        merged.push(rule);
        added += 1;
      }
      if (added > 0) {
        task.ignore = merged.join('\n');
        previews.delete(id);
        persistTasks();
        emitState();
        logEvent('info', 'sync', `任务「${task.name}」新增 ${added} 条忽略规则`);
      }
      return { ok: true, task, added };
    },
    updateTask: (id, patch = {}) => {
      const task = findTask(id);
      if (!task) throw new Error('同步任务不存在');
      if (task.pendingRoleSwap) throw new Error('角色交换待确认，请先重试完成交换');
      assertStopped(task); // 运行中的任务不可改配置
      const next = normalizeTask({ ...task, ...patch, id: task.id, enabled: task.enabled, role: task.role, batchReview: null });
      if (task.role === 'master' && (
        next.peerDeviceId !== task.peerDeviceId
        || next.peerAddress !== task.peerAddress
        || Number(next.peerPort) !== Number(task.peerPort)
        || next.pairKey !== task.pairKey
      )) next.peerLinkedAt = null;
      tasks = tasks.map((t) => (t.id === id ? next : t));
      persistTasks();
      emitState();
      return next;
    },
    removeTask: (id) => {
      const task = findTask(id);
      if (!task) throw new Error('同步任务不存在');
      if (task.pendingRoleSwap) throw new Error('角色交换待确认，请先重试完成交换');
      assertStopped(task); // 运行中的任务不可删除
      tasks = tasks.filter((t) => t.id !== id);
      stopRuntime(id);
      runtimes.delete(id);
      flushHistory();
      try { fs.rmSync(indexFile(id), { force: true }); } catch { /* 索引清理失败不影响 */ }
      persistTasks();
      emitState();
      return { ok: true };
    },
    startTask,
    previewTask,
    cancelPreview: (id) => previewJobs.get(id)?.abort(new Error('预览已取消')),
    checkIntegrity,
    cancelIntegrity: (id) => runtimes.get(id)?.integrity?.abort(new Error('校验已取消')),
    startReviewed: (id, token) => runReviewed(id, token, true),
    runReviewed: (id, token) => runReviewed(id, token, false),
    versions: (id) => { const task = findTask(id); if (!task) throw new Error('同步任务不存在'); return fileJob('listVersions', { root: task.localRoot }); },
    restoreVersion: async (id, version, rel) => {
      const task = findTask(id);
      if (!task) throw new Error('同步任务不存在');
      assertStopped(task);
      if (task.pendingRoleSwap) throw new Error('请先完成角色交换');
      const rt = runtimeFor(id);
      rt.restoring = true;
      let result;
      try {
        result = await fileJob('restoreVersion', { root: task.localRoot, id: version, rel, limit: quotaBytes() });
      } finally { rt.restoring = false; }
      logEvent('info', 'sync', `已恢复文件版本：${rel}`);
      return result;
    },
    stopTask: async (id) => {
      const task = findTask(id);
      if (!task) throw new Error('同步任务不存在');
      runtimeFor(id).initializing?.abort(new Error('首次同步已停止'));
      runtimeFor(id).initializing = null;
      stopRuntime(id);
      task.enabled = false;
      task.batchReview = null;
      slaveServer?.dropTaskSessions?.(id);
      persistTasks();
      await apply();
      if (task.peerAddress && task.peerDeviceId) {
        // 主端或从端停止 → 主动通知另一端
        await notifyPeer(task, 'stopped');
      }
      return { ok: true };
    },
    runNow: (id) => runCycle(id, { fullScan: true, reason: 'manual' }),
    resetIndex: (id) => {
      const rt = runtimeFor(id);
      rt.index = {};
      persistIndex(id, {});
      pushHistory(id, { kind: 'cycle', ok: true, message: '已清空该任务的同步索引，下次同步将全量比对' });
      logEvent('info', 'sync', '已清空同步索引，下次同步将全量比对');
      emitState();
      return { ok: true };
    },
    trash: (id) => listTrash(id),
    restore: (id, payload = {}) => restoreFromTrash(id, payload.stamp, payload.path),
    purgeTrash: (id, opts = {}) => purgeTrash(id, opts),
    getState,
    apply,
    port: () => slaveServer ? slaveServer.port : null,
    dispose: async () => {
      for (const [id, rt] of runtimes) {
        rt.initializing?.abort();
        rt.initializing = null;
        stopRuntime(id);
      }
      if (historyTimer) flushHistory();
      runtimes.clear();
      if (slaveServer) { try { await slaveServer.close(); } catch { /* 已关闭 */ } slaveServer = null; }
    },
  };
}

module.exports = { createSyncService, DEFAULT_TASK };
