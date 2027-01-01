const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { fileJob } = require('./file-jobs');
const { peerFetch } = require('./peer-transport');
const { MAX_BYTES } = require('./chat-folder');

async function uploadSelectedChatFile({ selection, origin, requesterId, accessToken, cacheDir, signal, progress }) {
  const endpoint = new URL(origin);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.origin !== origin) {
    throw new Error('群聊服务地址无效');
  }

  let source = selection.file;
  let staging;
  try {
    if (selection.folder) {
      progress({ state: 'packing', progress: 0 });
      await fs.promises.mkdir(cacheDir, { recursive: true });
      staging = await fs.promises.mkdtemp(path.join(cacheDir, 'archive-'));
      source = path.join(staging, 'folder.zip');
      await fileJob('chatZip', { root: selection.file, output: source }, {
        signal,
        onProgress: (p) => progress({ state: 'packing', progress: p?.percent ?? 0 }),
      });
    }
    const { size } = await fs.promises.stat(source);
    if (size > MAX_BYTES) throw Object.assign(new Error('附件超过 200MB'), { code: 'CHAT_FOLDER_LIMIT' });
    progress({ state: 'uploading', total: size, sent: 0 });
    const url = new URL('/api/upload', endpoint);
    url.searchParams.set('name', selection.folder ? `${selection.name}.zip` : selection.name);
    url.searchParams.set('requesterId', requesterId);
    if (selection.folder) url.searchParams.set('folder', '1');
    const headers = { 'Content-Type': selection.folder ? 'application/zip' : 'application/octet-stream', 'Content-Length': String(size) };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    let sent = 0;
    let lastReport = 0;
    const body = size ? Readable.from((async function* () {
      for await (const chunk of fs.createReadStream(source, { signal })) {
        yield chunk;
        sent += chunk.length;
        if (sent - lastReport >= Math.max(1, size / 100)) {
          lastReport = sent;
          progress({ sent });
        }
      }
      progress({ state: 'saving', sent });
    })(), { objectMode: false }) : Buffer.alloc(0);
    const response = await peerFetch(url, { method: 'POST', headers, body, duplex: 'half', redirect: 'error', signal });
    const result = await response.json();
    if (!response.ok || !result.ok || !result.url) throw new Error(result.error || '上传失败');
    return result;
  } finally {
    if (staging) await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { uploadSelectedChatFile };
