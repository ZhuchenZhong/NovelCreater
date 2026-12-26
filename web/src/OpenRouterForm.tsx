import { ModelCatalog } from './ModelCatalog';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { OpenRouterCatalog, OpenRouterModel } from '../../src/agent/openrouter';
import type { ApiConnection } from './types';
import { api, messageOf } from './api';
import { billingDate, exactNumber, usd } from './billing-format';

export function OpenRouterForm({ connection, cancel, saved }: { connection?: ApiConnection; cancel: () => void; saved: () => void }) {
  const keyInput = useRef<HTMLInputElement>(null), request = useRef<AbortController | null>(null), epoch = useRef(0), mounted = useRef(true);
  const [catalog, setCatalog] = useState<OpenRouterCatalog>(), [selected, setSelected] = useState(connection?.profile.modelId ?? '');
  const [loading, setLoading] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [catalogCurrent, setCatalogCurrent] = useState(false);
  async function loadModels() {
    const key = keyInput.current?.value ?? '';
    if (!key && !connection?.hasCredential) return;
    request.current?.abort(); const abort = new AbortController(); request.current = abort; const current = ++epoch.current;
    const body = { ...(key ? { apiKey: key } : {}), ...(connection ? { connectionId: connection.id } : {}) };
    setLoading(true); setError(''); setCatalogCurrent(false);
    try {
      const value = await api<OpenRouterCatalog>('/openrouter/models', { method: 'POST', body, signal: abort.signal });
      if (mounted.current && current === epoch.current) { setCatalog(value); setCatalogCurrent(true); }
    } catch (reason) { if (mounted.current && current === epoch.current && !abort.signal.aborted) setError(messageOf(reason)); }
    finally { delete body.apiKey; if (mounted.current && current === epoch.current) setLoading(false); }
  }
  useEffect(() => {
    mounted.current = true;
    if (connection?.hasCredential) void loadModels();
    return () => { mounted.current = false; epoch.current++; request.current?.abort(); if (keyInput.current) keyInput.current.value = ''; };
  }, [connection?.id]);
  function keyChanged() { epoch.current++; request.current?.abort(); setLoading(false); setCatalogCurrent(false); setError(''); }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!catalogCurrent || !catalog?.models.some(model => model.id === selected)) return;
    const data = new FormData(event.currentTarget), key = keyInput.current?.value ?? '', displayName = String(data.get('displayName') ?? '').trim();
    const body = { ...(connection ? { id: connection.id } : {}), modelId: selected, ...(displayName ? { displayName } : {}), ...(key ? { apiKey: key } : {}) };
    if (keyInput.current) keyInput.current.value = '';
    setBusy(true); setError('');
    try { await api('/openrouter/connections', { method: 'POST', body }); if (mounted.current) saved(); }
    catch (reason) { if (mounted.current) { setError(messageOf(reason)); setCatalogCurrent(false); } }
    finally { delete body.apiKey; if (mounted.current) setBusy(false); }
  }
  const selectedModel = catalog?.models.find(model => model.id === selected);
  return <form className="connection-form openrouter-form" onSubmit={submit} aria-label="OpenRouter 连接设置"><h2>{connection ? '编辑 OpenRouter 连接' : '添加 OpenRouter 连接'}</h2>
    <p className="muted">填写 key 后离开输入框，即可读取可用于写作的模型目录。接口地址和协议已配置。</p>
    <fieldset disabled={busy}><label><span>OpenRouter API key</span><input ref={keyInput} name="apiKey" type="password" autoComplete="new-password" required={!connection?.hasCredential} onChange={keyChanged} onBlur={() => { if (!catalogCurrent && !loading) void loadModels(); }} placeholder={connection?.hasCredential ? '留空使用已保存的密钥' : '填写 OpenRouter 的 key'} autoFocus={!connection}/></label>
    <p className="form-hint indented">密钥不回显，也不写入浏览器存储。保存失败需重新输入；目录读取不产生模型推理。</p>
    <div className="openrouter-catalog-action"><button type="button" onClick={() => { void loadModels(); }} disabled={loading}>{loading ? '正在读取目录…' : '刷新模型目录'}</button>{catalog ? <small>目录时间：{billingDate(catalog.fetchedAt)}</small> : null}</div>
    {catalog ? <ModelCatalog label="OpenRouter 模型" models={catalog.models} value={selected} onChange={setSelected}
      disabled={busy || !catalogCurrent || loading}/> : null}
    {selectedModel ? <div className="openrouter-model-info"><strong>{selectedModel.name}</strong><p>上下文 {exactNumber(selectedModel.contextWindow)} token · 单次输出上限 {exactNumber(selectedModel.maxOutputTokens)} token</p>{selectedModel.outputLimitSource === 'conservative-default' ? <p className="form-hint">目录未提供输出上限，当前使用应用的保守默认值；不代表已验证模型实际限制。</p> : null}<p>{selectedModel.imageInput ? "目录声明支持图片输入" : "目录未声明支持图片输入"} · 尚未验证实际读图</p><CatalogPricing model={selectedModel}/></div> : null}
    <label><span>连接名称 <small className="optional">可选</small></span><input name="displayName" maxLength={100} defaultValue={connection?.displayName ?? ''} placeholder="留空使用默认名称"/></label></fieldset>
    {error ? <p className="error-text" role="alert">{error}</p> : null}{catalog && !catalogCurrent && !loading ? <p className="warning">目录需要重新读取。已保留模型选择，尚未保存连接。</p> : null}
    <div className="form-actions left"><button className="primary" disabled={busy || loading || !catalogCurrent || !selectedModel}>{busy ? '正在保存…' : '保存 OpenRouter 连接'}</button><button type="button" disabled={busy} onClick={cancel}>取消</button></div>
  </form>;
}

function CatalogPricing({ model }: { model: OpenRouterModel }) {
  const fields = [['prompt', '输入 / 百万 token', 6], ['completion', '输出 / 百万 token', 6], ['input_cache_read', '缓存读取 / 百万 token', 6], ['input_cache_write', '缓存写入 / 百万 token', 6], ['request', '每次请求', 0], ['image', '每张图片', 0], ['web_search', '每次搜索', 0]] as const;
  const prices = model.pricing.pricing;
  function scale(value: unknown, power: number): string | null {
    if (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value) || value.length > 100) return null;
    const [whole, fraction = ''] = value.split('.'), raw = `${whole}${fraction}${'0'.repeat(Math.max(0, power - fraction.length))}`;
    const remaining = Math.max(0, fraction.length - power), digits = BigInt(raw).toString().padStart(remaining + 1, '0');
    return remaining ? `${digits.slice(0, -remaining)}.${digits.slice(-remaining)}`.replace(/\.?0+$/, '') : digits;
  }
  const rows = fields.flatMap(([key, label, power]) => { const value = scale(prices[key], power); return value === null ? [] : [{ key, label, value }]; });
  return <details><summary>查看目录报价</summary><p className="form-hint">报价用于请求时的估算，实际费用以服务商报告为准。</p>{rows.length ? <dl className="openrouter-prices">{rows.map(row => <div key={row.key}><dt>{row.label}</dt><dd>{usd(row.value)}</dd></div>)}</dl> : <p>目录没有可展示的标准单价。</p>}{Object.keys(prices).some(key => !fields.some(field => field[0] === key)) ? <p className="form-hint">目录还包含其他计价条件。无法确认适用条件时，费用会保留未知。</p> : null}</details>;
}
