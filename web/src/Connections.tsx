import { lazy, Suspense, useState } from 'react';
import type { FormEvent } from 'react';
import { Plus, Pencil, Trash2, KeyRound, ArrowLeft, Laptop } from 'lucide-react';
import type { Connection, ApiConnection, ChatGptConnection, CopilotConnection, ConnectionInput } from './types';
import { api, messageOf } from './api';
import { LocalAccounts } from './LocalAccounts';
import { ChatGptAccounts } from './ChatGptAccounts';
import { CopilotAccounts } from './CopilotAccounts';
import { OpenRouterForm } from './OpenRouterForm';
import './billing.css';

const ImageConnections = lazy(() => import('./ImageConnections').then(module => ({ default: module.ImageConnections })));

export function Connections({ connections, refresh, chatgptEnabled, copilotEnabled, imagesEnabled = false, localEnabled = false, returnProject }: { localEnabled?: boolean; returnProject?: { title: string; open: () => void }; connections: Connection[]; refresh: () => void; chatgptEnabled: boolean; copilotEnabled: boolean; imagesEnabled?: boolean }) {
  const [editing, setEditing] = useState<ApiConnection | 'new' | null>(null);
  const [chatgptEditing, setChatgptEditing] = useState<ChatGptConnection | null>(null);
  const [copilotEditing, setCopilotEditing] = useState<CopilotConnection | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  async function remove(id: string) {
    setBusy(true); setError('');
    try { await api(`/connections/${encodeURIComponent(id)}`, { method: 'DELETE' }); setDeleting(null); setNotice('连接已删除。'); refresh(); }
    catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  return <section className="connections-page page-padding">
    {returnProject ? <button className="back-to-book" onClick={returnProject.open}><ArrowLeft size={15}/><span>返回《{returnProject.title}》</span></button> : null}
    <div className="page-heading">
      <h1>模型连接</h1>
      <button className="primary" onClick={() => { setEditing('new'); setNotice(''); }}><Plus size={17}/>添加连接</button>
    </div>
    {error ? <p className="error-text" role="alert">{error}</p> : null}
    {notice ? <p className="notice" role="status">{notice}</p> : null}
    {editing ? <ConnectionForm key={editing === 'new' ? 'new' : editing.id} connection={editing === 'new' ? undefined : editing}
      cancel={() => setEditing(null)} saved={() => { setEditing(null); setNotice('API 连接已保存。'); refresh(); }}/> : null}
    {connections.length ? <section className="saved-connections" aria-labelledby="saved-heading">
      <h2 id="saved-heading">写作连接</h2>
      <div className="connection-list">{connections.map(connection => {
        const local = connection.kind === 'local';
        const label = local ? '本机订阅' : connection.kind === 'chatgpt' ? 'ChatGPT 套餐' : connection.kind === 'copilot' ? 'Copilot 订阅'
          : connection.profile.preset === 'openrouter' ? 'OpenRouter' : connection.profile.protocol === 'openai-responses' ? 'Responses' : 'Chat Completions';
        return <div className="connection-row" key={connection.id}>
          {local ? <Laptop size={19}/> : <KeyRound size={19}/>}
          <div className="connection-info">
            <strong>{connection.displayName}</strong>
            <p>{connection.profile.modelId}{!local ? <span> · {label}</span> : null}</p>
            {connection.kind === 'api' ? <>
              <small>{connection.profile.baseUrl}</small>
              <small className={connection.hasCredential ? 'positive' : 'warning'}>{connection.hasCredential ? '密钥已保存 · 尚未验证服务连通' : '尚未配置密钥'}</small>
            </> : null}
          </div>
          <div className="row-actions">
            {!local ? <button className="icon-button" aria-label={'编辑' + connection.displayName} onClick={() => {
              setEditing(connection.kind === 'api' ? connection : null);
              setChatgptEditing(connection.kind === 'chatgpt' ? connection : null);
              setCopilotEditing(connection.kind === 'copilot' ? connection : null);
              setNotice('');
            }}><Pencil size={17}/></button> : null}
            <button className="icon-button" aria-label={'删除' + connection.displayName + (local ? ' ' + connection.profile.modelId : '')}
              onClick={() => setDeleting(connection.id)}><Trash2 size={17}/></button>
          </div>
          {deleting === connection.id ? <div className="delete-confirm">
            <p>{connection.kind !== 'api' ? '删除此写作连接？账号授权与稿件会保留。' : '删除此连接及保存在本机的密钥？'}</p>
            <button onClick={() => setDeleting(null)} disabled={busy}>保留</button>
            <button className="danger" onClick={() => { void remove(connection.id); }} disabled={busy}>确认删除</button>
          </div> : null}
        </div>;
      })}</div>
    </section> : null}
    {localEnabled ? <LocalAccounts saved={connection => {
      setNotice(connection.displayName + ' · ' + connection.profile.modelId + ' 已添加'); setError(''); refresh();
    }}/> : null}
    <section className="direct-accounts" aria-labelledby="direct-heading">
      <h2 id="direct-heading">独立登录</h2>
      {chatgptEnabled ? <ChatGptAccounts editing={chatgptEditing} finishEdit={() => setChatgptEditing(null)} refresh={refresh}/>
        : <div className="direct-option"><strong>ChatGPT</strong><span>尚未接通</span></div>}
      {copilotEnabled ? <CopilotAccounts editing={copilotEditing} finishEdit={() => setCopilotEditing(null)} refresh={refresh}/>
        : <div className="direct-option"><strong>GitHub Copilot</strong>{!localEnabled ? <span>尚未接通</span> : null}<CopilotSetupHelp local={localEnabled}/></div>}
    </section>
    {imagesEnabled ? <Suspense fallback={<p className="muted" role="status">正在加载绘图连接…</p>}><ImageConnections/></Suspense> : null}
  </section>;
}
function ConnectionForm({ connection, cancel, saved }: { connection?: ApiConnection; cancel: () => void; saved: () => void }) {
  const [preset, setPreset] = useState<'openrouter' | 'custom'>(connection ? connection.profile.preset === 'openrouter' ? 'openrouter' : 'custom' : 'openrouter');
  return <>{!connection ? <section className="connection-provider-picker"><label>连接类型<select value={preset} onChange={event => setPreset(event.target.value as 'openrouter' | 'custom')}><option value="openrouter">OpenRouter · 自动配置与模型目录</option><option value="custom">自定义 API · 手动设置</option></select></label></section> : null}{preset === 'openrouter' ? <OpenRouterForm connection={connection} cancel={cancel} saved={saved}/> : <CustomConnectionForm connection={connection} cancel={cancel} saved={saved}/>}</>;
}
function CustomConnectionForm({ connection, cancel, saved }: { connection?: ApiConnection; cancel: () => void; saved: () => void }) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = event.currentTarget; const data = new FormData(form);
    const key = String(data.get('apiKey') ?? '');
    const body: ConnectionInput = { ...(connection ? { id: connection.id } : {}), displayName: String(data.get('displayName')).trim(), profile: {
      protocol: String(data.get('protocol')) as ApiConnection['profile']['protocol'], baseUrl: String(data.get('baseUrl')).trim(), modelId: String(data.get('modelId')).trim(), contextWindow: Number(data.get('contextWindow')), maxOutputTokens: Number(data.get('maxOutputTokens')), imageInput: data.get('imageInput') === 'on',
    }, ...(key ? { apiKey: key } : {}) };
    const password = form.elements.namedItem('apiKey'); if (password instanceof HTMLInputElement) password.value = '';
    data.delete('apiKey'); setBusy(true); setError('');
    try { await api('/connections', { method: 'POST', body }); saved(); }
    catch (err) { setError(messageOf(err)); } finally { delete body.apiKey; setBusy(false); }
  }
  return <form className="connection-form" onSubmit={submit}><h2>{connection ? '编辑 API 连接' : '添加 API 连接'}</h2><fieldset disabled={busy}><label><span>名称</span><input name="displayName" required maxLength={100} defaultValue={connection?.displayName ?? ''} placeholder="例如：我的写作模型" autoFocus/></label><label><span>协议</span><select name="protocol" defaultValue={connection?.profile.protocol ?? 'openai-completions'}><option value="openai-completions">Chat Completions</option><option value="openai-responses">Responses</option></select></label><label><span>接口地址</span><input name="baseUrl" type="url" required defaultValue={connection?.profile.baseUrl ?? ''} placeholder="https://api.example.com/v1"/></label><label><span>模型名称</span><input name="modelId" required maxLength={200} defaultValue={connection?.profile.modelId ?? ''} placeholder="填写服务商提供的模型 ID"/></label><label><span>API key</span><input name="apiKey" type="password" autoComplete="new-password" required={!connection?.hasCredential} placeholder={connection?.hasCredential ? '留空保留已保存的密钥' : '仅在保存时提交'}/></label><p className="form-hint indented">密钥在本机加密保存，保存失败后需重新输入。</p><div className="split-fields"><label><span>上下文长度</span><input name="contextWindow" type="number" min={1} max={16777216} required defaultValue={connection?.profile.contextWindow ?? 128000}/></label><label><span>单次输出上限</span><input name="maxOutputTokens" type="number" min={16} max={16777216} required defaultValue={connection?.profile.maxOutputTokens ?? 8192}/></label></div><label className="materials-check"><input name="imageInput" type="checkbox" defaultChecked={connection?.profile.imageInput === true}/> 此模型支持图片输入</label><p className="form-hint">请按服务商的模型说明选择。</p></fieldset>{error ? <p className="error-text" role="alert">{error}</p> : null}<div className="form-actions left"><button className="primary" disabled={busy}>{busy ? '正在保存…' : '保存连接'}</button><button type="button" onClick={cancel} disabled={busy}>取消</button></div></form>;
}
function CopilotSetupHelp({ local }: { local: boolean }) {
  return <details className="copilot-setup"><summary>{local ? '配置独立登录' : '如何开启 Copilot'}</summary><p>为本应用创建自己的 GitHub OAuth App，并在设置中开启 Device Flow。</p><p>启动工作台时传入 <code>--copilot-client-id &lt;client-id&gt;</code>，或设置环境变量 <code>NOVEL_COPILOT_CLIENT_ID</code> 后重启。</p><p>Client ID 是公开应用标识。这里不填写令牌或 Client Secret，也不借用其他客户端的身份。</p><a href="https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/github-oauth" target="_blank" rel="noreferrer noopener">查看 GitHub 官方配置说明</a></details>;
}
