import { ModelCatalog } from './ModelCatalog';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ImagePlus, Pencil, Plus, Trash2 } from 'lucide-react';
import type { CustomImageConnectionInput, OpenRouterImageConnectionInput, PublicImageConnection } from '../../src/app/image-connection-store';
import type { ImageCapability, ImageEndpointCapabilities, ImageEndpointCatalog, ImageModelCatalog } from '../../src/agent/image-provider';
import { api, messageOf } from './api';
import { billingDate, usd } from './billing-format';
import './image-connections.css';

/** Drawing credentials stay separate from writing models and subscription accounts. */
export function ImageConnections() {
  const [connections, setConnections] = useState<PublicImageConnection[]>([]);
  const [editing, setEditing] = useState<PublicImageConnection | 'new' | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false);
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const mounted = useRef(true), request = useRef<AbortController | null>(null), epoch = useRef(0);

  async function refresh() {
    request.current?.abort(); const controller = new AbortController(); request.current = controller; const current = ++epoch.current;
    setLoading(true); setError('');
    try {
      const result = await api<{ connections: PublicImageConnection[] }>('/image-connections', { signal: controller.signal });
      if (mounted.current && current === epoch.current) setConnections(result.connections);
    } catch (reason) { if (mounted.current && current === epoch.current && !controller.signal.aborted) setError(messageOf(reason)); }
    finally { if (mounted.current && current === epoch.current) setLoading(false); }
  }
  useEffect(() => {
    mounted.current = true; void refresh();
    return () => { mounted.current = false; epoch.current++; request.current?.abort(); };
  }, []);
  async function remove(id: string) {
    setBusy(true); setError(''); setNotice('');
    try {
      await api(`/image-connections/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (mounted.current) { setDeleting(null); if (editing !== 'new' && editing?.id === id) setEditing(null); setNotice('绘图连接已删除，已有图片仍保留。'); await refresh(); }
    } catch (reason) { if (mounted.current) setError(messageOf(reason)); }
    finally { if (mounted.current) setBusy(false); }
  }
  return <section className="image-connections" aria-labelledby="image-connections-title">
    <div className="section-line"><div><h2 id="image-connections-title">绘图连接</h2></div><button onClick={() => { setEditing('new'); setNotice(''); setDeleting(null); }} disabled={busy}><Plus size={16}/>添加绘图连接</button></div>
    {editing ? <p className="image-connection-note">图片服务单独计费。构图和审图还需支持图片输入的写作模型。</p> : null}
    {error ? <p className="error-text" role="alert">{error}</p> : null}{notice ? <p className="notice" role="status">{notice}</p> : null}
    {loading ? <p className="muted" role="status">正在读取绘图连接…</p> : null}
    <div className="image-connection-list">{connections.map(connection => <article className="connection-row" key={connection.id}>
      <ImagePlus size={21}/><div className="connection-info"><strong>{connection.displayName}</strong><p>{connection.profile.modelId}</p><small>{connection.profile.protocol === 'openrouter-images' ? `OpenRouter · ${connection.profile.endpoint.providerName}` : connection.profile.baseUrl}</small><small>{connection.profile.endpoint.operations.includes('reference-edit') ? '支持参考图绘制' : '仅文字生成图片'} · 密钥已保存在本机</small><small className="muted">{connection.profile.endpoint.source === 'custom-declared' ? '能力由你声明，尚未验证实际绘图' : '能力来自端点目录，尚未验证实际绘图'}</small></div>
      <div className="row-actions"><button className="icon-button" aria-label={`编辑绘图连接 ${connection.displayName}`} disabled={busy} onClick={() => { setEditing(connection); setDeleting(null); setNotice(''); }}><Pencil size={17}/></button><button className="icon-button" aria-label={`删除绘图连接 ${connection.displayName}`} disabled={busy} onClick={() => { setDeleting(connection.id); setNotice(''); }}><Trash2 size={17}/></button></div>
      {deleting === connection.id ? <div className="delete-confirm"><p>删除这项绘图连接及本机保存的密钥？已有图片与费用记录会保留。</p><button disabled={busy} onClick={() => setDeleting(null)}>保留绘图连接</button><button className="danger" disabled={busy} onClick={() => { void remove(connection.id); }}>确认删除绘图连接</button></div> : null}
    </article>)}</div>
    {error && !loading ? <button onClick={() => { void refresh(); }} disabled={busy}>重新读取绘图连接</button> : null}
    {editing ? <ImageConnectionForm key={editing === 'new' ? 'new' : editing.id} connection={editing === 'new' ? undefined : editing} cancel={() => setEditing(null)} saved={() => { setEditing(null); setNotice('绘图连接已保存，可在小说的图片工作台中使用。'); void refresh(); }}/> : null}
  </section>;
}

function ImageConnectionForm({ connection, cancel, saved }: { connection?: PublicImageConnection; cancel: () => void; saved: () => void }) {
  const [kind, setKind] = useState<'openrouter' | 'custom'>(connection?.profile.protocol === 'openai-images' ? 'custom' : 'openrouter');
  return <>{!connection ? <div className="connection-provider-picker"><label>绘图服务类型<select value={kind} onChange={event => setKind(event.target.value as 'openrouter' | 'custom')}><option value="openrouter">OpenRouter · 预设接口与图片目录</option><option value="custom">自定义图片 API</option></select></label></div> : null}
    {kind === 'openrouter' ? <OpenRouterImageForm connection={connection} cancel={cancel} saved={saved}/> : <CustomImageForm connection={connection} cancel={cancel} saved={saved}/>}</>;
}

function OpenRouterImageForm({ connection, cancel, saved }: { connection?: PublicImageConnection; cancel: () => void; saved: () => void }) {
  const keyInput = useRef<HTMLInputElement>(null), request = useRef<AbortController | null>(null), epoch = useRef(0), mounted = useRef(true);
  const [catalog, setCatalog] = useState<ImageModelCatalog>();
  const [endpoints, setEndpoints] = useState<ImageEndpointCatalog>();
  const [model, setModel] = useState(connection?.profile.modelId ?? '');
  const [provider, setProvider] = useState(connection?.profile.endpoint.providerTag ?? '');
  const [loading, setLoading] = useState<'models' | 'endpoints' | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');

  function authBody() { return { ...(keyInput.current?.value ? { apiKey: keyInput.current.value } : {}), ...(connection ? { connectionId: connection.id } : {}) }; }
  async function fetchEndpoints(modelId: string, controller: AbortController, current: number) {
    const body = { ...authBody(), modelId };
    try {
      const result = await api<ImageEndpointCatalog>('/image-connections/openrouter/endpoints', { method: 'POST', body, signal: controller.signal });
      if (mounted.current && current === epoch.current && result.modelId === modelId) setEndpoints(result);
    } finally { delete body.apiKey; }
  }
  async function loadModels() {
    if (!keyInput.current?.value && !connection) { setError('请先填写 OpenRouter 图片 API key。'); return; }
    request.current?.abort(); const controller = new AbortController(); request.current = controller; const current = ++epoch.current;
    const body = authBody(); setLoading('models'); setError(''); setCatalog(undefined); setEndpoints(undefined);
    try {
      const result = await api<ImageModelCatalog>('/image-connections/openrouter/models', { method: 'POST', body, signal: controller.signal });
      if (!mounted.current || current !== epoch.current) return;
      setCatalog(result);
      if (model && result.models.some(item => item.id === model)) {
        setLoading('endpoints'); await fetchEndpoints(model, controller, current);
      }
    } catch (reason) { if (mounted.current && current === epoch.current && !controller.signal.aborted) setError(messageOf(reason)); }
    finally { delete body.apiKey; if (mounted.current && current === epoch.current) setLoading(null); }
  }
  async function selectModel(modelId: string) {
    setModel(modelId); setProvider(''); setEndpoints(undefined); setError('');
    request.current?.abort(); const controller = new AbortController(); request.current = controller; const current = ++epoch.current;
    if (!modelId) { setLoading(null); return; }
    setLoading('endpoints');
    try { await fetchEndpoints(modelId, controller, current); }
    catch (reason) { if (mounted.current && current === epoch.current && !controller.signal.aborted) setError(messageOf(reason)); }
    finally { if (mounted.current && current === epoch.current) setLoading(null); }
  }
  useEffect(() => {
    mounted.current = true; const input = keyInput.current;
    if (connection) void loadModels();
    return () => { mounted.current = false; epoch.current++; request.current?.abort(); if (input) input.value = ''; };
  }, [connection?.id]);
  function keyChanged() {
    epoch.current++; request.current?.abort(); setLoading(null); setCatalog(undefined); setEndpoints(undefined); setError('');
  }
  const selectedModel = catalog?.models.find(item => item.id === model);
  const selectedEndpoint = endpoints?.modelId === model ? endpoints.endpoints.find(item => item.providerTag === provider && provider !== '') : undefined;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!selectedModel || !selectedEndpoint || loading || busy) return;
    const data = new FormData(event.currentTarget), displayName = String(data.get('displayName') ?? '').trim();
    data.delete('apiKey');
    const body: OpenRouterImageConnectionInput = { ...(connection ? { id: connection.id } : {}), modelId: model, providerTag: provider,
      ...(displayName ? { displayName } : {}), ...(keyInput.current?.value ? { apiKey: keyInput.current.value } : {}) };
    if (keyInput.current) keyInput.current.value = '';
    request.current?.abort(); const controller = new AbortController(); request.current = controller; epoch.current++;
    setBusy(true); setError('');
    try { await api('/image-connections/openrouter', { method: 'POST', body, signal: controller.signal }); if (mounted.current) saved(); }
    catch (reason) { if (mounted.current && !controller.signal.aborted) { setError(messageOf(reason)); setCatalog(undefined); setEndpoints(undefined); } }
    finally { delete body.apiKey; if (mounted.current) setBusy(false); }
  }
  const selectableEndpoints = endpoints?.endpoints.filter(item => item.providerTag !== null && item.providerTag !== '') ?? [];
  return <form className="connection-form image-connection-form" aria-label="OpenRouter 绘图连接设置" onSubmit={submit}>
    <h3>{connection ? '编辑 OpenRouter 绘图连接' : '添加 OpenRouter 绘图连接'}</h3>
    <p className="muted">接口地址已预填为 OpenRouter。读取图片模型目录，再选定实际提供绘图的服务端点。</p>
    <fieldset disabled={busy}>
      <label><span>OpenRouter 图片 API key</span><input ref={keyInput} name="apiKey" type="password" autoComplete="new-password" required={!connection} onChange={keyChanged} onBlur={() => { if (!catalog && !loading && keyInput.current?.value) void loadModels(); }} placeholder={connection ? '留空使用已保存的密钥' : '输入 OpenRouter 的 API key'} autoFocus={!connection}/></label>
      <p className="form-hint indented">密钥不会回显或写入浏览器存储。读取目录不会生成图片；保存失败后需重新输入新密钥。</p>
      <div className="image-catalog-actions"><button type="button" onClick={() => { void loadModels(); }} disabled={loading !== null}>{loading === 'models' ? '正在读取图片目录…' : '刷新图片模型目录'}</button>{loading === 'endpoints' ? <span role="status">正在读取绘图端点…</span> : null}{catalog ? <small>目录时间：{billingDate(catalog.fetchedAt)}</small> : null}</div>
      {catalog ? <ModelCatalog label="图片模型" models={catalog.models} value={model} onChange={id => void selectModel(id)}
        disabled={busy || loading === 'models'} placeholder="请选择图片模型"/> : null}
      {selectedModel ? <label><span>绘图端点</span><select value={provider} required disabled={!endpoints || loading !== null} onChange={event => setProvider(event.target.value)}><option value="">请选择实际绘图服务</option>{provider && !selectableEndpoints.some(item => item.providerTag === provider) ? <option value={provider} disabled>{provider}（当前目录不可用）</option> : null}{selectableEndpoints.map(item => <option key={item.providerTag} value={item.providerTag!}>{item.providerName} · {item.providerTag}</option>)}</select></label> : null}
      {endpoints && !loading && !selectableEndpoints.length ? <p className="warning">当前模型没有可选的具体绘图端点，请选择其他模型或刷新目录。</p> : null}
      {selectedEndpoint ? <EndpointSummary endpoint={selectedEndpoint}/> : null}
      <label><span>绘图连接名称 <small className="optional">可选</small></span><input name="displayName" maxLength={100} defaultValue={connection?.displayName ?? ''} placeholder="例如：封面与插图；留空使用默认名称"/></label>
    </fieldset>
    {error ? <p className="error-text" role="alert">{error}</p> : null}
    <div className="form-actions left"><button className="primary" disabled={busy || loading !== null || !selectedEndpoint || !selectedModel}>{busy ? '正在保存绘图连接…' : '保存 OpenRouter 绘图连接'}</button><button type="button" disabled={busy} onClick={cancel}>取消绘图连接设置</button></div>
  </form>;
}

function EndpointSummary({ endpoint }: { endpoint: ImageEndpointCapabilities }) {
  const refs = endpoint.parameters.input_references;
  const fields = [['size', '图片尺寸'], ['aspect_ratio', '画面比例'], ['resolution', '分辨率'], ['quality', '质量'], ['output_format', '输出格式']] as const;
  return <div className="image-endpoint-summary"><strong>{endpoint.providerName}</strong><p>{endpoint.operations.includes('generate') ? '支持文字生成图片' : '需要参考图'}{endpoint.operations.includes('reference-edit') && refs?.type === 'range' ? ` · 参考图 ${refs.min}–${refs.max} 张${refs.max > 16 ? '（工作台每次最多 16 张）' : ''}` : ' · 不支持参考图'}</p>
    <dl>{fields.flatMap(([name, title]) => { const capability = endpoint.parameters[name]; return capability ? [<div key={name}><dt>{title}</dt><dd>{capability.type === 'enum' ? capability.values.join('、') : capability.type === 'range' ? `${capability.min}–${capability.max}` : '支持，按任务填写'}</dd></div>] : []; })}</dl>
    <details><summary>查看端点报价</summary><p className="form-hint">目录报价用于估算。实际费用以服务商报告为准，未报告时保留未知。</p>{endpoint.pricing.length ? <dl>{endpoint.pricing.map((price, index) => <div key={index}><dt>{price.billable}{price.variant ? ` · ${price.variant}` : ''}</dt><dd>{usd(price.costUsd)} / {price.unit}</dd></div>)}</dl> : <p className="form-hint">该端点没有提供可展示的报价。</p>}</details>
  </div>;
}

const enumText = (capability: ImageCapability | undefined) => capability?.type === 'enum' ? capability.values.join(', ') : '';
function parseList(value: FormDataEntryValue | null, title: string, required = false): string[] {
  const values = String(value ?? '').split(/[,，、\n]/u).map(item => item.trim()).filter(Boolean);
  if (required && !values.length) throw new Error(`请填写${title}。`);
  if (values.length > 128 || values.some(item => item.length > 100) || new Set(values).size !== values.length) throw new Error(`${title}最多 128 项，请移除重复值。`);
  return values;
}
function CustomImageForm({ connection, cancel, saved }: { connection?: PublicImageConnection; cancel: () => void; saved: () => void }) {
  const endpoint = connection?.profile.endpoint, existingRefs = endpoint?.parameters.input_references;
  const keyInput = useRef<HTMLInputElement>(null), mounted = useRef(true);
  const [references, setReferences] = useState(endpoint?.operations.includes('reference-edit') ?? false);
  const [textOnly, setTextOnly] = useState(endpoint?.operations.includes('generate') ?? true);
  const [freeSize, setFreeSize] = useState(endpoint?.parameters.size?.type === 'boolean');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => { mounted.current = true; const input = keyInput.current; return () => { mounted.current = false; if (input) input.value = ''; }; }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy) return;
    const secret = keyInput.current?.value ?? '';
    if (keyInput.current) keyInput.current.value = '';
    const data = new FormData(event.currentTarget); data.delete('apiKey'); setError('');
    let body: CustomImageConnectionInput;
    try {
      const parameters = { ...endpoint?.parameters, n: { type: 'range', min: 1, max: 1 } } as Record<string, ImageCapability>;
      const sizes = freeSize ? [] : parseList(data.get('sizes'), '支持的尺寸', true);
      if (sizes.some(item => !/^[1-9]\d{1,3}x[1-9]\d{1,3}$/u.test(item))) throw new Error('尺寸请写成宽x高，例如 1024x1536；多个尺寸用逗号分隔。');
      parameters.size = freeSize ? { type: 'boolean' } : { type: 'enum', values: sizes };
      for (const [field, title] of [['quality', '质量选项'], ['input_fidelity', '参考图保真选项'], ['output_format', '输出格式'], ['background', '背景选项']] as const) {
        const values = parseList(data.get(field), title);
        if (field === 'output_format' && values.some(item => !['png', 'jpeg', 'webp'].includes(item))) throw new Error('输出格式支持 png、jpeg、webp，请按接口支持范围填写。');
        if (field === 'background' && values.some(item => !['auto', 'transparent', 'opaque'].includes(item))) throw new Error('背景选项支持 auto、transparent、opaque，请按接口支持范围填写。');
        if (values.length) parameters[field] = { type: 'enum', values }; else delete parameters[field];
      }
      if (data.get('responseFormat') === 'on') parameters.response_format = { type: 'enum', values: ['b64_json'] }; else delete parameters.response_format;
      if (!textOnly && !references) throw new Error('至少启用文字生成或参考图绘制中的一种。');
      if (references) {
        const max = Number(data.get('maxReferences')), min = textOnly ? 0 : Number(data.get('minReferences'));
        if (!Number.isSafeInteger(max) || max < 1 || max > 16 || !Number.isSafeInteger(min) || min < 0 || min > max) throw new Error('参考图数量上限应为 1 至 16，下限不能高于上限。');
        parameters.input_references = { type: 'range', min, max };
      } else delete parameters.input_references;
      const baseUrl = String(data.get('baseUrl') ?? '').trim().replace(/\/+$/u, '');
      if (connection && baseUrl !== connection.profile.baseUrl && !secret) throw new Error('修改接口地址后，请重新填写密钥。');
      body = { ...(connection ? { id: connection.id } : {}), displayName: String(data.get('displayName') ?? '').trim(),
        baseUrl, modelId: String(data.get('modelId') ?? '').trim(), ...(secret ? { apiKey: secret } : {}),
        capabilities: { operations: [...(textOnly ? ['generate' as const] : []), ...(references ? ['reference-edit' as const] : [])], parameters, supportsStreaming: endpoint?.supportsStreaming ?? false } };
    } catch (reason) { setError(reason instanceof Error ? reason.message : '请检查绘图连接设置。'); return; }
    setBusy(true);
    try { await api('/image-connections', { method: 'POST', body }); if (mounted.current) saved(); }
    catch (reason) { if (mounted.current) setError(messageOf(reason)); }
    finally { delete body.apiKey; if (mounted.current) setBusy(false); }
  }
  return <form className="connection-form image-connection-form" aria-label="自定义绘图连接设置" onSubmit={submit}>
    <h3>{connection ? '编辑自定义绘图连接' : '添加自定义绘图连接'}</h3><p className="muted">适用于兼容 OpenAI Images 的接口。按服务商文档填写能力，每次生成一张图片。</p>
    <fieldset disabled={busy}>
      <label><span>绘图连接名称</span><input name="displayName" required maxLength={100} defaultValue={connection?.displayName ?? ''} placeholder="例如：我的插图模型" autoFocus/></label>
      <label><span>图片接口地址</span><input name="baseUrl" type="url" required maxLength={2000} defaultValue={connection?.profile.baseUrl ?? ''} placeholder="https://api.example.com/v1"/></label><p className="form-hint indented">填写接口根地址，应用会添加图片生成或编辑路径。更换地址时需重新输入密钥。</p>
      <label><span>图片模型名称</span><input name="modelId" required maxLength={200} defaultValue={connection?.profile.modelId ?? ''} placeholder="服务商提供的图片模型 ID"/></label>
      <label><span>图片 API key</span><input ref={keyInput} name="apiKey" type="password" autoComplete="new-password" required={!connection} placeholder={connection ? '留空保留已保存的密钥' : '仅提交到本机加密保存'}/></label><p className="form-hint indented">密钥不回显，不写入浏览器存储；保存失败后需重新输入新密钥。</p>
      <div className="image-declared-capabilities"><h4>声明图片能力</h4><p className="form-hint">这些选项用于约束生成请求，并不代表已验证模型。只填写服务商明确支持的值。</p>
        <label className="image-check"><input type="checkbox" checked={textOnly} onChange={event => setTextOnly(event.target.checked)}/>支持仅用文字生成图片</label>
        <label className="image-check"><input type="checkbox" checked={references} onChange={event => setReferences(event.target.checked)}/>支持参考图绘制</label>
        {references ? <label><span>参考图数量上限</span><input name="maxReferences" type="number" min={1} max={16} required defaultValue={existingRefs?.type === 'range' ? Math.min(existingRefs.max, 16) : 1}/></label> : null}
        {references && !textOnly ? <label><span>参考图数量下限</span><input name="minReferences" type="number" min={1} max={16} required defaultValue={existingRefs?.type === 'range' ? Math.max(1, existingRefs.min) : 1}/></label> : null}
        <label className="image-check"><input type="checkbox" checked={freeSize} onChange={event => setFreeSize(event.target.checked)}/>支持自定义像素尺寸</label>
        {!freeSize ? <label><span>支持的图片尺寸</span><input name="sizes" required maxLength={3000} defaultValue={enumText(endpoint?.parameters.size)} placeholder="例如：1024x1024, 1024x1536, 1536x1024"/></label> : <p className="form-hint">生成时填写宽高，最终以服务商接受的尺寸为准。</p>}
        <label><span>质量选项 <small className="optional">可选</small></span><input name="quality" maxLength={3000} defaultValue={enumText(endpoint?.parameters.quality)} placeholder="例如：low, medium, high；未声明则留空"/></label>
        <details className="image-advanced-capabilities"><summary>其他图片选项</summary>
          <label><span>输出格式 <small className="optional">可选</small></span><input name="output_format" maxLength={100} defaultValue={enumText(endpoint?.parameters.output_format)} placeholder="例如：png, jpeg, webp"/></label>
          <label><span>背景选项 <small className="optional">可选</small></span><input name="background" maxLength={100} defaultValue={enumText(endpoint?.parameters.background)} placeholder="例如：auto, transparent, opaque"/></label>
          <label><span>参考图保真选项 <small className="optional">可选</small></span><input name="input_fidelity" maxLength={3000} defaultValue={enumText(endpoint?.parameters.input_fidelity)} placeholder="服务商支持的值，用逗号分隔"/></label>
          <label className="image-check"><input name="responseFormat" type="checkbox" defaultChecked={endpoint?.parameters.response_format?.type === 'enum' && endpoint.parameters.response_format.values.includes('b64_json')}/>接口支持指定 b64_json 图片返回格式</label>
        </details>
      </div>
    </fieldset>
    {error ? <p className="error-text" role="alert">{error}</p> : null}
    <div className="form-actions left"><button className="primary" disabled={busy}>{busy ? '正在保存绘图连接…' : '保存自定义绘图连接'}</button><button type="button" disabled={busy} onClick={cancel}>取消绘图连接设置</button></div>
  </form>;
}
