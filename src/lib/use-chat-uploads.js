import { taskManager } from '../../core/task-manager.mjs';
import { createChatPublisher } from './chat-upload.js';
import { useCallback, useEffect, useRef, useState } from 'react';

export function useChatUploads(chat) {
  const [jobs, setJobs] = useState([]);
  const [handoffs, setHandoffs] = useState([]);
  const [busy, setBusy] = useState(false);
  const batch = useRef(false);
  const active = useRef(null);
  const retries = useRef(new Map());
  const order = useRef([]);
  const names = useRef(new Map());
  const origins = useRef(new Map());

  useEffect(() => {
    let disposed = false;
    window.api.chat.recoverJobs().then(rows => {
      if (disposed) return;
      const restored = [];
      for (const row of rows) {
        if (names.current.has(row.id) || order.current.length >= 50) continue;
        const { id, name, origin, payload, kind } = row;
        names.current.set(id, name);
        origins.current.set(id, origin);
        order.current.push(id);
        if (payload) retries.current.set(id, { mode: 'publish',
          run: createChatPublisher({ origin, payload, kind, addSentMessage: chat.addSentMessage }) });
        restored.push({ id, name, origin, state: 'error', retryMode: payload ? 'publish' : null,
          error: payload ? '上次发布结果待确认，请核对原群聊后重试发布' : '上传已中断，请重新选择附件' });
      }
      setJobs(previous => [...previous, ...restored]);
    }).catch(error => globalThis.console.warn('无法恢复附件记录', error));
    return () => { disposed = true; };
  }, [chat.addSentMessage]);

  const runBatch = useCallback(async (work) => {
    if (batch.current) return { ok: false, error: '请等待当前附件批次完成' };
    batch.current = true;
    setBusy(true);
    try { return await work(); }
    finally { batch.current = false; setBusy(false); }
  }, []);

  const execute = useCallback(async (id, work) => {
    const job = taskManager.begin(id, 'preparing');
    const { controller } = job;
    const checkpoint = data => window.api.chat.checkpointJob({
      id, name: names.current.get(id), origin: origins.current.get(id), ...data,
    }).catch(error => globalThis.console.warn('无法保存附件任务', error));
    const forget = () => window.api.chat.forgetJob(id).catch(error => globalThis.console.warn('无法清理附件任务', error));
    const running = { id, controller, canCancel: false };
    active.current = running;
    const update = (patch) => {
      job.update(patch);
      if (patch.state) running.canCancel = ['uploading', 'saving'].includes(patch.state);
      setJobs((previous) => previous.map((job) => job.id === id ? { ...job, ...patch } : job));
    };
    const notify = (state, error) => window.api.notifications.chatAttachmentState({ id, name: names.current.get(id), state, error }).catch(() => {});
    let retry = null;
    const initialUpload = retries.current.get(id)?.mode !== 'publish';
    retries.current.delete(id);
    update({ error: '', retryMode: null });
    try {
      if (initialUpload) await checkpoint({});
      const result = await work({ id, update, signal: controller.signal, checkpoint, retry: job.retry, retryWith: (mode, run) => { retry = { mode, run }; } });
      job.finish('done');
      await forget();
      update({ state: 'done' });
      notify('done');
      return result;
    } catch (error) {
      job.finish(controller.signal.aborted ? 'cancelled' : 'error', String(error.message || error));
      if (controller.signal.aborted) { await forget(); update({ state: 'cancelled' }); notify('cancelled'); return; }
      if (retry?.mode === 'upload') {
        for (const [oldId, old] of retries.current) {
          if (old.mode !== 'upload') continue;
          retries.current.delete(oldId);
          setJobs((previous) => previous.map((job) => job.id === oldId ? { ...job, retryMode: null } : job));
        }
      }
      if (retry) retries.current.set(id, retry);
      else await forget();
      const message = String(error.message || error);
      update({ state: 'error', error: message, retryMode: retry?.mode });
      if (error.code !== 'CHAT_ATTACHMENT_LIMIT') notify('error', message);
      throw error;
    } finally {
      active.current = null;
    }
  }, []);

  const track = useCallback(({ name, origin }, work) => {
    const unique = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const id = `chat-upload:${unique}`;
    names.current.set(id, name);
    origins.current.set(id, origin);
    order.current.unshift(id);
    if (order.current.length > 50) {
      const evicted = order.current.pop();
      retries.current.delete(evicted);
      names.current.delete(evicted);
      origins.current.delete(evicted);
      window.api.chat.forgetJob(evicted).catch(() => {});
    }
    setJobs((previous) => [{ id, name, origin, state: 'preparing', sent: 0, total: 0 }, ...previous].slice(0, 50));
    return execute(id, work);
  }, [execute]);

  const retry = useCallback((id) => runBatch(async () => {
    const saved = retries.current.get(id);
    if (!saved) return { ok: false, error: '请重新选择附件后发送' };
    if (chat.serverUrl !== origins.current.get(id) || chat.status !== 'connected') {
      return { ok: false, error: '请先连接原群聊后重试' };
    }
    try { await execute(id, saved.run); return { ok: true }; }
    catch (error) { return { ok: false, error: String(error.message || error) }; }
  }), [execute, runBatch, chat.serverUrl, chat.status]);

  const cancel = useCallback((id) => {
    const running = active.current;
    if (running?.id !== id || !running.canCancel) return { ok: false, error: '附件已进入发布阶段或任务已结束' };
    running.controller.abort();
    return { ok: true };
  }, []);

  const remove = useCallback((id) => {
    retries.current.delete(id);
    names.current.delete(id);
    origins.current.delete(id);
    order.current = order.current.filter((entry) => entry !== id);
    setJobs((previous) => previous.filter((job) => job.id !== id));
    window.api.chat.forgetJob(id).catch(() => {});
    window.api.notifications.chatAttachmentState({ id, name: '', state: 'cancelled' }).catch(() => {});
    return { ok: true };
  }, []);

  const addHandoff = useCallback((item) => {
    setHandoffs((previous) => [...previous, item]);
  }, []);
  const removeHandoff = useCallback((token) => {
    setHandoffs((previous) => previous.filter((item) => item.token !== token));
  }, []);

  return { jobs, busy, runBatch, track, retry, cancel, remove, handoffs, addHandoff, removeHandoff };
}
