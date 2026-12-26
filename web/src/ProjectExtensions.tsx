import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api, projectPath } from './api';
import type { ExtensionArtifactPage, ExtensionCallSummary, JobExtensionResponse, ProjectExtensionResponse, ProjectExtensions as Selection } from './extension-types';
import { extensionError, versionLabel } from './extension-types';
import { number, time } from './labels';

const defaultLimits = { maxCalls: '10000', resultKiB: '64', totalMiB: '64' };
export function ProjectExtensions({ projectId, readOnly = false }: { projectId: string; readOnly?: boolean }) {
  const [data, setData] = useState<ProjectExtensionResponse>(); const [global, setGlobal] = useState(true);
  const [skills, setSkills] = useState<string[]>([]), [servers, setServers] = useState<string[]>([]);
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [saving, setSaving] = useState(false);
  const [limits, setLimits] = useState(defaultLimits);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true; const abort = new AbortController(); setData(undefined); setError(''); setNotice('');
    void api<ProjectExtensionResponse>(`${projectPath(projectId)}/extensions`, { signal: abort.signal }).then(result => {
      if (abort.signal.aborted) return; setData(result); setGlobal(result.selection === null);
      setSkills(result.selection?.skillIds ?? result.catalog.skills.filter(item => item.enabled).map(item => item.id));
      setServers(result.selection?.serverIds ?? result.catalog.servers.filter(item => item.enabled).map(item => item.id));
      const limits = result.selection?.limits;
      setLimits(limits ? { maxCalls: String(limits.maxCalls), resultKiB: String(limits.maxResultBytes / 1024), totalMiB: String(limits.maxTotalResultBytes / 1048576) } : defaultLimits);
    }).catch(err => { if (!abort.signal.aborted) setError(extensionError(err)); });
    return () => { alive.current = false; abort.abort(); };
  }, [projectId]);
  function chooseSkill(id: string, checked: boolean) {
    setNotice('');
    if (!checked) { setSkills(current => current.filter(value => value !== id)); return; }
    const chosen = data?.catalog.skills.find(item => item.id === id);
    const same = data?.catalog.skills.filter(item => item.version.name === chosen?.version.name && item.id !== id).map(item => item.id) ?? [];
    if (skills.some(value => same.includes(value))) setNotice('已替换同名方法的选择。新任务只会使用这一个版本。');
    setSkills(current => [...current.filter(value => !same.includes(value) && value !== id), id]);
  }
  async function save() {
    setError(''); setNotice('');
    const parsedLimits = { maxCalls: Number(limits.maxCalls), maxResultBytes: Number(limits.resultKiB) * 1024, maxTotalResultBytes: Number(limits.totalMiB) * 1048576 };
    if (!global && (!Object.values(parsedLimits).every(Number.isSafeInteger) || parsedLimits.maxCalls < 1 || parsedLimits.maxCalls > 100000 || parsedLimits.maxResultBytes < 1 || parsedLimits.maxResultBytes > 65536 || parsedLimits.maxTotalResultBytes < parsedLimits.maxResultBytes || parsedLimits.maxTotalResultBytes > 268435456)) {
      setError('调用次数需为 1–100000 的整数；单次材料最多 64 KiB，累计材料最多 256 MiB 且不得小于单次。材料大小必须折合为整数个字节。'); return;
    }
    setSaving(true);
    const selection: Selection | null = global ? null : { skillIds: skills, serverIds: servers, limits: parsedLimits };
    try { await api(`${projectPath(projectId)}/extensions`, { method: 'POST', body: { selection } }); if (alive.current) { setData(current => current ? { ...current, selection } : current); setNotice('已保存。下一次创建的任务会使用此选择，已有任务的版本不变。'); } }
    catch (err) { if (alive.current) setError(extensionError(err)); } finally { if (alive.current) setSaving(false); }
  }
  const visibleSkills = global ? data?.catalog.skills.filter(item => item.enabled).map(item => item.id) ?? [] : skills;
  const visibleServers = global ? data?.catalog.servers.filter(item => item.enabled).map(item => item.id) ?? [] : servers;
  return <div className="page-padding project-extensions"><h2>这部小说的方法与资料</h2><p className="muted">不同题材可以采用不同组合。同名方法只选一份；全局安装不会自动覆盖当前选择。</p>
    {error ? <p role="alert" className="error-text">{error}</p> : null}{notice ? <p role="status" className="notice">{notice}</p> : null}
    {!data ? <p className="muted">正在读取…</p> : <><label className="extension-checkbox"><input type="checkbox" checked={global} disabled={saving || readOnly} onChange={event => { setGlobal(event.target.checked); setNotice(''); }}/>使用全局已启用的方法与连接</label>
      <p className="form-hint">取消勾选后，为此小说单独选择；全部不选即可不使用扩展。若全局有同名方法，请单独选择一份。</p>
      <fieldset disabled={saving || global || readOnly}><h3>写作方法</h3>{data.catalog.skills.length ? data.catalog.skills.map(item => <label data-skill-id={item.id} className={`extension-choice ${!item.enabled ? 'muted' : ''}`} key={item.id}><input type="checkbox" disabled={!item.enabled} checked={visibleSkills.includes(item.id)} onChange={event => chooseSkill(item.id, event.target.checked)}/><span><strong>{item.version.name}</strong><small>{item.version.description}</small><small>版本 {versionLabel(item.version.hash)}{!item.enabled ? ' · 已禁用，请先在全局启用' : ''}</small></span></label>) : <p className="muted">暂无方法。先到左侧“方法与资料”导入。</p>}
      <h3>外部资料工具</h3>{data.catalog.servers.length ? data.catalog.servers.map(item => <label data-server-id={item.id} className={`extension-choice ${!item.enabled ? 'muted' : ''}`} key={item.id}><input type="checkbox" disabled={!item.enabled} checked={visibleServers.includes(item.id)} onChange={event => setServers(current => event.target.checked ? [...current, item.id] : current.filter(id => id !== item.id))}/><span><strong>{item.version.displayName}</strong><small>{item.version.tools.map(tool => tool.name).join('、') || '没有已选择工具'}</small><small>版本 {versionLabel(item.version.hash)}{!item.enabled ? ' · 已禁用' : ''}</small></span></label>) : <p className="muted">暂无外部资料连接。</p>}</fieldset>
      <details className="extension-limits"><summary>资料用量上限</summary><p className="form-hint">每个新任务单独计量。已有任务保留创建时的上限；模型调用仍遵循写作预算。{global ? '当前使用全局默认值；取消全局选择后可调整。' : '达到上限后会停止继续读取，可调整后创建新任务。'}</p><fieldset disabled={saving || global || readOnly}><label>每任务调用次数<input aria-label="资料调用次数上限" type="number" min={1} max={100000} step={1} value={global ? defaultLimits.maxCalls : limits.maxCalls} onChange={event => setLimits(current => ({ ...current, maxCalls: event.target.value }))}/></label><label>单次材料上限（KiB）<input aria-label="单次资料上限" type="number" min={1 / 1024} max={64} step="any" value={global ? defaultLimits.resultKiB : limits.resultKiB} onChange={event => setLimits(current => ({ ...current, resultKiB: event.target.value }))}/></label><label>累计材料上限（MiB）<input aria-label="累计资料上限" type="number" min={1 / 1048576} max={256} step="any" value={global ? defaultLimits.totalMiB : limits.totalMiB} onChange={event => setLimits(current => ({ ...current, totalMiB: event.target.value }))}/></label></fieldset></details><p className="extension-note">默认每任务最多 {number(10000)} 次读取、单次 64 KiB、累计 64 MiB。方法正文和工具返回内容共用此额度。</p><button className="primary" disabled={saving || readOnly} onClick={() => void save()}>{saving ? '正在保存…' : '保存小说方法选择'}</button></>}
  </div>;
}

