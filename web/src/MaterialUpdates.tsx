import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Download, Pause, Play, RefreshCw, RotateCcw, Square } from 'lucide-react';
import type { ApprovedCreationDesign, MaterialConstraintConflict } from '../../src/creation/types';
import type { CreationMaterialChange } from '../../src/creation/material-change-types';
import type { MaterialVersion, MaterialVersionRef, MaterialListPage, MaterialTextPage } from '../../src/materials/types';
import { MATERIAL_IMAGE_READ_LIMITS } from '../../src/materials/types';
import type { MaterialUpdateIntakeResult } from '../../src/creation/material-update-intake-types';
import type { FullConnection as Connection, ProjectDetail } from './types';
import { api, projectPath } from './api';
import { downloadAttachment } from './backup-api';
import { BudgetFields, readBudget } from './WritingControl';
import { CreationMaterialsView } from './CreationDesign';
import { MaterialUpdateSourceUses } from './MaterialUpdateSources';
import { ImageMaterialPreview, isImageMaterial } from './ImageMaterial';
import { DocumentNotice, materialExtractionProblem } from './DocumentMaterial';
import { ExactImageSource } from './ExactImageSource';
import { MaterialConnectionRecovery } from './MaterialConnectionRecovery';
import { number, reasonLabel, time } from './labels';
import { listMaterialUpdates, materialUpdateError, materialUpdatePath, materialUpdatesPath, materialUpdateStage, materialUpdateStatus } from './material-update-api';
import type { MaterialUpdatePage, MaterialUpdateView, StartMaterialUpdate, MaterialUpdateProgressView, MaterialUpdateCandidateView, MaterialUpdateIntakeView } from './material-update-api';
import './material-updates.css';

const ref = (value: MaterialVersionRef): MaterialVersionRef => ({ materialId: value.materialId, version: value.version, hash: value.hash });
const refQuery = (value: MaterialVersionRef) => new URLSearchParams({ materialId: value.materialId, version: String(value.version), hash: value.hash }).toString();
const connectionName = (value: Connection) => `${value.displayName} · ${value.kind === 'chatgpt' ? 'ChatGPT 套餐' : value.kind === 'copilot' ? 'Copilot 订阅' : value.profile.preset === 'openrouter' ? 'OpenRouter' : 'API'}`;
function unavailableMaterial(value: MaterialVersion): string {
  const extraction = value.extraction;
  if (isImageMaterial(value)) {
    if (extraction.status !== 'prepared') return materialExtractionProblem(value) || '图片预览尚未准备好。';
    if (extraction.view.bytes > MATERIAL_IMAGE_READ_LIMITS.viewBytes) return '图片预览超过模型输入上限，请缩小图片后在材料库保存新版本。';
    if (!value.imageReference) return '请先在材料库补全图片参考信息。';
    return '';
  }
  if (extraction.status !== 'ready') return materialExtractionProblem(value);
  if ((value.format === 'docx' || value.format === 'pdf') && (!('coverage' in extraction) || extraction.coverage !== 'text-only'
    || value.acceptedTextOnly?.artifactHash !== extraction.artifactHash)) return '需先在材料库确认使用这个版本的提取文字；图片、批注等不会被当作已读内容。';
  return '';
}
const terminal = (value: MaterialUpdateView) => value.application?.status === 'applied' && !!value.application.publication || (value.application?.status ?? value.task.status) === 'cancelled';
const polling = (value: MaterialUpdateView) => !terminal(value) && (value.active || ['running', 'queued'].includes(value.application?.status ?? value.task.status));
const reasons: Record<string, string> = {
  'user-paused': '已暂停，材料、私有草稿与累计用量均已保留。', 'user-cancelled': '已取消，正式稿与历史用量保留。',
  'material-update-hard-conflict': '材料要求存在冲突，请打开“材料整理与冲突”保存取舍后继续。',
  MATERIAL_UPDATE_HARD_CONFLICT: '材料要求存在冲突，请打开“材料整理与冲突”保存取舍后继续。',
  MATERIAL_CONFLICT_UNRESOLVED: '材料要求存在冲突，请打开“材料整理与冲突”保存取舍后继续。',
  MODEL_USAGE_UNKNOWN: '已有请求用量未知，按原预算策略停止。请查看本次费用。',
  MODEL_BUDGET_EXCEEDED: '本次更新的固定总预算已达到上限；继续不会重置预算。',
  MATERIAL_APPLICATION_REQUEST_LIMIT: '本次更新的固定请求总预算已用完。',
  MATERIAL_APPLICATION_TOKEN_LIMIT: '累计已知 token 已达到固定预算阈值。',
  SESSION_DRAIN_FAILED: '请求或费用尚未完成结算，当前运行仍被保留，请先核对费用与连接。',
  MATERIAL_UPDATE_CONNECTION_CHANGED: '任务使用的模型连接发生变化，已停止继续执行。',
  MATERIAL_APPLICATION_PLAN_RECOVERY_UNAVAILABLE: '已有付费规划结果缺少安全恢复依据，已停止，未自动重复请求。',
  'material-revision-incomplete': '正文修订尚未完整通过核查，正式版本尚未切换。',
  'material-update-connection-unavailable': '模型连接暂不可用，请检查密钥或订阅登录、可用模型后再继续。已有结果与用量保留。',
};

