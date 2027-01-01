/* global setInterval, clearInterval */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePersistentState } from '../lib/ui-state.js';
import { FolderIcon, FileIcon } from './Icons.jsx';

const TYPE_GROUPS = {
  all: null,
  doc: new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.markdown', '.csv', '.rtf']),
  image: new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.heic', '.heif']),
  archive: new Set(['.zip', '.7z', '.rar', '.tar', '.gz', '.tgz', '.bz2', '.xz']),
  code: new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.hpp', '.css', '.html', '.json', '.yaml', '.yml', '.sql', '.sh']),
};

function fileExtOf(name = '') {
  const idx = String(name).lastIndexOf('.');
  return idx >= 0 ? String(name).slice(idx).toLowerCase() : '';
}

function parentDirOf(relPath = '') {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(0, idx) : '';
}

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function middleEllipsis(name = '', max = 44) {
  const str = String(name || '');
  if (str.length <= max) return str;
  const keepHead = Math.ceil((max - 1) * 0.56);
  const keepTail = Math.floor((max - 1) * 0.44);
  return `${str.slice(0, keepHead)}…${str.slice(-keepTail)}`;
}

const LAST_REMOTE_KEY = 'innerbridge-remote-last';

function readLastRemote() {
  try {
    const raw = localStorage.getItem(LAST_REMOTE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed?.deviceId ? parsed : null;
  } catch {
    return null;
  }
}

function saveLastRemote(info) {
  try {
    if (info?.deviceId) {
      localStorage.setItem(LAST_REMOTE_KEY, JSON.stringify({
        deviceId: info.deviceId,
        rootId: info.rootId || '',
        relPath: info.relPath || '',
      }));
    }
  } catch {
    // 忽略存储配额或隐私模式异常
  }
}

export default function RemoteBrowserPage({
  subTab: controlledSubTab,
  onSubTabChange,
  initialDevice = null,
  onDeviceHandled,
  onViewTask,
}) {
  const [localSubTab, setLocalSubTab] = useState('browse'); // 'search' | 'browse' | 'roots'
  const rawSubTab = controlledSubTab || localSubTab;
  const subTab = ['browse', 'search', 'roots'].includes(rawSubTab) ? rawSubTab : 'browse';
  const setSubTab = useCallback((next) => {
    setLocalSubTab(next);
    onSubTabChange?.(next);
  }, [onSubTabChange]);

  const [config, setConfig] = useState({ roots: [], favorites: [] });
  const [devices, setDevices] = useState([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [roots, setRoots] = useState([]);
  const [selectedRootId, setSelectedRootId] = useState('');
  const [currentRel, setCurrentRel] = useState('');
  const [currentReadOnly, setCurrentReadOnly] = useState(true);
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState(null); // { entry, device, rootId, loading, data, error }
  const [newRoot, setNewRoot] = useState({ name: '', path: '', readOnly: true });
  const [nameFilter, setNameFilter] = useState('');
  const [selectedRel, setSelectedRel] = useState('');
  const restoredRef = useRef(false);
  const pendingTargetRef = useRef(null);

  // 跨设备搜索状态
  const [searchQuery, setSearchQuery] = usePersistentState('remote.searchQuery', '');
  const [searchDeviceId, setSearchDeviceId] = usePersistentState('remote.searchDevice', '');
  const [searchMode, setSearchMode] = usePersistentState('remote.searchMode', 'name');
  const [searchType, setSearchType] = usePersistentState('remote.searchType', 'all');
  const [searchSort, setSearchSort] = usePersistentState('remote.searchSort', 'mtime');
  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = usePersistentState('remote.searchResult', null);
  const searchSeqRef = useRef(0);

  const loadConfig = useCallback(() => {
    window.api.remoteFs.getConfig().then(setConfig).catch(() => {});
  }, []);

  const refreshDevices = useCallback(() => {
    Promise.all([window.api.device?.info?.(), window.api.discovery?.list?.()])
      .then(([local, all]) => {
        const trusted = (all || []).filter((d) => d.deviceId !== local?.deviceId && d.trust?.state === 'trusted');
        setDevices(trusted);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadConfig();
    refreshDevices();
    const timer = setInterval(refreshDevices, 5000);
    return () => clearInterval(timer);
  }, [loadConfig, refreshDevices]);

  useEffect(() => {
    const dev = initialDevice?.device || initialDevice;
    const targetTab = initialDevice?.targetTab;
    if (dev?.deviceId) {
      restoredRef.current = true;
      const desired = targetTab || subTab;
      if (desired === 'search') {
        setSearchDeviceId(dev.deviceId);
        setSubTab('search');
      } else {
        setSelectedDeviceId(dev.deviceId);
        setSubTab('browse');
      }
      onDeviceHandled?.();
    }
  }, [initialDevice, onDeviceHandled, subTab, setSubTab]);

  useEffect(() => {
    const initialDev = initialDevice?.device || initialDevice;
    if (restoredRef.current || initialDev?.deviceId || selectedDeviceId || !devices.length) return;
    const last = readLastRemote();
    if (!last) {
      restoredRef.current = true;
      return;
    }
    const target = devices.find((d) => d.deviceId === last.deviceId && d.presence?.online);
    if (!target) return;
    restoredRef.current = true;
    pendingTargetRef.current = {
      deviceId: target.deviceId,
      rootId: last.rootId || '',
      relPath: last.relPath || '',
    };
    setSelectedDeviceId(target.deviceId);
  }, [devices, initialDevice, selectedDeviceId]);

  const selectedDevice = useMemo(
    () => devices.find((d) => d.deviceId === selectedDeviceId) || null,
    [devices, selectedDeviceId]
  );

  const loadDir = useCallback(async (device, rootId, relPath = '') => {
    if (!device || !rootId) return;
    setLoading(true);
    setError('');
    setSelectedRel('');
    setNameFilter('');
    try {
      const res = await window.api.remoteFs.list(device, rootId, relPath);
      setSelectedRootId(res.rootId);
      setCurrentRel(res.relPath || '');
      setCurrentReadOnly(res.readOnly !== false);
      setEntries(res.entries || []);
      saveLastRemote({ deviceId: device.deviceId, rootId: res.rootId, relPath: res.relPath || '' });
    } catch (err) {
      setError(String(err?.message || err));
      setEntries([]);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadRoots = useCallback(async (device, preferredTarget = null) => {
    if (!device) return;
    setLoading(true);
    setError('');
    setNotice('');
    setSelectedRel('');
    setNameFilter('');
    try {
      const res = await window.api.remoteFs.roots(device);
      const list = res.roots || [];
      setRoots(list);
      if (list.length > 0) {
        const target = preferredTarget && preferredTarget.deviceId === device.deviceId ? preferredTarget : null;
        const matchedRoot = target?.rootId ? list.find((r) => r.id === target.rootId) : null;
        const rootId = matchedRoot ? matchedRoot.id : list[0].id;
        const relPath = matchedRoot ? (target.relPath || '') : '';
        await loadDir(device, rootId, relPath);
      } else {
        setSelectedRootId('');
        setCurrentRel('');
        setEntries([]);
      }
    } catch (err) {
      setError(String(err?.message || err));
      setRoots([]);
      setEntries([]);
    } finally {
      setLoading(false);
    }
  }, [loadDir]);

  useEffect(() => {
    if (!selectedDevice || subTab !== 'browse') return;
    const pending = pendingTargetRef.current && pendingTargetRef.current.deviceId === selectedDevice.deviceId
      ? pendingTargetRef.current
      : null;
    if (pending) {
      pendingTargetRef.current = null;
      loadRoots(selectedDevice, pending);
      return;
    }
    if (selectedDevice.presence?.online) {
      loadRoots(selectedDevice);
    }
  }, [selectedDevice?.deviceId, subTab]);

  const filteredEntries = useMemo(() => {
    const q = nameFilter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((entry) => String(entry.name || '').toLowerCase().includes(q));
  }, [entries, nameFilter]);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape' && preview) {
        event.preventDefault();
        setPreview(null);
        return;
      }
      if (subTab !== 'browse' || preview || event.code !== 'Space') return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const tag = event.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'A' || event.target?.isContentEditable) {
        return;
      }
      if (!selectedRel) return;
      const item = filteredEntries.find((entry) => entry.relPath === selectedRel);
      if (!item || item.type === 'dir') return;
      event.preventDefault();
      openPreview(item);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [subTab, preview, selectedRel, filteredEntries, selectedDevice, selectedRootId]);

  const breadcrumbs = useMemo(() => {
    const parts = currentRel ? currentRel.split('/').filter(Boolean) : [];
    const list = [{ label: roots.find((r) => r.id === selectedRootId)?.name || '根目录', rel: '' }];
    parts.forEach((part, idx) => {
      list.push({ label: part, rel: parts.slice(0, idx + 1).join('/') });
    });
    return list;
  }, [currentRel, roots, selectedRootId]);

  const currentFavId = `${selectedDeviceId}:${selectedRootId}:${currentRel}`;
  const isFavorited = (config.favorites || []).some((f) => f.id === currentFavId);

  const toggleFavorite = async () => {
    if (!selectedDevice || !selectedRootId) return;
    const rootName = roots.find((r) => r.id === selectedRootId)?.name || '';
    const next = await window.api.remoteFs.toggleFavorite({
      deviceId: selectedDevice.deviceId,
      deviceName: selectedDevice.deviceName || selectedDevice.deviceId,
      rootId: selectedRootId,
      rootName,
      relPath: currentRel,
      label: currentRel ? currentRel.split('/').pop() : rootName,
    });
    setConfig(next);
  };

  const openFavorite = async (fav) => {
    const target = devices.find((d) => d.deviceId === fav.deviceId);
    if (!target) {
      setError('收藏所在设备当前未在已配对列表中。');
      return;
    }
    const desired = { deviceId: target.deviceId, rootId: fav.rootId, relPath: fav.relPath || '' };
    if (selectedDeviceId !== target.deviceId || subTab !== 'browse') {
      pendingTargetRef.current = desired;
      setSelectedDeviceId(target.deviceId);
      setSubTab('browse');
      return;
    }
    await loadRoots(target, desired);
  };

  const openPreview = async (entry, overrideDevice = null, overrideRootId = '') => {
    const dev = overrideDevice || selectedDevice;
    const rId = overrideRootId || selectedRootId;
    if (!dev || !rId) return;
    setPreview({ entry, device: dev, rootId: rId, loading: true, data: null, error: '' });
    try {
      const data = await window.api.remoteFs.preview(dev, rId, entry.relPath);
      setPreview({ entry, device: dev, rootId: rId, loading: false, data, error: '' });
    } catch (err) {
      setPreview({ entry, device: dev, rootId: rId, loading: false, data: null, error: String(err?.message || err) });
    }
  };

  const downloadFile = async (entry, overrideDevice = null, overrideRootId = '') => {
    const dev = overrideDevice || selectedDevice;
    const rId = overrideRootId || selectedRootId;
    if (!dev || !rId) return;
    setNotice('');
    setError('');
    try {
      const res = await window.api.remoteFs.download(dev, rId, entry.relPath, entry.name, entry.size);
      if (res?.canceled) return;
      setNotice(`已下载「${entry.name}」到 ${res.destPath}`);
    } catch (err) {
      setError(`下载失败：${err?.message || err}`);
    }
  };

  const runSearch = async (event) => {
    event?.preventDefault?.();
    const q = searchQuery.trim();
    if (!q) {
      setError('请输入要搜索的关键词');
      return;
    }
    const seq = searchSeqRef.current + 1;
    searchSeqRef.current = seq;
    setSearching(true);
    setError('');
    setNotice('');
    try {
      const res = await window.api.remoteFs.searchAll({
        query: q,
        deviceId: searchDeviceId || undefined,
        mode: searchMode,
      });
      if (searchSeqRef.current !== seq) return;
      setSearchResult(res);
    } catch (err) {
      if (searchSeqRef.current !== seq) return;
      setError(`搜索失败：${err?.message || err}`);
    } finally {
      if (searchSeqRef.current === seq) setSearching(false);
    }
  };

  const cancelSearch = () => {
    searchSeqRef.current += 1;
    setSearching(false);
  };

  const jumpToSearchLocation = async (item, targetRel) => {
    const dev = devices.find((d) => d.deviceId === item.deviceId);
    if (!dev) {
      setError('目标设备当前不在已配对列表中。');
      return;
    }
    const desired = { deviceId: dev.deviceId, rootId: item.rootId, relPath: targetRel || '' };
    if (selectedDeviceId !== dev.deviceId || subTab !== 'browse') {
      pendingTargetRef.current = desired;
      setSelectedDeviceId(dev.deviceId);
      setSubTab('browse');
      return;
    }
    await loadRoots(dev, desired);
  };

  const filteredSearchMatches = useMemo(() => {
    const list = searchResult?.matches || [];
    const allowedExts = TYPE_GROUPS[searchType];
    const filtered = allowedExts
      ? list.filter((item) => item.type === 'file' && allowedExts.has(fileExtOf(item.name)))
      : list;
    return [...filtered].sort((a, b) => {
      if (searchSort === 'size') return (b.size || 0) - (a.size || 0);
      if (searchSort === 'name') return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
      return (b.mtime || 0) - (a.mtime || 0);
    });
  }, [searchResult, searchType, searchSort]);

  const uploadFile = async () => {
    if (!selectedDevice || !selectedRootId || currentReadOnly) return;
    setNotice('');
    setError('');
    try {
      const res = await window.api.remoteFs.upload(selectedDevice, selectedRootId, currentRel);
      if (res?.canceled) return;
      setNotice(`已上传「${res.entry?.name || '文件'}」。`);
      await loadDir(selectedDevice, selectedRootId, currentRel);
    } catch (err) {
      setError(`上传失败：${err?.message || err}`);
    }
  };

  const pickRootDir = async () => {
    const picked = await window.api.remoteFs.pickRootDir();
    if (picked) {
      setNewRoot((prev) => ({
        ...prev,
        path: picked,
        name: prev.name || picked.split(/[/\\]/).filter(Boolean).pop() || '共享目录',
      }));
    }
  };

  const addLocalRoot = async (e) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      const next = await window.api.remoteFs.addRoot(newRoot);
      setConfig(next);
      setNewRoot({ name: '', path: '', readOnly: true });
      setNotice('已添加本机开放目录。');
    } catch (err) {
      setError(String(err?.message || err));
    }
  };

  const toggleRootReadOnly = async (root) => {
    const next = await window.api.remoteFs.updateRoot(root.id, { readOnly: !root.readOnly });
    setConfig(next);
  };

  const removeLocalRoot = async (root) => {
    const next = await window.api.remoteFs.removeRoot(root.id);
    setConfig(next);
  };

  return (
    <section className={`remote-fs-page app-page-surface ${subTab === 'browse' ? 'is-browse-full' : ''}`}>
      <div className="page-tabs" role="tablist" aria-label="远程文件">
        <button type="button" role="tab" aria-selected={subTab === 'browse'} className={`page-tab ${subTab === 'browse' ? 'active' : ''}`} onClick={() => setSubTab('browse')}>远程浏览</button>
        <button type="button" role="tab" aria-selected={subTab === 'search'} className={`page-tab ${subTab === 'search' ? 'active' : ''}`} onClick={() => setSubTab('search')}>跨设备搜索</button>
        <button type="button" role="tab" aria-selected={subTab === 'roots'} className={`page-tab ${subTab === 'roots' ? 'active' : ''}`} onClick={() => setSubTab('roots')}>
          本机开放目录（{config.roots?.length || 0}）
        </button>
      </div>

      {notice && (
        <p className="pairing-notice" role="status">
          {notice}
          {onViewTask && /^已(下载|上传)/.test(notice) && (
            <button type="button" className="btn small ghost" style={{ marginLeft: 8 }} onClick={() => onViewTask('')}>查看任务</button>
          )}
        </p>
      )}
      {error && <p className="error" style={{ marginBottom: 12 }}>{error}</p>}

      {subTab === 'search' ? (
        <>
          <form className="remote-fs-section" onSubmit={runSearch}>
            <div className="remote-fs-toolbar" style={{ flexWrap: 'wrap', gap: 8 }}>
              <input
                className="text-input"
                style={{ flex: '1 1 220px' }}
                placeholder="输入文件名或文本关键词…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              <select value={searchDeviceId} onChange={(e) => setSearchDeviceId(e.target.value)}>
                <option value="">全部在线信任设备</option>
                {devices.filter((d) => d.presence?.online).map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>{d.deviceName || d.deviceId}</option>
                ))}
              </select>
              <select value={searchMode} onChange={(e) => setSearchMode(e.target.value)}>
                <option value="name">按文件名</option>
                <option value="both">文件名与内容</option>
              </select>
              <select value={searchType} onChange={(e) => setSearchType(e.target.value)}>
                <option value="all">全部类型</option>
                <option value="doc">文档</option>
                <option value="image">图片</option>
                <option value="archive">压缩包</option>
                <option value="code">代码</option>
              </select>
              <select value={searchSort} onChange={(e) => setSearchSort(e.target.value)}>
                <option value="mtime">最近修改</option>
                <option value="size">文件大小</option>
                <option value="name">文件名</option>
              </select>
              {searching ? (
                <button type="button" className="btn small danger" onClick={cancelSearch}>取消</button>
              ) : (
                <button type="submit" className="btn small primary">搜索</button>
              )}
            </div>
            {searchResult?.devices?.length > 0 && (
              <div className="row" style={{ flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
                {searchResult.devices.map((dev) => (
                  <span key={dev.deviceId} className={`badge ${dev.ok ? 'ok' : 'warn'}`} title={dev.error || ''}>
                    {dev.deviceName} · {dev.ok ? `命中 ${dev.matchCount} 条${dev.truncated ? '（已截断）' : ''}` : `失败：${dev.error || '不可达'}`}
                  </span>
                ))}
              </div>
            )}
            {searchResult?.truncated && (
              <p className="hint warn-text" style={{ marginTop: 8 }}>结果已达上限或部分目录超时截断，建议缩小关键词或指定单台设备。</p>
            )}
          </form>

          <div className="remote-fs-section remote-fs-table-wrap">
            {searching ? (
              <p className="hint" style={{ padding: '16px 0' }}>正在并发搜索在线设备的开放目录…</p>
            ) : !searchResult ? (
              <p className="hint" style={{ padding: '16px 0' }}>输入关键词后点击搜索，将并发检索所有在线已配对设备的开放目录（不依赖本机索引）。</p>
            ) : filteredSearchMatches.length === 0 ? (
              <p className="hint" style={{ padding: '16px 0' }}>未找到匹配的文件或目录。</p>
            ) : (
              <table className="lan-table remote-fs-table">
                <thead>
                  <tr><th>名称</th><th>设备 / 位置</th><th>大小</th><th>修改时间</th><th>操作</th></tr>
                </thead>
                <tbody>
                  {filteredSearchMatches.map((item) => {
                    const matchedDev = devices.find((d) => d.deviceId === item.deviceId) || null;
                    return (
                      <tr key={`${item.deviceId}:${item.rootId}:${item.relPath}`}>
                        <td>
                          <div>{item.type === 'dir' ? <FolderIcon /> : <FileIcon />} <strong>{item.name}</strong></div>
                          {item.snippets?.length > 0 && (
                            <div className="hint" style={{ marginTop: 2 }}>
                              L{item.snippets[0].line}: {item.snippets[0].preview}
                            </div>
                          )}
                        </td>
                        <td>
                          <div>{item.deviceName}</div>
                          <div className="hint mono">{item.rootName}/{item.relPath}</div>
                        </td>
                        <td className="mono">{item.type === 'dir' ? '-' : formatBytes(item.size)}</td>
                        <td>{item.mtime ? new Date(item.mtime).toLocaleString() : '-'}</td>
                        <td>
                          <div className="task-center-actions">
                            {item.type === 'dir' ? (
                              <button className="btn small ghost" onClick={() => jumpToSearchLocation(item, item.relPath)}>打开目录</button>
                            ) : (
                              <>
                                <button className="btn small ghost" disabled={!matchedDev} onClick={() => openPreview(item, matchedDev, item.rootId)}>预览</button>
                                <button className="btn small" disabled={!matchedDev} onClick={() => downloadFile(item, matchedDev, item.rootId)}>下载</button>
                                <button className="btn small ghost" onClick={() => jumpToSearchLocation(item, parentDirOf(item.relPath))}>所在目录</button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </>
      ) : subTab === 'roots' ? (
        <>
          <form className="remote-fs-section" onSubmit={addLocalRoot}>
            <h3>添加本机开放目录</h3>
            <p className="hint">仅已配对设备可通过 Ed25519 签名访问这些目录；默认只读，且不会向对端泄露真实绝对路径。</p>
            <div className="remote-fs-root-form">
              <input
                placeholder="显示名称（如：工作文档）"
                value={newRoot.name}
                onChange={(e) => setNewRoot({ ...newRoot, name: e.target.value })}
              />
              <input
                placeholder="本机目录路径"
                value={newRoot.path}
                onChange={(e) => setNewRoot({ ...newRoot, path: e.target.value })}
              />
              <button type="button" className="btn small" onClick={pickRootDir}>选择目录</button>
              <label className="transfer-toggle">
                <input
                  type="checkbox"
                  checked={newRoot.readOnly}
                  onChange={(e) => setNewRoot({ ...newRoot, readOnly: e.target.checked })}
                />
                <span>只读</span>
              </label>
              <button type="submit" className="btn small primary">添加</button>
            </div>
          </form>

          <div className="remote-fs-section">
            <h3>已开放目录</h3>
            {!config.roots?.length ? (
              <p className="hint">尚未开放任何目录。添加后，已配对的其它设备即可远程浏览。</p>
            ) : (
              <div className="remote-fs-roots-list">
                {config.roots.map((r) => (
                  <div className="remote-fs-root-row" key={r.id}>
                    <div>
                      <strong>{r.name}</strong>
                      <div className="hint mono">{r.path}</div>
                    </div>
                    <div className="task-center-actions">
                      <span className={`badge ${r.readOnly ? 'warn' : 'ok'}`}>{r.readOnly ? '只读' : '可上传'}</span>
                      <button className="btn small" onClick={() => toggleRootReadOnly(r)}>
                        {r.readOnly ? '允许上传' : '设为只读'}
                      </button>
                      <button className="btn small danger" onClick={() => removeLocalRoot(r)}>移除</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="remote-fs-browser">
          {(config.favorites || []).length > 0 && (
            <div className="remote-fs-favorites">
              <span className="hint">收藏：</span>
              {config.favorites.map((fav) => (
                <button key={fav.id} type="button" className="btn small ghost" onClick={() => openFavorite(fav)}>
                  ★ {fav.deviceName} / {fav.label}
                </button>
              ))}
            </div>
          )}

          <div className="remote-fs-bar">
            <select
              aria-label="选择已配对设备"
              value={selectedDeviceId}
              onChange={(e) => {
                const id = e.target.value;
                setSelectedDeviceId(id);
                setRoots([]);
                setEntries([]);
                setSelectedRootId('');
                setCurrentRel('');
                setSelectedRel('');
                setNameFilter('');
              }}
            >
              <option value="">选择已配对设备…</option>
              {devices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.deviceName || d.deviceId} ({d.presence?.online ? '在线' : '离线'} · {d.network?.preferredAddress || '-'})
                </option>
              ))}
            </select>
            <input
              type="search"
              className="text-input remote-fs-filter"
              placeholder="筛选当前目录…"
              value={nameFilter}
              disabled={!selectedRootId}
              onChange={(e) => setNameFilter(e.target.value)}
            />
            <button type="button" className="btn small" disabled={!selectedDevice || loading} onClick={() => loadRoots(selectedDevice)}>
              刷新
            </button>
            {selectedRootId && (
              <>
                <button type="button" className="btn small ghost" onClick={toggleFavorite}>
                  {isFavorited ? '★ 已收藏' : '☆ 收藏目录'}
                </button>
                <button type="button" className="btn small primary" disabled={currentReadOnly || loading} onClick={uploadFile}>
                  {currentReadOnly ? '只读目录' : '上传文件'}
                </button>
              </>
            )}
          </div>

          {roots.length > 1 && (
            <div className="remote-fs-root-pills">
              {roots.map((r) => (
                <button
                  type="button"
                  key={r.id}
                  className={`btn small ${selectedRootId === r.id ? 'primary' : 'ghost'}`}
                  onClick={() => loadDir(selectedDevice, r.id, '')}
                >
                  {r.name}{r.readOnly ? ' · 只读' : ''}
                </button>
              ))}
            </div>
          )}

          {selectedRootId && (
            <div className="remote-fs-pathbar">
              <button
                type="button"
                className="btn small ghost"
                disabled={!currentRel || loading}
                onClick={() => loadDir(selectedDevice, selectedRootId, parentDirOf(currentRel))}
              >
                ↑ 上级
              </button>
              <div className="remote-fs-breadcrumb-inline">
                {breadcrumbs.map((b, idx) => (
                  <React.Fragment key={`${b.rel}-${idx}`}>
                    {idx > 0 && <span className="hint">/</span>}
                    <button type="button" className="btn small ghost" onClick={() => loadDir(selectedDevice, selectedRootId, b.rel)}>
                      {b.label}
                    </button>
                  </React.Fragment>
                ))}
              </div>
              <span className="hint remote-fs-count">
                {nameFilter.trim() ? `筛选后 ${filteredEntries.length} / ${entries.length} 项` : `共 ${entries.length} 项`}
              </span>
            </div>
          )}

          <div className="remote-fs-table-wrap">
            {loading ? (
              <p className="hint" style={{ padding: '20px 4px' }}>正在加载远程目录…</p>
            ) : !selectedDevice ? (
              <p className="hint" style={{ padding: '20px 4px' }}>请选择一台已配对的在线设备开始浏览。</p>
            ) : !roots.length ? (
              <p className="hint" style={{ padding: '20px 4px' }}>对端尚未在「远程文件 → 本机开放目录」中添加可浏览目录。</p>
            ) : !entries.length ? (
              <p className="hint" style={{ padding: '20px 4px' }}>当前目录为空。</p>
            ) : !filteredEntries.length ? (
              <p className="hint" style={{ padding: '20px 4px' }}>没有匹配「{nameFilter.trim()}」的项目。</p>
            ) : (
              <table className="lan-table remote-fs-table">
                <thead>
                  <tr><th>名称</th><th className="col-num">大小</th><th className="col-num">修改时间</th><th>操作</th></tr>
                </thead>
                <tbody>
                  {filteredEntries.map((entry) => (
                    <tr
                      key={entry.relPath}
                      className={selectedRel === entry.relPath ? 'is-selected' : ''}
                      onClick={() => setSelectedRel(entry.relPath)}
                      onDoubleClick={() => (entry.type === 'dir' ? loadDir(selectedDevice, selectedRootId, entry.relPath) : openPreview(entry))}
                    >
                      <td>
                        {entry.type === 'dir' ? (
                          <button
                            type="button"
                            className="remote-fs-link"
                            title={entry.name}
                            onClick={(e) => {
                              e.stopPropagation();
                              loadDir(selectedDevice, selectedRootId, entry.relPath);
                            }}
                          >
                            <FolderIcon /> {middleEllipsis(entry.name)}
                          </button>
                        ) : (
                          <span title={entry.name}><FileIcon /> {middleEllipsis(entry.name)}</span>
                        )}
                      </td>
                      <td className="mono col-num">{entry.type === 'dir' ? '—' : formatBytes(entry.size)}</td>
                      <td className="col-num col-time">{entry.mtime ? new Date(entry.mtime).toLocaleString() : '—'}</td>
                      <td>
                        {entry.type === 'dir' ? (
                          <button
                            type="button"
                            className="btn small ghost"
                            onClick={(e) => {
                              e.stopPropagation();
                              loadDir(selectedDevice, selectedRootId, entry.relPath);
                            }}
                          >
                            打开
                          </button>
                        ) : (
                          <div className="task-center-actions">
                            <button
                              type="button"
                              className="btn small ghost"
                              onClick={(e) => {
                                e.stopPropagation();
                                openPreview(entry);
                              }}
                            >
                              预览
                            </button>
                            <button
                              type="button"
                              className="btn small"
                              onClick={(e) => {
                                e.stopPropagation();
                                downloadFile(entry);
                              }}
                            >
                              下载
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          {selectedRootId && (
            <div className="remote-fs-statusbar">
              <span className="hint">
                {nameFilter.trim() ? `筛选后 ${filteredEntries.length} / ${entries.length} 项` : `共 ${entries.length} 项`}
                {selectedRel ? ' · 已选 1 项' : ''}
              </span>
              <span className="hint">单击选中后按空格快速预览，双击进入目录</span>
            </div>
          )}
        </div>
      )}

      {preview && (
        <div className="modal-mask" onClick={() => setPreview(null)}>
          <div className="modal sync-task-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>预览 — {preview.entry.name}</h3>
              <button className="icon-btn" onClick={() => setPreview(null)}>✕</button>
            </div>
            <div className="modal-body">
              {preview.loading && <p className="hint">正在读取预览内容…</p>}
              {preview.error && <p className="error">{preview.error}</p>}
              {preview.data && !preview.data.previewable && (
                <p className="hint">{preview.data.reason || '该文件暂不支持预览，请下载查看。'}</p>
              )}
              {preview.data?.previewable && preview.data.kind === 'image' && (
                <div className="remote-fs-preview-image">
                  <img src={preview.data.dataUrl} alt={preview.entry.name} />
                </div>
              )}
              {preview.data?.previewable && preview.data.kind === 'text' && (
                <pre className="remote-fs-preview-text">{preview.data.text}</pre>
              )}
              <div className="modal-foot">
                <button className="btn" onClick={() => downloadFile(preview.entry, preview.device, preview.rootId)}>下载文件</button>
                <button className="btn primary" onClick={() => setPreview(null)}>关闭</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
