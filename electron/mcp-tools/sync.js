const SYNC_PREVIEW_CAP = 100;

function capArray(arr, limit = SYNC_PREVIEW_CAP) {
  if (!Array.isArray(arr)) return { items: [], total: 0, truncated: false };
  return {
    items: arr.slice(0, limit),
    total: arr.length,
    truncated: arr.length > limit,
  };
}

function createSyncTools({ getSyncService = () => null } = {}) {
  function findSyncTask(taskRef) {
    const syncService = getSyncService();
    if (!syncService) throw new Error('同步服务未初始化');
    const needle = String(taskRef || '').trim();
    if (!needle) throw new Error('请指定 taskId');
    const tasks = syncService.getState?.()?.tasks || [];
    const byId = tasks.find((t) => t.id === needle);
    if (byId) return { syncService, task: byId };
    const byName = tasks.filter((t) => t.name === needle);
    if (byName.length === 1) return { syncService, task: byName[0] };
    if (byName.length > 1) throw new Error(`同步任务名称「${needle}」不唯一，请使用 taskId`);
    throw new Error(`未找到同步任务：${needle}`);
  }

  return [
    {
      name: 'list_sync_tasks',
      description: '列出所有文件夹同步任务及其当前状态、角色和运行摘要。',
      write: false,
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        const syncService = getSyncService();
        if (!syncService) throw new Error('同步服务未初始化');
        const state = syncService.getState?.() || { tasks: [], serverPort: null };
        return {
          serverPort: state.serverPort ?? null,
          tasks: state.tasks || [],
        };
      },
    },
    {
      name: 'sync_preview',
      description: '预览指定主端同步任务的待新增、待覆盖和待回收文件（列表最多返回 100 条并附带总数）。',
      write: false,
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '同步任务 ID 或唯一任务名称' },
        },
        required: ['taskId'],
      },
      handler: async ({ taskId }) => {
        const { syncService, task } = findSyncTask(taskId);
        let result;
        try {
          result = await syncService.previewTask(task.id);
        } catch (err) {
          if (err?.code === 'SYNC_SOURCE_CHANGED') {
            const changed = capArray(err.changedFiles || []);
            return {
              ok: false,
              code: err.code,
              error: err.message,
              configChanged: Boolean(err.configChanged),
              changedFiles: changed.items,
              totalChanged: changed.total,
              truncated: changed.truncated,
            };
          }
          throw err;
        }
        const additions = capArray(result?.additions || []);
        const overwrites = capArray(result?.overwrites || []);
        const trash = capArray(result?.trash || []);
        return {
          ok: true,
          taskId: task.id,
          name: task.name || '',
          additions: additions.items,
          overwrites: overwrites.items,
          trash: trash.items,
          totals: {
            additions: additions.total,
            overwrites: overwrites.total,
            trash: trash.total,
          },
          truncated: additions.truncated || overwrites.truncated || trash.truncated,
          fingerprint: result?.fingerprint || null,
          previewToken: result?.token || null,
        };
      },
    },
    {
      name: 'sync_run_now',
      description: '手动触发指定主端同步任务执行一轮同步，不改变任务的持续启停状态。若任务当前未启动，需先调用 sync_preview 获取 previewToken 后传入。',
      write: true,
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '同步任务 ID 或唯一任务名称' },
          previewToken: { type: 'string', description: '可选：由 sync_preview 返回的确认令牌（任务未启动或需要预览确认时必填）' },
        },
        required: ['taskId'],
      },
      handler: async ({ taskId, previewToken }) => {
        const { syncService, task } = findSyncTask(taskId);
        const token = String(previewToken || '').trim();
        let res;
        if (token) {
          try {
            if (!task.enabled && typeof syncService.runOnceReviewed === 'function') {
              res = await syncService.runOnceReviewed(task.id, token);
            } else {
              res = await syncService.runReviewed(task.id, token);
            }
          } catch (err) {
            if (err?.code === 'SYNC_SOURCE_CHANGED') {
              const changed = capArray(err.changedFiles || []);
              return {
                ok: false,
                code: err.code,
                error: err.message,
                configChanged: Boolean(err.configChanged),
                changedFiles: changed.items,
                totalChanged: changed.total,
                truncated: changed.truncated,
              };
            }
            throw err;
          }
        } else if (task.enabled) {
          res = await syncService.runNow(task.id);
        } else {
          throw new Error('该同步任务当前未启动，请先调用 sync_preview 获取 previewToken 后再调用 sync_run_now');
        }
        if (res?.peerStopped) {
          return {
            ...res,
            ok: false,
            code: 'PEER_TASK_STOPPED',
            peerStopped: true,
            error: res.error || '对端从端同步任务处于停止状态，请先在接收端开启从端任务',
          };
        }
        return res;
      },
    },
  ];
}

module.exports = { createSyncTools, SYNC_PREVIEW_CAP };