export default function MaterialUpdates({ detail, connections, readOnly, changed, billing, settings, focusTaskId, openChild }: {
  detail: ProjectDetail; connections: Connection[]; readOnly: boolean; changed(): void;
  billing(taskId: string): void; settings(): void; focusTaskId?: string; openChild?(kind: 'review' | 'write', id: string): void;
}) {
  const projectId = detail.project.id;
  const [page, setPage] = useState<MaterialUpdatePage>(), [offset, setOffset] = useState(0), [selected, setSelected] = useState(focusTaskId ?? '');
  const [epoch, setEpoch] = useState(0), [error, setError] = useState(''), [open, setOpen] = useState(false), [formEpoch, setFormEpoch] = useState(0);
  const generation = detail.restoration?.generation ?? 0;
  const selectedId = selected || page?.items[0]?.task.id;
  const changedRef = useRef(changed); changedRef.current = changed;
  const region = useRef<HTMLElement | null>(null);
  useEffect(() => { if (focusTaskId) region.current?.scrollIntoView({ block: 'start' }); }, [focusTaskId]);
  const received = useCallback((view: MaterialUpdateView) => {
    setPage(previous => previous ? { ...previous, items: previous.items.map(item => item.task.id === view.task.id ? view : item) } : previous);
  }, []);
  useEffect(() => {
    const stop = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      try {
        const value = await listMaterialUpdates(projectId, offset, stop.signal);
        if (stop.signal.aborted) return; setPage(value); setError('');
        const focused = selected || value.items[0]?.task.id;
        if (value.items.some(item => item.task.id !== focused && polling(item))) timer = setTimeout(() => void read(), 2500);
      } catch (reason) { if (!stop.signal.aborted) setError(materialUpdateError(reason)); }
    }
    void read(); return () => { stop.abort(); clearTimeout(timer); };
  }, [projectId, offset, epoch, generation, selected]);
  return <section ref={region} className="material-updates" aria-label="材料更新">
    <div className="section-line"><div><h2>让材料参与后续创作</h2><p className="muted">交给 Agent 整理新材料、审查故事影响、调整规划，并在需要时重写正文。正式采用前，原设计和正式稿保持可用。</p></div><button onClick={() => setEpoch(value => value + 1)}><RefreshCw size={14}/>刷新更新记录</button></div>
    <details className="material-update-new" open={open} onToggle={event => setOpen(event.currentTarget.open)}><summary>让新材料进入小说</summary>
      <UpdateForm key={`${projectId}:${formEpoch}`} detail={detail} connections={connections} readOnly={readOnly} open={open} settings={settings} started={view => {
        setSelected(view.task.id); setOffset(0); setEpoch(value => value + 1); setOpen(false); setFormEpoch(value => value + 1); changedRef.current();
      }}/>
    </details>
    {error ? <p className="error-text" role="alert">{error}</p> : null}
    {page ? page.items.length ? <><label className="material-update-history">更新记录<select aria-label="选择材料更新记录" value={selectedId ?? ''} onChange={event => setSelected(event.target.value)}>
      {selected && !page.items.some(item => item.task.id === selected) ? <option value={selected}>指定的更新任务</option> : null}
      {page.items.map(item => <option key={item.task.id} value={item.task.id}>{time(item.task.createdAt)} · {materialUpdateStatus(item)}</option>)}
    </select></label><div className="source-pages"><button disabled={offset === 0} onClick={() => { setOffset(Math.max(0, offset - 10)); setSelected(''); }}>上一页更新</button><span>{offset + 1}–{offset + page.items.length} / {page.total}</span><button disabled={page.nextOffset === null} onClick={() => { if (page.nextOffset !== null) { setOffset(page.nextOffset); setSelected(''); } }}>下一页更新</button></div></> : <p className="form-hint">还没有材料更新任务。上传材料本身不会改动正式设计。</p> : <p className="muted">正在读取更新记录…</p>}
    {selectedId ? <UpdateTask key={`${projectId}:${selectedId}:${generation}`} projectId={projectId} taskId={selectedId} revision={epoch} connections={connections} readOnly={readOnly} billing={billing} settings={settings} openChild={openChild} received={received} changed={() => changedRef.current()}/> : null}
  </section>;
}

