import { chatHeaders } from './chat-access.js';

// XHR reports bytes sent by the client. The upload and message responses confirm storage and publication.
export function uploadChatAttachment(url, file, onProgress, onSaving, createRequest = () => new globalThis.XMLHttpRequest(), signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const request = createRequest();
    const abort = () => request.abort();
    const settle = (fn, value) => {
      signal?.removeEventListener('abort', abort);
      fn(value);
    };
    request.open('POST', url);
    request.responseType = 'json';
    request.timeout = 15 * 60 * 1000;
    for (const [name, value] of Object.entries(chatHeaders(new URL(url).origin, { 'Content-Type': file.type || 'application/octet-stream' }))) {
      request.setRequestHeader(name, value);
    }
    request.upload.onprogress = (event) => onProgress(Math.min(event.loaded, file.size));
    request.upload.onload = onSaving;
    request.onload = () => {
      const result = request.response;
      if (request.status >= 200 && request.status < 300 && result?.ok && result.url) settle(resolve, result);
      else settle(reject, new Error(result?.error || `上传失败（HTTP ${request.status}）`));
    };
    request.onerror = () => settle(reject, new Error('上传连接中断，请检查群聊主机与网络'));
    request.ontimeout = () => settle(reject, new Error('上传超时，请检查群聊主机与网络'));
    request.onabort = () => settle(reject, new Error('上传已中断'));
    signal?.addEventListener('abort', abort, { once: true });
    try { request.send(file); } catch (error) { settle(reject, error); }
  });
}


export async function uploadNativeChatAttachment({ id, origin, requesterId, token, accessToken, update, signal }) {
  const unsubscribe = window.api.chat.onUploadProgress(({ jobId, patch }) => {
    if (jobId === id) update(patch);
  });
  const abort = () => window.api.chat.cancelUpload(id).catch(() => {});
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    const result = await window.api.chat.uploadSelection({ jobId: id, origin, requesterId, token, accessToken });
    if (!result?.ok) throw Object.assign(new Error(result?.error || '上传失败'), { code: result?.code });
    return result;
  } finally {
    unsubscribe();
    signal.removeEventListener('abort', abort);
  }
}

export function createChatPublisher({ origin, payload, kind, addSentMessage }) {
  const publish = async ({ update, retryWith, checkpoint, retry }) => {
    retryWith('publish', publish);
    update({ state: 'publishing' });
    await checkpoint?.({ payload, kind });
    const send = async () => {
      const response = await fetch(`${origin}/api/msg`, {
        method: 'POST',
        headers: chatHeaders(origin, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
        signal: globalThis.AbortSignal.timeout(30000),
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => ({}));
        throw Object.assign(new Error(failure.error || '附件已保存，群聊发布失败'), { status: response.status });
      }
      const data = await response.json();
      if (!data.ok) throw new Error(data.error || '附件已保存，群聊发布失败');
      return data.msg;
    };
    // Only retry an explicitly rejected transient request with the original client ID.
    const msg = retry && payload.clientId
      ? await retry(send, { attempts: 3, retryable: error => [429, 503].includes(error.status) })
      : await send();
    addSentMessage(origin, msg);
    return kind;
  };
  return publish;
}