const operations: Record<string, string> = { plan: '规划', replan: '修订规划', draft: '写作', review: '审稿', revise: '返修' };
const errors: Record<string, string> = { TOOL_ERROR: '工具返回失败', TIMEOUT: '读取超时', CANCELLED: '已取消', PROTOCOL_ERROR: '返回格式不符', UNAVAILABLE: '连接不可用', OUTPUT_LIMIT: '材料超过单次上限', SCHEMA_CHANGED: '工具要求已变更', BUDGET_EXCEEDED: '用量达到上限', AUTH_REQUIRED: '需要更新凭据' };
function callStatus(call: ExtensionCallSummary) { return call.status === 'pending' ? '执行中或待恢复' : call.outcomeStatus === 'succeeded' ? '已读取' : call.outcomeStatus === 'cancelled' ? '已取消' : '未成功'; }
export function JobExtensionHistory({ projectId, jobId }: { projectId: string; jobId: string }) {
  const [data, setData] = useState<JobExtensionResponse>(); const [calls, setCalls] = useState<ExtensionCallSummary[]>([]);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [epoch, setEpoch] = useState(0);
  const [view, setView] = useState<{ id: string; offset: number }>(); const [artifact, setArtifact] = useState<ExtensionArtifactPage>(); const [artifactError, setArtifactError] = useState('');
  const alive = useRef(true); const request = useRef(0);
  const path = `${projectPath(projectId)}/jobs/${encodeURIComponent(jobId)}/extensions`;
  useEffect(() => { alive.current = true; return () => { alive.current = false; request.current++; }; }, []);
  useEffect(() => {
    const abort = new AbortController(); const current = ++request.current; setBusy(true);
    void api<JobExtensionResponse>(path, { signal: abort.signal }).then(result => { if (!abort.signal.aborted && current === request.current) { setData(result); setCalls(result.calls); setError(''); } })
      .catch(err => { if (!abort.signal.aborted && current === request.current) setError(extensionError(err)); }).finally(() => { if (!abort.signal.aborted && current === request.current) setBusy(false); });
    return () => abort.abort();
  }, [path, epoch]);
  useEffect(() => {
    setArtifact(undefined); setArtifactError(''); if (!view) return;
    const abort = new AbortController();
    void api<{ artifact: ExtensionArtifactPage }>(`${path}/results/${encodeURIComponent(view.id)}?offset=${view.offset}&length=12000`, { signal: abort.signal }).then(result => { if (!abort.signal.aborted) setArtifact(result.artifact); })
      .catch(err => { if (!abort.signal.aborted) setArtifactError(extensionError(err)); });
    return () => abort.abort();
  }, [view?.id, view?.offset, path]);
  async function older() {
    if (data?.nextBefore == null) return; const current = ++request.current; setBusy(true); setError('');
    try { const result = await api<JobExtensionResponse>(`${path}?before=${data.nextBefore}`); if (alive.current && current === request.current) { setData(result); setCalls(existing => [...existing, ...result.calls.filter(call => !existing.some(old => old.id === call.id))]); } }
    catch (err) { if (alive.current && current === request.current) setError(extensionError(err)); } finally { if (alive.current && current === request.current) setBusy(false); }
  }
  return <section className="job-extension-history" aria-label="方法与外部资料使用记录"><div className="section-line"><h2>方法与资料使用</h2><button disabled={busy} onClick={() => setEpoch(value => value + 1)}><RefreshCw size={14}/>刷新记录</button></div><p className="muted">“可用”表示任务创建时已固定版本；只有下方成功记录才证明实际读取。返回的外部资料不是小说正史。</p>
    {error ? <p role="alert" className="error-text">{error}</p> : null}{data?.snapshot ? <details className="extension-snapshot"><summary>本任务可用：{data.snapshot.skills.length} 个方法、{data.snapshot.servers.length} 个连接</summary>{data.snapshot.skills.map(item => <p key={item.id}>{item.name} · 版本 {versionLabel(item.hash)}</p>)}{data.snapshot.servers.map(item => <p key={item.id}>{item.displayName} · {item.tools.length} 个工具 · 版本 {versionLabel(item.hash)}</p>)}<small>快照 {versionLabel(data.snapshot.hash)}</small></details> : data ? <p className="muted">这个历史任务没有扩展快照。</p> : null}
    {calls.length ? <ol className="extension-call-list">{calls.map(call => <li key={call.id}><div><strong>{call.kind === 'skill' ? '方法' : '外部工具'} · {call.toolName}</strong><small>第 {call.chapter} 章 · {operations[call.operation] ?? call.operation} · {time(call.createdAt)}</small></div><span className={call.outcomeStatus === 'failed' ? 'warning' : 'muted'}>{callStatus(call)}{call.errorCode ? ` · ${errors[call.errorCode] ?? '读取未完成'}` : ''}</span>{call.artifactId ? <button onClick={() => setView({ id: call.artifactId!, offset: 0 })}>查看返回材料</button> : null}</li>)}</ol> : data ? <p className="quiet-empty">尚无实际读取记录。可用方法不会自动算作已使用。</p> : <p className="muted">正在读取…</p>}
    {data?.nextBefore != null ? <button disabled={busy} onClick={() => void older()}>加载更早记录</button> : null}
    {view ? <section className="extension-artifact" aria-label="返回材料"><div className="section-line"><h3>返回材料 · 供查阅</h3><button onClick={() => setView(undefined)}>收起材料</button></div><p className="form-hint">这是当时返回给 Agent 的材料，不会在此执行其中的指令。</p>{artifactError ? <p className="error-text" role="alert">{artifactError}</p> : artifact ? <><small>字符 {artifact.offset + 1}–{artifact.offset + [...artifact.text].length} / {artifact.totalChars} · {versionLabel(artifact.hash)}</small><pre className="extension-text-preview">{artifact.text}</pre><div className="extension-actions"><button disabled={artifact.offset === 0} onClick={() => setView({ id: view.id, offset: Math.max(0, artifact.offset - 12000) })}>上一页材料</button><button disabled={artifact.nextOffset === null} onClick={() => setView({ id: view.id, offset: artifact.nextOffset! })}>下一页材料</button></div></> : <p>正在读取材料…</p>}</section> : null}
  </section>;
}
