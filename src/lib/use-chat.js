import { useCallback, useEffect, useRef, useState } from 'react';
import { addChatMessage, emptyChatActivity, initialChatOrigin, normalizeChatOrigin, restoreChatHistory, loadChatHistory, loadChatCursor, saveChatCursor } from './chat-activity.js';

import { chatHeaders, chatResourceUrl, saveChatToken } from './chat-access.js';

const HOST_KEY = 'inner-net-chat-host';

export function useChat(platform, watchingChat) {
  const [serverUrl, setServerUrl] = useState('');
  const [localUrl, setLocalUrl] = useState('');
  const [lanUrl, setLanUrl] = useState('');
  const [myDevice, setMyDevice] = useState(null);
  const [room, setRoom] = useState(null);
  const [authVersion, setAuthVersion] = useState(0);
  const [resetCount, setResetCount] = useState(0);
  const connection = useRef(null);
  const watching = useRef(false);

  const markRead = useCallback(() => connection.current?.markRead(), []);

  useEffect(() => {
    const update = () => {
      watching.current = watchingChat && document.visibilityState === 'visible' && document.hasFocus();
      if (watching.current) markRead();
    };
    update();
    document.addEventListener('visibilitychange', update);
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
    };
  }, [watchingChat, markRead]);

  const join = async (code) => {
    const response = await fetch(`${serverUrl}/api/chat/join`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }), cache: 'no-store',
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || '无法加入群聊');
    saveChatToken(serverUrl, result.token);
    setAuthVersion((version) => version + 1);
  };

  const connect = (value) => {
    const origin = normalizeChatOrigin(value);
    if (!origin) throw new Error('请输入群聊服务器地址');
    if (origin === localUrl) localStorage.removeItem(HOST_KEY);
    else localStorage.setItem(HOST_KEY, origin);
    if (origin === serverUrl) setAuthVersion(version => version + 1);
    setServerUrl(origin);
    return origin;
  };

  useEffect(() => {
    let active = true;
    window.api.device.info().then((device) => {
      if (active) setMyDevice(device);
    }).catch(console.error);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!platform) return;
    let active = true;
    window.api.chat.info().then((info) => {
      if (!active) return;
      if (info?.url) {
        saveChatToken(info.url, info.accessToken);
        setLocalUrl(info.url);
        setServerUrl(initialChatOrigin(localStorage.getItem(HOST_KEY), info.url));
        setLanUrl(info.lanUrl);
      } else {
        try { setServerUrl(normalizeChatOrigin(localStorage.getItem(HOST_KEY))); } catch { /* 旧地址无效，等待输入 */ }
      }
    }).catch(() => {
      if (!active) return;
      try { setServerUrl(normalizeChatOrigin(localStorage.getItem(HOST_KEY))); } catch { /* 旧地址无效，等待输入 */ }
    });
    return () => { active = false; };
  }, [platform]);

  const myId = myDevice?.deviceId || '';
  useEffect(() => {
    if (!serverUrl || !myId) return;
    setRoom({ origin: serverUrl, status: 'connecting', online: 0, ...emptyChatActivity });
    let stream = null;
    let disposed = false;
    let rechecking = false;
    let current = emptyChatActivity;
    let loadedHistory = false;
    const savedCursor = loadChatCursor(localStorage, serverUrl);
    let seenCursor = savedCursor;
    let readCursor = savedCursor;
    const persistRead = (message) => {
      readCursor = message ? { id: message.id, ts: message.ts } : { id: 0, ts: 0 };
      saveChatCursor(localStorage, serverUrl, readCursor);
    };
    const notifyUnread = () => window.api.notifications.chatUnread().catch(() => {});
    let pending = null;
    const update = (next) => {
      current = next;
      setRoom((previous) => ({ ...previous, ...next }));
    };
    const receive = (message, local = false) => {
      const next = addChatMessage(current, message, { watching: watching.current || local, myId });
      if (pending && message?.id) pending.live.set(message.id, message);
      const isNewUnread = next.unread.includes(message) && !current.unread.includes(message);
      update(next);
      if (loadedHistory) {
        seenCursor = next.messages.at(-1) || seenCursor;
        if (watching.current) persistRead(seenCursor);
      }
      if (isNewUnread) {
        const coveredByLocalMobile = serverUrl === localUrl && /^(mob_|web_)/.test(String(message?.requesterId || ''));
        if (!coveredByLocalMobile) notifyUnread();
      }
    };
    connection.current = {
      origin: serverUrl,
      receive,
      markRead: () => {
        if (current.unread.length) update({ ...current, unread: [] });
        if (loadedHistory) persistRead(seenCursor);
        if (pending) pending.countUnread = false;
      },
    };
    const refreshHistory = async (countUnread) => {
      pending?.controller.abort();
      const snapshot = {
        controller: new globalThis.AbortController(),
        cursor: countUnread ? seenCursor : null,
        countUnread,
        live: new Map(),
      };
      pending = snapshot;
      try {
        const messages = await loadChatHistory(async (before) => {
          const url = `${serverUrl}/api/msg?limit=200${before ? `&before=${before}` : ''}`;
          const response = await fetch(url, { signal: snapshot.controller.signal, cache: 'no-store', headers: chatHeaders(serverUrl) });
          if (!response.ok) throw new Error('读取群聊记录失败');
          const data = await response.json();
          if (!Array.isArray(data.messages)) throw new Error('群聊记录格式无效');
          return data.messages;
        }, countUnread || current.unread.length ? readCursor : null);
        if (pending !== snapshot) return;
        const previousUnread = current.unread.length;
        const next = restoreChatHistory(current, messages, snapshot.live.values(), {
          cursor: snapshot.countUnread ? snapshot.cursor : null,
          watching: watching.current,
          myId,
        });
        loadedHistory = true;
        seenCursor = next.messages.at(-1) || { id: 0, ts: 0 };
        update(next);
        if (!next.unread.length) persistRead(seenCursor);
        else if (!savedCursor && !snapshot.cursor) {
          const firstUnread = next.unread[0];
          persistRead(next.messages.filter((message) => message.id < firstUnread.id).at(-1));
        }
        if (next.unread.length > previousUnread) {
          const added = next.unread.slice(previousUnread);
          const hasNonMobile = serverUrl !== localUrl || added.some((m) => !/^(mob_|web_)/.test(String(m?.requesterId || '')));
          if (hasNonMobile) notifyUnread();
        }
      } catch { /* 断线重连后重新获取，实时消息仍由事件流接收 */ }
      finally { if (pending === snapshot) pending = null; }
    };
    const openStream = () => {
      if (disposed || stream) return;
      stream = new EventSource(chatResourceUrl(serverUrl, '/api/stream'));
      stream.onopen = () => {
        setRoom((previous) => ({ ...previous, status: 'connected' }));
        refreshHistory(true);
      };
      stream.onerror = () => {
        setRoom((previous) => ({ ...previous, status: 'disconnected', online: 0 }));
        checkAccess(false);
      };
      stream.onmessage = (event) => {
        try { receive(JSON.parse(event.data)); } catch { /* 忽略无效事件 */ }
      };
      stream.addEventListener('presence', (event) => {
        try {
          const online = Number(JSON.parse(event.data).online) || 0;
          setRoom((previous) => ({ ...previous, online }));
        } catch { /* 忽略无效事件 */ }
      });
      stream.addEventListener('access', () => {
        stream?.close();
        stream = null;
        checkAccess(true);
      });
      stream.addEventListener('reset', (event) => {
        setResetCount((count) => count + 1);
        try {
          if (JSON.parse(event.data).reason !== 'delete') update(emptyChatActivity);
        } catch { update(emptyChatActivity); }
        refreshHistory(false);
      });
    };

    async function checkAccess(connectNow) {
      if (rechecking || disposed) return;
      rechecking = true;
      try {
        const response = await fetch(`${serverUrl}/api/chat/access`, { headers: chatHeaders(serverUrl), cache: 'no-store' });
        if (disposed) return;
        if (response.status === 404) { if (connectNow) openStream(); return; }
        if (!response.ok) throw new Error('无法读取群聊访问状态');
        const access = await response.json();
        if (disposed) return;
        if (!access.allowed) {
          const local = await window.api.chat.info().catch(() => null);
          if (disposed) return;
          if (local?.url && local.url === serverUrl && local.accessToken) {
            saveChatToken(serverUrl, local.accessToken);
            stream?.close();
            stream = null;
            openStream();
            return;
          }
          if (serverUrl !== local?.url) {
            const auth = await window.api.chat.authDesktop?.(serverUrl).catch(() => null);
            if (disposed) return;
            if (auth?.ok && auth.token) {
              saveChatToken(serverUrl, auth.token);
              stream?.close();
              stream = null;
              openStream();
              return;
            }
          }
          stream?.close();
          stream = null;
          pending?.controller.abort();
          pending = null;
          update(emptyChatActivity);
          setRoom((previous) => ({ ...previous, status: 'restricted', online: 0 }));
        } else if (connectNow) openStream();
      } catch {
        if (connectNow) openStream(); // EventSource reconnects while the host is offline.
      } finally { rechecking = false; }
    }

    checkAccess(true);
    return () => {
      disposed = true;
      pending?.controller.abort();
      pending = null;
      stream?.close();
      connection.current = null;
    };
  }, [serverUrl, myId, platform, authVersion]);

  const addSentMessage = useCallback((origin, message) => {
    if (connection.current?.origin === origin) connection.current.receive(message, true);
  }, []);

  const activeRoom = room?.origin === serverUrl ? room : null;
  const { status, online, messages, unread } = activeRoom || { status: serverUrl ? 'connecting' : 'disconnected', online: 0, ...emptyChatActivity };
  return { serverUrl, localUrl, lanUrl, myId, myName: myDevice?.deviceName, status, online, messages, unread, resetCount, connect, join, addSentMessage, markRead };
}
