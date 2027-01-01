import React, { useCallback, useEffect, useRef, useState } from 'react';
import ChatPage from './components/ChatPage.jsx';
import DeviceCenter from './components/DeviceCenter.jsx';
import ServiceSettings from './components/ServiceSettings.jsx';
import TransferPage from './components/TransferPage.jsx';
import SyncPage from './components/SyncPage.jsx';
import RemoteBrowserPage from './components/RemoteBrowserPage.jsx';
import TaskCenter from './components/TaskCenter.jsx';
import MessageCenter from './components/MessageCenter.jsx';
import LogPage from './components/LogPage.jsx';
import ShareManager from './components/ShareManager.jsx';
import MountManager from './components/MountManager.jsx';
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
    window.api?.logs?.report?.('error', 'renderer', `界面渲染异常：${error?.message || error}`)?.catch?.(() => {});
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

const PAGE_TITLES = {
  devices: '设备中心',
  remoteFs: '远程文件',
  transfer: 'P2P 传输',
  sync: '文件同步',
  chat: '群聊',
  tasks: '任务中心',
  settings: '服务设置',
  log: '运行日志',
  messages: '消息中心',
};

const NavIcon = ({ name }) => {
  const props = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '1.75', strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' };
  switch (name) {
    case 'devices': return <svg {...props}><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8M12 17v4" /></svg>;
    case 'remoteFs': return <svg {...props}><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>;
    case 'main': return <svg {...props}><rect x="2" y="4" width="20" height="7" rx="2" /><rect x="2" y="13" width="20" height="7" rx="2" /><path d="M6 7.5h.01M6 16.5h.01" /></svg>;
    case 'transfer': return <svg {...props}><path d="M7 17 17 7M9 7h8v8" /><path d="M4 20h16" /></svg>;
    case 'sync': return <svg {...props}><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" /><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" /><path d="M16 16h5v5" /></svg>;
    case 'chat': return <svg {...props}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>;
    case 'tasks': return <svg {...props}><path d="M9 11l3 3L22 4" /><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" /></svg>;
    case 'settings': return <svg {...props}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>;
    case 'log': return <svg {...props}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /><path d="M8 13h8M8 17h5" /></svg>;
    default: return null;
  }
};

