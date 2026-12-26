import { ModelCatalog } from './ModelCatalog';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ExternalLink, LogOut, Plus, CircleCheck } from 'lucide-react';
import { api, messageOf } from './api';
import type { ChatGptAccount, ChatGptConnection, ChatGptModel, SignInAttempt } from './types';
import { Modal } from './primitives';
import { ManageUsage } from './ManageUsage';

const accountPath = (id: string) => `/chatgpt/accounts/${encodeURIComponent(id)}`;
const accountName = (account: ChatGptAccount) => account.email ?? account.name ?? 'ChatGPT 账号';

export function ChatGptAccounts({ editing, finishEdit, refresh }: { editing: ChatGptConnection | null; finishEdit: () => void; refresh: () => void }) {
  const [accounts, setAccounts] = useState<ChatGptAccount[]>([]);
  const [loading, setLoading] = useState(true); const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  const [attempt, setAttempt] = useState<SignInAttempt | null>(null); const [starting, setStarting] = useState(false);
  const [busy, setBusy] = useState(false); const [logoutId, setLogoutId] = useState<string | null>(null);
  const [modelAccount, setModelAccount] = useState<string | null>(null);
  const mounted = useRef(true); const generation = useRef(0); const currentAttempt = useRef<string | null>(null); const popup = useRef<Window | null>(null);
  const refreshAccounts = useCallback(async (signal?: AbortSignal) => {
    const result = await api<{ accounts: ChatGptAccount[] }>('/chatgpt/accounts', { signal });
    if (mounted.current && !signal?.aborted) { setAccounts(result.accounts); setLoading(false); }
  }, []);
  useEffect(() => {
    mounted.current = true; const controller = new AbortController();
    void refreshAccounts(controller.signal).catch(err => { if (!controller.signal.aborted) { setError(messageOf(err)); setLoading(false); } });
    return () => { mounted.current = false; generation.current++; controller.abort(); popup.current?.close();
      const id = currentAttempt.current; if (id) void api(`/chatgpt/attempts/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} }).catch(() => {});
    };
  }, [refreshAccounts]);
  useEffect(() => {
    if (!attempt || !['pending', 'completing'].includes(attempt.status)) return;
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout>; const id = attempt.attemptId;
    async function poll() {
      try {
        const result = await api<SignInAttempt>(`/chatgpt/attempts/${encodeURIComponent(id)}`, { signal: controller.signal });
        if (controller.signal.aborted || currentAttempt.current !== id) return;
        if (result.status === 'authorized') {
          currentAttempt.current = null; popup.current?.close(); setAttempt(null);
          // This terminal state removes the polling effect; its cleanup must not
          // cancel the separate refresh that exposes the newly authorized account.
          await refreshAccounts(); refresh(); return;
        }
        if (['failed', 'cancelled', 'expired'].includes(result.status)) { currentAttempt.current = null; popup.current?.close(); setAttempt(result); return; }
        setAttempt(current => current ? { ...current, status: result.status } : null);
      } catch (err) { if (!controller.signal.aborted) setError(messageOf(err)); }
      if (!controller.signal.aborted) timer = setTimeout(() => { void poll(); }, 1000);
    }
    void poll(); return () => { controller.abort(); clearTimeout(timer); };
  }, [attempt?.attemptId, attempt?.status, refreshAccounts, refresh]);

  async function begin(registrationId?: string, enablePlanUsage = false) {
    // Open synchronously in the click event, before any await; only local launch URL enters script.
    const windowRef = window.open('about:blank', '_blank'); if (windowRef) windowRef.opener = null;
    popup.current?.close(); popup.current = windowRef;
    const old = currentAttempt.current; currentAttempt.current = null;
    if (old) void api(`/chatgpt/attempts/${encodeURIComponent(old)}/cancel`, { method: 'POST', body: {} }).catch(() => {});
    const run = ++generation.current; setStarting(true); setAttempt(null); setError(''); setNotice('');
    try {
      const result = await api<{ attemptId: string; launchUrl: string; expiresAt: number }>('/chatgpt/sign-in', { method: 'POST', body: { ...(registrationId ? { registrationId } : {}), enablePlanUsage } });
      if (!mounted.current || run !== generation.current) { void api(`/chatgpt/attempts/${encodeURIComponent(result.attemptId)}/cancel`, { method: 'POST', body: {} }).catch(() => {}); windowRef?.close(); return; }
      if (!/^\/auth\/chatgpt\/launch\/[a-f0-9]+$/u.test(result.launchUrl)) throw Error('Invalid local launch route');
      currentAttempt.current = result.attemptId; setAttempt({ ...result, status: 'pending' });
      if (windowRef) windowRef.location.replace(result.launchUrl);
    } catch (err) { windowRef?.close(); if (mounted.current && run === generation.current) setError(messageOf(err)); }
    finally { if (mounted.current && run === generation.current) setStarting(false); }
  }
  async function cancelSignIn() {
    generation.current++; setStarting(false); popup.current?.close(); const id = currentAttempt.current; currentAttempt.current = null;
    if (!id) { setAttempt(null); setNotice('登录已取消。'); return; }
    setBusy(true);
    try {
      const result = await api<SignInAttempt>(`/chatgpt/attempts/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} });
      setAttempt(null);
      if (result.status === 'authorized') {
        setNotice('授权已完成，可在账号设置退出。');
        await refreshAccounts(); refresh();
      } else setNotice('登录已取消。');
    }
    catch (err) { setError(messageOf(err)); setAttempt(null); } finally { setBusy(false); }
  }
  async function logout(id: string) {
    setBusy(true); setError('');
    try {
      const result = await api<{ remoteRevocationConfirmed: boolean }>(`${accountPath(id)}/logout`, { method: 'POST', body: {} });
      setLogoutId(null); setModelAccount(null); finishEdit(); await refreshAccounts(); refresh();
      setNotice(result.remoteRevocationConfirmed ? '已退出 ChatGPT，相关写作已暂停，稿件已保留。' : '已清除本机授权并暂停相关写作，稿件已保留。远程授权撤销尚未确认。');
    } catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  const welcome = accounts.find(account => account.signedIn && account.planEnabled && account.needsWelcome);
  async function acknowledge() {
    if (!welcome || busy) return; setBusy(true); setError('');
    try { await api(`${accountPath(welcome.registrationId)}/welcome`, { method: 'POST', body: {} }); await refreshAccounts(); setModelAccount(welcome.registrationId); }
    catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  const chosenId = editing?.profile.registrationId ?? modelAccount;
  const chosen = accounts.find(account => account.registrationId === chosenId);
  return <section className="chatgpt-panel" aria-labelledby="chatgpt-heading"><div className="section-line"><h2 id="chatgpt-heading">ChatGPT 套餐</h2><button className="chatgpt-signin" onClick={() => { void begin(); }} disabled={starting || !!currentAttempt.current || busy}>Continue with ChatGPT</button></div>
    {loading ? <p className="muted" role="status">正在读取账号…</p> : null}
    {error ? <p className="error-text" role="alert">{error}<button className="text-retry" onClick={() => { setError(''); void refreshAccounts().catch(err => setError(messageOf(err))); }}>刷新账号</button></p> : null}
    {notice ? <p className="notice" role="status">{notice}</p> : null}
    <div className="account-list" aria-live="polite">{accounts.map(account => <article className="account-row" key={account.registrationId}><div className="account-summary"><strong>{accountName(account)}</strong><span className={account.signedIn && !account.needsSignIn ? 'positive' : 'warning'}>{!account.signedIn || account.needsSignIn ? '需要重新登录' : account.planEnabled ? '套餐用量已开启' : '已登录 · 尚未开启套餐用量'}</span></div><div className="account-actions">
      {!account.signedIn || account.needsSignIn ? <button onClick={() => { void begin(account.registrationId); }} disabled={busy || starting}>重新登录</button> : !account.planEnabled ? <button onClick={() => { void begin(account.registrationId, true); }} disabled={busy || starting}>开启套餐用量</button> : <button onClick={() => { finishEdit(); setModelAccount(account.registrationId); }} disabled={busy}><Plus size={14}/>选择写作模型</button>}
      {account.signedIn ? <button className="subtle" aria-label={`退出${accountName(account)}`} onClick={() => setLogoutId(account.registrationId)} disabled={busy}><LogOut size={14}/>退出</button> : null}
    </div>{logoutId === account.registrationId ? <div className="delete-confirm"><p>退出会暂停此账号的写作，已保存的稿件和连接会保留。</p><button onClick={() => setLogoutId(null)} disabled={busy}>保留登录</button><button className="danger" onClick={() => { void logout(account.registrationId); }} disabled={busy}>确认退出</button></div> : null}</article>)}</div>
    <ManageUsage/>
    {chosen && chosen.signedIn && !chosen.needsSignIn && chosen.planEnabled ? <ChatGptModelForm key={editing?.id ?? chosen.registrationId} account={chosen} connection={editing ?? undefined} cancel={() => { finishEdit(); setModelAccount(null); }} saved={() => { finishEdit(); setModelAccount(null); setNotice('ChatGPT 写作连接已保存。'); refresh(); }}/> : chosenId ? <p className="warning">此连接需要先登录账号并开启套餐用量。</p> : null}
    {starting || attempt ? <Modal title="连接 ChatGPT" close={() => { void cancelSignIn(); }}><div className="signin-progress" role="status"><p>{starting ? '正在准备安全登录…' : attempt?.status === 'failed' ? '登录未完成，请重新尝试。' : attempt?.status === 'expired' ? '登录已过期，请重新发起。' : attempt?.status === 'cancelled' ? '登录已取消。' : attempt?.status === 'completing' ? '正在确认授权…' : '请在新窗口完成 ChatGPT 授权。'}</p><p className="muted">登录结果会自动同步到这里，无需复制任何令牌。</p>{attempt?.launchUrl && attempt.status === 'pending' && !popup.current ? <a href={attempt.launchUrl} target="_blank" rel="noreferrer noopener">若窗口未打开，继续登录<ExternalLink size={14}/></a> : null}</div><div className="form-actions"><button onClick={() => { void cancelSignIn(); }} disabled={busy}>{starting || attempt?.status === 'pending' || attempt?.status === 'completing' ? '取消登录' : '关闭'}</button></div></Modal> : null}
    {welcome && !attempt && !starting ? <Modal title="开始使用 ChatGPT 套餐" close={() => { void acknowledge(); }}><div className="welcome-plan"><CircleCheck size={30}/><p>已开启套餐用量。现在可以选择可用模型，让 Agent 开始写作。</p><ul><li>写作使用此账号的 ChatGPT 套餐额度，并受套餐限制。</li><li>可随时在模型连接中退出账号或管理用量。</li><li>额度不足时会停止，不会自动转为 API 计费。</li></ul><ManageUsage/></div>{error ? <p className="error-text" role="alert">{error}</p> : null}<div className="form-actions"><button className="primary" onClick={() => { void acknowledge(); }} disabled={busy}>{busy ? '正在确认…' : '继续选择模型'}</button></div></Modal> : null}
  </section>;
}

function ChatGptModelForm({ account, connection, cancel, saved }: { account: ChatGptAccount; connection?: ChatGptConnection; cancel: () => void; saved: () => void }) {
  const [models, setModels] = useState<ChatGptModel[]>([]); const [loading, setLoading] = useState(true); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [retry, setRetry] = useState(0);
  const [modelId, setModelId] = useState(connection?.profile.modelId ?? '');
  const validModel = !loading && models.some(model => model.slug === modelId);
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setError('');
    void api<{ models: ChatGptModel[] }>(`${accountPath(account.registrationId)}/models`, { signal: controller.signal }).then(result => { if (!controller.signal.aborted) setModels(result.models); }).catch(err => { if (!controller.signal.aborted) { setModels([]); setError(messageOf(err)); } }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [account.registrationId, retry]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!validModel || busy) return; const data = new FormData(event.currentTarget); setBusy(true); setError('');
    try { await api('/chatgpt/connections', { method: 'POST', body: { ...(connection ? { id: connection.id } : {}), displayName: String(data.get('displayName')).trim(), registrationId: account.registrationId, modelId, imageInput: data.get('imageInput') === 'on' } }); saved(); }
    catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  return <form className="connection-form chatgpt-model-form" onSubmit={save}><h3>{connection ? '编辑 ChatGPT 连接' : '选择 ChatGPT 写作模型'}</h3><p className="form-hint">{accountName(account)}</p>{loading ? <p role="status">正在读取账号可用模型…</p> : null}
    <fieldset disabled={busy || loading}><label><span>连接名称</span><input name="displayName" required maxLength={100} defaultValue={connection?.displayName ?? '我的 ChatGPT'}/></label>
      <ModelCatalog label="ChatGPT 模型" models={models.map(model => ({ id: model.slug, name: model.displayName }))}
        value={modelId} onChange={setModelId} disabled={busy || loading} placeholder="请选择账号可用模型"/>
      <label className="materials-check"><input name="imageInput" type="checkbox" defaultChecked={connection?.profile.imageInput === true}/> 此模型支持图片输入</label><p className="form-hint">账号目录未标明读图能力，请按模型说明选择。</p></fieldset>
    {!loading && !error && !models.length ? <p className="warning">该账号当前没有可用模型。</p> : null}{error ? <p className="error-text" role="alert">{error}</p> : null}
    <div className="form-actions left"><button className="primary" disabled={busy || !validModel}>{busy ? '正在保存…' : '保存 ChatGPT 连接'}</button><button type="button" onClick={() => setRetry(value => value + 1)} disabled={busy || loading}>刷新模型</button><button type="button" onClick={cancel} disabled={busy}>取消</button></div>
  </form>;
}
