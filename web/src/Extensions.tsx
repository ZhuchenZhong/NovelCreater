import { useEffect, useRef, useState } from 'react';
import { BookOpen, Download, Plus, Plug, RefreshCw } from 'lucide-react';
import { Modal } from './primitives';
import { api } from './api';
import type { Discovery, ExtensionCatalog, McpTransport, ServerSummary, SkillInstallation, SkillSummary } from './extension-types';
import { extensionError, versionLabel } from './extension-types';
import { downloadSkill } from './skill-download';

export function Extensions() {
  const [catalog, setCatalog] = useState<ExtensionCatalog>(); const [epoch, setEpoch] = useState(0);
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<{ kind: 'skill'; target?: SkillSummary } | { kind: 'mcp'; target?: ServerSummary }>();
  const [viewing, setViewing] = useState<string>(); const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const abort = new AbortController();
    void api<ExtensionCatalog>('/extensions', { signal: abort.signal }).then(result => { if (!abort.signal.aborted) { setCatalog(result); setError(''); } })
      .catch(err => { if (!abort.signal.aborted) setError(extensionError(err)); });
    return () => abort.abort();
  }, [epoch]);
  async function toggle(kind: 'skills' | 'servers', id: string, enabled: boolean) {
    setBusy(true); setError('');
    try { await api(`/extensions/${kind}/${encodeURIComponent(id)}/enabled`, { method: 'POST', body: { enabled } }); if (alive.current) setEpoch(value => value + 1); }
    catch (err) { if (alive.current) setError(extensionError(err)); } finally { if (alive.current) setBusy(false); }
  }
  return <div className="page-padding extensions-page"><div className="page-heading"><div><h1>方法与资料</h1><p className="muted">让 Agent 按需使用写作方法与外部资料。</p></div><button aria-label="刷新扩展列表" onClick={() => setEpoch(value => value + 1)}><RefreshCw size={16}/></button></div>
    <p className="extension-note">这里的启用状态用于新任务。每次任务保存自己的版本，后续更新或禁用不会替换已有任务的内容。</p>
    {error ? <p className="error-text" role="alert">{error}</p> : null}
    <section aria-label="写作方法" className="extension-section"><div className="section-line"><div><h2><BookOpen size={19}/>写作方法 <small>Skills</small></h2><p className="muted">先提供简介，使用时才读取正文与参考资料。</p></div><button onClick={() => setEditor({ kind: 'skill' })}><Plus size={15}/>导入方法</button></div>
      {!catalog ? <p className="muted">正在读取…</p> : !catalog.skills.length ? <p className="quiet-empty">还没有方法包。可导入 SKILL.md 或包含参考文件的目录。</p> : <div className="extension-list">{catalog.skills.map(skill => <article className="extension-card" key={skill.id} data-skill-id={skill.id}><div><h3>{skill.version.name}</h3><p>{skill.version.description}</p><small>版本 {versionLabel(skill.version.hash)} · {skill.enabled ? '已启用' : '已禁用'}</small></div><div className="extension-actions"><button onClick={() => setViewing(skill.id)}>查看内容</button><button onClick={() => setEditor({ kind: 'skill', target: skill })}>导入新版</button><button disabled={busy} onClick={() => void toggle('skills', skill.id, !skill.enabled)}>{skill.enabled ? '禁用' : '启用'}</button></div></article>)}</div>}
    </section>
    <section aria-label="外部资料工具" className="extension-section"><div className="section-line"><div><h2><Plug size={19}/>外部资料工具 <small>MCP</small></h2><p className="muted">先连接并查看工具，再选择允许 Agent 调用的项目。</p></div><button onClick={() => setEditor({ kind: 'mcp' })}><Plus size={15}/>添加资料连接</button></div>
      {catalog?.servers.length ? <div className="extension-list">{catalog.servers.map(server => <article className="extension-card" key={server.id} data-server-id={server.id}><div><h3>{server.version.displayName}</h3><p>{server.version.tools.length} 个已选择工具 · {server.version.transport.type === 'stdio' ? '本机程序' : 'HTTP 服务'}</p><small>版本 {versionLabel(server.version.hash)} · {server.enabled ? '已启用' : '已禁用'}</small><details><summary>允许的工具</summary>{server.version.tools.map(tool => <div className="extension-tool-summary" key={tool.name}><strong>{tool.name}</strong><p>{tool.description || '没有提供说明'}</p></div>)}</details></div><div className="extension-actions"><button onClick={() => setEditor({ kind: 'mcp', target: server })}>编辑连接</button><button disabled={busy} onClick={() => void toggle('servers', server.id, !server.enabled)}>{server.enabled ? '禁用' : '启用'}</button></div></article>)}</div> : <p className="quiet-empty">还没有外部资料连接。已有写作方法和小说正史仍可独立使用。</p>}
    </section>
    {editor?.kind === 'skill' ? <SkillImport key={editor.target?.id ?? 'new'} target={editor.target} close={() => setEditor(undefined)} saved={() => { setEditor(undefined); setEpoch(value => value + 1); }}/>: null}
    {editor?.kind === 'mcp' ? <McpEditor key={editor.target?.id ?? 'new'} target={editor.target} close={() => setEditor(undefined)} saved={() => { setEditor(undefined); setEpoch(value => value + 1); }}/>: null}
    {viewing ? <SkillViewer id={viewing} close={() => setViewing(undefined)}/>: null}
  </div>;
}