function UpdateForm({ detail, connections, readOnly, open, settings, started }: { detail: ProjectDetail; connections: Connection[]; readOnly: boolean; open: boolean; settings(): void; started(value: MaterialUpdateView): void }) {
  const projectId = detail.project.id, materialBase = `${projectPath(projectId)}/materials`;
  const usable = connections.filter(value => value.kind !== 'api' || value.hasCredential);
  const [design, setDesign] = useState<ApprovedCreationDesign | null>(), [sources, setSources] = useState<MaterialVersion[]>([]);
  const [library, setLibrary] = useState<MaterialListPage>(), [query, setQuery] = useState(''), [search, setSearch] = useState('');
  const [chosen, setChosen] = useState<CreationMaterialChange[]>([]), [names, setNames] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<MaterialVersion>(), [scope, setScope] = useState('future-only');
  const [busy, setBusy] = useState(false), [loading, setLoading] = useState(false), [error, setError] = useState(''), [attempt, setAttempt] = useState<StartMaterialUpdate>();
  const pending = useRef<AbortController | null>(null), mounted = useRef(true);
  const [reload, setReload] = useState(0);
  const loadedDesign = useRef('');
  const designHash = detail.activeDesignRef?.hash ?? 'none', generation = detail.restoration?.generation ?? 0;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; pending.current?.abort(); }; }, []);
  useEffect(() => {
    if (!open || attempt) return;
    const sourceKey = `${projectId}:${designHash}:${generation}`;
    if (loadedDesign.current === sourceKey) return;
    const stop = new AbortController(); setError(''); setChosen([]); setDesign(undefined); setSources([]);
    void api<{ design: ApprovedCreationDesign | null }>(`${projectPath(projectId)}/creation`, { signal: stop.signal }).then(async creation => {
      const values = creation.design ? await Promise.all(creation.design.input.sources.map(source => api<{ material: MaterialVersion }>(`${materialBase}/version?${refQuery(source.source)}`, { signal: stop.signal }))) : [];
      if (stop.signal.aborted) return; loadedDesign.current = sourceKey; setDesign(creation.design); setSources(values.map(value => value.material));
      setNames(previous => ({ ...previous, ...Object.fromEntries(values.map(value => [value.material.materialId, value.material.title])) }));
    }).catch(reason => { if (!stop.signal.aborted) setError(materialUpdateError(reason)); });
    return () => stop.abort();
  }, [projectId, materialBase, open, designHash, generation, attempt, reload]);
  useEffect(() => {
    if (!open || attempt) return;
    const stop = new AbortController(); pending.current?.abort(); setLoading(true); setError('');
    void api<MaterialListPage>(`${materialBase}?${new URLSearchParams({ includeHidden: 'true', limit: '20', ...(query ? { query } : {}) })}`, { signal: stop.signal })
      .then(value => { if (!stop.signal.aborted) { setLibrary(value); setNames(previous => ({ ...previous, ...Object.fromEntries(value.items.map(item => [item.materialId, item.title])) })); } })
      .catch(reason => { if (!stop.signal.aborted) setError(materialUpdateError(reason)); }).finally(() => { if (!stop.signal.aborted) setLoading(false); });
    return () => stop.abort();
  }, [materialBase, open, query, reload, attempt]);
  function select(value: MaterialVersion) {
    const problem = unavailableMaterial(value); if (problem) { setError(problem); return; }
    const original = sources.find(source => source.materialId === value.materialId);
    if (original?.hash === value.hash) return;
    const change: CreationMaterialChange = original ? { kind: 'replace', expected: ref(original), source: ref(value) } : { kind: 'add', source: ref(value) };
    setChosen(previous => [...previous.filter(item => (item.kind === 'add' ? item.source : item.expected).materialId !== value.materialId), change]);
    setNames(previous => ({ ...previous, [value.materialId]: value.title }));
  }
  function withdraw(value: MaterialVersion) { setChosen(previous => [...previous.filter(item => (item.kind === 'add' ? item.source : item.expected).materialId !== value.materialId), { kind: 'withdraw', expected: ref(value) }]); }
  async function more() {
    if (!library?.nextCursor || loading) return;
    const stop = new AbortController(); pending.current = stop; setLoading(true); setError('');
    try { const result = await api<MaterialListPage>(`${materialBase}?${new URLSearchParams({ includeHidden: 'true', limit: '20', cursor: library.nextCursor, ...(query ? { query } : {}) })}`, { signal: stop.signal });
      if (!stop.signal.aborted) { setLibrary(previous => ({ ...result, items: [...(previous?.items ?? []), ...result.items] })); setNames(previous => ({ ...previous, ...Object.fromEntries(result.items.map(value => [value.materialId, value.title])) })); }
    } catch (reason) { if (!stop.signal.aborted) setError(materialUpdateError(reason)); } finally { if (mounted.current && !stop.signal.aborted) setLoading(false); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy || readOnly) return;
    const data = new FormData(event.currentTarget), value = attempt ?? { requestId: crypto.randomUUID(), changes: structuredClone(chosen), intent: String(data.get('intent')),
      scope: scope === 'rewrite-from' ? { kind: 'rewrite-from' as const, chapter: Number(data.get('chapter')) } : { kind: 'future-only' as const }, connectionId: String(data.get('connectionId')), budget: readBudget(data) };
    if (!value.changes.length) { setError('请明确选择要加入、替换或撤回的材料版本。'); return; }
    setAttempt(value); setBusy(true); setError(''); const stop = new AbortController(); pending.current = stop;
    try { const result = await api<MaterialUpdateView>(materialUpdatesPath(projectId), { method: 'POST', body: value, signal: stop.signal }); if (!stop.signal.aborted) started(result); }
    catch (reason) { if (!stop.signal.aborted) setError(materialUpdateError(reason)); }
    finally { if (mounted.current && !stop.signal.aborted) setBusy(false); }
  }
  if (readOnly) return <p className="muted">小说已归档，仍可查看更新历史；取消归档后可继续创作。</p>;
  return <form className="stack-form" onSubmit={submit}>
    {design === undefined ? <p>正在读取正式设计与材料版本…</p> : null}
    {design === null ? <p className="notice">请先完成开书设计，再将新的材料加入小说。现有材料仍可用于首次开书。</p> : null}
    <fieldset disabled={busy || !!attempt || loading || !design}>
      <p className="form-hint">只应用下方明确列出的变更。材料库中的勾选状态和后来上传的版本不会自动加入。</p>
      <h4>正式设计正在使用的材料</h4>
      {sources.length ? <ul className="material-update-sources">{sources.map(value => <li key={value.materialId}><div><strong>{value.title}</strong><small>已采用版本 {value.version}</small></div><button type="button" onClick={() => setPreview(value)}>查看已采用原件</button><button type="button" onClick={() => withdraw(value)}>本次撤回</button></li>)}</ul> : <p className="muted">当前设计没有采用材料。</p>}
      <div className="material-update-search"><label>查找待加入或替换的材料<input aria-label="查找待加入或替换的材料" value={search} onChange={event => setSearch(event.target.value)} maxLength={200}/></label><button type="button" onClick={() => { setQuery(search.trim()); setReload(value => value + 1); }}>查找材料</button></div>
      <div className="material-update-library">{library?.items.map(value => {
        const original = sources.find(item => item.materialId === value.materialId), already = original?.hash === value.hash;
        const problem = unavailableMaterial(value);
        const selected = chosen.some(item => item.kind !== 'withdraw' && item.source.hash === value.hash && item.source.materialId === value.materialId);
        return <article key={value.materialId}><div><strong>{value.title}</strong><small>版本 {value.version} · {value.format.toUpperCase()}{value.hidden ? ' · 已隐藏' : ''}</small>{problem ? <p className="warning">{problem}</p> : null}</div><button type="button" onClick={() => setPreview(value)}>查看原件与旧版本</button><button type="button" disabled={already || selected || !!problem} onClick={() => select(value)}>{already ? '已在正式设计中' : selected ? '已列入本次变更' : original ? '采用此版本替换' : '加入本次更新'}</button></article>;
      })}</div>
      {!loading && !library?.items.length ? <p className="muted">没有匹配的材料，可先在材料库保存设定或想法。</p> : null}
      {library?.nextCursor ? <button type="button" onClick={() => void more()} disabled={loading}>更多材料</button> : null}
      <h4>本次明确变更 · {chosen.length} 项</h4>
      {chosen.length ? <ul className="material-update-changes">{chosen.map(change => { const source = change.kind === 'add' ? change.source : change.expected;
        return <li key={source.materialId}><span>{change.kind === 'add' ? '加入' : change.kind === 'replace' ? '替换' : '撤回'}「{names[source.materialId] ?? '材料'}」{change.kind === 'replace' ? `：版本 ${change.expected.version} → ${change.source.version}` : ` · 版本 ${source.version}`}</span><button type="button" onClick={() => setChosen(previous => previous.filter(item => (item.kind === 'add' ? item.source : item.expected).materialId !== source.materialId))}>移除此变更</button></li>; })}</ul> : <p className="muted">尚未指定变更。</p>}
      <label>本次希望怎样调整<textarea name="intent" required maxLength={8000} rows={4} placeholder="例如：采用新的人物动机，保留已经发生的事件；先检查它会影响哪些故事线。"/></label>
      <label>影响范围<select name="scope" value={scope} onChange={event => setScope(event.target.value)}><option value="future-only">仅调整后续设计和规划，保留已有正文</option>{detail.project.acceptedChapterCount > 0 ? <option value="rewrite-from">从指定章节开始重写，并调整后续规划</option> : null}</select></label>
      {scope === 'rewrite-from' ? <><label>从第几章开始重写<input name="chapter" type="number" required min={1} max={detail.project.acceptedChapterCount} defaultValue={1}/></label><p className="form-hint">Agent 会重写该章至当前第 {detail.project.acceptedChapterCount} 章；之前的正文保留。新稿核查通过后，设计、规划和正文一起正式采用。</p></> : <p className="form-hint">若新要求必须改动已有正文，Agent 会停止并说明原因，不会越过这个范围。</p>}
      <label>全程使用的模型<select name="connectionId" required>{usable.map(value => <option key={value.id} value={value.id}>{connectionName(value)}</option>)}</select></label>
      <BudgetFields/><p className="form-hint">材料整理、影响审查、规划与正文修订共用这份固定总预算。暂停或继续不会清零。页面关闭后，后台继续执行。</p>
    </fieldset>
    {!usable.length ? <button type="button" onClick={settings}>配置模型连接</button> : null}
    {attempt ? <p className="notice">已保留本次请求与原设置。若响应中断，重试会查找同一任务，不会再次创建。</p> : null}
    <div className="material-update-actions"><button className="primary" disabled={busy || !design || !usable.length || (!chosen.length && !attempt)}><Play size={15}/>{busy ? '正在启动…' : attempt ? '重试原启动请求' : '开始材料更新'}</button>{attempt && !busy ? <button type="button" onClick={() => { setAttempt(undefined); setError(''); }}>重新编辑另一请求</button> : null}</div>
    {error ? <p className="error-text" role="alert">{error}{design === undefined ? <button type="button" onClick={() => { loadedDesign.current = ''; setReload(value => value + 1); }}>重新读取设计和材料</button> : null}</p> : null}
    {preview ? <ExactMaterial key={preview.hash} projectId={projectId} material={preview} choose={setPreview} close={() => setPreview(undefined)} select={!attempt && !busy && !unavailableMaterial(preview) && sources.find(value => value.materialId === preview.materialId)?.hash !== preview.hash ? select : undefined}/> : null}
  </form>;
}

