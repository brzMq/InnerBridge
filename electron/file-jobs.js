const path = require('path');
const { Worker } = require('worker_threads');
const appDir = path.dirname(__dirname);
const workerRoot = path.basename(appDir) === 'app.asar' ? `${appDir}.unpacked` : appDir;
const workerFile = path.join(workerRoot, 'electron', 'file-worker.js');

const MAX_CONCURRENCY = 4;
const pending = [];
let active = 0;
let writing = false;
const mutations = new Set(['preserveVersion', 'restoreVersion', 'purgeVersions', 'purgeTrash']);

function isAbortSignal(value) {
  return Boolean(value && typeof value === 'object' && 'aborted' in value && typeof value.addEventListener === 'function');
}

function drain() {
  while (active < MAX_CONCURRENCY) {
    const index = pending.findIndex((job) => !job.write || !writing);
    if (index < 0) return;
    const [job] = pending.splice(index, 1);
    job.signal?.removeEventListener('abort', job.cancel);
    active++;
    if (job.write) writing = true;
    runWorker(job.operation, job.args, job.signal, job.onProgress).then(job.resolve, job.reject).finally(() => {
      active--;
      if (job.write) writing = false;
      drain();
    });
  }
}

function fileJob(operation, args, optionsOrSignal) {
  const { signal, onProgress } = isAbortSignal(optionsOrSignal) ? { signal: optionsOrSignal } : (optionsOrSignal || {});
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const job = { operation, args, signal, onProgress, resolve, reject, write: mutations.has(operation) };
    job.cancel = () => {
      const index = pending.indexOf(job);
      if (index >= 0) {
        pending.splice(index, 1);
        reject(signal.reason);
      }
    };
    signal?.addEventListener('abort', job.cancel, { once: true });
    pending.push(job);
    drain();
  });
}

function runWorker(operation, args, signal, onProgress) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(workerFile, { workerData: { operation, args } });
    let aborted = false;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      fn(value);
    };
    const abort = () => {
      aborted = true;
      worker.terminate().catch(() => {});
    };
    signal?.addEventListener('abort', abort, { once: true });
    worker.on('message', (msg) => {
      if (msg && msg.type === 'progress') {
        try { onProgress?.(msg.progress); } catch { /* 进度回调异常不影响任务 */ }
        return;
      }
      if (aborted) return;
      if (msg?.error) finish(reject, Object.assign(new Error(msg.error), { code: msg.code }));
      else finish(resolve, msg?.value);
    });
    worker.once('error', (error) => finish(reject, error));
    worker.once('exit', (code) => {
      finish(reject, aborted ? signal.reason : new Error(`文件工作进程提前退出（${code}）`));
    });
  });
}

function getFileJobStats() {
  return { active, pending: pending.length, writing, maxConcurrency: MAX_CONCURRENCY };
}

module.exports = { fileJob, getFileJobStats };
