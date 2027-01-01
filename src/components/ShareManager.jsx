import React, { useCallback, useEffect, useState } from 'react';
import EmptyState from './EmptyState.jsx';
import { FolderIcon } from './Icons.jsx';

/** 简易 toast */
function useToast() {
  const [msg, setMsg] = useState(null);
  const show = useCallback((text, ok = true) => {
    setMsg({ text, ok });
    setTimeout(() => setMsg(null), 3500);
  }, []);
  return { msg, show };
}

/** 复制文本，带 execCommand 降级（clipboard API 不可用时） */
async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 降级 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function Modal({ title, onClose, children }) {
  return (
    <div className="modal-mask">
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="icon-btn" onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

function AddShareForm({ sys, onDone, onCancel }) {
  const [dirPath, setDirPath] = useState('');
  const [shareName, setShareName] = useState('');
  const [account, setAccount] = useState('shareuser');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => { setAccount('shareuser'); setPassword(''); }, [sys]);

  const pickDir = async () => {
    const p = await window.api.selectFolder();
    if (!p) return;
    setDirPath(p);
    if (!shareName) {
      const name = p.replace(/[\\/]$/, '').split(/[\\/]/).pop() || 'share';
      setShareName(name.replace(/[*?\/\\|:<>"]/g, '_'));
    }
  };

  const submit = async () => {
    setErr('');
    if (!dirPath) return setErr('请选择文件夹');
    if (!shareName) return setErr('请填写共享名');
    if (!password.trim()) return setErr('请填写该 Windows 本地账号的密码（仅用于创建前校验，不会保存）');
    setBusy(true);
    try {
      await window.api.shares.add({
        dirPath,
        shareName,
        account: (account || 'shareuser').trim(),
        password,
      });
      onDone();
    } catch (e) {
      const msg = String(e.message || e);
      // 按主进程显式给的 code 精确判断（NEED_ADMIN 由 share:add 入口的 isAdmin 守卫抛出）；
      // 不再匹配错误文本，避免把 icacls/net share 的"拒绝访问"误判成"非管理员"。
      const code = (e && e.code) || '';
      if (code === 'NEED_ADMIN' || /NEED_ADMIN/.test(msg)) {
        setErr('创建共享需要管理员权限：请退出程序，右键「以管理员身份运行」后再试。');
      } else {
        setErr(msg);
      }
      setBusy(false);
    }
  };

  return (
    <div className="form">
      <label>
        共享文件夹
        <div className="row">
          <input value={dirPath} placeholder="点击右侧按钮选择文件夹" readOnly />
          <button className="btn" onClick={pickDir} type="button">选择…</button>
        </div>
      </label>
      <label>
        共享名
        <input value={shareName} onChange={(e) => setShareName(e.target.value)} placeholder="例如: 设计资料" />
      </label>
      <label>
        SMB 本地账号（如 shareuser）
        <input value={account} onChange={(e) => setAccount(e.target.value)} placeholder="shareuser" />
      </label>
      <div className="grid2">
        <label>
          账号密码（仅校验，不保存）
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="填写该本地账号密码"
          />
        </label>
      </div>
      <p className="hint">
        建议使用独立本地账号（如 shareuser）避免 Microsoft 联机账号无法通过 SMB 认证。密码仅在创建前校验一次，不会保存在 Windows 端；挂载密码由 Mac 端加密保存。
      </p>
      {err && <p className="error">{err}</p>}
      <div className="modal-foot">
        <button className="btn ghost" onClick={onCancel}>取消</button>
        <button className="btn primary" onClick={submit} disabled={busy}>
          {busy ? '创建中…' : '创建共享'}
        </button>
      </div>
    </div>
  );
}

export default function ShareManager({ sys }) {
  const [shares, setShares] = useState([]);
  const [showAdd, setShowAdd] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [copyId, setCopyId] = useState(null);
  const [confirmTarget, setConfirmTarget] = useState(null);
  const [resetTarget, setResetTarget] = useState(null);
  const [resetInput, setResetInput] = useState('');
  const [resetResult, setResetResult] = useState(null);
  const { msg, show } = useToast();

  const isLoginAccount = (account) =>
    Boolean(sys.username && String(account || '').toLowerCase() === String(sys.username).toLowerCase());

  const refresh = useCallback(async () => {
    const list = await window.api.shares.list();
    setShares(list);
  }, []);

  useEffect(() => {
    refresh().catch((e) => show(String(e.message || e), false));
  }, [refresh, show]);

  const remove = (s) => setConfirmTarget(s);

  const doRemove = async () => {
    const s = confirmTarget;
    if (!s) return;
    setBusyId(s.id);
    try {
      const list = await window.api.shares.remove(s.id);
      setShares(list);
      show(`已删除共享 ${s.shareName}`);
    } catch (e) {
      show(String(e.message || e), false);
    } finally {
      setBusyId(null);
      setConfirmTarget(null);
    }
  };

  const resetPwd = (s) => {
    if (isLoginAccount(s.account)) {
      show('该共享使用当前 Windows 登录账号，请在 Windows 设置中修改登录密码', false);
      return;
    }
    setResetInput('');
    setResetTarget(s);
  };

  const doReset = async () => {
    const s = resetTarget;
    if (!s) return;
    setBusyId(s.id);
    try {
      const updated = await window.api.shares.resetPassword({ id: s.id, password: resetInput });
      const { newPassword, ...share } = updated;
      setShares((prev) => prev.map((x) => (x.id === share.id ? share : x)));
      setResetResult({ shareName: share.shareName, account: share.account, newPassword });
      show('密码已重置');
    } catch (e) {
      show(String(e.message || e), false);
    } finally {
      setBusyId(null);
      setResetTarget(null);
    }
  };

  const copyConn = async (s) => {
    // 脱敏 JSON 连接清单，Mac 端可直接导入，挂载密码由 Mac 端加密保存。
    const text = JSON.stringify([
      { shareName: s.shareName, account: s.account },
    ], null, 2);
    const ok = await copyText(text);
    if (ok) {
      setCopyId(s.id);
      show('连接清单已复制（不含密码），可在 Mac 端导入');
      setTimeout(() => setCopyId(null), 2000);
    } else {
      show('复制失败', false);
    }
  };

  const exportAll = async () => {
    if (!shares.length) return show('暂无共享', false);
    const text = JSON.stringify(
      shares.map((s) => ({ shareName: s.shareName, account: s.account })),
      null,
      2
    );
    const ok = await copyText(text);
    if (ok) show('全部共享清单已复制（不含密码），可在 Mac 端导入');
    else show('复制失败', false);
  };

  return (
    <section className="app-page-surface smb-page">
      <div className="sync-page-bar">
        <p className="hint">选择任意文件夹创建 SMB 共享，Mac 端配对后即可拉取清单并加密保存密码。</p>
        <div className="head-actions">
          {shares.length > 0 && (
            <button type="button" className="btn small ghost" onClick={exportAll}>导出清单</button>
          )}
          <button type="button" className="btn small primary" disabled={!sys.isAdmin} title={!sys.isAdmin ? "需要管理员权限" : undefined} onClick={() => setShowAdd(true)}>＋ 新建共享</button>
        </div>
      </div>

      {shares.length === 0 ? (
        <EmptyState
          icon="folder"
          title="还没有共享"
          hint={sys.isAdmin ? '点击「新建共享」，选择任意文件夹即可开始。' : '管理 SMB 共享需要管理员权限：请退出后以管理员身份重新运行 InnerBridge。'}
          action={sys.isAdmin ? { label: '新建共享', onClick: () => setShowAdd(true) } : null}
        />
      ) : (
        <div className="share-list">
          {shares.map((s) => (
            <div className="share-card" key={s.id}>
              <div className="card-top">
                <div className="card-name">
                  <span className="dir-icon"><FolderIcon /></span>
                  <div>
                    <h3>{s.shareName}</h3>
                    <p className="path">{s.dirPath}</p>
                  </div>
                </div>
                <span className="badge ok">已共享</span>
              </div>
              <div className="creds">
                <div className="creds-row">
                  <span className="k">账号</span>
                  <span className="v">{s.account}</span>
                </div>
                <div className="creds-row">
                  <span className="k">地址</span>
                  <span className="v mono">smb://{s.account}@&lt;本机IP&gt;/{s.shareName}</span>
                </div>
              </div>
              <div className="card-actions">
                <button className="btn small" onClick={() => copyConn(s)} disabled={busyId === s.id}>
                  {copyId === s.id ? '已复制 ✓' : '复制连接信息'}
                </button>
                <button
                  className="btn small"
                  onClick={() => resetPwd(s)}
                  disabled={!sys.isAdmin || busyId === s.id}
                  title={isLoginAccount(s.account) ? '当前 Windows 登录账号请在系统设置中修改密码' : '重置该共享账号的 Windows 密码'}
                >
                  重置密码
                </button>
                <button className="btn small danger" onClick={() => remove(s)} disabled={!sys.isAdmin || busyId === s.id}>
                  {busyId === s.id ? '处理中…' : '删除共享'}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {showAdd && (
        <Modal title="新建共享" onClose={() => setShowAdd(false)}>
          <AddShareForm
            sys={sys}
            onDone={() => {
              setShowAdd(false);
              refresh();
              show('共享创建成功');
            }}
            onCancel={() => setShowAdd(false)}
          />
        </Modal>
      )}

      {confirmTarget && (
        <Modal title="删除共享" onClose={() => setConfirmTarget(null)}>
          <p>确定删除共享「{confirmTarget.shareName}」吗？</p>
          <p className="hint">
            只删除共享关系，不会删除文件夹和文件。
            {confirmTarget.autoAccount ? `（自动生成的账号 ${confirmTarget.account} 会一并删除）` : ''}
          </p>
          <div className="modal-foot">
            <button className="btn ghost" onClick={() => setConfirmTarget(null)}>取消</button>
            <button className="btn danger" onClick={doRemove} disabled={busyId === confirmTarget.id}>
              删除
            </button>
          </div>
        </Modal>
      )}

      {resetTarget && (
        <Modal title="重置密码" onClose={() => setResetTarget(null)}>
          <p className="hint">
            将修改 Windows 本地账号 <b>{resetTarget.account}</b> 的密码；新密码仅在重置完成后显示一次，不会保存在本机。
          </p>
          <label>
            新密码（留空自动生成）
            <input
              type="password"
              value={resetInput}
              onChange={(e) => setResetInput(e.target.value)}
              placeholder="留空则自动生成"
            />
          </label>
          <div className="modal-foot">
            <button className="btn ghost" onClick={() => setResetTarget(null)}>取消</button>
            <button className="btn primary" onClick={doReset} disabled={busyId === resetTarget.id}>
              确定
            </button>
          </div>
        </Modal>
      )}

      {resetResult && (
        <Modal title="密码已重置（仅显示一次）" onClose={() => setResetResult(null)}>
          <p>
            已更新本地账号 <b>{resetResult.account}</b> 的密码。本工具不会保存该密码，请复制后前往 Mac 端「聚合挂载 → 更新密码」。
          </p>
          <div className="row" style={{ marginTop: 10 }}>
            <code className="mono" style={{ flex: 1, padding: '8px 10px', background: 'var(--bg2)', borderRadius: 6 }}>
              {resetResult.newPassword}
            </code>
            <button
              className="btn small"
              onClick={async () => {
                const ok = await copyText(resetResult.newPassword);
                show(ok ? '已复制新密码' : '复制失败', ok);
              }}
            >
              复制
            </button>
          </div>
          <div className="modal-foot">
            <button className="btn primary" onClick={() => setResetResult(null)}>我已记录</button>
          </div>
        </Modal>
      )}

      {msg && <div className={`toast ${msg.ok ? '' : 'err'}`}>{msg.text}</div>}
    </section>
  );
}