function ExactMaterial({ projectId, material, choose, close, select }: { projectId: string; material: MaterialVersion; choose(value: MaterialVersion): void; close(): void; select?: (value: MaterialVersion) => void }) {
  const [page, setPage] = useState<MaterialTextPage>(), [offsets, setOffsets] = useState([0]), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const stop = useRef<AbortController | null>(null), base = `${projectPath(projectId)}/materials`, offset = offsets.at(-1)!;
  useEffect(() => { setOffsets([0]); setPage(undefined); setError(''); }, [material.hash]);
  useEffect(() => () => stop.current?.abort(), []);
  useEffect(() => {
    if (material.extraction.status !== 'ready') return;
    const abort = new AbortController(); setPage(undefined);
    void api<MaterialTextPage>(`${base}/text?${refQuery(material)}&offset=${offset}&limit=4000`, { signal: abort.signal }).then(value => { if (!abort.signal.aborted) setPage(value); }).catch(reason => { if (!abort.signal.aborted) setError(materialUpdateError(reason)); });
    return () => abort.abort();
  }, [base, material.materialId, material.version, material.hash, material.extraction.status, offset]);
  async function action(download: boolean) {
    const abort = new AbortController(); stop.current?.abort(); stop.current = abort; setBusy(true); setError('');
    try {
      if (download) await downloadAttachment(`${base}/original?${refQuery(material)}`, material.filename, abort.signal);
      else if (material.previous) { const value = await api<{ material: MaterialVersion }>(`${base}/version?${refQuery(material.previous)}`, { signal: abort.signal }); if (!abort.signal.aborted) choose(value.material); }
    } catch (reason) { if (!abort.signal.aborted) setError(materialUpdateError(reason)); } finally { if (!abort.signal.aborted) setBusy(false); }
  }
  return <section className="material-update-original" aria-label="确切材料原件"><div className="section-line"><h4>{material.title} · 版本 {material.version}</h4><button type="button" onClick={close}>收起原件</button></div>
    <p className="form-hint">{material.filename} · {material.sourceNote || '未填写来源说明'}</p>
    {isImageMaterial(material) ? <ImageMaterialPreview material={material} base={base} context="evidence"/> : page ? <>{page.document ? <DocumentNotice document={page.document} segments={page.document.segments}/> : null}<pre className="materials-text">{page.text}</pre><div className="source-pages"><button type="button" disabled={offsets.length < 2} onClick={() => setOffsets(value => value.slice(0, -1))}>上一段原文</button><small>{page.start + 1}–{page.end} / {page.total} 字符</small><button type="button" disabled={page.nextOffset === null} onClick={() => { if (page.nextOffset !== null) setOffsets(value => [...value, page.nextOffset!]); }}>下一段原文</button></div></> : <p>{material.extraction.status === 'ready' ? '正在读取原文…' : '该原件尚无可阅读文本，可下载核对。'}</p>}
    <div className="material-update-actions"><button type="button" disabled={busy} onClick={() => void action(true)}><Download size={14}/>下载这个版本</button>{material.previous ? <button type="button" disabled={busy} onClick={() => void action(false)}>查看上一版本</button> : null}{select ? <button type="button" disabled={busy} onClick={() => { select(material); close(); }}>将这个确切版本列入变更</button> : null}</div>{error ? <p className="error-text" role="alert">{error}</p> : null}
  </section>;
}

