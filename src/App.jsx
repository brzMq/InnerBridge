import React, { useCallback, useEffect, useRef, useState } from 'react';
import ShareManager from './components/ShareManager.jsx';
import MountManager from './components/MountManager.jsx';
import ChatPage from './components/ChatPage.jsx';
import EasyTierPage from './components/EasyTierPage.jsx';
import LogPage from './components/LogPage.jsx';
import DeviceCenter from './components/DeviceCenter.jsx';
import ServiceSettings from './components/ServiceSettings.jsx';
import TransferPage from './components/TransferPage.jsx';
import SyncPage from './components/SyncPage.jsx';
import RemoteBrowserPage from './components/RemoteBrowserPage.jsx';
import TaskCenter from './components/TaskCenter.jsx';
import MessageCenter from './components/MessageCenter.jsx';
import { visibleMessages, messageCounts } from './lib/message-presentation.js';
import { useChat } from './lib/use-chat.js';
import { useChatUploads } from './lib/use-chat-uploads.js';

class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    console.error('[App] 渲染错误:', error, info);
  }
  render() {
    if (this.state.error) {
      return (
        <div className="loading">
          <p>界面出现错误：</p>
          <pre style={{ whiteSpace: 'pre-wrap', padding: '0 24px', color: 'var(--danger)', fontSize: 12 }}>
            {String((this.state.error && this.state.error.stack) || this.state.error)}
          </pre>
        </div>
      );
    }
    return this.props.children;
  }
}

const THEME_KEY = 'inner-net-theme';

const THEME_LABEL = {
  auto: '跟随系统',
  light: '亮色',
  dark: '暗色',
};

