import { MAX_TEXT, longTextFile } from '../../core/chat-text.mjs';
import { chatHosts } from '../lib/chat-activity.js';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import { uploadChatAttachment, uploadNativeChatAttachment, createChatPublisher } from '../lib/chat-upload.js';
import { chatHeaders, chatResourceUrl, getChatToken } from '../lib/chat-access.js';
import { usePersistentState } from '../lib/ui-state.js';
import { messageKey } from '../lib/chat-activity.js';
import { MAX_ATTACHMENT_BYTES, MAX_FOLDER_FILES, FILE_LIMIT_MESSAGE, partitionChatAttachments } from '../lib/chat-attachment-batch.js';

const NICK_KEY = 'inner-net-nick';
const limitError = (message) => Object.assign(new Error(message), { code: 'CHAT_ATTACHMENT_LIMIT' });

const createClientId = () =>
  globalThis.crypto?.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;

export default function ChatPage({ isWin, isAdmin, chat, uploads, focusMessage, onNotificationSettings, onTransfer, onViewTasks }) {
  const { serverUrl, messages, status, lanUrl, online, myId, myName, addSentMessage } = chat;
  const { runBatch, track, handoffs, addHandoff, removeHandoff } = uploads;
  const [accessCode, setAccessCode] = useState('');
  const [inviteQR, setInviteQR] = useState('');
  const [serverInput, setServerInput] = useState(serverUrl);
  const [nick, setNick] = useState(() => localStorage.getItem(NICK_KEY) || '');
  const [text, setText] = usePersistentState('chat.draft', '');
  const [query, setQuery] = useState('');
  const [replyTo, setReplyTo] = useState(null);
  const [sendingText, setSendingText] = useState(false);
  const sending = sendingText || uploads.busy;
  const [batchProgress, setBatchProgress] = useState('');
  const [copiedId, setCopiedId] = useState(null);
  const [storageOpen, setStorageOpen] = useState(false);
  const [storage, setStorage] = useState(null);
  const [storageBusy, setStorageBusy] = useState(false);
  const [previewImage, setPreviewImage] = useState(null);
  const [previewView, setPreviewView] = useState({ scale: 1, rotate: 0, x: 0, y: 0 });
  const [previewDragging, setPreviewDragging] = useState(false);
  const previewImgRef = useRef(null);
  const previewDragRef = useRef(null);
  const previewMovedRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const dragDepth = useRef(0);
  const [hosts, setHosts] = useState([]);
  const hosting = Boolean(serverUrl) && serverUrl === chat.localUrl;
  const showDrawer = settingsOpen || !serverUrl;
  useEffect(() => {
    let active = true;
    const refresh = () => window.api.discovery.list().then(devices => {
      if (active) setHosts(chatHosts(devices, myId));
    }).catch(() => {});
    refresh();
    const timer = globalThis.setInterval(refresh, 15000);
    return () => { active = false; globalThis.clearInterval(timer); };
  }, [myId]);
  const listRef = useRef(null);
  const followLatestRef = useRef(!focusMessage);
  const focusedMessageRef = useRef(null);
  const positioned = useRef(null);

  const scrollToLatest = useCallback((force = false) => {
    if (!force && !followLatestRef.current) return;
    const scroll = () => {
      const list = listRef.current;
      if (list) list.scrollTop = list.scrollHeight;
    };
    globalThis.requestAnimationFrame(() => {
      scroll();
      globalThis.requestAnimationFrame(scroll);
    });
  }, []);

  const visibleMessages = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase();
    if (!keyword) return messages;
    return messages.filter((m) =>
      [m.nick, m.text, m.file?.name, m.reply?.text]
        .filter(Boolean)
        .join('\n')
        .toLocaleLowerCase()
        .includes(keyword)
    );
  }, [messages, query]);

  const galleryImages = useMemo(() => visibleMessages
    .filter((m) => Boolean(m.image))
    .map((m) => ({
      id: messageKey(m),
      url: chatResourceUrl(serverUrl, m.image),
      rawPath: m.image,
      nick: m.nick,
      ts: m.ts,
    })), [visibleMessages, serverUrl]);

  const previewIndex = useMemo(() => {
    if (!previewImage) return -1;
    const byId = previewImage.id ? galleryImages.findIndex((item) => item.id === previewImage.id) : -1;
    if (byId >= 0) return byId;
    return galleryImages.findIndex((item) => item.url === previewImage.url);
  }, [previewImage, galleryImages]);

  const resetPreviewView = useCallback(() => {
    setPreviewView({ scale: 1, rotate: 0, x: 0, y: 0 });
  }, []);

  const openPreview = useCallback((item) => {
    setPreviewImage(item);
    resetPreviewView();
  }, [resetPreviewView]);

  const stepPreview = useCallback((delta) => {
    if (galleryImages.length <= 1 || previewIndex < 0) return;
    const nextIdx = (previewIndex + delta + galleryImages.length) % galleryImages.length;
    setPreviewImage(galleryImages[nextIdx]);
    resetPreviewView();
  }, [galleryImages, previewIndex, resetPreviewView]);

  const zoomPreview = useCallback((factorOrValue, isAbsolute = false) => {
    setPreviewView((prev) => {
      const nextScale = isAbsolute ? factorOrValue : prev.scale * factorOrValue;
      const clamped = Math.max(0.25, Math.min(5, Math.round(nextScale * 100) / 100));
      return clamped === 1 ? { ...prev, scale: 1, x: 0, y: 0 } : { ...prev, scale: clamped };
    });
  }, []);

  useEffect(() => { setReplyTo(null); }, [chat.resetCount]);

  useEffect(() => {
    if (!previewImage) return undefined;
    const onMove = (event) => {
      const drag = previewDragRef.current;
      if (!drag) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) previewMovedRef.current = true;
      setPreviewView((prev) => ({ ...prev, x: drag.originX + dx, y: drag.originY + dy }));
    };
    const onUp = () => {
      if (!previewDragRef.current) return;
      previewDragRef.current = null;
      setPreviewDragging(false);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [previewImage]);

  useLayoutEffect(() => {
    if (focusMessage && focusedMessageRef.current && positioned.current !== focusMessage) {
      positioned.current = focusMessage;
      followLatestRef.current = false;
      focusedMessageRef.current.scrollIntoView({ block: 'center' });
      return;
    }
    scrollToLatest();
    const timer = setTimeout(scrollToLatest, 120);
    return () => clearTimeout(timer);
  }, [messages, focusMessage, scrollToLatest]);

  // 简易 toast
  const [toast, setToast] = useState(null);
  const toastTimer = useRef(null);
  const showToast = useCallback((msg, ok = true) => {
    setToast({ msg, ok });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3000);
  }, []);

  const asTextFile = text.length > MAX_TEXT;
  const send = async () => {
    const t = text.trim();
    if (!t || !serverUrl || status !== 'connected' || !myId || sending) return;
    if (asTextFile) {
      const file = longTextFile(text);
      return runBatch(() => sendFile(file.name, () => file, { asDocument: true }));
    }
    setSendingText(true);
    try {
      const response = await fetch(`${serverUrl}/api/msg`, {
        method: 'POST',
        headers: chatHeaders(serverUrl, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          clientId: createClientId(),
          requesterId: myId,
          nick: nick || myName || '我的设备',
          text: t,
          ...(replyTo ? { replyTo: { id: replyTo.id } } : {}),
        }),
      });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || '发送失败');
      addSentMessage(serverUrl, data.msg);
      setText(current => current === text ? '' : current);
      setReplyTo(current => current === replyTo ? null : current);
    } catch (e) {
      showToast(String(e.message || e), false);
    } finally {
      setSendingText(false);
    }
  };

  const reportLimit = (name, reason, token) => {
    if (token) addHandoff({ name, reason, token });
    else showToast(`${name} · ${reason}。请从本机选择文件并转到 P2P。`, false);
  };

  const sendFile = async (name, prepare, { folder = false, transferToken, nativeToken, caption = true, asDocument = false } = {}) => {
    const message = {
      clientId: createClientId(), requesterId: myId, nick: nick || myName || '我的设备',
      text: caption && !asDocument ? text.trim() : '', ...(caption && replyTo ? { replyTo: { id: replyTo.id } } : {}),
    };
    try {
      const kind = await track({ name, origin: serverUrl }, async (job) => {
        const file = nativeToken ? null : await prepare(job.update);
        if (file && file.size > MAX_ATTACHMENT_BYTES) throw limitError(folder ? '压缩后文件超过 200MB' : FILE_LIMIT_MESSAGE);
        const suffix = folder ? '&folder=1' : '';
        const url = `${serverUrl}/api/upload?name=${encodeURIComponent(file?.name || '')}&requesterId=${encodeURIComponent(myId)}${suffix}`;
        const transmit = async ({ id, update, signal, retryWith, checkpoint, retry }) => {
          retryWith('upload', transmit);
          let uploaded;
          if (nativeToken) {
            uploaded = await uploadNativeChatAttachment({ id, origin: serverUrl, requesterId: myId, token: nativeToken, accessToken: getChatToken(serverUrl), update, signal });
          } else {
            update({ state: 'uploading', sent: 0, total: file.size, progress: null });
            let reported = 0;
            uploaded = await uploadChatAttachment(url, file, (sent) => {
              if (sent - reported >= Math.max(1, file.size / 100)) {
                reported = sent;
                update({ sent });
              }
            }, () => update({ state: 'saving', sent: file.size }), undefined, signal);
          }
          signal.throwIfAborted();
          update({ sent: uploaded.size ?? file?.size ?? 0 });
          const payload = uploaded.kind === 'image'
            ? { ...message, image: uploaded.url }
            : { ...message, file: { url: uploaded.url, name: uploaded.name, kind: uploaded.kind, size: uploaded.size } };
          return createChatPublisher({ origin: serverUrl, payload, kind: uploaded.kind, addSentMessage })({ update, retryWith, checkpoint, retry });
        };
        return transmit(job);
      });
      if (!kind) return;
      if (caption) {
        setText((current) => current === text ? '' : current);
        setReplyTo((current) => current === replyTo ? null : current);
      }
      showToast(kind === 'image' ? '图片已发送' : kind === 'folder' ? '文件夹已发送' : '文件已发送');
    } catch (error) {
      if (['CHAT_ATTACHMENT_LIMIT', 'CHAT_FOLDER_LIMIT'].includes(error.code)) reportLimit(name, error.message, transferToken);
      else showToast(String(error.message || error), false);
    }
  };

  const sendFolder = (name, loadFiles, caption) => sendFile(`${name}.zip`, async (update) => {
    const files = await loadFiles();
    if (!files.length) throw new Error('文件夹内没有可发送的文件');
    if (files.length > MAX_FOLDER_FILES) throw limitError('文件夹最多包含 500 个文件');
    if (files.reduce((sum, file) => sum + file.size, 0) > MAX_ATTACHMENT_BYTES) throw limitError('文件夹原始内容不能超过 200MB');
    update({ state: 'packing', progress: 0 });
    const zip = new JSZip();
    files.forEach((file) => zip.file(file.relativePath || file.webkitRelativePath || file.name, file));
    let reported = 0;
    const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } }, ({ percent }) => {
      if (percent - reported >= 1) {
        reported = percent;
        update({ progress: percent });
      }
    });
    return new globalThis.File([blob], `${name}.zip`, { type: 'application/zip' });
  }, { folder: true, caption });

  const sendCandidates = async (items) => {
    const { ready, limited, errors } = partitionChatAttachments(items);
    for (const item of limited) if (item.token) reportLimit(item.name, item.reason, item.token);
    for (const [index, item] of ready.entries()) {
      const caption = index === 0 && !asTextFile;
      setBatchProgress(`${index + 1}/${ready.length} · ${item.name}`);
      if (item.kind === 'folder') {
        if (item.loadFiles) await sendFolder(item.name, item.loadFiles, caption);
        else await sendFile(`${item.name}.zip`, null, { caption, folder: true, transferToken: item.transferToken, nativeToken: item.transferToken });
      } else if (item.file) await sendFile(item.name, () => item.file, { caption });
      else {
        const descriptor = item.files[0];
        await sendFile(item.name, null, { caption, transferToken: descriptor.token, nativeToken: descriptor.token });
      }
    }
    const issues = [
      ...errors.map((item) => `${item.name} · ${item.error}`),
      ...limited.filter((item) => !item.token).map((item) => `${item.name} · ${item.reason}，请从磁盘重新选择后转到 P2P`),
    ];
    if (issues.length) showToast(issues.join('；'), false);
  };

  const sendBatch = (pick) => runBatch(async () => {
    if (!serverUrl || status !== 'connected' || !myId) return showToast('群聊未连接', false);
    try { await sendCandidates(await pick()); }
    catch (error) { showToast(String(error.message || error), false); }
    finally { setBatchProgress(''); }
  });

  const chooseAttachments = (kind) => sendBatch(() => window.api.chat.selectAttachments(kind));
  const sendBrowserFiles = (files, entries = []) => sendBatch(async () => {
    let selected = [];
    try { selected = await window.api.chat.selectDroppedAttachments(files); } catch { /* Clipboard blobs can be sent without a local path. */ }
    return files.map((file, index) => {
      if (selected[index]) return selected[index];
      const entry = entries[index];
      if (!entry?.isDirectory) return file ? { name: file.name || '剪贴板附件', file } : null;
      return { kind: 'folder', name: entry.name, async loadFiles() {
        const output = [];
        await collectEntryFiles(entry, output);
        return output;
      } };
    });
  });

  const dragFiles = event => Array.from(event.dataTransfer?.types || []).includes('Files');
  const resetDrag = () => {
    dragDepth.current = 0;
    setDragging(false);
  };
  const onDrop = (event) => {
    resetDrag();
    const data = event.dataTransfer;
    if (!dragFiles(event) && !data?.files?.length) return;
    event.preventDefault();
    if (sending) return showToast('请等待当前发送完成后再拖入附件', false);
    const items = Array.from(data.items || []).filter(item => item.kind === 'file');
    const files = Array.from(data.files || []);
    const entries = items.map(item => item.webkitGetAsEntry?.());
    const dropped = items.length ? items.map((item, i) => item.getAsFile?.() || files[i]) : files;
    if (!dropped.length) return showToast('未读取到附件，请点击发送附件或发送文件夹', false);
    sendBrowserFiles(dropped, entries);
  };

  const handoff = async (item) => {
    try {
      const file = await window.api.transfer.fromChatSelection(item.token);
      removeHandoff(item.token);
      onTransfer?.(file);
    } catch (error) {
      removeHandoff(item.token);
      showToast(String(error.message || error), false);
    }
  };

  const loadStorage = useCallback(async () => {
    if (!isWin) return;
    setStorageBusy(true);
    try { setStorage(await window.api.chat.storageStats()); }
    catch (e) { showToast(String(e.message || e), false); }
    finally { setStorageBusy(false); }
  }, [isWin, showToast]);

  const openStorage = useCallback(() => {
    setStorageOpen(true);
    loadStorage();
  }, [loadStorage]);

  const clearStorage = useCallback(async (scope) => {
    const labels = { messages: '清空全部聊天记录', orphaned: '删除未被消息引用的缓存文件', all: '清空聊天记录及全部文件缓存' };
    if (!window.confirm(`确定要${labels[scope]}吗？此操作无法撤销。`)) return;
    setStorageBusy(true);
    try {
      const result = await window.api.chat.clearStorage(scope);
      setStorage(result.stats);
      showToast(`清理完成，释放 ${formatBytes(result.removedBytes)}`);
    } catch (e) { showToast(String(e.message || e), false); }
    finally { setStorageBusy(false); }
  }, [showToast]);

  const onPaste = (event) => {
    const files = Array.from(event.clipboardData?.items || [])
      .filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter(Boolean);
    if (!files.length) return;
    event.preventDefault();
    if (!sending) sendBrowserFiles(files);
  };

  // 图片复制（主进程原生剪贴板，必要时用 Canvas 转 PNG 兜底）
  const copyImage = useCallback(async (url, imgEl = null) => {
    try {
      const result = await window.api.chat.copyImage?.({ url });
      if (result?.ok) {
        showToast('图片已复制到剪贴板');
        return;
      }
      if (result?.needsPngFallback || !window.api.chat.copyImage) {
        const source = imgEl || previewImgRef.current;
        if (source && source.complete && source.naturalWidth > 0) {
          const canvas = document.createElement('canvas');
          canvas.width = source.naturalWidth;
          canvas.height = source.naturalHeight;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(source, 0, 0);
          const pngDataUrl = canvas.toDataURL('image/png');
          const fallbackRes = await window.api.chat.copyImage?.({ pngDataUrl });
          if (fallbackRes?.ok) {
            showToast('图片已复制到剪贴板');
            return;
          }
        }
      }
      throw new Error(result?.error || '复制图片失败');
    } catch (err) {
      showToast(String(err?.message || '复制图片失败'), false);
    }
  }, [showToast]);

  // 图片另存为（调用系统保存对话框）
  const saveImage = useCallback(async (item) => {
    if (!item?.url) return;
    try {
      const extMatch = String(item.rawPath || item.url).match(/\.(png|jpe?g|gif|webp|bmp|tiff?|ico|avif|heic|heif)(?:$|\?)/i);
      const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : '.png';
      const stamp = item.ts ? new Date(item.ts).toISOString().replace(/[:.]/g, '-').slice(0, 19) : String(Date.now());
      const defaultName = `InnerBridge-${stamp}${ext}`;
      const result = await window.api.chat.saveImage?.({ url: item.url, defaultName });
      if (result?.canceled) return;
      if (!result?.ok) throw new Error(result?.error || '保存图片失败');
      showToast('图片已保存');
    } catch (err) {
      showToast(String(err?.message || '保存图片失败'), false);
    }
  }, [showToast]);

  useEffect(() => {
    if (!previewImage) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setPreviewImage(null);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        stepPreview(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        stepPreview(1);
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        zoomPreview(1.25);
      } else if (event.key === '-') {
        event.preventDefault();
        zoomPreview(0.8);
      } else if (event.key === '0') {
        event.preventDefault();
        resetPreviewView();
      } else if (event.key === 'r' || event.key === 'R') {
        event.preventDefault();
        setPreviewView((prev) => ({ ...prev, rotate: (prev.rotate + 90) % 360 }));
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        saveImage(previewImage);
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c') {
        event.preventDefault();
        copyImage(previewImage.url, previewImgRef.current);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [previewImage, stepPreview, zoomPreview, resetPreviewView, saveImage, copyImage]);

  // 文字消息保存为 .txt 下载
  const saveText = useCallback((txt) => {
    const blob = new Blob([txt || ''], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `消息-${Date.now()}.txt`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(a.href);
    }, 100);
    showToast('已保存为 txt');
  }, [showToast]);

  const copyMsg = useCallback(async (m, button) => {
    const selection = window.getSelection();
    const body = button.closest('.chat-msg-content')?.querySelector('.chat-body-text');
    const value = selection && !selection.isCollapsed && body?.contains(selection.anchorNode) &&
      body.contains(selection.focusNode) ? selection.toString() : m.text;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(m.id);
      setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // 降级：创建隐藏输入框复制
      const ta = document.createElement('textarea');
      ta.value = value;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      setCopiedId(m.id);
      setTimeout(() => setCopiedId(null), 1500);
    }
  }, []);

  const joinChat = async (event) => {
    event.preventDefault();
    try { await chat.join(accessCode.trim()); setAccessCode(''); }
    catch (error) { showToast(error.message, false); }
  };
  const showInvite = async () => {
    try { setInviteQR(await window.api.chat.inviteCodeImage()); }
    catch { showToast('无法生成二维码，可复制群聊地址', false); }
  };
  const connect = (address = serverInput) => {
    if (sending) return;
    if (text.trim() && address !== serverUrl && !window.confirm('切换群聊将清空当前草稿，继续吗？')) return;
    try { setServerInput(chat.connect(address)); }
    catch { showToast('请输入群聊服务器地址，例如 192.168.5.50:7890', false); }
  };

  return (
    <div
      className={`chat-page ${dragging ? 'is-dragging' : ''}`}
      onDragEnter={e => {
        if (!dragFiles(e)) return;
        e.preventDefault();
        dragDepth.current++;
        setDragging(!sending && status === 'connected');
      }}
      onDragOver={e => {
        if (!dragFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = sending || status !== 'connected' ? 'none' : 'copy';
      }}
      onDragLeave={() => { if (--dragDepth.current <= 0) resetDrag(); }}
      onDragEnd={resetDrag}
      onPaste={onPaste}
      onDrop={onDrop}
    >
      {dragging && <div className="chat-drop-overlay">松开鼠标发送文件或文件夹</div>}
      <div className="chat-head">
        <div className="chat-title">
          <h3>局域网群聊</h3>
          <span className="chat-status">
            <span className={`chat-dot ${status === 'connected' ? 'on' : ''}`} />
            {status === 'connected' ? `${online} 人在线` : status === 'connecting' ? '连接中…' : status === 'restricted' ? '需访问码' : '已断开'}
          </span>
          <button
            type="button"
            className="chat-host-pill"
            title="点击切换群聊主机或修改设置"
            onClick={() => setSettingsOpen((open) => !open)}
          >
            {hosting ? '本机群聊' : (serverUrl ? serverUrl.replace(/^https?:\/\//, '') : '未连接主机')}
          </button>
        </div>
        <div className="chat-head-right">
          <input
            className="text-input chat-search-input"
            placeholder="搜索消息…"
            aria-label="搜索消息"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {hosting && lanUrl && (
            <button
              type="button"
              className={`btn small ghost ${inviteOpen ? 'is-active' : ''}`}
              onClick={() => setInviteOpen((open) => !open)}
            >
              邀请加入
            </button>
          )}
          <button
            type="button"
            className={`btn small ghost ${showDrawer ? 'is-active' : ''}`}
            aria-expanded={showDrawer}
            onClick={() => setSettingsOpen((open) => !open)}
          >
            设置{showDrawer ? ' ▴' : ' ▾'}
          </button>
        </div>
      </div>

      {showDrawer && (
        <div className="chat-settings-drawer">
          <div className="chat-drawer-row">
            <select
              className="text-input"
              aria-label="选择群聊主机"
              value=""
              disabled={sending}
              onChange={(e) => { connect(e.target.value); setSettingsOpen(false); }}
            >
              <option value="" disabled>选择群聊主机</option>
              {chat.localUrl && <option value={chat.localUrl}>本机群聊</option>}
              {hosts.map((h) => <option key={h.origin} value={h.origin}>{h.name} · {h.origin}</option>)}
            </select>
            <input
              className="text-input chat-server-input"
              aria-label="群聊地址"
              placeholder="主机地址，例如 192.168.5.50:7890"
              value={serverInput}
              onChange={(e) => setServerInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { connect(); setSettingsOpen(false); } }}
            />
            <button className="btn small" disabled={sending} onClick={() => { connect(); setSettingsOpen(false); }}>连接</button>
          </div>
          <div className="chat-drawer-row">
            <input
              className="text-input chat-nick-input"
              placeholder="昵称"
              aria-label="昵称"
              maxLength={32}
              value={nick}
              onChange={(e) => {
                setNick(e.target.value);
                localStorage.setItem(NICK_KEY, e.target.value);
              }}
            />
            <button className="btn small ghost" onClick={onViewTasks}>查看任务</button>
            <button className="btn small ghost" onClick={onNotificationSettings}>通知设置</button>
            {hosting && <button className="btn small ghost" onClick={openStorage}>记录管理</button>}
          </div>
        </div>
      )}

      {status === 'restricted' && <form className="row chat-join" onSubmit={joinChat}>
        <label htmlFor="desktop-chat-code">群聊访问码</label>
        <input id="desktop-chat-code" className="text-input" type="password" inputMode="numeric" maxLength={8} value={accessCode} onChange={(event) => setAccessCode(event.target.value)} required />
        <button className="btn primary" type="submit">加入群聊</button>
      </form>}
      {hosting && lanUrl && inviteOpen && (
        <div className="lan-banner">
          <span className="lan-banner-icon">⌁</span>
          <div>
            <strong>邀请其他设备加入</strong>
            <span>在手机或其他设备浏览器打开 <code className="mono">{lanUrl}</code></span>
          </div>
          {inviteQR ? <img width="88" height="88" alt="群聊地址二维码" src={inviteQR} /> : <button className="btn small ghost" onClick={showInvite}>显示二维码</button>}
          <button className="btn small ghost" onClick={async () => { await navigator.clipboard?.writeText(lanUrl); showToast('群聊地址已复制'); }}>复制地址</button>
        </div>
      )}

      <div className="chat-list" ref={listRef} onScroll={(event) => {
        const list = event.currentTarget;
        followLatestRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
      }}>
        {visibleMessages.length === 0 ? (
          <div className="chat-empty">
            <span className="chat-empty-icon">{query ? '⌕' : '◇'}</span>
            <strong>{query ? '没有匹配的消息' : status === 'connected' ? '群聊已经准备好了' : '正在等待连接'}</strong>
            <span>{query ? '换个关键词再试试' : status === 'connected' ? '发一条消息，开始和局域网设备交流' : '连接成功后即可收发消息'}</span>
          </div>
        ) : (
          visibleMessages.map((m) => {
            const focused = focusMessage && messageKey(m) === messageKey(focusMessage);
            return (
            <div className={`chat-msg ${m.requesterId === myId ? 'mine' : ''}${focused ? ' notification-focus' : ''}`} key={messageKey(m)} ref={focused ? focusedMessageRef : null}>
              <span className="chat-avatar" aria-hidden="true">{String(m.nick || '?').trim().slice(0, 1).toLocaleUpperCase()}</span>
              <div className="chat-msg-content">
                <div className="chat-msg-actions">
                  <button className="chat-copy" onClick={() => setReplyTo(m)}>回复</button>
                  {m.image && (
                    <>
                      <button className="chat-copy" onClick={() => openPreview({ id: messageKey(m), url: chatResourceUrl(serverUrl, m.image), rawPath: m.image, nick: m.nick, ts: m.ts })}>预览</button>
                      <button className="chat-copy" onClick={() => copyImage(chatResourceUrl(serverUrl, m.image))}>复制图片</button>
                      <button className="chat-copy" onClick={() => saveImage({ url: chatResourceUrl(serverUrl, m.image), rawPath: m.image, nick: m.nick, ts: m.ts })}>另存为</button>
                    </>
                  )}
                  {m.text && (
                    <button className="chat-copy" title="选中文字后复制选区，未选中时复制全文" onMouseDown={e => e.preventDefault()} onClick={e => copyMsg(m, e.currentTarget)}>
                      {copiedId === m.id ? '已复制 ✓' : '复制'}
                    </button>
                  )}
                  {m.text && (
                    <button className="chat-copy" onClick={() => saveText(m.text)} title="保存为 txt 下载">保存</button>
                  )}
                </div>
                <div className="chat-msg-head">
                  <span className="chat-msg-nick">{m.nick}</span>
                  <time title={new Date(m.ts).toLocaleString('zh-CN')}>
                    {new Date(m.ts).toDateString() !== new Date().toDateString() && new Date(m.ts).toLocaleDateString('zh-CN') + ' '}
                    {new Date(m.ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                  </time>
                </div>
                <div className={m.image ? "chat-photo" : "chat-msg-bubble"}>
                  {m.reply && (
                    <div className="chat-reply-quote">
                      <strong>{m.reply.nick}</strong>
                      <span>{m.reply.text}</span>
                    </div>
                  )}
                  {m.image && (
                    <img
                      className="chat-img"
                      src={chatResourceUrl(serverUrl, m.image)}
                      alt="图片" referrerPolicy="no-referrer"
                      loading="lazy"
                      title="点击预览图片"
                      onLoad={() => scrollToLatest()}
                      onClick={() => openPreview({ id: messageKey(m), url: chatResourceUrl(serverUrl, m.image), rawPath: m.image, nick: m.nick, ts: m.ts })}
                      onError={(e) => { e.target.style.display = 'none'; }}
                    />
                  )}
                  {m.file && (
                    <a className="chat-file" href={chatResourceUrl(serverUrl, m.file.url)} download={m.file.name} referrerPolicy="no-referrer" title="点击下载">
                      <span className="chat-file-icon">{m.file.kind === 'folder' ? '🗂️' : m.file.kind === 'archive' ? '🗜️' : '📄'}</span>
                      <span className="chat-file-name">{m.file.name}</span>
                      <span className="chat-file-dl">下载</span>
                    </a>
                  )}
                  {m.text && <span className={m.image ? "chat-body-text chat-msg-bubble" : "chat-body-text"}>{m.text.split(/(@[\w\-\u4e00-\u9fff]+)/g).map((part, i) => part.startsWith('@') ? <mark className="chat-mention" key={i}>{part}</mark> : <React.Fragment key={i}>{part}</React.Fragment>)}</span>}
                </div>
              </div>
            </div>
            );
          })
        )}
      </div>

      {handoffs.length > 0 && <section className="chat-handoffs" aria-label="待转到 P2P 的附件">
        {handoffs.map((item) => <div className="row" key={item.token}>
          <span className="hint">{item.name} · {item.reason}</span>
          <button className="btn small" onClick={() => handoff(item)}>转到 P2P</button>
          <button className="btn small ghost" onClick={() => removeHandoff(item.token)}>移除</button>
        </div>)}
      </section>}
      {batchProgress && <div className="hint" role="status">正在发送 {batchProgress}</div>}
      <div className="chat-composer">
        {replyTo && (
          <div className="chat-replying">
            <span>回复 <strong>{replyTo.nick}</strong>：{replyTo.text || (replyTo.image ? '[图片]' : `[文件] ${replyTo.file?.name || ''}`)}</span>
            <button onClick={() => setReplyTo(null)} aria-label="取消回复">×</button>
          </div>
        )}
        <textarea
          className="chat-input"
          placeholder="输入消息，或直接拖入文件、文件夹，粘贴截图…"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (!e.nativeEvent.isComposing && e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="chat-composer-footer">
          <span className="chat-input-hint">{asTextFile ? '长文本将完整保存为 UTF-8 TXT 附件' : isWin && isAdmin ? '管理员模式可能无法拖入文件，请点选附件或以普通权限重启' : '可拖入文件或文件夹 · Shift+Enter 换行'}</span>
          <div className="chat-composer-actions">
            <button type="button" className="btn small" disabled={sending || status !== 'connected'}
              onClick={() => chooseAttachments('any')}>发送附件</button>
            <button type="button" className="btn small" disabled={sending || status !== 'connected'}
              onClick={() => chooseAttachments('folder')}>发送文件夹</button>
            <button className="btn primary chat-send-btn" onClick={send} disabled={!serverUrl || !myId || status !== 'connected' || sending}>
              {sending ? '发送中…' : asTextFile ? '发送 TXT' : '发送'}
            </button>
          </div>
        </div>
      </div>

      {storageOpen && (
        <div className="modal-mask" onClick={() => setStorageOpen(false)}>
          <div className="modal chat-storage-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>聊天记录与缓存管理</h3>
              <button className="btn small" onClick={() => setStorageOpen(false)}>关闭</button>
            </div>
            <div className="modal-body">
              <p className="hint">数据仅保存在这台 Windows 共享主机。删除后无法恢复。</p>
              {storage?.locations && (
                <div className="chat-storage-locations">
                  <strong>本机存储位置</strong>
                  <div>数据目录：<code>{storage.locations.dataDir}</code></div>
                  <div>聊天记录：<code>{storage.locations.messagesFile}</code></div>
                  <div>图片缓存：<code>{storage.locations.imagesDir}</code></div>
                  <div>文件缓存：<code>{storage.locations.filesDir}</code></div>
                </div>
              )}
              <div className="chat-storage-grid">
                <StorageItem label="聊天消息" value={storage ? `${storage.messageCount} 条 · ${formatBytes(storage.historyBytes)}` : '—'} />
                <StorageItem label="图片缓存" value={storage ? `${storage.imageCount} 个 · ${formatBytes(storage.imageBytes)}` : '—'} />
                <StorageItem label="文件缓存" value={storage ? `${storage.fileCount} 个 · ${formatBytes(storage.fileBytes)}` : '—'} />
                <StorageItem label="合计占用" value={storage ? formatBytes(storage.totalBytes) : '—'} />
              </div>
              <div className="chat-storage-actions">
                <button className="btn" disabled={storageBusy} onClick={loadStorage}>刷新统计</button>
                <button className="btn" disabled={storageBusy} onClick={() => clearStorage('messages')}>清空聊天记录</button>
                <button className="btn" disabled={storageBusy} onClick={() => clearStorage('orphaned')}>清理无引用缓存</button>
                <button className="btn danger" disabled={storageBusy} onClick={() => clearStorage('all')}>全部清空</button>
                <button className="btn" onClick={async () => { const data = await window.api.chat.exportHistory({ format: 'json' }); await navigator.clipboard.writeText(data); showToast('JSON 历史已复制'); }}>导出 JSON</button>
                <button className="btn" onClick={async () => { const data = await window.api.chat.exportHistory({ format: 'md' }); await navigator.clipboard.writeText(data); showToast('Markdown 历史已复制'); }}>导出 Markdown</button>
                <button className="btn" onClick={async () => { const raw = window.prompt('输入要删除的消息 ID（逗号分隔）'); if (!raw) return; const r = await window.api.chat.deleteMessages(raw.split(',').map((x) => Number(x.trim())).filter(Number.isInteger)); showToast(`已删除 ${r.count} 条消息`); }}>按 ID 删除消息</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {previewImage && (
        <div
          className="chat-preview-mask"
          role="presentation"
          onClick={() => {
            if (previewMovedRef.current) { previewMovedRef.current = false; return; }
            setPreviewImage(null);
          }}
        >
          <div className="chat-preview" role="dialog" aria-modal="true" aria-label="图片预览" onClick={(e) => e.stopPropagation()}>
            <div className="chat-preview-head">
              <div>
                <strong>
                  {previewImage.nick || '群聊图片'}
                  {galleryImages.length > 1 && previewIndex >= 0 ? ` · ${previewIndex + 1} / ${galleryImages.length}` : ''}
                </strong>
                <span>{previewImage.ts ? new Date(previewImage.ts).toLocaleString('zh-CN') : ''}</span>
              </div>
              <div className="chat-preview-actions">
                <button type="button" className="btn small" onClick={() => copyImage(previewImage.url, previewImgRef.current)}>复制图片</button>
                <button type="button" className="btn small" onClick={() => saveImage(previewImage)}>另存为…</button>
                <button type="button" className="btn small primary" onClick={() => setPreviewImage(null)}>关闭</button>
              </div>
            </div>
            <div
              className={`chat-preview-stage ${previewDragging ? 'is-dragging' : ''}`}
              onWheel={(e) => {
                e.preventDefault();
                zoomPreview(e.deltaY < 0 ? 1.15 : 0.87);
              }}
              onClick={(e) => {
                if (e.target !== e.currentTarget) return;
                if (previewMovedRef.current) { previewMovedRef.current = false; return; }
                setPreviewImage(null);
              }}
            >
              {galleryImages.length > 1 && (
                <button
                  type="button"
                  className="chat-preview-nav prev"
                  aria-label="上一张"
                  onClick={(e) => { e.stopPropagation(); stepPreview(-1); }}
                >
                  ‹
                </button>
              )}
              <img
                ref={previewImgRef}
                src={previewImage.url}
                referrerPolicy="no-referrer"
                crossOrigin="anonymous"
                draggable={false}
                alt="群聊图片预览"
                style={{
                  transform: `translate3d(${previewView.x}px, ${previewView.y}px, 0) scale(${previewView.scale}) rotate(${previewView.rotate}deg)`,
                  transition: previewDragging ? 'none' : 'transform 0.16s ease-out',
                }}
                onMouseDown={(e) => {
                  if (e.button !== 0) return;
                  e.preventDefault();
                  previewMovedRef.current = false;
                  previewDragRef.current = {
                    startX: e.clientX,
                    startY: e.clientY,
                    originX: previewView.x,
                    originY: previewView.y,
                  };
                  setPreviewDragging(true);
                }}
                onDoubleClick={() => {
                  if (previewView.scale > 1.05 || previewView.x !== 0 || previewView.y !== 0) {
                    resetPreviewView();
                  } else {
                    setPreviewView((prev) => ({ ...prev, scale: 2, x: 0, y: 0 }));
                  }
                }}
              />
              {galleryImages.length > 1 && (
                <button
                  type="button"
                  className="chat-preview-nav next"
                  aria-label="下一张"
                  onClick={(e) => { e.stopPropagation(); stepPreview(1); }}
                >
                  ›
                </button>
              )}
            </div>
            <div className="chat-preview-toolbar">
              <div className="chat-preview-controls">
                <button type="button" className="btn small ghost" onClick={() => zoomPreview(0.8)} title="缩小 (-)">－</button>
                <span className="chat-preview-zoom mono">{Math.round(previewView.scale * 100)}%</span>
                <button type="button" className="btn small ghost" onClick={() => zoomPreview(1.25)} title="放大 (+)">＋</button>
                <button type="button" className="btn small ghost" onClick={() => setPreviewView((prev) => ({ ...prev, rotate: (prev.rotate + 90) % 360 }))} title="旋转 90° (R)">旋转</button>
                <button type="button" className="btn small ghost" onClick={resetPreviewView} title="复位 (0)">复位</button>
              </div>
              <span className="chat-preview-hint">滚轮缩放 · 拖拽移动 · 双击放大 · ←/→ 切换 · Esc 关闭</span>
            </div>
          </div>
        </div>
      )}

      {toast && <div className={`toast ${toast.ok ? '' : 'err'}`}>{toast.msg}</div>}
    </div>
  );
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function StorageItem({ label, value }) {
  return <div className="chat-storage-item"><span>{label}</span><strong>{value}</strong></div>;
}

async function collectEntryFiles(entry, output, parentPath = '') {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    Object.defineProperty(file, 'relativePath', { value: `${parentPath}${entry.name}`, enumerable: false });
    output.push(file);
    if (output.length > MAX_FOLDER_FILES) throw limitError('文件夹最多包含 500 个文件');
    return;
  }
  if (!entry.isDirectory) return;
  const reader = entry.createReader();
  while (true) {
    const entries = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!entries.length) break;
    for (const child of entries) await collectEntryFiles(child, output, `${parentPath}${entry.name}/`);
  }
}