function UpdateTask({ projectId, taskId, revision, connections, readOnly, billing, settings, openChild, received, changed }: { projectId: string; taskId: string; revision: number; connections: Connection[]; readOnly: boolean; billing(id: string): void; settings(): void; openChild?(kind: 'review' | 'write', id: string): void; received(value: MaterialUpdateView): void; changed(): void }) {
  const path = materialUpdatePath(projectId, taskId);
  const [view, setView] = useState<MaterialUpdateView>(), [error, setError] = useState(''), [busy, setBusy] = useState(false), [cancel, setCancel] = useState(false), [epoch, setEpoch] = useState(0);
  const [panel, setPanel] = useState<'intake' | 'candidate' | 'progress' | null>(null);
  const mutation = useRef(0), pending = useRef<AbortController | null>(null), callbacks = useRef({ received, changed }), observed = useRef('');
  callbacks.current = { received, changed };
  useEffect(() => () => pending.current?.abort(), []);
  const accept = useCallback((value: MaterialUpdateView) => {
    setView(value); callbacks.current.received(value);
    const signature = JSON.stringify([value.expectation, value.application?.status, value.application?.publication?.hash, value.task.status]);
    if (observed.current && observed.current !== signature) callbacks.current.changed(); observed.current = signature;
  }, []);
  useEffect(() => {
    const stop = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      if (pending.current) return;
      const mark = mutation.current;
      try { const value = await api<MaterialUpdateView>(path, { signal: stop.signal });
        if (stop.signal.aborted || mark !== mutation.current) return; accept(value);
        if (polling(value)) timer = setTimeout(() => void read(), 2500);
      } catch (reason) { if (!stop.signal.aborted && mark === mutation.current) setError(materialUpdateError(reason)); }
    }
    void read(); return () => { stop.abort(); clearTimeout(timer); };
  }, [path, revision, epoch, accept]);
  async function action(kind: 'pause' | 'resume' | 'cancel' | 'retry-repair-verification') {
    if (!view || busy || pending.current || readOnly) return;
    const retry = kind === 'retry-repair-verification' ? view.verificationRetry : null;
    if (kind === 'retry-repair-verification' && (!retry || !canRetry)) return;
    mutation.current++; const stop = new AbortController(); pending.current = stop; setBusy(true); setError('');
    try { const value = await api<MaterialUpdateView>(`${path}/${kind}`, { method: 'POST', body: { expected: retry?.expected ?? view.expectation }, signal: stop.signal }); if (!stop.signal.aborted) { accept(value); setCancel(false); changed(); } }
    catch (reason) { if (!stop.signal.aborted) setError(materialUpdateError(reason)); }
    finally { if (!stop.signal.aborted) { pending.current = null; mutation.current++; setBusy(false); setEpoch(value => value + 1); } }
  }
  if (!view) return <p className={error ? 'error-text' : 'muted'} role={error ? 'alert' : undefined}>{error || '正在读取更新进度…'}</p>;
  const done = terminal(view), status = view.application?.status ?? view.task.status, current = view.application?.current ?? view.task.current;
  const reason = view.application?.reason ?? view.task.reason, connection = connections.find(value => value.id === view.task.connectionId), usage = view.application?.usage;
  const historyMissing = view.application?.historyComplete === false;
  const restored = !done && status === 'paused' && reason === 'backup-restored';
  const connectionUsable = !!connection && (connection.kind !== 'api' || connection.hasCredential);
  const budgetBlocked = !!usage && (usage.totalRequests >= view.task.budget.maxRequests
    || (view.task.budget.maxTotalTokens !== undefined && usage.knownInputTokens + usage.knownOutputTokens >= view.task.budget.maxTotalTokens)
    || (view.task.budget.unknownUsagePolicy === 'stop' && usage.unknownRequests > 0));
  const retry = view.verificationRetry;
  const canRetry = !!retry?.available && !busy && !readOnly && !view.active && !done && connectionUsable && !budgetBlocked;
  return <article className="material-update-task" aria-label="材料更新任务详情"><div className="section-line"><h3>{materialUpdateStatus(view)}</h3><span className="form-hint">{time(view.task.createdAt)}</span></div>
    <p className="material-update-stage">当前步骤 · {materialUpdateStage(view)}</p><p>{view.task.intent}</p>
    <p className="form-hint">范围：{view.task.scope.kind === 'future-only' ? '仅后续设计与规划，保留已有正文' : `从第 ${view.task.scope.chapter} 章开始重写`}</p>
    {view.application?.status === 'applied' && view.application.publication ? <p className="notice">本次设计、规划{view.application.publication.writerJobId || view.application.publication.version === 'material-application-publication-v2' ? '与正文调整' : ''}已正式采用。</p> : view.task.status === 'ready' ? <p className="notice">新设计候选已就绪。影响审查、规划或正文修订尚未全部完成，候选就绪不代表正式采用。</p> : null}
    {reason ? <div className="notice warning"><p>{done && reason === 'backup-restored' ? '这是从备份恢复的历史记录；已采用的内容和累计费用均保留，无需继续执行本任务。' : restored ? '任务已从备份恢复，暂时保持暂停。继续时会重新核对原始结果、创作依据和固定总预算。' : reasons[reason] ?? reasonLabel(reason)}</p><details><summary>原因详情</summary><small className="material-update-code">{reason}</small></details></div> : null}
    {historyMissing ? <p className="warning">缺少这次更新的完整执行历史，请恢复较新的完整备份。已有费用记录仍保留。</p> : !current && !done && !restored ? <p className="warning">正式稿或设计依据已经变化，不能继续采用这次旧依据。</p> : null}
    <div className="material-update-budget"><p>固定总预算 · {number(view.task.budget.maxRequests)} 次请求{view.task.budget.maxTotalTokens ? ` · ${number(view.task.budget.maxTotalTokens)} 已知 token 软阈值` : ''}</p><p>{connection ? connectionName(connection) : '原模型连接当前不可用'}</p>
      {usage ? <p>累计 {number(usage.totalRequests)} 次 · 输入 {number(usage.knownInputTokens)} / 输出 {number(usage.knownOutputTokens)} token · 待结算 {usage.pendingRequests} · 用量未知 {usage.unknownRequests}</p> : <p className="form-hint">材料整理用量可在“详细进度”或本次费用中查看。</p>}<p className="form-hint">订阅额度与 API 金额分别记录；用量未知不等于免费。</p></div>
    <div className="material-update-actions">{!done ? <><button disabled={busy || readOnly || !view.active} onClick={() => void action('pause')}><Pause size={14}/>暂停更新</button><button disabled={busy || readOnly || view.active || historyMissing || (!current && !restored) || !connection || status === 'cancelled'} onClick={() => void action('resume')}><Play size={14}/>继续更新</button><button disabled={busy || readOnly} onClick={() => setCancel(value => !value)}><Square size={14}/>取消更新</button></> : null}<button onClick={() => billing(taskId)}>查看本次费用</button>{!done ? <button onClick={settings}>检查模型连接</button> : null}<button disabled={busy} onClick={() => setEpoch(value => value + 1)}>刷新此任务</button></div>
    {!connection && !done && !readOnly ? <MaterialConnectionRecovery path={path} disabled={busy || view.active} settings={settings} changed={() => { setEpoch(value => value + 1); changed(); }}/> : null}
    {connection?.kind === 'api' && !connection.hasCredential && !done ? <p className="warning">原模型连接尚未保存密钥，请先检查模型连接。</p> : null}
    {cancel ? <div className="material-update-confirm"><p>取消后不再继续这次更新，正式稿、已有候选和历史费用保留。</p><button disabled={busy || readOnly} onClick={() => void action('cancel')}>确认取消此次更新</button><button disabled={busy} onClick={() => setCancel(false)}>保留任务</button></div> : null}
    {retry ? <section className="material-update-verification" aria-label="重新核验当前候选稿">
      <h4>第 {number(retry.chapter)} 章 · 重新核验当前候选稿</h4>
      <p>此候选稿的修订目标核验暂时无法完成。重新核验不改写候选稿或正式原稿，会从首页重新检查本章全部修订目标；旧判断与费用记录保留。</p>
      <p>已额外重试 {number(retry.attempt)} / {number(retry.maxRetries)} 次。此操作会新增模型用量，计入本次材料更新的原总预算；普通继续不会增加核验尝试。</p>
      <p className="form-hint">核验通过后仍需完成后续检查与整段发布，不能据此判定整本小说完成。</p>
      {retry.reason ? <p className="warning">{retry.reason}</p> : budgetBlocked ? <p className="warning">原总预算或未知用量策略已阻止新请求；重新核验不会重置预算。</p> : null}
      <button disabled={!canRetry} onClick={() => void action('retry-repair-verification')}><RotateCcw size={15}/>重新核验此候选稿</button>
    </section> : null}
    {busy ? <p role="status">正在处理，请等待后台请求与结算结束…</p> : null}{error ? <p className="error-text" role="alert">{error}</p> : null}
    {view.application?.step && openChild ? <button onClick={() => openChild(view.application!.step!.kind, view.application!.step!.childId)}>{view.application.step.kind === 'review' ? '查看影响审查' : '查看修订稿'}</button> : null}
    <div className="material-update-tabs">{(['intake', 'candidate', 'progress'] as const).map(kind => <button key={kind} aria-expanded={panel === kind} onClick={() => setPanel(value => value === kind ? null : kind)}>{kind === 'intake' ? '材料整理与冲突' : kind === 'candidate' ? '查看新设计候选' : '详细进度'}</button>)}</div>
    {panel ? <TaskEvidence key={`${taskId}:${panel}:${epoch}`} projectId={projectId} view={view} kind={panel} readOnly={readOnly || busy} updated={value => { accept(value); setEpoch(previous => previous + 1); changed(); }}/> : null}
  </article>;
}