export function ExtensionsInfo() {
  return <aside className="inspector"><h2>按需积累，持续写作</h2><p className="muted">方法包提供写作和审稿思路；外部工具提供查证材料。</p><section className="inspector-section"><h3>以小说为单位选择</h3><p className="muted">打开小说的“方法与资料”页，为不同作品选择合适的方法和工具。</p></section><section className="inspector-section"><h3>看见实际使用</h3><p className="muted">任务详情会分别显示可用方法与真实读取记录。外部资料须经过写作与审稿流程，才可能成为正文依据。</p></section><p className="source-note">本版只读取 Skills 文本；包中的脚本不会执行。MCP 本机连接会启动你明确选择的程序。</p></aside>;
}


async function readFiles(list: FileList): Promise<Record<string, string>> {
  const files = [...list];
  if (!files.length || files.length > 64 || files.reduce((sum, file) => sum + file.size, 0) > 512 * 1024) throw new Error('每包最多 64 个文本文件，总量不超过 512 KiB。');
  const entries: Array<[string, string]> = [];
  for (const file of files) {
    const relative = file.webkitRelativePath;
    const path = relative ? relative.split('/').slice(1).join('/') : file.name;
    if (!path || entries.some(([existing]) => existing === path)) throw new Error('文件路径重复，请重新选择一个方法目录。');
    let content: string;
    try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer()); }
    catch { throw new Error(`${path} 不是有效的 UTF-8 文本。本版不导入二进制资源。`); }
    entries.push([path, content]);
  }
  if (!entries.some(([path]) => path === 'SKILL.md')) throw new Error('请选中 SKILL.md，或选择直接包含它的方法目录。');
  return Object.fromEntries(entries);
}

