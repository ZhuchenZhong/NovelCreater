import { ModelCatalog } from './ModelCatalog';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ExternalLink, LogOut, Plus } from 'lucide-react';
import { api, messageOf } from './api';
import type { CopilotAccount, CopilotAttempt, CopilotConnection, CopilotModel } from './types';
import { Modal } from './primitives';

const accountPath = (id: string) => `/copilot/accounts/${encodeURIComponent(id)}`;
const loginPath = (id: string) => `/copilot/login/${encodeURIComponent(id)}`;
const deviceUrl = 'https://github.com/login/device';
const pending = (attempt: CopilotAttempt | null) => attempt?.status === 'pending' || attempt?.status === 'polling';
const accountName = (account: CopilotAccount) => account.name ? `${account.name} · @${account.login}` : `@${account.login}`;

export function CopilotAccounts({ editing, finishEdit, refresh }: { editing: CopilotConnection | null; finishEdit: () => void; refresh: () => void }) {
  const [accounts, setAccounts] = useState<CopilotAccount[]>([]);
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [attempt, setAttempt] = useState<CopilotAttempt | null>(null), [starting, setStarting] = useState(false);
  const [busy, setBusy] = useState(false), [logoutId, setLogoutId] = useState<string | null>(null);
  const [modelAccount, setModelAccount] = useState<string | null>(null), [consentId, setConsentId] = useState<string | null>(null);
  const mounted = useRef(true), generation = useRef(0), currentAttempt = useRef<string | null>(null);
  const refreshAccounts = useCallback(async (signal?: AbortSignal) => {
    const result = await api<{ accounts: CopilotAccount[] }>('/copilot/accounts', { signal });
    if (mounted.current && !signal?.aborted) { setAccounts(result.accounts); setLoading(false); }
  }, []);
  useEffect(() => {
    mounted.current = true; const controller = new AbortController();
    void refreshAccounts(controller.signal).catch(err => { if (!controller.signal.aborted) { setError(messageOf(err)); setLoading(false); } });
    return () => {
      mounted.current = false; generation.current++; controller.abort();
      const id = currentAttempt.current;
      if (id) void api(`${loginPath(id)}/cancel`, { method: 'POST', body: {} }).catch(() => {});
    };
  }, [refreshAccounts]);
  useEffect(() => {
    const id = attempt?.attemptId;
    if (!id || !pending(attempt)) return;
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    let next = attempt;
    async function poll() {
      try {
        const result = await api<CopilotAttempt>(`${loginPath(id!)}/poll`, { method: 'POST', body: {}, signal: controller.signal });
        if (controller.signal.aborted || currentAttempt.current !== id) return;
        next = result; setAttempt(result);
        if (!pending(result)) {
          currentAttempt.current = null;
          if (result.status === 'authorized') {
            setAttempt(null);
            try { await refreshAccounts(); refresh(); }
            catch (err) { if (mounted.current) setError(messageOf(err)); }
          }
          return;
        }
      } catch (err) {
        if (controller.signal.aborted || currentAttempt.current !== id) return;
        setError(messageOf(err));
        next = { ...next!, nextPollAt: Date.now() + Math.max(1, next!.intervalSeconds) * 1000 };
      }
      schedule();
    }
    function schedule() {
      // The server enforces GitHub's interval too; the browser follows updates such
      // as slow_down and never runs overlapping device polls.
      const due = Math.min(next!.nextPollAt, next!.expiresAt);
      timer = setTimeout(() => { void poll(); }, Math.max(1000, due - Date.now()));
    }
    schedule();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [attempt?.attemptId, refreshAccounts, refresh]);

  async function begin(accountId?: string) {
    const run = ++generation.current; setStarting(true); setAttempt(null); setError(''); setNotice('');
    try {
      const result = await api<CopilotAttempt>('/copilot/login', { method: 'POST', body: accountId ? { accountId } : {} });
      if (!mounted.current || run !== generation.current) {
        void api(`${loginPath(result.attemptId)}/cancel`, { method: 'POST', body: {} }).catch(() => {}); return;
      }
      if (result.verificationUri !== deviceUrl) {
        void api(`${loginPath(result.attemptId)}/cancel`, { method: 'POST', body: {} }).catch(() => {});
        throw Error('Unexpected device authorization route');
      }
      currentAttempt.current = result.attemptId; setAttempt(result);
    } catch (err) { if (mounted.current && run === generation.current) setError(messageOf(err)); }
    finally { if (mounted.current && run === generation.current) setStarting(false); }
  }
  async function cancelSignIn() {
    generation.current++; setStarting(false); const id = currentAttempt.current; currentAttempt.current = null;
    if (!id) { setAttempt(null); return; }
    setBusy(true); setError('');
    try {
      const result = await api<CopilotAttempt>(`${loginPath(id)}/cancel`, { method: 'POST', body: {} });
      setAttempt(null);
      if (result.status === 'authorized') { setNotice('授权已完成，可在账号设置退出。'); await refreshAccounts(); refresh(); }
      else setNotice('GitHub 登录已取消。');
    } catch (err) { setError(messageOf(err)); setAttempt(null); }
    finally { setBusy(false); }
  }
  async function acknowledge(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!consentId || busy) return; setBusy(true); setError('');
    try {
      await api(`${accountPath(consentId)}/acknowledge`, { method: 'POST', body: { experimental: true, subscriptionUsage: true } });
      await refreshAccounts(); finishEdit(); setModelAccount(consentId); setConsentId(null);
    } catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  async function logout(id: string) {
    setBusy(true); setError('');
    try {
      const result = await api<{ remoteRevocationConfirmed: boolean }>(`${accountPath(id)}/logout`, { method: 'POST', body: {} });
      setLogoutId(null); setModelAccount(null); finishEdit(); await refreshAccounts(); refresh();
      setNotice(result.remoteRevocationConfirmed ? '已退出 Copilot，相关写作已暂停，稿件已保留。' : '已清除本机 Copilot 授权并暂停相关写作，稿件已保留。远程授权撤销尚未确认。');
    } catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  const chosenId = editing?.profile.accountId ?? modelAccount;
  const chosen = accounts.find(account => account.accountId === chosenId);
  const loginBusy = starting || pending(attempt) || busy;
  return <section className="chatgpt-panel copilot-panel" aria-labelledby="copilot-heading">
    <div className="section-line"><h2 id="copilot-heading">GitHub Copilot 订阅</h2><button className="chatgpt-signin" onClick={() => { void begin(); }} disabled={loginBusy}>连接 GitHub Copilot</button></div>
    {loading ? <p className="muted" role="status">正在读取 Copilot 账号…</p> : null}
    {error ? <p className="error-text" role="alert">{error}<button className="text-retry" onClick={() => { setError(''); void refreshAccounts().catch(err => setError(messageOf(err))); }}>刷新 Copilot 账号</button></p> : null}
    {notice ? <p className="notice" role="status">{notice}</p> : null}
    <div className="account-list" aria-live="polite">{accounts.map(account => <article className="account-row" key={account.accountId}><div className="account-summary"><strong>{accountName(account)}</strong><span className={account.signedIn && !account.needsSignIn ? 'positive' : 'warning'}>{!account.signedIn || account.needsSignIn ? '需要重新登录 GitHub' : account.needsConsent ? '已登录 · 待确认实验接入' : '已授权'}</span></div><div className="account-actions">
      {!account.signedIn || account.needsSignIn ? <button onClick={() => { void begin(account.accountId); }} disabled={loginBusy}>重新登录 GitHub</button> : account.needsConsent ? <button onClick={() => { setConsentId(account.accountId); setError(''); }} disabled={loginBusy}>开启订阅写作</button> : <button onClick={() => { finishEdit(); setModelAccount(account.accountId); }} disabled={loginBusy}><Plus size={14}/>选择 Copilot 模型</button>}
      {account.signedIn ? <button className="subtle" aria-label={`退出 Copilot ${account.login}`} onClick={() => setLogoutId(account.accountId)} disabled={loginBusy}><LogOut size={14}/>退出</button> : null}
    </div>{logoutId === account.accountId ? <div className="delete-confirm"><p>退出会暂停此账号的写作，已保存的稿件和连接会保留。</p><button onClick={() => setLogoutId(null)} disabled={busy}>保留登录</button><button className="danger" onClick={() => { void logout(account.accountId); }} disabled={busy}>确认退出 Copilot</button></div> : null}</article>)}</div>
    {chosen && chosen.signedIn && !chosen.needsSignIn && !chosen.needsConsent ? <CopilotModelForm key={editing?.id ?? chosen.accountId} account={chosen} connection={editing ?? undefined} cancel={() => { finishEdit(); setModelAccount(null); }} saved={() => { finishEdit(); setModelAccount(null); setNotice('Copilot 写作连接已保存。'); refresh(); }}/> : chosenId ? <p className="warning">此连接需要先登录 GitHub 并确认实验性订阅接入。</p> : null}
    {starting || attempt ? <Modal title="连接 GitHub Copilot" locked={busy} close={() => void cancelSignIn()}><div className="signin-progress" role="status">
      <p>{starting ? '正在获取 GitHub 设备代码…' : attempt?.status === 'denied' ? 'GitHub 授权被拒绝，可重新发起登录。' : attempt?.status === 'expired' ? '设备代码已过期，请重新发起登录。' : attempt?.status === 'failed' ? 'GitHub 登录未完成，请重新尝试。' : attempt?.status === 'cancelled' ? 'GitHub 登录已取消。' : '请前往 GitHub，输入下面的设备代码并确认授权。'}</p>
      {attempt && pending(attempt) ? <><div className="device-code"><span>设备代码</span><strong aria-label="GitHub 设备代码">{attempt.userCode}</strong></div><a className="device-link" href={deviceUrl} target="_blank" rel="noreferrer noopener">前往 GitHub 授权<ExternalLink size={14}/></a><p className="muted">github.com/login/device · 完成后此处会自动更新，无需复制令牌。</p><p className="form-hint">代码到期时间：{new Date(attempt.expiresAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}。{attempt.intervalSeconds > 5 ? `GitHub 要求放慢查询，当前间隔 ${attempt.intervalSeconds} 秒。` : '正在等待你完成授权。'}</p></> : null}
    </div><div className="form-actions"><button onClick={() => { void cancelSignIn(); }} disabled={busy}>{starting || pending(attempt) ? '取消 GitHub 登录' : '关闭'}</button></div></Modal> : null}
    {consentId ? <Modal title="确认 Copilot 订阅写作" locked={busy} close={() => setConsentId(null)}><form onSubmit={acknowledge}><div className="welcome-plan"><p>本接入仍在实验阶段。登录成功不代表账号具备所选模型的使用资格，实际以 GitHub 返回为准。</p><ul><li>写作将消耗此账号的 Copilot 订阅额度，受套餐与服务限制。</li><li>达到额度或授权限制后停止，不会自动转为 API 计费。</li><li>可随时退出账号，已保存的稿件会保留。</li></ul><label className="consent-option"><input type="checkbox" required disabled={busy}/>我了解这是实验性接入，并同意使用本人 Copilot 订阅额度写作。</label></div>{error ? <p className="error-text" role="alert">{error}</p> : null}<div className="form-actions"><button type="button" onClick={() => setConsentId(null)} disabled={busy}>暂不开启</button><button className="primary" disabled={busy}>{busy ? '正在确认…' : '确认并选择模型'}</button></div></form></Modal> : null}
  </section>;
}

function CopilotModelForm({ account, connection, cancel, saved }: { account: CopilotAccount; connection?: CopilotConnection; cancel: () => void; saved: () => void }) {
  const [models, setModels] = useState<CopilotModel[]>([]), [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState(''), [retry, setRetry] = useState(0);
  const [modelId, setModelId] = useState(connection?.profile.modelId ?? '');
  const validModel = !loading && models.some(model => model.id === modelId);
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setError(''); setModels([]);
    void api<{ models: CopilotModel[] }>(`${accountPath(account.accountId)}/models`, { signal: controller.signal }).then(result => { if (!controller.signal.aborted) setModels(result.models); }).catch(err => { if (!controller.signal.aborted) { setModels([]); setError(messageOf(err)); } }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [account.accountId, retry]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!validModel || busy) return; const data = new FormData(event.currentTarget); setBusy(true); setError('');
    try { await api('/copilot/connections', { method: 'POST', body: { ...(connection ? { id: connection.id } : {}), displayName: String(data.get('displayName')).trim(), accountId: account.accountId, modelId } }); saved(); }
    catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  return <form className="connection-form chatgpt-model-form" onSubmit={save}><h3>{connection ? '编辑 Copilot 连接' : '选择 Copilot 写作模型'}</h3><p className="form-hint">{accountName(account)}</p>{loading ? <p role="status">正在读取 Copilot 账号可用模型…</p> : null}
    <fieldset disabled={busy || loading}><label><span>Copilot 连接名称</span><input name="displayName" required maxLength={100} defaultValue={connection?.displayName ?? '我的 Copilot'}/></label>
      <ModelCatalog label="Copilot 模型" models={models.map(model => ({ id: model.id, name: model.displayName }))}
        value={modelId} onChange={setModelId} disabled={busy || loading} placeholder="请选择账号可用模型"/>
      </fieldset>
    {!loading && !error && !models.length ? <p className="warning">该账号当前没有可用的 Copilot 模型。</p> : null}{error ? <p className="error-text" role="alert">{error}</p> : null}
    <div className="form-actions left"><button className="primary" disabled={busy || !validModel}>{busy ? '正在保存…' : '保存 Copilot 连接'}</button><button type="button" onClick={() => setRetry(value => value + 1)} disabled={busy || loading}>刷新 Copilot 模型</button><button type="button" onClick={cancel} disabled={busy}>取消</button></div>
  </form>;
}