export default function App() {
  const [overlay, setOverlay] = useState(null);
  const [sys, setSys] = useState(null);
  const [tab, setTab] = useState('devices');
  const [theme, setTheme] = useState(() => localStorage.getItem(THEME_KEY) || 'auto');
  const [messages, setMessages] = useState({ revision: -1, items: [] });
  const [messageError, setMessageError] = useState('');
  const [pairingFocus, setPairingFocus] = useState('');
  const [chatFocus, setChatFocus] = useState(null);
  const [taskFocus, setTaskFocus] = useState('');
  const [transferIntent, setTransferIntent] = useState(null);
  const [mountTarget, setMountTarget] = useState(null);
  const [deviceIntent, setDeviceIntent] = useState(null);
  const [remoteBrowserIntent, setRemoteBrowserIntent] = useState(null);
  const [returnTask, setReturnTask] = useState('');
  const [syncFocus, setSyncFocus] = useState('');
  const [syncInvitation, setSyncInvitation] = useState(null);
  const contentRef = useRef(null);
  const chat = useChat(sys?.platform, tab === 'chat');
  const uploads = useChatUploads(chat);

  // 应用主题到 <html>
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'auto') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme);
    localStorage.setItem(THEME_KEY, theme);
  }, [theme]);

  useEffect(() => {
    window.api.getSysInfo().then(setSys).catch(console.error);
    let received = false;
    const off = window.api.easytier.onChange(status => { received = true; setOverlay(status); });
    window.api.easytier.status().then(status => { if (!received) setOverlay(status); }).catch(console.error);
    return off;
  }, []);

  useEffect(() => { contentRef.current?.scrollTo({ top: 0 }); }, [tab]);

  useEffect(() => {
    let active = true;
    const apply = (snapshot) => {
      if (!active) return;
      setMessages((current) => snapshot.revision >= current.revision ? snapshot : current);
      setMessageError('');
    };
    const off = window.api.notifications.onChange(apply);
    window.api.notifications.list().then(apply).catch(() => {
      if (active) setMessageError('读取消息失败，请重新打开应用。');
    });
    return () => { active = false; off(); };
  }, []);

  const viewTask = useCallback((id) => {
    setTaskFocus(id);
    setTab('tasks');
  }, []);

  const openChat = useCallback(() => {
    setChatFocus(chat.unread[0] || null);
    setTab('chat');
  }, [chat.unread]);
  const openNotification = useCallback(async (id) => {
    if (id === 'chat:unread') return openChat();
    const result = await window.api.notifications.open(id);
    if (!result.ok) throw new Error(result.error);
    if (result.page === 'tasks') return viewTask(result.taskId || '');
    if (result.page === 'devices') setPairingFocus(result.pairingId || '');
    if (result.offerId) setTransferIntent({ offerId: result.offerId });
    if (result.invitation) { setDeviceIntent(null); setSyncInvitation(result.invitation); }
    setTab(result.page);
  }, [openChat, viewTask]);

  useEffect(() => window.api.notifications.onActivate((id) => {
    openNotification(id).catch(() => setTab('messages'));
  }), [openNotification]);

  if (!sys) {
    return (
      <div className="loading">
        <div className="spinner" />
        <p>正在加载系统信息…</p>
      </div>
    );
  }

  const navigateTask = (page, task, diagnosticTaskId) => {
    setReturnTask(diagnosticTaskId || '');
    if (page === 'transfer') setTransferIntent(task ? (task.type === '接收' ? { offerId: task.transferId } : { sendId: task.transferId }) : null);
    if (page === 'sync') setSyncFocus(task?.taskId || '');
    if (page === 'chat') return openChat();
    setTab(page);
  };

  const deviceAction = (page, device) => {
    setSyncFocus('');
    setDeviceIntent(page === 'sync' ? device : null);
    if (page === 'remoteFs') setRemoteBrowserIntent(device || null);
    if (page === 'main') {
      setMountTarget(device ? { host: device.network?.preferredAddress, port: device.services?.chat?.port } : null);
    }
    if (page === 'transfer') setTransferIntent({ device });
    setTab(page);
  };
  const isWin = sys.platform === 'win32';
  const chatUnread = chat.unread.length;
  const inbox = visibleMessages(chatUnread
    ? [...messages.items, {
        id: 'chat:unread', type: 'chat.unread', title: '局域网群聊',
        message: `${chatUnread} 条新消息`, status: 'info', readAt: null,
        createdAt: chat.unread.at(-1).ts,
      }]
    : messages.items);
  const { pending: pendingMessages, unread: unreadMessages, attention: attentionMessages } = messageCounts(inbox);
  const readAll = async () => {
    await window.api.notifications.readAll();
    chat.markRead();
  };

  return (
    <ErrorBoundary>
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo">◇</span>
          <div>
            <h1>InnerBridge</h1>
            <p className="host">
              {sys.hostname} · {sys.platform === 'win32' ? 'Windows 共享端' : 'macOS 挂载端'}
            </p>
          </div>
        </div>
        {isWin && (
          <div className="ipbar">
            {sys.ips.map((n) => (
              <span key={n.ip} className="chip">
                {n.ip}
              </span>
            ))}
            <span className={`badge ${sys.isAdmin ? 'ok' : 'warn'}`}>
              {sys.isAdmin ? '管理员' : '普通权限'}
            </span>
          </div>
        )}
        <button className={`btn message-entry ${attentionMessages ? 'has-attention' : ''}`} onClick={() => setTab('messages')}
          title={`${attentionMessages} 条需关注消息（未读或待处理，同一条只计一次）`} aria-label={`消息中心，${pendingMessages} 条待处理，${unreadMessages} 条未读`} aria-current={tab === 'messages' ? 'page' : undefined}>
          <svg className="message-bell" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" /><path d="M10 21h4" /></svg>
          <span>消息中心</span>
          {attentionMessages > 0 && <span className="message-count">{attentionMessages > 99 ? '99+' : attentionMessages}</span>}
          {pendingMessages > 0 && <span className="message-pending">{pendingMessages} 待处理</span>}
        </button>
        <button
          className="theme-btn"
          title={`主题：${THEME_LABEL[theme]}（点击切换）`}
          onClick={() => setTheme((p) => (p === 'auto' ? 'light' : p === 'light' ? 'dark' : 'auto'))}
        >
          <span className="theme-icon">{theme === 'dark' ? '☾' : theme === 'light' ? '☀' : '◐'}</span>
          <span className="theme-text">{THEME_LABEL[theme]}</span>
        </button>
      </header>

      {isWin && !sys.isAdmin && (
        <div className="permission-warning" role="alert">
          当前为普通权限，可拖拽发送附件。管理 SMB 共享或启用 TUN 时，请退出后以管理员身份运行。
        </div>
      )}

      <div className="app-workspace">
      <nav className="app-sidebar" aria-label="应用导航">
        <div className="app-sidebar-group">
          <div className="app-sidebar-label">设备与网络</div>
          <button aria-current={tab === 'devices' ? 'page' : undefined} onClick={() => setTab('devices')}>设备中心</button>
          <button aria-current={tab === 'easytier' ? 'page' : undefined} onClick={() => setTab('easytier')}>异地连接</button>
        </div>
        <div className="app-sidebar-group">
          <div className="app-sidebar-label">文件与协作</div>
          <button aria-current={tab === 'chat' ? 'page' : undefined} onClick={openChat}>群聊{chatUnread ? ` · ${chatUnread}` : ''}</button>
          <button aria-current={tab === 'transfer' ? 'page' : undefined} onClick={() => setTab('transfer')}>P2P 传输</button>
          <button aria-current={tab === 'sync' ? 'page' : undefined} onClick={() => { setSyncFocus(''); setTab('sync'); }}>文件同步</button>
          <button aria-current={tab === 'remoteFs' ? 'page' : undefined} onClick={() => setTab('remoteFs')}>远程文件</button>
          <button aria-current={tab === 'main' ? 'page' : undefined} onClick={() => setTab('main')}>{isWin ? '共享文件夹' : '聚合挂载'}</button>
        </div>
        <div className="app-sidebar-group">
          <div className="app-sidebar-label">监控与设置</div>
          <button aria-current={tab === 'tasks' ? 'page' : undefined} onClick={() => viewTask('')}>任务中心</button>
          <button aria-current={tab === 'settings' ? 'page' : undefined} onClick={() => { setReturnTask(''); setTab('settings'); }}>服务设置</button>
          <button aria-current={tab === 'log' ? 'page' : undefined} onClick={() => { setReturnTask(''); setTab('log'); }}>运行日志</button>
        </div>
      </nav>

      <main className="content" ref={contentRef}>
        {returnTask && ['settings', 'log', 'devices', 'sync'].includes(tab) && <div className="app-return"><button className="btn small" onClick={() => { viewTask(returnTask); setReturnTask(''); }}>返回任务</button></div>}
        {tab === 'messages'
          ? <MessageCenter items={inbox} error={messageError} onReadAll={readAll} onRead={(id) => id === 'chat:unread' ? chat.markRead() : window.api.notifications.read(id)} onOpen={openNotification} />
          : tab === 'tasks'
          ? <TaskCenter onNavigate={navigateTask} focusId={taskFocus} uploads={uploads} />
          : tab === 'devices'
          ? <DeviceCenter overlay={overlay} onAction={deviceAction} sys={sys} pairingFocus={pairingFocus} />
          : tab === 'easytier'
          ? <EasyTierPage onDevices={() => setTab('devices')} />
          : tab === 'main'
          ? isWin
            ? <ShareManager sys={sys} />
            : <MountManager overlay={overlay} sys={sys} initialHost={mountTarget?.host} initialPort={mountTarget?.port} />
          : tab === 'chat'
            ? <ChatPage isAdmin={sys.isAdmin} key={chat.serverUrl} isWin={isWin} chat={chat} focusMessage={chatFocus} onNotificationSettings={() => setTab('settings')} uploads={uploads} onViewTasks={() => viewTask(uploads.jobs[0]?.id || '')} onTransfer={(file) => { setTransferIntent({ file }); setTab('transfer'); }} />
            : tab === 'settings'
              ? <ServiceSettings sys={sys} overlay={overlay} />
              : tab === 'transfer'
                ? <TransferPage onViewTask={viewTask} intent={transferIntent} onIntentHandled={() => setTransferIntent(null)} />
                : tab === 'sync'
                ? <SyncPage focusId={syncFocus} initialDevice={deviceIntent} onDeviceHandled={() => setDeviceIntent(null)} invitation={syncInvitation} onInvitationHandled={() => setSyncInvitation(null)} />
                : tab === 'remoteFs'
                ? <RemoteBrowserPage initialDevice={remoteBrowserIntent} onDeviceHandled={() => setRemoteBrowserIntent(null)} />
              : <LogPage />}
      </main>
      </div>
    </div>
    </ErrorBoundary>
  );
}