function SkillImport({ target, close, saved }: { target?: SkillSummary; close: () => void; saved: () => void }) {
  const [files, setFiles] = useState<Record<string, string>>(); const [path, setPath] = useState('SKILL.md');
  const [enabled, setEnabled] = useState(target?.enabled ?? false); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const alive = useRef(true), generation = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; }; }, []);
  async function select(list: FileList | null) {
    if (!list) return; const current = ++generation.current; setError(''); setFiles(undefined);
    try { const next = await readFiles(list); if (alive.current && current === generation.current) { setFiles(next); setPath('SKILL.md'); } }
    catch (err) { if (alive.current && current === generation.current) setError(extensionError(err)); }
  }
  async function submit() {
    if (!files) return; setBusy(true); setError('');
    try { await api('/extensions/skills', { method: 'POST', body: { ...(target ? { id: target.id, expectedVersionId: target.currentVersionId } : {}), files, enabled } }); if (alive.current) saved(); }
    catch (err) { if (alive.current) setError(extensionError(err)); } finally { if (alive.current) setBusy(false); }
  }
  return <Modal variant="wide" locked={busy} title={target ? '导入方法新版' : '导入写作方法'} close={close}><p className="muted">{target ? `更新 ${target.version.name}；已创建任务仍使用原版本。` : '导入后默认禁用。先检查完整说明，再决定是否启用。'}</p><div className="extension-file-controls"><label>单个 SKILL.md<input type="file" aria-label="选择 SKILL.md" accept=".md" disabled={busy} onChange={event => void select(event.target.files)}/></label><label>包含参考资料的目录<input type="file" aria-label="选择方法目录" {...{ webkitdirectory: '', directory: '' }} multiple disabled={busy} onChange={event => void select(event.target.files)}/></label></div>
    {files ? <><label>预览文件<select aria-label="导入预览文件" value={path} onChange={event => setPath(event.target.value)}>{Object.keys(files).map(item => <option key={item}>{item}</option>)}</select></label><pre className="extension-text-preview">{files[path]}</pre><p className="form-hint">共 {Object.keys(files).length} 个文本文件。脚本仅保留文本，不会执行；方法不能授予额外工具权限。</p></> : null}
    <label className="extension-checkbox"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} disabled={busy}/>为新任务启用此方法</label>{error ? <p role="alert" className="error-text">{error}</p> : null}<div className="modal-actions"><button disabled={busy} onClick={close}>取消</button><button className="primary" disabled={busy || !files} onClick={() => void submit()}>{busy ? '正在保存…' : target ? '保存方法新版' : '保存方法包'}</button></div></Modal>;
}

function SkillViewer({ id, close }: { id: string; close: () => void }) {
  const [skill, setSkill] = useState<SkillInstallation>(); const [path, setPath] = useState('SKILL.md'); const [error, setError] = useState('');
  useEffect(() => { const abort = new AbortController(); void api<{ skill: SkillInstallation }>(`/extensions/skills/${encodeURIComponent(id)}`, { signal: abort.signal }).then(result => { if (!abort.signal.aborted) setSkill(result.skill); }).catch(err => { if (!abort.signal.aborted) setError(extensionError(err)); }); return () => abort.abort(); }, [id]);
  return <Modal variant="wide" title="方法内容" close={close}>{skill ? <><h3>{skill.version.name}</h3><p className="muted">版本 {versionLabel(skill.version.hash)} · {skill.enabled ? '已启用' : '已禁用'}</p><label>文件<select aria-label="方法文件" value={path} onChange={event => setPath(event.target.value)}>{Object.keys(skill.version.files).map(item => <option key={item}>{item}</option>)}</select></label><pre className="extension-text-preview">{skill.version.files[path]}</pre><p className="form-hint">脚本不会执行。导出的 ZIP 可解压后作为目录重新导入。</p><button onClick={() => downloadSkill(skill.version.name, skill.version.files)}><Download size={15}/>导出方法包</button></> : <p className="muted">正在读取…</p>}{error ? <p role="alert" className="error-text">{error}</p> : null}</Modal>;
}

function jsonStrings(text: string): Record<string, string> {
  let result: unknown; try { result = JSON.parse(text || '{}'); } catch { throw new Error('凭据需填写 JSON 对象，例如 {"名称":"值"}。'); }
  if (!result || typeof result !== 'object' || Array.isArray(result) || Object.values(result).some(value => typeof value !== 'string')) throw new Error('凭据 JSON 的每个值必须是字符串。');
  return result as Record<string, string>;
}

