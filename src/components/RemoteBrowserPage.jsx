/* global setInterval, clearInterval */
import React, { useCallback, useEffect, useMemo, useState } from 'react';

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export default function RemoteBrowserPage({ initialDevice = null, onDeviceHandled }) {
  const [subTab, setSubTab] = useState('browse'); // 'browse' | 'roots'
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
  const [preview, setPreview] = useState(null); // { entry, loading, data, error }
  const [newRoot, setNewRoot] = useState({ name: '', path: '', readOnly: true });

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
    if (initialDevice?.deviceId) {
      setSelectedDeviceId(initialDevice.deviceId);
      setSubTab('browse');
      onDeviceHandled?.();
    }
  }, [initialDevice, onDeviceHandled]);

  const selectedDevice = useMemo(
    () => devices.find((d) => d.deviceId === selectedDeviceId) || null,
    [devices, selectedDeviceId]
  );

  const loadDir = useCallback(async (device, rootId, relPath = '') => {
    if (!device || !rootId) return;
    setLoading(true);
    setError('');
    try {
      const res = await window.api.remoteFs.list(device, rootId, relPath);
      setSelectedRootId(res.rootId);
      setCurrentRel(res.relPath || '');
      setCurrentReadOnly(res.readOnly !== false);
      setEntries(res.entries || []);
    } catch (err) {
      setError(String(err?.message || err));
      setEntries([]);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadRoots = useCallback(async (device) => {
    if (!device) return;
    setLoading(true);
    setError('');
    setNotice('');
    try {
      const res = await window.api.remoteFs.roots(device);
      const list = res.roots || [];
      setRoots(list);
      if (list.length > 0) {
        await loadDir(device, list[0].id, '');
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
    if (selectedDevice && subTab === 'browse' && selectedDevice.presence?.online) {
      loadRoots(selectedDevice);
    }
  }, [selectedDevice?.deviceId]);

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
    setSelectedDeviceId(target.deviceId);
    setSubTab('browse');
    try {
      const res = await window.api.remoteFs.roots(target);
      setRoots(res.roots || []);
      await loadDir(target, fav.rootId, fav.relPath || '');
    } catch (err) {
      setError(String(err?.message || err));
    }
  };

  const openPreview = async (entry) => {
    if (!selectedDevice || !selectedRootId) return;
    setPreview({ entry, loading: true, data: null, error: '' });
    try {
      const data = await window.api.remoteFs.preview(selectedDevice, selectedRootId, entry.relPath);
      setPreview({ entry, loading: false, data, error: '' });
    } catch (err) {
      setPreview({ entry, loading: false, data: null, error: String(err?.message || err) });
    }
  };

  const downloadFile = async (entry) => {
    if (!selectedDevice || !selectedRootId) return;
    setNotice('');
    setError('');
    try {
      const res = await window.api.remoteFs.download(selectedDevice, selectedRootId, entry.relPath, entry.name, entry.size);
      if (res?.canceled) return;
      setNotice(`已下载「${entry.name}」到 ${res.destPath}`);
    } catch (err) {
      setError(`下载失败：${err?.message || err}`);
    }
  };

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
    <section className="remote-fs-page app-page-surface">
      <div className="device-center-head">
        <div>
          <h2>远程文件浏览器</h2>
          <p>无需挂载 SMB 即可浏览已配对设备开放的目录，支持文本/图片轻量预览与流式下载/上传。</p>
        </div>
        <div className="task-center-actions">
          <button className={`btn ${subTab === 'browse' ? 'primary' : ''}`} onClick={() => setSubTab('browse')}>浏览远程文件</button>
          <button className={`btn ${subTab === 'roots' ? 'primary' : ''}`} onClick={() => setSubTab('roots')}>
            本机开放目录（{config.roots?.length || 0}）
          </button>
        </div>
      </div>

      {notice && <p className="pairing-notice" role="status">{notice}</p>}
      {error && <p className="error" style={{ marginBottom: 12 }}>{error}</p>}

      {subTab === 'roots' ? (
        <>
          <form className="card remote-fs-card" onSubmit={addLocalRoot}>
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

          <div className="card remote-fs-card">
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
        <>
          {(config.favorites || []).length > 0 && (
            <div className="remote-fs-favorites">
              <span className="hint">收藏夹：</span>
              {config.favorites.map((fav) => (
                <button key={fav.id} className="btn small ghost" onClick={() => openFavorite(fav)}>
                  ★ {fav.deviceName} / {fav.label}
                </button>
              ))}
            </div>
          )}

          <div className="card remote-fs-card">
            <div className="remote-fs-toolbar">
              <select
                value={selectedDeviceId}
                onChange={(e) => {
                  const id = e.target.value;
                  setSelectedDeviceId(id);
                  setRoots([]);
                  setEntries([]);
                  setSelectedRootId('');
                  setCurrentRel('');
                }}
              >
                <option value="">选择已配对设备…</option>
                {devices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.deviceName || d.deviceId} ({d.presence?.online ? '在线' : '离线'} · {d.network?.preferredAddress || '-'})
                  </option>
                ))}
              </select>
              <button className="btn small" disabled={!selectedDevice || loading} onClick={() => loadRoots(selectedDevice)}>
                连接并刷新
              </button>
              {selectedRootId && (
                <>
                  <button className="btn small ghost" onClick={toggleFavorite}>
                    {isFavorited ? '★ 已收藏' : '☆ 收藏目录'}
                  </button>
                  <button className="btn small primary" disabled={currentReadOnly || loading} onClick={uploadFile}>
                    {currentReadOnly ? '只读目录' : '上传文件到此目录'}
                  </button>
                </>
              )}
            </div>

            {roots.length > 0 && (
              <div className="remote-fs-root-pills">
                {roots.map((r) => (
                  <button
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
              <div className="remote-fs-breadcrumb">
                {breadcrumbs.map((b, idx) => (
                  <React.Fragment key={`${b.rel}-${idx}`}>
                    {idx > 0 && <span className="hint">/</span>}
                    <button className="btn small ghost" onClick={() => loadDir(selectedDevice, selectedRootId, b.rel)}>
                      {b.label}
                    </button>
                  </React.Fragment>
                ))}
              </div>
            )}

            {loading ? (
              <p className="hint" style={{ padding: '16px 0' }}>正在加载远程目录…</p>
            ) : !selectedDevice ? (
              <p className="hint" style={{ padding: '16px 0' }}>请选择一台已配对的在线设备开始浏览。</p>
            ) : !roots.length ? (
              <p className="hint" style={{ padding: '16px 0' }}>对端尚未在「远程文件 → 本机开放目录」中添加可浏览目录。</p>
            ) : !entries.length ? (
              <p className="hint" style={{ padding: '16px 0' }}>当前目录为空。</p>
            ) : (
              <table className="lan-table remote-fs-table">
                <thead>
                  <tr><th>名称</th><th>大小</th><th>修改时间</th><th>操作</th></tr>
                </thead>
                <tbody>
                  {entries.map((entry) => (
                    <tr key={entry.relPath}>
                      <td>
                        {entry.type === 'dir' ? (
                          <button className="remote-fs-link" onClick={() => loadDir(selectedDevice, selectedRootId, entry.relPath)}>
                            📁 {entry.name}
                          </button>
                        ) : (
                          <span>📄 {entry.name}</span>
                        )}
                      </td>
                      <td className="mono">{entry.type === 'dir' ? '-' : formatBytes(entry.size)}</td>
                      <td>{entry.mtime ? new Date(entry.mtime).toLocaleString() : '-'}</td>
                      <td>
                        {entry.type === 'dir' ? (
                          <button className="btn small ghost" onClick={() => loadDir(selectedDevice, selectedRootId, entry.relPath)}>打开</button>
                        ) : (
                          <div className="task-center-actions">
                            <button className="btn small ghost" onClick={() => openPreview(entry)}>预览</button>
                            <button className="btn small" onClick={() => downloadFile(entry)}>下载</button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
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
                <button className="btn" onClick={() => downloadFile(preview.entry)}>下载文件</button>
                <button className="btn primary" onClick={() => setPreview(null)}>关闭</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