function TaskEvidence({ projectId, view, kind, readOnly, updated }: { projectId: string; view: MaterialUpdateView; kind: 'intake' | 'candidate' | 'progress'; readOnly: boolean; updated(value: MaterialUpdateView): void }) {
  const path = materialUpdatePath(projectId, view.task.id);
  const [intake, setIntake] = useState<MaterialUpdateIntakeView>(), [candidate, setCandidate] = useState<MaterialUpdateCandidateView>(), [progress, setProgress] = useState<MaterialUpdateProgressView>();
  const [error, setError] = useState(''), [epoch, setEpoch] = useState(0);
  useEffect(() => {
    const stop = new AbortController(); setError('');
    void (kind === 'intake' ? api<MaterialUpdateIntakeView>(`${path}/intake`, { signal: stop.signal }).then(value => { if (!stop.signal.aborted) setIntake(value); })
      : kind === 'candidate' ? api<MaterialUpdateCandidateView>(`${path}/candidate`, { signal: stop.signal }).then(value => { if (!stop.signal.aborted) setCandidate(value); })
        : api<MaterialUpdateProgressView>(`${path}/progress`, { signal: stop.signal }).then(value => { if (!stop.signal.aborted) setProgress(value); }))
      .catch(reason => { if (!stop.signal.aborted) setError(materialUpdateError(reason)); });
    return () => stop.abort();
  }, [path, kind, epoch]);
  return <section className="material-update-evidence"><button onClick={() => setEpoch(value => value + 1)}>刷新本节</button>{error ? <p className="error-text" role="alert">{error}</p> : null}
    {kind === 'intake' ? intake ? <><p className="form-hint">已保存 {intake.intake.results.length} 批材料整理。这里展示模型读到的真实版本与作者取舍。</p>{intake.intake.results.map(result => <IntakeResult key={result.hash} projectId={projectId} result={result}/>)}<ConflictDecisions key={`${view.task.id}:${epoch}`} path={path} view={view} conflicts={intake.intake.conflicts} readOnly={readOnly} updated={updated}/></> : <p>正在读取材料整理依据…</p> : null}
    {kind === 'candidate' ? candidate ? candidate.candidate ? <><p className="notice">新设计候选 · {view.application?.status === 'applied' && view.application.publication ? '本任务已正式采用，后续改动另计。' : '尚不能据此判断已经正式采用。'}</p><CreationMaterialsView materials={candidate.candidate.materials} review={candidate.candidate.review.content} renderSource={material => <MaterialUpdateSourceUses uses={material.sourceUses} results={candidate.evidence?.intake.results ?? []}/>}/></> : <p className="muted">尚未形成通过设计评审的候选；可查看材料整理进度。</p> : <p>正在读取新设计候选…</p> : null}
    {kind === 'progress' ? progress ? <><p>候选整理已保存 {progress.candidate.completedWork} 个步骤{progress.candidate.pendingScopeId ? '，当前仍有步骤待完成' : ''}。</p><p>规划已保存 {progress.planning?.completedWork ?? 0} 个步骤{progress.planning?.pendingScopeId ? '，当前仍有规划步骤待完成' : ''}。</p><p>材料候选阶段请求 {progress.candidate.usage.totalRequests} 次；待结算 {progress.candidate.usage.pendingRequests} 次；用量未知 {progress.candidate.usage.unknownRequests} 次。</p><p>材料候选阶段已知输入 {number(progress.candidate.usage.knownInputTokens)} / 输出 {number(progress.candidate.usage.knownOutputTokens)} token。</p><p className="form-hint">步骤数是执行记录，不是小说完成百分比。继续执行前会先检查已保存结果和原预算。</p></> : <p>正在读取详细进度…</p> : null}
  </section>;
}

