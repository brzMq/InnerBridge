// Each process owns its active handles. Never serialize controllers, work closures or tokens.
export function createTaskId(kind, rawId) {
  return `${kind}:${rawId}`;
}

export class TaskManager {
  #active = new Map();
  #recent = new Map();
  #listeners = new Set();

  #emit(type, record) {
    if (!this.#listeners.size) return;
    const snapshot = { ...record };
    for (const listener of this.#listeners) {
      try { listener({ type, record: snapshot }); } catch { /* 监听器异常不影响任务 */ }
    }
  }

  begin(id, initial = 'running') {
    if (this.#active.has(id)) throw new Error('任务正在执行，请勿重复启动');
    const opts = typeof initial === 'string' ? { state: initial } : (initial || {});
    const now = Date.now();
    const inferredKind = id.includes(':') ? id.slice(0, id.indexOf(':')) : '';
    const controller = new globalThis.AbortController();
    const total = Number.isFinite(opts.total) ? opts.total : 0;
    const done = Number.isFinite(opts.done) ? opts.done : 0;
    const record = {
      id,
      kind: opts.kind || inferredKind,
      name: opts.name || '',
      state: opts.state || 'running',
      done,
      total,
      percent: total > 0 ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : 0,
      attempts: 0,
      error: '',
      paused: false,
      startedAt: now,
      updatedAt: now,
      ...(opts.meta !== undefined ? { meta: opts.meta } : {}),
    };
    const update = (patch) => {
      if (this.#active.get(id) !== handle) return;
      Object.assign(record, patch);
      record.updatedAt = Date.now();
      if (Number.isFinite(record.total) && record.total > 0 && Number.isFinite(record.done)) {
        record.percent = Math.max(0, Math.min(100, Math.round((record.done / record.total) * 100)));
      }
      this.#emit('update', record);
    };
    const finish = (outcome, error = '') => {
      if (this.#active.get(id) !== handle) return;
      const endedAt = Date.now();
      Object.assign(record, { state: outcome, error, endedAt, updatedAt: endedAt });
      if (outcome === 'done' || outcome === 'completed') {
        if (record.total > 0) record.percent = 100;
      }
      this.#active.delete(id);
      this.#recent.delete(id);
      this.#recent.set(id, record);
      if (this.#recent.size > 100) this.#recent.delete(this.#recent.keys().next().value);
      this.#emit('finish', record);
    };
    const handle = {
      controller,
      signal: controller.signal,
      record,
      paused: false,
      isPaused: () => handle.paused,
      update,
      finish,
      retry: (work, options) => retryTask(work, {
        ...options,
        signal: controller.signal,
        onAttempt: (attempt) => update({ attempts: attempt }),
      }),
    };
    this.#active.set(id, handle);
    this.#emit('begin', record);
    return handle;
  }

  get(id) { return this.#active.get(id); }

  pause(id, reason = '任务已暂停') {
    const handle = this.#active.get(id);
    if (!handle) return false;
    handle.paused = true;
    handle.record.paused = true;
    handle.record.updatedAt = Date.now();
    handle.controller.abort(Object.assign(new Error(reason), { paused: true }));
    return true;
  }

  cancel(id, reason) {
    const handle = this.#active.get(id);
    if (!handle) return false;
    handle.paused = false;
    handle.controller.abort(reason);
    return true;
  }

  snapshot(id) {
    const row = this.#active.get(id)?.record || this.#recent.get(id);
    return row && { ...row };
  }

  list({ kind, activeOnly = false } = {}) {
    const rows = [...this.#active.values()].map((h) => ({ ...h.record }));
    if (!activeOnly) {
      for (const row of this.#recent.values()) rows.push({ ...row });
    }
    return rows
      .filter((row) => !kind || row.kind === kind)
      .sort((a, b) => (b.updatedAt || b.startedAt || 0) - (a.updatedAt || a.startedAt || 0));
  }

  history(limit = 100, { kind } = {}) {
    const max = Math.max(0, Number(limit) || 0);
    return [...this.#recent.values()]
      .filter((row) => !kind || row.kind === kind)
      .reverse()
      .slice(0, max)
      .map((row) => ({ ...row }));
  }

  clearHistory() {
    this.#recent.clear();
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
}

export function transientFailure(error) {
  if (error.cancelled || error.name === 'AbortError') return false;
  if (error.status) return [408, 425, 429, 500, 502, 503, 504].includes(error.status);
  return error.name === 'TimeoutError' || error.name === 'TypeError' && error.message === 'fetch failed' ||
    ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'EBUSY'].includes(error.cause?.code || error.code);
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => {
      globalThis.clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function retryTask(work, {
  attempts = 3, signal, retryable = transientFailure, onAttempt,
  delay = (attempt) => Math.min(500 * 2 ** (attempt - 1), 8000),
} = {}) {
  const limit = Math.max(1, Math.min(10, Math.floor(Number(attempts)) || 1));
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    onAttempt?.(attempt);
    try { return await work(attempt); }
    catch (error) {
      signal?.throwIfAborted();
      if (attempt >= limit || !retryable(error)) throw error;
      await wait(delay(attempt), signal);
    }
  }
}

export const taskManager = new TaskManager();
