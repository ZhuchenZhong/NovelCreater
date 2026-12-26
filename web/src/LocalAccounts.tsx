import { ModelCatalog } from './ModelCatalog';
import { useEffect, useRef, useState } from 'react';
import { Bot, ChevronRight, RefreshCw, SquareTerminal } from 'lucide-react';
import { api, messageOf } from './api';
import type { LocalConnection } from './types';

type Provider = LocalConnection['profile']['provider'];
type Catalog = { catalogId: string; provider: Provider; models: { id: string; name: string }[] };
const providers = [
  { id: 'copilot', name: 'GitHub Copilot', icon: Bot },
  { id: 'codex', name: 'Codex', icon: SquareTerminal },
] as const;

export function LocalAccounts({ saved }: { saved: (connection: LocalConnection) => void }) {
  const [selected, setSelected] = useState<Provider>();
  const [catalog, setCatalog] = useState<Catalog>();
  const [id, choose] = useState(''), [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const current = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => () => current.current?.abort(), []);
  function cancel() {
    current.current?.abort();
    current.current = null;
    setSelected(undefined); setCatalog(undefined); choose(''); setError('');
    trigger.current?.focus();
  }
  async function read(provider: Provider) {
    current.current?.abort();
    const request = current.current = new AbortController();
    setSelected(provider); setCatalog(undefined); setError(''); choose('');
    try {
      const data = await api<Catalog>('/local/models', { method: 'POST', signal: request.signal, body: { provider } });
      if (!request.signal.aborted && provider === data.provider) setCatalog(data);
    } catch (err) { if (!request.signal.aborted) setError(messageOf(err)); }
  }
  async function add() {
    if (!catalog || !id || saving) return;
    const request = current.current;
    setSaving(true); setError('');
    try {
      const { connection } = await api<{ connection: LocalConnection }>('/local/connections', {
        method: 'POST', body: { catalogId: catalog.catalogId, modelId: id, subscriptionUsage: true },
      });
      if (request && !request.signal.aborted) { cancel(); saved(connection); }
    } catch (err) { if (!request?.signal.aborted) setError(messageOf(err)); }
    finally { setSaving(false); }
  }
  return <section className="local-accounts" aria-labelledby="local-title">
    <h2 id="local-title">本机账号</h2>
    {providers.map(({ id: provider, name, icon: Icon }) => {
      const open = selected === provider;
      return <div className="local-provider" key={provider}>
        <button className="local-trigger" aria-label={'连接本机 ' + name} aria-expanded={open}
          aria-controls={'local-' + provider} disabled={saving} onClick={event => {
            trigger.current = event.currentTarget;
            if (open) cancel(); else void read(provider);
          }}>
          <Icon size={19} strokeWidth={1.65}/><strong>{name}</strong><span>{open ? '收起' : '选择模型'}</span><ChevronRight size={16} strokeWidth={1.6}/>
        </button>
        <div id={'local-' + provider} hidden={!open}>
          {open ? <form className="local-choice" aria-label={name + ' 模型设置'} onSubmit={event => { event.preventDefault(); void add(); }}>
            {catalog ? <>
              <ModelCatalog label={name + ' 写作模型'} hideLabel models={catalog.models} value={id}
                onChange={choose} disabled={saving} placeholder="选择写作模型"/>
              <button type="submit" className="primary" disabled={!id || saving}>{saving ? '正在添加…' : '使用订阅添加'}</button>
            </> : !error ? <span role="status" className="muted">正在读取本机登录的模型…</span> : null}
            {error ? <p role="alert" className="error-text">{error}</p> : null}
            <div className="local-controls">
              {catalog ? <span>仅用于文字写作和修订，生成时消耗订阅额度。</span> : null}
              {catalog || error ? <button type="button" className="local-reload" onClick={() => void read(provider)} disabled={saving}><RefreshCw size={13}/>{error ? '重试' : '刷新'}</button> : null}
              <button type="button" disabled={saving} onClick={cancel}>取消</button>
            </div>
          </form> : null}
        </div>
      </div>;
    })}
  </section>;
}
