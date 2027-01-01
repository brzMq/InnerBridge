/* global AbortSignal */
const { taskManager, createTaskId, transientFailure } = require('../core/task-manager.mjs');
const { peerFetch } = require('./peer-transport');
const { fileJob } = require('./file-jobs');
const jobId = (info) => createTaskId('send', info.transferId);
const fs = require('fs');
const { hashFile } = require('../core/transfer');
const { setTimeout: delay } = require('timers/promises');
const WORKER_HASH_THRESHOLD = 16 * 1024 * 1024;

function recoverSend(saved) {
  const state = ['unconfirmed', 'checking'].includes(saved.state) ? 'unconfirmed'
    : saved.state === 'error' ? 'error' : 'paused';
  const { controller: _controller, retrying: _retrying, pauseRequested: _pause, cancelRequested: _cancel, ...data } = saved;
  return {
    ...data, state,
    pauseReason: saved.pauseReason === 'manual' ? 'manual' : 'restart',
    autoResumeAttempts: Math.min(8, Math.max(0, Number(saved.autoResumeAttempts) || 0)),
    nextAutoResumeAt: Math.max(0, Number(saved.nextAutoResumeAt) || 0),
  };
}

function createTransferRunner({ chunkSize, checkpoint = () => {}, onFinish = () => {}, onEvent = () => {}, rateLimiter = null }) {
  const request = async (info, route, options = {}, timeout = 15000) => {
    const response = await peerFetch(`http://${info.host}:${info.port}${route}`, {
      ...options,
      headers: { ...options.headers, Authorization: `Bearer ${info.token}` },
      signal: AbortSignal.any([info.controller.signal, AbortSignal.timeout(timeout)]),
    });
    // 续传期间出现过明文请求，后续 TLS 状态查询不能把整次传输标为已加密。
    if (typeof response?.encrypted === 'boolean') info.encrypted = info.encrypted !== false && response.encrypted;
    return response;
  };

  async function getStatus(info, timeout) {
    const response = await request(info, `/api/transfer/status/${encodeURIComponent(info.transferId)}`, {}, timeout);
    const status = await response.json();
    if (!response.ok) throw Object.assign(new Error(status.error || '无法读取接收状态'), { status: response.status });
    return status;
  }

  function complete(info) {
    info.state = 'done';
    info.error = '';
    info.sent = info.total;
    info.remainingSeconds = 0;
    onEvent('info', `已发送 ${info.file.name}（${info.total} 字节）`);
  }

  function fail(info, error) {
    info.state = info.cancelRequested ? 'cancelled' : 'error';
    info.error = info.cancelRequested ? '传输已取消' : String(error.message || error);
    onEvent(info.cancelRequested ? 'info' : 'error', `${info.file.name}：${info.error}`);
  }

  function pause(info, error, reason = 'network') {
    info.state = 'paused';
    info.pauseReason = reason;
    info.error = error || '连接中断，恢复后可以继续传输';
    onEvent('warn', `${info.file.name}：${info.error}`);
  }

  async function retryStatus(info, waitForFinal = false) {
    const job = taskManager.get(jobId(info));
    // A failed status read says nothing about whether the last chunk was committed.
    const retryable = error => !String(error.code || '').startsWith('TLS_') &&
      (!error.status || transientFailure(error));
    try {
      return await job.retry(async () => {
        const status = await getStatus(info, 3000);
        if (waitForFinal && status?.state === 'verifying') {
          throw Object.assign(new Error('接收端正在校验'), { pending: true });
        }
        return status;
      }, { attempts: 4, delay: () => 1000, retryable });
    } catch (error) {
      job.signal.throwIfAborted();
      if (retryable(error)) return null;
      throw error;
    }
  }

  function unconfirmed(info) {
    info.state = 'unconfirmed';
    info.error = '暂时无法确认接收结果，请先核对接收端。';
    onEvent('warn', `${info.file.name}：${info.error}`);
  }

  function assertReceiver(info, status) {
    if (status.state === 'cancelled') {
      info.cancelRequested = true;
      throw new Error('接收方已取消');
    }
    if (status.state === 'expired') throw new Error('接收授权已过期，请重新发起传输');
    if (status.state === 'failed') throw new Error(status.error || '接收端保存失败');
  }

  async function confirmReceipt(info) {
    info.state = 'checking';
    checkpoint(info);
    info.error = '';
    const status = await retryStatus(info, true).catch(() => null);
    if (status?.state === 'completed') return complete(info);
    if (status?.state === 'accepted' && Array.isArray(status.received)) return pause(info);
    if (status?.state === 'cancelled') {
      info.cancelRequested = true;
      return fail(info, '接收方已取消');
    }
    if (status?.state === 'failed') return fail(info, status.error || '接收失败');
    return unconfirmed(info);
  }

  async function verifySource(info) {
    const stat = await fs.promises.stat(info.file.path);
    if (stat.size !== info.total) {
      throw new Error('源文件已变化，请重新选择后发起传输');
    }
    if (info.file.sha256) {
      const digest = stat.size > WORKER_HASH_THRESHOLD
        ? await fileJob('hashFile', { file: info.file.path }, info.controller.signal)
        : await hashFile(info.file.path);
      if (digest !== info.file.sha256) {
        throw new Error('源文件已变化，请重新选择后发起传输');
      }
    }
    info.controller.signal.throwIfAborted();
  }

  async function sendMissing(info, status) {
    const reported = Array.isArray(status.received) ? status.received : [];
    const received = new Set(reported.filter((index) => Number.isInteger(index) && index >= 0 && index < info.chunkCount));
    const lengthFor = (index) => Math.min(chunkSize, info.total - index * chunkSize);
    info.sent = [...received].reduce((bytes, index) => bytes + lengthFor(index), 0);
    const before = info.sent;
    info.state = 'sending';
    info.error = '';
    info.startedAt = Date.now();
    let remaining = info.chunkCount - received.size;
    const fd = await fs.promises.open(info.file.path, 'r');
    try {
      for (let i = 0; i < info.chunkCount; i++) {
        if (received.has(i)) continue;
        info.controller.signal.throwIfAborted();
        const length = lengthFor(i);
        const buf = Buffer.alloc(length);
        const { bytesRead } = await fd.read(buf, 0, length, i * chunkSize);
        if (bytesRead !== length) throw new Error('源文件已变化，请重新选择或重试');
        if (rateLimiter && rateLimiter.getLimit() > 0) await rateLimiter.consume(length, info.controller.signal);
        // A crash after dispatching the final chunk must recover as a status query.
        if (remaining === 1) checkpoint({ ...info, state: 'unconfirmed' });
        let response;
        let result;
        try {
          response = await request(info, `/transfer/${info.transferId}/chunk`, {
            method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': length, 'X-Chunk-Index': i }, body: buf,
          }, 120000);
          result = await response.json();
        } catch (error) {
          if (info.cancelRequested || info.pauseRequested || String(error.code || '').startsWith('TLS_')) throw error;
          return { interrupted: true, last: remaining === 1 };
        }
        if (result?.cancelled) info.cancelRequested = true;
        if ((response.status === 409 || transientFailure({ status: response.status })) && !info.cancelRequested) return { interrupted: true, last: remaining === 1 };
        if (!response.ok) throw new Error(result?.error || `分块 ${i} 上传失败`);
        info.sent += length;
        taskManager.get(jobId(info)).update({ state: 'sending', done: info.sent, total: info.total });
        remaining -= 1;
        info.bytesPerSecond = (info.sent - before) / Math.max(0.001, (Date.now() - info.startedAt) / 1000);
        info.remainingSeconds = info.bytesPerSecond ? (info.total - info.sent) / info.bytesPerSecond : 0;
        if (result?.completed === true) return { completed: true };
      }
      return { last: true };
    } finally { await fd.close(); }
  }

  async function start(info, resume = false) {
    if (info.controller) return;
    const job = taskManager.begin(jobId(info), {
      state: resume ? 'reconnecting' : 'waiting',
      kind: 'send',
      name: info.file?.name || '',
      done: info.sent || 0,
      total: info.total || 0,
    });
    info.controller = job.controller;
    info.error = '';
    info.state = resume ? 'reconnecting' : 'waiting';
    try {
      const waitUntil = Date.now() + 600000;
      let status = await retryStatus(info);
      while (status?.state === 'offered' && Date.now() < waitUntil) {
        await delay(1000, undefined, { signal: info.controller.signal });
        status = await retryStatus(info);
      }
      if (status?.state === 'offered') throw new Error('等待接收确认超时');
      if (!status) return pause(info);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        assertReceiver(info, status);
        if (status.state === 'completed') return complete(info);
        if (status.state === 'verifying') return await confirmReceipt(info);
        if (status.state === 'indeterminate') return unconfirmed(info);
        if (status.state !== 'accepted') throw new Error('接收端状态异常');
        if (resume || attempt || status.received?.length) {
          if (!Array.isArray(status.received)) throw new Error('对端不支持断点续传，请重新发起传输');
          await verifySource(info);
        }
        const result = await sendMissing(info, status);
        if (result.completed) return complete(info);
        if (!result.interrupted) return await confirmReceipt(info);
        info.state = 'reconnecting';
        try { status = await retryStatus(info); }
        catch (error) {
          if (result.last && !info.cancelRequested && !info.pauseRequested) return unconfirmed(info);
          throw error;
        }
        if (!status) return result.last ? unconfirmed(info) : pause(info);
        if (status.state === 'completed') return complete(info);
        if (status.state === 'verifying') return await confirmReceipt(info);
        if (status.state === 'indeterminate') return unconfirmed(info);
        assertReceiver(info, status);
        if (status.state === 'accepted' && !Array.isArray(status.received)) {
          if (result.last) return await confirmReceipt(info);
          throw new Error('对端不支持断点续传，请重新发起传输');
        }
      }
      pause(info);
    } catch (error) {
      if (info.pauseRequested && !info.cancelRequested) pause(info, '已手动暂停，可继续传输', 'manual');
      else fail(info, error);
    } finally {
      info.pauseRequested = false;
      if (info.file.temporary && ['done', 'error', 'cancelled'].includes(info.state)) {
        try { fs.unlinkSync(info.file.path); } catch { /* ignore */ }
      }
      job.finish(info.state, info.error);
      info.controller = null;
      onFinish(info);
    }
  }
  async function checkResult(info) {
    if (!info?.token || info.state !== 'unconfirmed' || info.controller) return { ok: false, error: '该任务的接收结果无法再次查询' };
    const job = taskManager.begin(jobId(info), {
      state: 'checking',
      kind: 'send',
      name: info.file?.name || '',
      done: info.sent || 0,
      total: info.total || 0,
    });
    info.controller = job.controller;
    try {
      await confirmReceipt(info);
      if (info.file.temporary && ['done', 'error', 'cancelled'].includes(info.state)) {
        try { fs.unlinkSync(info.file.path); } catch { /* already removed */ }
      }
      return { ok: true, state: info.state };
    } finally {
      job.finish(info.state, info.error);
      info.controller = null;
      onFinish(info);
    }
  }

  async function cancel(info) {
    if (!info || !['waiting', 'sending', 'queued', 'paused', 'reconnecting'].includes(info.state)) return { ok: false, error: '任务已结束' };
    try {
      const response = await peerFetch(`http://${info.host}:${info.port}/api/transfer/cancel/${encodeURIComponent(info.transferId)}`, {
        method: 'POST', headers: { Authorization: `Bearer ${info.token}` }, signal: AbortSignal.timeout(5000),
      });
      if (response.status === 409) return { ok: false, error: '接收端正在校验或已完成，请等待最终状态' };
      if (!response.ok) return { ok: false, error: '接收端拒绝取消请求' };
    } catch { /* 断网时仍允许终止本地发送 */ }
    info.cancelRequested = true;
    if (info.controller) taskManager.cancel(jobId(info));
    else {
      fail(info, '传输已取消');
      if (info.file.temporary) { try { fs.unlinkSync(info.file.path); } catch { /* ignore */ } }
      onFinish(info);
    }
    return { ok: true };
  }
  function pauseSend(info) {
    if (!info?.controller || !['waiting', 'sending', 'reconnecting'].includes(info.state) || info.cancelRequested) {
      return { ok: false, error: '当前状态不能暂停' };
    }
    info.pauseRequested = true;
    info.pauseReason = 'manual';
    checkpoint({ ...info, state: 'paused' });
    taskManager.pause(jobId(info), '已手动暂停，可继续传输');
    return { ok: true };
  }
  return { start, cancel, checkResult, pause: pauseSend };
}
module.exports = { createTransferRunner, recoverSend };