const ThemeIcon = ({ theme }) => {
  const props = { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '1.75', strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' };
  if (theme === 'dark') return <svg {...props}><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" /></svg>;
  if (theme === 'light') return <svg {...props}><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" /></svg>;
  return <svg {...props}><circle cx="12" cy="12" r="9" /><path d="M12 3v18a9 9 0 0 0 0-18z" fill="currentColor" stroke="none" /></svg>;
};

function AppContent() {
  const [overlay, setOverlay] = useState(null);
  const [sys, setSys] = useState(null);
  const [tab, setTab] = useState('devices');
  const [devicesSubTab, setDevicesSubTab] = useState('list');
  const [remoteSubTab, setRemoteSubTab] = useState('browse');
  const [settingsSubTab, setSettingsSubTab] = useState('general');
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

  const goToPage = useCallback((page) => {
    if (page === 'easytier') {
      setDevicesSubTab('easytier');
      setTab('devices');
      return;
    }
    if (typeof page === 'string' && page.startsWith('settings:')) {
      setSettingsSubTab(page.split(':')[1] || 'general');
      setTab('settings');
      return;
    }
    if (page === 'remoteFs') {
      setRemoteSubTab('browse');
      setTab('remoteFs');
      return;
    }
    if (page === 'remoteSearch') {
      setRemoteSubTab('search');
      setTab('remoteFs');
      return;
    }
    setTab(page);
  }, []);

  const openChat = useCallback(() => {
    setChatFocus(chat.unread[0] || null);
    setTab('chat');
    if (chat.serverUrl && chat.serverUrl === chat.localUrl) {
      for (const item of messages.items) {
        if (item.type === 'mobile.chat' && item.readAt === null) {
          window.api.notifications.read(item.id).catch(() => {});
        }
      }
    }
  }, [chat.unread, chat.serverUrl, chat.localUrl, messages.items]);
  const openNotification = useCallback(async (id) => {
    if (id === 'chat:unread') return openChat();
    const result = await window.api.notifications.open(id);
    if (!result.ok) throw new Error(result.error);
    if (result.page === 'tasks') return viewTask(result.taskId || '');
    if (result.useLocalChat) {
      if (chat.localUrl) chat.connect(chat.localUrl);
      setTab('chat');
      return;
    }
    if (result.page === 'devices') {
      setDevicesSubTab('list');
      setPairingFocus(result.pairingId || '');
    }
    if (result.offerId) setTransferIntent({ offerId: result.offerId });
    else if (result.page === 'transfer' && result.section) setTransferIntent({ section: result.section });
    if (result.invitation) { setDeviceIntent(null); setSyncInvitation(result.invitation); }
    goToPage(result.page);
  }, [openChat, viewTask, goToPage]);

  useEffect(() => window.api.notifications.onActivate((id) => {
    openNotification(id).catch(() => setTab('messages'));
  }), [openNotification]);

  useEffect(() => {
    if (tab !== 'chat' || !chat.localUrl || chat.serverUrl !== chat.localUrl) return;
    for (const item of messages.items) {
      if (item.type === 'mobile.chat' && item.readAt === null) {
        window.api.notifications.read(item.id).catch(() => {});
      }
    }
  }, [tab, chat.localUrl, chat.serverUrl, messages.items]);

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
    goToPage(page);
  };

  const deviceAction = (page, device) => {
    setSyncFocus('');
    setDeviceIntent(page === 'sync' ? device : null);
    if (page === 'remoteFs' || page === 'remoteSearch') {
      setRemoteBrowserIntent(device ? { device, targetTab: page === 'remoteSearch' ? 'search' : 'browse' } : null);
    }
    if (page === 'main') {
      setMountTarget(device ? { host: device.network?.preferredAddress, port: device.services?.chat?.port } : null);
    }
    if (page === 'transfer') setTransferIntent(device?.mobileClient ? { mobileClient: device.mobileClient } : { device });
    goToPage(page);
  };
  const isWin = sys.platform === 'win32';
  const coveredMobileChatIds = new Set(
    messages.items
      .filter((item) => item.type === 'mobile.chat' && item.subjectId)
      .map((item) => String(item.subjectId))
  );
  const uncoveredChatUnread = chat.unread.filter(
    (m) => !(chat.serverUrl === chat.localUrl && coveredMobileChatIds.has(String(m.id)))
  );
  const chatUnread = chat.unread.length;
  const inbox = visibleMessages(uncoveredChatUnread.length
    ? [...messages.items, {
        id: 'chat:unread', type: 'chat.unread', title: '局域网群聊',
        message: `${uncoveredChatUnread.length} 条新消息`, status: 'info', readAt: null,
        createdAt: uncoveredChatUnread.at(-1).ts,
      }]
    : messages.items);
  const { pending: pendingMessages, unread: unreadMessages, attention: attentionMessages } = messageCounts(inbox);
  const readAll = async () => {
    await window.api.notifications.readAll();
    chat.markRead();
  };

  return (
    <div className="app-shell">
      <nav className="app-sidebar" aria-label="应用导航">
        <div className="app-sidebar-brand">
          <span className="logo">◇</span>
          <strong>InnerBridge</strong>
        </div>
        <div className="app-sidebar-group">
          <div className="app-sidebar-label">设备与网络</div>
          <button aria-current={tab === 'devices' ? 'page' : undefined} onClick={() => setTab('devices')}>
            <NavIcon name="devices" /><span>设备中心</span>
          </button>
        </div>
        <div className="app-sidebar-group">
          <div className="app-sidebar-label">文件与协作</div>
          <button aria-current={tab === 'remoteFs' ? 'page' : undefined} onClick={() => setTab('remoteFs')}>
            <NavIcon name="remoteFs" /><span>远程文件</span>
          </button>
          <button aria-current={tab === 'main' ? 'page' : undefined} onClick={() => setTab('main')}>
            <NavIcon name="main" /><span>{isWin ? 'SMB 共享' : '聚合挂载'}</span>
          </button>
          <button aria-current={tab === 'transfer' ? 'page' : undefined} onClick={() => setTab('transfer')}>
            <NavIcon name="transfer" /><span>P2P 传输</span>
          </button>
          <button aria-current={tab === 'sync' ? 'page' : undefined} onClick={() => { setSyncFocus(''); setTab('sync'); }}>
            <NavIcon name="sync" /><span>文件同步</span>
          </button>
          <button aria-current={tab === 'chat' ? 'page' : undefined} onClick={openChat}>
            <NavIcon name="chat" /><span>群聊</span>
            {chatUnread > 0 && <span className="app-sidebar-badge">{chatUnread > 99 ? '99+' : chatUnread}</span>}
          </button>
        </div>
        <div className="app-sidebar-group">
          <div className="app-sidebar-label">监控与设置</div>
          <button aria-current={tab === 'tasks' ? 'page' : undefined} onClick={() => viewTask('')}>
            <NavIcon name="tasks" /><span>任务中心</span>
          </button>
          <button aria-current={tab === 'settings' ? 'page' : undefined} onClick={() => { setReturnTask(''); setTab('settings'); }}>
            <NavIcon name="settings" /><span>服务设置</span>
          </button>
          <button aria-current={tab === 'log' ? 'page' : undefined} onClick={() => { setReturnTask(''); setTab('log'); }}>
            <NavIcon name="log" /><span>运行日志</span>
          </button>
        </div>
        <button
          type="button"
          className="app-sidebar-footer"
          title="查看本机与设备列表"
          onClick={() => { setDevicesSubTab('list'); setTab('devices'); }}
        >
          <strong>{sys.hostname}</strong>
          <small>
            {isWin
              ? `${sys.ips?.[0]?.ip || 'Windows'} · ${sys.isAdmin ? '管理员' : '普通权限'}`
              : '本机 · macOS'}
          </small>
        </button>
      </nav>

      <div className={`app-main ${['remoteFs', 'tasks', 'log'].includes(tab) ? 'page-wide' : tab === 'devices' ? 'page-devices' : tab === 'settings' ? 'page-settings' : ''}`}>
        <header className="app-header">
          <div className="app-header-inner">
            <h2>{tab === 'main' ? (isWin ? 'SMB 共享' : '聚合挂载') : (PAGE_TITLES[tab] || 'InnerBridge')}</h2>
            <div className="app-header-actions">
              <button
                className={`btn small message-entry ${attentionMessages ? 'has-attention' : ''}`}
                onClick={() => setTab('messages')}
                title={`${attentionMessages} 条需关注消息（未读或待处理，同一条只计一次）`}
                aria-label={`消息中心，${pendingMessages} 条待处理，${unreadMessages} 条未读`}
                aria-current={tab === 'messages' ? 'page' : undefined}
              >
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
                <span className="theme-icon"><ThemeIcon theme={theme} /></span>
                <span className="theme-text">{THEME_LABEL[theme]}</span>
              </button>
            </div>
          </div>
        </header>

        {isWin && !sys.isAdmin && (
          <div className="permission-warning" role="alert">
            当前为普通权限，可拖拽发送附件。管理 SMB 共享或启用 TUN 时，请退出后以管理员身份运行。
          </div>
        )}

        <main className="content" ref={contentRef}>
          {returnTask && ['settings', 'devices', 'sync', 'remoteFs', 'main'].includes(tab) && <div className="app-return"><button className="btn small" onClick={() => { viewTask(returnTask); setReturnTask(''); }}>返回任务</button></div>}
          {tab === 'messages'
            ? <MessageCenter items={inbox} error={messageError} onReadAll={readAll} onRead={(id) => id === 'chat:unread' ? chat.markRead() : window.api.notifications.read(id)} onOpen={openNotification} />
            : tab === 'tasks'
            ? <TaskCenter onNavigate={navigateTask} focusId={taskFocus} uploads={uploads} />
            : tab === 'devices'
            ? <DeviceCenter subTab={devicesSubTab} onSubTabChange={setDevicesSubTab} overlay={overlay} onAction={deviceAction} sys={sys} pairingFocus={pairingFocus} />
            : tab === 'chat'
              ? <ChatPage isAdmin={sys.isAdmin} key={chat.serverUrl} isWin={isWin} chat={chat} focusMessage={chatFocus} onNotificationSettings={() => { setSettingsSubTab('general'); setTab('settings'); }} uploads={uploads} onViewTasks={() => viewTask(uploads.jobs[0]?.id || '')} onTransfer={(file) => { setTransferIntent({ file }); setTab('transfer'); }} />
              : tab === 'settings'
                ? <ServiceSettings subTab={settingsSubTab} onSubTabChange={setSettingsSubTab} sys={sys} overlay={overlay} />
                : tab === 'log'
                  ? <LogPage />
                  : tab === 'transfer'
                  ? <TransferPage isWin={isWin} isAdmin={sys.isAdmin} onViewTask={viewTask} intent={transferIntent} onIntentHandled={() => setTransferIntent(null)} />
                  : tab === 'sync'
                  ? <SyncPage focusId={syncFocus} initialDevice={deviceIntent} onDeviceHandled={() => setDeviceIntent(null)} invitation={syncInvitation} onInvitationHandled={() => setSyncInvitation(null)} />
                  : tab === 'main'
                    ? (isWin ? <ShareManager sys={sys} /> : <MountManager overlay={overlay} sys={sys} initialHost={mountTarget?.host} initialPort={mountTarget?.port} />)
                    : <RemoteBrowserPage subTab={remoteSubTab} onSubTabChange={setRemoteSubTab} initialDevice={remoteBrowserIntent} onDeviceHandled={() => setRemoteBrowserIntent(null)} onViewTask={viewTask} />}
        </main>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AppContent />
    </ErrorBoundary>
  );
}