function McpEditor({ target, close, saved }: { target?: ServerSummary; close: () => void; saved: () => void }) {
  const original = target?.version.transport;
  const [displayName, setName] = useState(target?.version.displayName ?? ''); const [type, setType] = useState<'stdio' | 'http'>(original?.type ?? 'http');
  const [url, setUrl] = useState(original?.type === 'http' ? original.url : ''); const [command, setCommand] = useState(original?.type === 'stdio' ? original.command : '');
  const [args, setArgs] = useState(original?.type === 'stdio' ? JSON.stringify(original.args) : '[]'); const [cwd, setCwd] = useState(original?.type === 'stdio' ? original.cwd ?? '' : '');
  const [credentialMode, setCredentialMode] = useState<'none' | 'keep' | 'replace' | ''>(target ? '' : 'none'); const [secretText, setSecretText] = useState('');
  const [discovery, setDiscovery] = useState<Discovery>(); const [selected, setSelected] = useState<string[]>([]); const [enabled, setEnabled] = useState(target?.enabled ?? false);
  const [busy, setBusy] = useState(false), [saving, setSaving] = useState(false), [error, setError] = useState('');
  const abort = useRef<AbortController | null>(null), generation = useRef(0), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; abort.current?.abort(); }; }, []);
  function invalidate(transport = false) { generation.current++; abort.current?.abort(); setBusy(false); setDiscovery(undefined); setSelected([]); if (transport && credentialMode === 'keep') setCredentialMode(''); }
  function transportValue(): McpTransport {
    if (type === 'http') return { type, url: url.trim() };
    let values: unknown; try { values = JSON.parse(args); } catch { throw new Error('启动参数需填写 JSON 字符串数组，例如 ["server.mjs"]。'); }
    if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) throw new Error('启动参数需填写 JSON 字符串数组。');
    return { type, command: command.trim(), args: values, ...(cwd.trim() ? { cwd: cwd.trim() } : {}) };
  }
  async function discover() {
    setError(''); const current = ++generation.current; const controller = new AbortController(); abort.current?.abort(); abort.current = controller; setBusy(true); setDiscovery(undefined);
    try {
      if (!credentialMode) throw new Error('请选择保留已有凭据、替换凭据，或不使用凭据。');
      const transport = transportValue();
      const unchanged = original?.type === 'http' && transport.type === 'http' ? original.url === transport.url
        : original?.type === 'stdio' && transport.type === 'stdio' ? original.command === transport.command && JSON.stringify(original.args) === JSON.stringify(transport.args) && (original.cwd ?? '') === (transport.cwd ?? '') : false;
      if (credentialMode === 'keep' && !unchanged) throw new Error('连接地址或启动方式已更改，请重新提供凭据或选择不使用凭据。');
      const result = await api<Discovery>('/extensions/mcp/discover', { method: 'POST', signal: controller.signal, body: {
        ...(target ? { id: target.id } : {}), displayName: displayName.trim(), transport,
        ...(credentialMode === 'replace' ? { secrets: type === 'stdio' ? { env: jsonStrings(secretText) } : { headers: jsonStrings(secretText) } } : {}), keepCredential: credentialMode === 'keep',
      } });
      if (alive.current && current === generation.current) { setDiscovery(result); setSelected([]); setSecretText(''); }
    } catch (err) { if (alive.current && current === generation.current && !controller.signal.aborted) setError(extensionError(err)); }
    finally { if (alive.current && current === generation.current) setBusy(false); }
  }
  async function install() {
    if (!discovery) return; setSaving(true); setError('');
    try { await api('/extensions/mcp/install', { method: 'POST', body: { discoveryId: discovery.discoveryId, toolNames: selected, enabled } }); if (alive.current) saved(); }
    catch (err) { if (alive.current) setError(extensionError(err)); } finally { if (alive.current) setSaving(false); }
  }
  return <Modal variant="wide" locked={saving} title={target ? '编辑资料连接' : '添加资料连接'} close={close}><fieldset disabled={saving} className="extension-form"><label>连接名称<input aria-label="资料连接名称" value={displayName} onChange={event => { invalidate(); setName(event.target.value); }}/></label><label>连接方式<select aria-label="资料连接方式" value={type} onChange={event => { invalidate(true); setType(event.target.value as 'stdio' | 'http'); setSecretText(''); }}><option value="http">HTTP 服务</option><option value="stdio">本机程序（stdio）</option></select></label>
    {type === 'http' ? <label>服务地址<input aria-label="资料服务地址" type="url" value={url} placeholder="https://example.com/mcp" onChange={event => { invalidate(true); setUrl(event.target.value); }}/></label> : <><p className="extension-note">发现工具时会启动下方程序。请填写你选择的可执行程序与参数；这里不会自动下载或安装服务器。</p><label>程序绝对路径<input aria-label="资料程序" value={command} placeholder={'C:\\Program Files\\nodejs\\node.exe'} onChange={event => { invalidate(true); setCommand(event.target.value); }}/></label><label>启动参数（JSON 数组）<textarea aria-label="资料启动参数" rows={2} value={args} onChange={event => { invalidate(true); setArgs(event.target.value); }}/></label><p className="form-hint">凭据请放在下方环境变量中，不要填进启动参数。</p><label>工作目录（可选）<input aria-label="资料工作目录" value={cwd} onChange={event => { invalidate(true); setCwd(event.target.value); }}/></label></>}
    <label>凭据处理<select aria-label="资料凭据处理" value={credentialMode} onChange={event => { invalidate(); setCredentialMode(event.target.value as typeof credentialMode); setSecretText(''); }}><option value="" disabled>请选择</option><option value="none">不使用凭据</option>{target ? <option value="keep">保留此连接已有凭据</option> : null}<option value="replace">提供或替换凭据</option></select></label>
    {credentialMode === 'replace' ? <details open><summary>高级凭据设置</summary><p className="form-hint">{type === 'stdio' ? '仅传给本机程序的环境变量' : '仅传给此 HTTP 服务的请求头'}，保存在本机加密存储中，已有值不会回显。</p><textarea aria-label="资料凭据 JSON" autoComplete="off" spellCheck={false} rows={3} value={secretText} onChange={event => { invalidate(); setSecretText(event.target.value); }}/></details> : null}
    <div className="extension-actions"><button disabled={busy || !displayName.trim()} onClick={() => void discover()}>{busy ? '正在发现工具…' : '连接并发现工具'}</button>{busy ? <button onClick={() => { invalidate(); setError('已取消发现。'); }}>取消发现</button> : null}</div>
    {discovery ? <section className="discovered-tools" aria-label="发现的工具"><h3>选择允许使用的工具</h3><p className="muted">发现 {discovery.tools.length} 个工具，已选 {selected.length} 个。只读等说明由服务器提供，不是权限保证。</p>{discovery.tools.length ? discovery.tools.map(tool => <div className="discovered-tool" key={tool.name}><label className="extension-checkbox"><input type="checkbox" checked={selected.includes(tool.name)} onChange={event => setSelected(current => event.target.checked ? [...current, tool.name] : current.filter(name => name !== tool.name))}/><strong>{tool.name}</strong></label><p>{tool.description || '服务器没有提供说明'}</p><details><summary>查看输入与输出要求</summary><pre className="extension-schema">{JSON.stringify({ input: tool.inputSchema, ...(tool.outputSchema !== undefined ? { output: tool.outputSchema } : {}), ...(tool.annotations ? { hints: tool.annotations } : {}) }, null, 2)}</pre></details></div>) : <p>服务器未提供工具，请检查配置。</p>}<label className="extension-checkbox"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)}/>为新任务启用此连接</label></section> : null}
    </fieldset>{error ? <p className="error-text" role="alert">{error}</p> : null}<div className="modal-actions"><button disabled={saving} onClick={close}>取消</button><button className="primary" disabled={!discovery || !selected.length || saving} onClick={() => void install()}>{saving ? '正在保存…' : '保存资料连接'}</button></div></Modal>;
}