function IntakeResult({ projectId, result }: { projectId: string; result: MaterialUpdateIntakeResult }) {
  const [source, setSource] = useState<MaterialVersion>(), [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null), value = result.submission;
  useEffect(() => () => pending.current?.abort(), []);
  async function inspect(reference: MaterialVersionRef) {
    const stop = new AbortController(); pending.current?.abort(); pending.current = stop; setError('');
    try { const result = await api<{ material: MaterialVersion }>(`${projectPath(projectId)}/materials/version?${refQuery(reference)}`, { signal: stop.signal }); if (!stop.signal.aborted) setSource(result.material); }
    catch (reason) { if (!stop.signal.aborted) setError(materialUpdateError(reason)); }
  }
  return <details className="material-update-intake"><summary>{value.disposition === 'use' ? '整理为创作参考' : '说明不采用'} · {value.summary}</summary><p>{value.reason}</p>
    {value.kind === 'image' ? <><h5>图片观察</h5><ul>{value.observations.map(item => <li key={item.key}>{item.certainty === 'uncertain' ? '尚不确定：' : ''}{item.text}</li>)}</ul><h5>创作提案</h5><ul>{value.proposals.map(item => <li key={item.key}>{item.text}</li>)}</ul><h5>用户明确要求</h5>{value.requirements.length ? <ul>{value.requirements.map(item => <li key={item.key}>{item.text}</li>)}</ul> : <p className="muted">未登记明确要求。</p>}<h5>待确认内容</h5><ul>{value.uncertainties.map(item => <li key={item.key}>{item.text}</li>)}</ul></> : <ul>{value.facts.map(item => <li key={item.key}>{item.authority === 'requirement' ? '明确要求' : item.authority === 'suggestion' ? '建议' : '参考'}：{item.text}</li>)}</ul>}
    <details><summary>核对来源依据 · {value.sourceUses.length} 处</summary>{value.sourceUses.map((evidence, index) => <blockquote key={index}>{'kind' in evidence ? <><p>{evidence.basis === 'visual' ? '依据原图中的视觉信息。' : `用户说明：“${evidence.quote}”`}</p><ExactImageSource projectId={projectId} source={evidence.source} artifactHash={evidence.artifactHash} viewHash={evidence.viewHash}/></> : <><p>{evidence.quote}</p><footer>版本 {evidence.source.version} · 原文第 {evidence.start + 1}–{evidence.end} 字符 <button type="button" onClick={() => void inspect(evidence.source)}>查看来源原件</button></footer></>}</blockquote>)}</details>
    {source ? <ExactMaterial key={source.hash} projectId={projectId} material={source} choose={setSource} close={() => setSource(undefined)}/> : null}{error ? <p className="error-text" role="alert">{error}</p> : null}
  </details>;
}

