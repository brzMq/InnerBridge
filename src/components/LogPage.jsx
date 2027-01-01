import React, { useEffect, useRef, useState } from 'react';
import EmptyState from './EmptyState.jsx';

/** ISO 时间戳 → 本地可读时间戳 YYYY-MM-DD HH:mm:ss.SSS */
function fmtTs(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
  );
}

const MAX_VIEW = 2000; // 界面最多保留的日志条数
const SOURCE_LABELS = {
  app: '应用',
  discovery: '设备发现',
  pairing: '安全配对',
  tls: 'TLS 加密',
  easytier: '异地连接',
  share: 'SMB 共享',
  mount: '聚合挂载',
  transfer: 'P2P 传输',
  sync: '文件同步',
  'remote-fs': '远程文件',
  chat: '群聊',
  mobile: '移动工作台',
  diagnostics: '连接诊断',
  mcp: 'MCP 服务',
  wol: '远程唤醒',
  cache: '缓存清理',
  notifications: '通知',
  renderer: '界面',
};

export default function LogPage() {
  const [logs, setLogs] = useState([]);
  const [live, setLive] = useState(true); // 实时刷新开关
  const [autoScroll, setAutoScroll] = useState(true); // 自动滚动开关
  const [sourceFilter, setSourceFilter] = useState('all');
  const [levelFilter, setLevelFilter] = useState('all');
  const [keyword, setKeyword] = useState('');
  const [paths, setPaths] = useState(null);
  const liveRef = useRef(live);
  const listRef = useRef(null);

  useEffect(() => {
    liveRef.current = live;
  }, [live]);

  // 首次加载历史 + 订阅实时日志
  useEffect(() => {
    let cancelled = false;
    window.api.logs
      .history()
      .then((h) => {
        if (!cancelled && Array.isArray(h)) setLogs(h.slice(-MAX_VIEW));
      })
      .catch(() => {});
    window.api.logs?.info?.()
      .then((info) => { if (!cancelled && info) setPaths(info); })
      .catch(() => {});

    const off = window.api.logs.onLog((entry) => {
      if (!liveRef.current) return; // 实时刷新关闭时丢弃新事件（视图冻结）
      setLogs((prev) => {
        const next = prev.length >= MAX_VIEW ? prev.slice(prev.length - MAX_VIEW + 1) : prev.slice();
        next.push(entry);
        return next;
      });
    });
    return () => {
      cancelled = true;
      off && off();
    };
  }, []);

  // 重新打开实时刷新：补齐离线期间的日志
  const toggleLive = async (v) => {
    setLive(v);
    if (v) {
      try {
        const h = await window.api.logs.history();
        if (Array.isArray(h)) setLogs(h.slice(-MAX_VIEW));
      } catch {
        /* ignore */
      }
    }
  };

  // 自动滚动到底部
  useEffect(() => {
    if (live && autoScroll && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [logs, live, autoScroll]);

  const sources = [...new Set([...Object.keys(SOURCE_LABELS), ...logs.map((e) => e.source).filter(Boolean)])];
  const errorCount = logs.filter((e) => e.level === 'error').length;
  const q = keyword.trim().toLowerCase();
  const visibleLogs = logs.filter((e) => {
    if (sourceFilter !== 'all' && e.source !== sourceFilter) return false;
    if (levelFilter === 'error' && e.level !== 'error') return false;
    if (levelFilter === 'warn' && e.level !== 'warn' && e.level !== 'error') return false;
    if (q && !`${e.source} ${SOURCE_LABELS[e.source] || ''} ${e.level} ${e.message}`.toLowerCase().includes(q)) return false;
    return true;
  });

  const clearView = () => setLogs([]);

  // 复制当前视图日志（含时间戳/级别/来源/内容）
  const copyLogs = async () => {
    const text = visibleLogs
      .map((e) => `${fmtTs(e.ts)} [${e.level}] ${e.source}: ${e.message}`)
      .join('\n');
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      alert('日志已复制（' + visibleLogs.length + ' 条）');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      alert('日志已复制（' + visibleLogs.length + ' 条）');
    }
  };

  return (
    <section className="log-page log-page-full">
      <div className="log-toolbar">
        <div className="log-toolbar-left">
          <select
            className="text-input"
            aria-label="按级别筛选日志"
            value={levelFilter}
            onChange={(e) => setLevelFilter(e.target.value)}
            style={{ width: 132 }}
          >
            <option value="all">全部级别</option>
            <option value="error">仅错误</option>
            <option value="warn">警告与错误</option>
          </select>
          <select
            className="text-input"
            aria-label="按来源筛选日志"
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
            style={{ width: 120 }}
          >
            <option value="all">全部来源</option>
            {sources.map((src) => (
              <option key={src} value={src}>{SOURCE_LABELS[src] || src}</option>
            ))}
          </select>
          <input
            className="text-input"
            type="search"
            aria-label="搜索日志"
            placeholder="搜索日志…"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            style={{ width: 160 }}
          />
          <label className="switch" title="关闭后日志视图冻结，不再实时更新">
            <input type="checkbox" checked={live} onChange={(e) => toggleLive(e.target.checked)} />
            <span>实时刷新</span>
          </label>
          <label className="switch" title="新日志自动滚动到底部">
            <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} />
            <span>自动滚动</span>
          </label>
          <span className="hint">共 {visibleLogs.length} 条</span>
          {errorCount > 0 && (
            <button
              type="button"
              className="btn small ghost"
              style={{ color: 'var(--danger)' }}
              onClick={() => setLevelFilter((cur) => (cur === 'error' ? 'all' : 'error'))}
            >
              {errorCount} 条错误
            </button>
          )}
        </div>
        <div className="log-toolbar-right">
          {paths?.logDir && (
            <button type="button" className="btn small ghost" onClick={() => window.api.logs?.openLogDir?.()}>
              日志目录
            </button>
          )}
          {paths?.dataDir && (
            <button type="button" className="btn small ghost" onClick={() => window.api.logs?.openDataDir?.()}>
              数据目录
            </button>
          )}
          <button type="button" className="btn small ghost" onClick={copyLogs} disabled={!visibleLogs.length}>
            复制日志
          </button>
          <button type="button" className="btn small ghost" onClick={clearView}>
            清空显示
          </button>
        </div>
      </div>
      {paths?.logFile && (
        <p className="hint mono" style={{ margin: '0 0 8px', overflowWrap: 'anywhere' }}>
          日志文件：{paths.logFile}（启动时自动载入历史记录，单文件上限 2 MB）
        </p>
      )}

      <div className="log-list" ref={listRef}>
        {visibleLogs.length === 0 ? (
          <EmptyState icon="log" title="暂无日志" hint={sourceFilter === 'all' ? '操作共享、挂载、同步或远程文件后这里会实时出现记录' : '当前来源下暂无记录'} />
        ) : (
          visibleLogs.map((e) => (
            <div className={`log-row lvl-${e.level}`} key={e.seq}>
              <span className="log-ts mono">{fmtTs(e.ts)}</span>
              <span className={`log-lvl log-lvl-${e.level}`}>{e.level}</span>
              <span className="log-src">{SOURCE_LABELS[e.source] || e.source}</span>
              <span className="log-msg">{e.message}</span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