function ConflictDecisions({ path, view, conflicts, readOnly, updated }: { path: string; view: MaterialUpdateView; conflicts: MaterialConstraintConflict[]; readOnly: boolean; updated(value: MaterialUpdateView): void }) {
  const [selected, setSelected] = useState(''), [decision, setDecision] = useState(''), [reason, setReason] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState<{ requestId: string; value: { conflictId: string; decision: string; reason: string } }>();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const canResolve = !readOnly && !view.active && !view.application && ['paused', 'blocked'].includes(view.task.status);
  async function save(event: FormEvent) {
    event.preventDefault(); if (!canResolve || busy) return;
    const value = attempt ?? { requestId: crypto.randomUUID(), value: { conflictId: selected, decision, reason } };
    setAttempt(value); setBusy(true); setError(''); const stop = new AbortController(); pending.current = stop;
    try { const result = await api<MaterialUpdateView>(`${path}/conflict`, { method: 'POST', body: { ...value, expected: view.expectation }, signal: stop.signal }); if (!stop.signal.aborted) updated(result); }
    catch (reason) { if (!stop.signal.aborted) setError(materialUpdateError(reason)); } finally { if (!stop.signal.aborted) setBusy(false); }
  }
  return <section className="material-update-conflicts"><h4>需要取舍的要求</h4>{conflicts.length ? <><p className="form-hint">暂停材料整理后保存取舍；所有冲突处理完毕，再继续这次更新。</p>{conflicts.map(value => <article key={value.id}><p>{value.description}</p>{value.resolution ? <p className="positive">已决定：{value.resolution.decision}（{value.resolution.reason}）</p> : <button disabled={!canResolve || busy || !!attempt} onClick={() => { setSelected(value.id); setDecision(''); setReason(''); }}>处理这项冲突</button>}</article>)}</> : <p className="muted">已保存的整理结果中没有待处理冲突。</p>}
    {selected ? <form onSubmit={save}><fieldset disabled={busy || !!attempt || !canResolve}><label>你的决定<textarea required maxLength={1000} value={decision} onChange={event => setDecision(event.target.value)}/></label><label>取舍理由<textarea required maxLength={1000} value={reason} onChange={event => setReason(event.target.value)}/></label></fieldset><button disabled={busy || !canResolve || !decision.trim() || !reason.trim()}>{busy ? '正在保存…' : attempt ? '重试保存这项取舍' : '保存取舍'}</button></form> : null}
    {error ? <p className="error-text" role="alert">{error}</p> : null}
  </section>;
}
