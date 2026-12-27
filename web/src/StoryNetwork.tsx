import { AuthorDesk } from './author-desk';
import { createContext, useContext, useId, useState } from 'react';
import { ArrowRight, PanelTopOpen, ChevronLeft, ChevronRight, FileText, Layers3, Network, RefreshCw, Search } from 'lucide-react';
import type { EntityType, NetworkActivity, NetworkEntity, StorylineType } from '../../src/network/types';
import type { NetworkBrowseItem, NetworkBrowseQuery, NetworkBrowseScopeInput, NetworkEndpoint, NetworkEvidenceFilter, NetworkQueryPage, NetworkSourcePage, NetworkSourceRef, NetworkTimeView } from '../../src/network/query-types';
import type { Connection, ProjectDetail } from './types';
import { layerLabels, statuses } from './labels';
import { Modal } from './primitives';
import { useNetworkRequest } from './network-api';
import { NetworkRevision } from './NetworkRevision';
import { NetworkFilters } from './NetworkFilters';
import './story-network.css';

const entityNames: Record<EntityType, string> = { person: '人物', item: '物品', event: '事件', place: '地点', organization: '组织', concept: '概念', custom: '其他对象' };
const storylineNames: Record<StorylineType, string> = { main: '主线', subplot: '支线', 'character-arc': '人物弧线', mystery: '谜题线', custom: '自定义故事线' };
const entityTypeName = (entity: NetworkEntity) => entity.entityType === 'custom' ? entity.customType ?? entityNames.custom : entityNames[entity.entityType];
const activityNames: Record<NetworkActivity, string> = { seed: '线索起点', mention: '再次提及', advance: '实际推进', payoff: '阶段兑现', defer: '暂缓', withdraw: '撤回事项', 'open-ended': '有意留白' };
const supportNames = { 'not-applicable': '对象记录', current: '支持有效', stale: '支持已变化', retracted: '支持已撤回', missing: '支持缺失' };
const endpointName = (item: NetworkBrowseItem, id: string) => item.endpoints.find(endpoint => endpoint.id === id)?.label ?? '未返回的对象';
const shorten = (value: string, limit: number) => [...value].length > limit ? `${[...value].slice(0, limit).join('')}…` : value;
function itemName(item: NetworkBrowseItem): string {
  const c = item.content;
  if (c.kind === 'entity' || c.kind === 'storyline') return c.name;
  return c.kind === 'progress' ? c.summary : `${endpointName(item, c.from)} → ${c.predicate} → ${endpointName(item, c.to)}`;
}
function temporalLabel(time: NetworkTimeView): string {
  switch (time.kind) {
    case 'unannotated': return '尚未标注时间';
    case 'unknown': return `时间未知：${time.expression}`;
    case 'uncertain': return `时间不确定：${time.expression}`;
    case 'point': return `故事坐标 ${time.at}`;
    case 'interval': return `故事坐标 ${time.from} 至 ${time.until} 之前`;
    case 'ongoing': return `从故事坐标 ${time.from} 持续观察至 ${time.through}；以后未确定`;
    case 'timeless': return '有依据的无时限规则';
  }
}
type PickObject = (endpoint: Pick<NetworkEndpoint, 'id' | 'label'>) => void;
type ReadSource = (source: NetworkSourceRef) => void;
interface FixedScope { projectId: string; input: NetworkBrowseScopeInput; scopeKey: string }
export interface NetworkSheet {
  id: string; label: string; kind: 'entity' | 'storyline'; fixed: FixedScope;
}
interface RevisionActions { pin?: (sheet: NetworkSheet) => void; detail: ProjectDetail; connections: Connection[]; allowFixture: boolean; readOnly: boolean; started: (jobId: string) => void }
const RevisionActionContext = createContext<{ request: (item: NetworkBrowseItem) => void; disabled: boolean } | null>(null);
const EvidenceFilterContext = createContext<NetworkEvidenceFilter>({});
function filteredQuery(query: NetworkBrowseQuery, filter: NetworkEvidenceFilter): NetworkBrowseQuery {
  return (query.kind === 'neighborhood' || query.kind === 'progress') && Object.keys(filter).length ? { ...query, filter } : query;
}
function RevisionAction({ item }: { item: NetworkBrowseItem }) {
  const action = useContext(RevisionActionContext);
  return action ? <button className="network-revision-action" disabled={action.disabled} aria-label={`让 Agent 调整 · ${itemName(item)}`} onClick={() => action.request(item)}>让 Agent 调整</button> : null;
}

export default function StoryNetwork({ detail, pin, connections, allowFixture, readOnly, started }: RevisionActions) {
  const [draftBranch, setDraftBranch] = useState('official'), [draftChapter, setDraftChapter] = useState('');
  const [input, setInput] = useState<NetworkBrowseScopeInput>({ kind: 'official' });
  const [epoch, setEpoch] = useState(0), [formError, setFormError] = useState('');
  const revisionJobs = detail.jobs.filter(job => job.kind === 'revision' && job.revision);
  const selectedJob = input.kind === 'revision' ? revisionJobs.find(job => job.id === input.jobId) : undefined;
  const revisionStamp = selectedJob ? `${selectedJob.revision?.workingCanonRevision}:${selectedJob.revision?.status}` : '';
  // Only a changed accepted head / revision state resets browsing, not each detail poll.
  const scopeStamp = `${detail.project.id}:${detail.restoration?.generation ?? 0}:${detail.project.canonRevision}:${revisionStamp}:${JSON.stringify(input)}:${epoch}`;
  function applyScope() {
    const chapter = draftChapter.trim() === '' ? undefined : Number(draftChapter);
    if (chapter !== undefined && (!Number.isSafeInteger(chapter) || chapter < 0)) { setFormError('阅读章数需为零或正整数；留空查看最新接受范围。'); return; }
    setFormError(''); setInput({ ...(draftBranch === 'official' ? { kind: 'official' as const } : { kind: 'revision' as const, jobId: draftBranch }), ...(chapter === undefined ? {} : { readingThroughChapter: chapter }) });
    setEpoch(value => value + 1);
  }
  return <section className="story-network page-padding" aria-label="故事网络浏览">
    <div className="network-heading"><div><h2>故事网络</h2><p>沿着故事线读进展，从一个对象看它与谁、与什么相连。</p></div><span className="network-readonly">来源可查</span></div>
    <form className="network-scope-form" onSubmit={event => { event.preventDefault(); applyScope(); }}>
      <label>版本范围<select aria-label="版本范围" value={draftBranch} onChange={event => setDraftBranch(event.target.value)}><option value="official">正式稿件</option>{revisionJobs.map(job => <option key={job.id} value={job.id}>第 {job.startChapter} 章起的修订 · {job.revision?.status === 'published' ? '已发布' : job.revision?.status === 'discarded' ? '已放弃' : statuses[job.status]}</option>)}</select></label>
      <label>截至阅读章<input inputMode="numeric" type="number" min="0" step="1" value={draftChapter} onChange={event => setDraftChapter(event.target.value)} placeholder="留空查看最新"/></label>
      <button type="submit">应用阅读范围</button><button type="button" className="icon-button" aria-label="刷新故事网络" onClick={() => setEpoch(value => value + 1)}><RefreshCw size={17}/></button>
    </form>
    {formError ? <p className="error-text" role="alert">{formError}</p> : null}
    <ScopeBoard key={scopeStamp} projectId={detail.project.id} input={input} refresh={() => setEpoch(value => value + 1)} actions={{ detail, pin, connections, allowFixture, readOnly, started }}/>
  </section>;
}
// A reference tab retains the exact version the author opened. The server
// refuses stale scope keys instead of showing a different edition silently.
export function NetworkSheetView({ sheet, open, back }: {
  sheet: NetworkSheet; open: (sheet: NetworkSheet) => void; back: () => void;
}) {
  const [source, read] = useState<NetworkSourceRef | null>(null);
  const pick: PickObject = item => open({ ...sheet, id: item.id, label: item.label, kind: 'entity' });
  const pickLine: PickObject = item => open({ ...sheet, id: item.id, label: item.label, kind: 'storyline' });
  return <section className="story-network page-padding network-sheet" aria-label={'资料 · ' + sheet.label}>
    {sheet.kind === 'entity' ? <>
      <button className="text-button" onClick={back}><ChevronLeft size={15}/>故事网络</button>
      <FocusLoader fixed={sheet.fixed} selected={sheet} pick={pick} pickLine={pickLine} read={read}/>
    </> : <SelectedStoryline fixed={sheet.fixed} selected={sheet} pick={pick} read={read} back={back}/>}
    {source && <SourceWindow fixed={sheet.fixed} source={source} close={() => read(null)}/>}
  </section>;
}

function ScopeBoard({ projectId, input, refresh, actions }: { projectId: string; input: NetworkBrowseScopeInput; refresh: () => void; actions: RevisionActions }) {
  const result = useNetworkRequest<NetworkQueryPage>(projectId, 'query', { scope: input, query: { kind: 'storylines', status: 'all' }, limit: 4 });
  if (result.error) return <RequestProblem message={result.error} retry={refresh}/>;
  if (!result.data) return <p className="network-loading" role="status">正在读取这个版本的故事资料…</p>;
  return <NetworkBoard fixed={{ projectId, input, scopeKey: result.data.scope.scopeKey }} initial={result.data} actions={actions}/>;
}
function RequestProblem({ message, retry }: { message: string; retry?: () => void }) {
  return <div className="network-problem" role="alert"><p>{message}</p><p>若稿件已接受、修订已发布或放弃，请刷新当前阅读范围。</p>{retry ? <button onClick={retry}>重新读取</button> : null}</div>;
}
function NetworkBoard({ fixed, initial, actions }: { fixed: FixedScope; initial: NetworkQueryPage; actions: RevisionActions }) {
  const [evidenceFilter, setEvidenceFilter] = useState<NetworkEvidenceFilter>({});
  const [selected, setSelected] = useState<Pick<NetworkEndpoint, 'id' | 'label'> | null>(null), [source, setSource] = useState<NetworkSourceRef | null>(null);
  const [selectedLine, setSelectedLine] = useState<Pick<NetworkEndpoint, 'id' | 'label'> | null>(null);
  const [view, setView] = useState<'lines' | 'objects'>('lines');
  const [revisionTarget, setRevisionTarget] = useState<NetworkBrowseItem | null>(null);
  const pick: PickObject = endpoint => { setSelected(endpoint); setView('objects'); };
  const pickLine: PickObject = endpoint => { setSelectedLine(endpoint); setView('lines'); };
  const selection = view === 'objects' ? selected : selectedLine;
  const scope = initial.scope, coverage = initial.coverage;
  const currentOfficial = scope.kind === 'official' && scope.readingThroughChapter === scope.headChapter && scope.canonRevision === scope.headCanonRevision;
  const hasOpenJob = actions.detail.jobs.some(job => !['completed', 'cancelled'].includes(job.status));
  const disabled = actions.readOnly || hasOpenJob;
  return <RevisionActionContext.Provider value={currentOfficial ? { request: setRevisionTarget, disabled } : null}><div className="network-scope-summary" role="status"><strong>{scope.kind === 'official' ? '正式稿件' : scope.revisionStatus === 'published' ? '已发布修订' : scope.revisionStatus === 'discarded' ? '已放弃修订的留存资料' : '修订工作版'} · 截至阅读第 {scope.readingThroughChapter} 章</strong><span>按此范围内的原文与解释显示；不会提前使用后章姓名、别名或关系。</span></div>
    <div className="network-coverage"><span>{coverage.entities} 个对象</span><span>{coverage.storylines} 条故事线</span><span>{coverage.relations} 条关系</span><span>{coverage.chaptersWithNetworkChanges}/{coverage.chaptersInScope} 章有网络记录</span></div>
    <p className="network-completeness">网络整理是否完整尚未核验。没有记录或没有检索到，不表示故事里不存在；计划与人物信念也不等于已发生的事实。</p>
    <p className="network-small network-action-note">{!currentOfficial ? '此范围只读。切回最新完整正式稿，可从故事线、对象或具体关系发起 Agent 修订。' : actions.readOnly ? '小说已归档，当前只读。取消归档后可发起修订。' : hasOpenJob ? '已有未结束任务，当前可查阅来源；完成或取消该任务后可发起修订。' : '从故事线、对象或具体关系发起修订，由 Agent 修改正文并复核后文；不会直接改动图上的记录。'}</p>
    <NetworkFilters projectId={fixed.projectId} scope={fixed.input} scopeKey={fixed.scopeKey} value={evidenceFilter} onChange={value => { setEvidenceFilter(value); setSource(null); setRevisionTarget(null); }}/>
    <div className="network-views" aria-label="故事网络视图"><button aria-pressed={view === 'lines'} className={view === 'lines' ? 'active' : ''} onClick={() => setView('lines')}><Layers3 size={17}/>故事线</button><button aria-pressed={view === 'objects'} className={view === 'objects' ? 'active' : ''} onClick={() => setView('objects')}><Network size={17}/>对象与关系</button></div>
    {currentOfficial && actions.pin && selection && !Object.keys(evidenceFilter).length &&
      <button className="text-button network-pin" onClick={() => actions.pin?.({ fixed, kind: view === 'objects' ? 'entity' : 'storyline', id: selection.id, label: selection.label })}>
        <PanelTopOpen size={14}/>在新标签打开{shorten(selection.label, 28)}
      </button>}
    <EvidenceFilterContext.Provider value={evidenceFilter}><div key={JSON.stringify(evidenceFilter)}>
    {view === 'lines' ? selectedLine ? <SelectedStoryline key={selectedLine.id} fixed={fixed} selected={selectedLine} pick={pick} read={setSource} back={() => setSelectedLine(null)}/> : <Storylines fixed={fixed} initial={initial} pick={pick} read={setSource}/> : <div className="network-object-layout"><EntityIndex fixed={fixed} selectedId={selected?.id} pick={setSelected}/><div className="network-neighborhood-area">{selected ? <FocusLoader key={selected.id} fixed={fixed} selected={selected} pick={setSelected} pickLine={pickLine} read={setSource}/> : <div className="network-empty"><Network size={28}/><h3>从一个对象开始</h3><p>选择人物、物品或事件，查看它的一跳关系和正文依据。</p></div>}</div></div>}
    </div></EvidenceFilterContext.Provider>
    {source ? <SourceWindow key={`${source.origin.kind}:${source.revisionId}:${source.start}:${source.end}`} fixed={fixed} source={source} close={() => setSource(null)}/> : null}
    {revisionTarget && currentOfficial ? <NetworkRevision key={`${revisionTarget.target.id}:${revisionTarget.target.hash}`} projectId={fixed.projectId} selection={{ item: revisionTarget, label: itemName(revisionTarget), scope: fixed.input, scopeKey: fixed.scopeKey }} chapters={actions.detail.chapters} connections={actions.connections} allowFixture={actions.allowFixture} disabled={disabled} close={() => setRevisionTarget(null)} started={actions.started}/> : null}
  </RevisionActionContext.Provider>;
}
function usePage(fixed: FixedScope, query: NetworkBrowseQuery, limit: number, initial?: NetworkQueryPage) {
  const filter = useContext(EvidenceFilterContext);
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined]), [index, setIndex] = useState(0);
  const result = useNetworkRequest<NetworkQueryPage>(fixed.projectId, 'query', { scope: fixed.input, scopeKey: fixed.scopeKey, query: filteredQuery(query, filter), limit, ...(cursors[index] ? { cursor: cursors[index] } : {}) }, initial);
  const next = () => { const cursor = result.data?.page.nextCursor; if (cursor) { setCursors(values => [...values.slice(0, index + 1), cursor]); setIndex(index + 1); } };
  return { ...result, index, next, previous: () => setIndex(value => Math.max(0, value - 1)) };
}
function PageControls({ page, index, previous, next, noun }: { page: NetworkQueryPage; index: number; previous: () => void; next: () => void; noun: string }) {
  return <div className="network-page-controls"><span>第 {index + 1} 页 · 本页 {page.page.returned} 项{page.page.omitted ? ` · 尚有 ${page.page.omitted} 项未显示` : ''}{page.page.skipped ? ` · ${page.page.skipped} 项超出单页容量` : ''}</span><div><button aria-label={`上一页${noun}`} disabled={index === 0} onClick={previous}><ChevronLeft size={15}/>上一页</button><button aria-label={`下一页${noun}`} disabled={!page.page.nextCursor} onClick={next}>下一页<ChevronRight size={15}/></button></div>{page.page.truncated && !page.page.nextCursor ? <p>部分内容未能在本页展示。可缩小搜索范围，或从对象来源继续查阅。</p> : null}</div>;
}
function Storylines({ fixed, initial, pick, read }: { fixed: FixedScope; initial: NetworkQueryPage; pick: PickObject; read: ReadSource }) {
  const filter = useContext(EvidenceFilterContext);
  const result = usePage(fixed, { kind: 'storylines', status: 'all' }, 4, initial);
  return <div className="network-lines"><div className="network-section-title"><h3>故事线泳道</h3><p>{filter.time?.order === 'world' ? '可比记录按所选时间参照的已知起点排列；区间可能重叠，未知或异轴时间另行标明。' : '从左至右按阅读记录章排列。记录章是整理出现的位置，不是事件发生时间。'}</p></div>
    {result.error ? <RequestProblem message={result.error}/> : !result.data ? <p role="status">正在读取故事线…</p> : <>{result.data.items.length ? result.data.items.map(item => <StoryLane key={item.target.id} fixed={fixed} line={item} pick={pick} read={read}/>) : <div className="network-empty"><Layers3 size={26}/><h3>这个范围还没有故事线记录</h3><p>已接受的正文仍可阅读。这里不会按场景连线编造故事线，也不会填入演示人物。</p></div>}<PageControls page={result.data} index={result.index} next={result.next} previous={result.previous} noun="故事线"/></>}
  </div>;
}
function StoryLane({ fixed, line, pick, read }: { fixed: FixedScope; line: NetworkBrowseItem; pick: PickObject; read: ReadSource }) {
  const result = usePage(fixed, { kind: 'progress', storylineId: line.target.id }, 6);
  if (line.content.kind !== 'storyline') return null;
  return <section className="network-lane" aria-label={`故事线：${line.content.name}`}><div className="network-lane-heading"><div><h4>{line.content.name}</h4><span className="network-badge">{storylineNames[line.content.storylineType]}</span>{line.status === 'retracted' ? <span className="network-badge warning">已撤回的线</span> : null}<p>{line.content.summary}</p></div><div className="network-lane-actions"><RevisionAction item={line}/><EvidenceLinks sources={line.evidence} read={read}/></div></div>
    {result.error ? <RequestProblem message={result.error}/> : !result.data ? <p role="status">正在读取这条线的记录…</p> : <><ol className="network-lane-cards">{result.data.items.filter(item => item.content.kind === 'progress').map(item => <li key={item.target.id}><ProgressCard item={item} pick={pick} read={read}/></li>)}</ol>{!result.data.items.length ? <p className="network-empty-note">当前阅读范围和筛选条件下没有匹配的进展记录；不据此判断这条线已经停滞或完成。</p> : null}<PageControls page={result.data} index={result.index} next={result.next} previous={result.previous} noun={`${line.content.name}的进展`}/></>}
  </section>;
}
function SelectedStoryline({ fixed, selected, pick, read, back }: { fixed: FixedScope; selected: Pick<NetworkEndpoint, 'id' | 'label'>; pick: PickObject; read: ReadSource; back: () => void }) {
  const filter = useContext(EvidenceFilterContext);
  const result = useNetworkRequest<NetworkQueryPage>(fixed.projectId, 'query', { scope: fixed.input, scopeKey: fixed.scopeKey, query: filteredQuery({ kind: 'neighborhood', id: selected.id }, filter), limit: 12 });
  const line = result.data?.items.find(item => item.target.id === selected.id && item.content.kind === 'storyline');
  return <div className="network-lines"><button onClick={back}><ChevronLeft size={15}/>返回所有故事线</button>{result.error ? <RequestProblem message={result.error}/> : !result.data ? <p role="status">正在读取这条故事线…</p> : line ? <StoryLane fixed={fixed} line={line} pick={pick} read={read}/> : <p className="network-empty-note">本页未能返回这条故事线的完整记录；没有据此补写内容。可返回所有故事线继续查阅。</p>}</div>;
}
function ProgressCard({ item, pick, read }: { item: NetworkBrowseItem; pick: PickObject; read: ReadSource }) {
  if (item.content.kind !== 'progress') return null;
  return <article className={`network-progress ${item.status === 'retracted' ? 'network-withdrawn' : ''}`}><div className="network-progress-top"><span>阅读记录章 {item.recordedChapter}</span><span className="network-badge">{activityNames[item.content.activity]}</span></div><h5>{item.content.summary}</h5>{item.content.change ? <p>{item.content.change}</p> : null}{item.content.reason ? <p>{item.content.reason}</p> : null}{item.content.activity === 'mention' || item.content.activity === 'defer' ? <p className="network-small">此项不计作实际推进。</p> : null}{item.status === 'retracted' ? <p className="warning">这项记录已撤回。</p> : null}<SupportDetails item={item} read={read} compact/>
    <div className="network-event-buttons">{item.content.events.map(id => <button key={id} onClick={() => pick({ id, label: endpointName(item, id) })}>查看事件 · {endpointName(item, id)}<ArrowRight size={13}/></button>)}</div><EvidenceLinks sources={item.evidence} read={read}/><OmittedDetails item={item}/></article>;
}
function EntityIndex({ fixed, selectedId, pick }: { fixed: FixedScope; selectedId?: string; pick: PickObject }) {
  const [text, setText] = useState(''), [type, setType] = useState(''), [filter, setFilter] = useState({ text: '', type: '' });
  return <aside className="network-index" aria-label="对象索引"><h3>对象索引</h3><form className="network-search" onSubmit={event => { event.preventDefault(); setFilter({ text: text.trim(), type }); }}><label>搜索对象<input maxLength={200} value={text} onChange={event => setText(event.target.value)} placeholder="名称、别名或描述"/></label><label>对象类型<select aria-label="对象类型" value={type} onChange={event => { setType(event.target.value); setFilter({ text: text.trim(), type: event.target.value }); }}><option value="">所有类型</option>{Object.entries(entityNames).map(([value, name]) => <option key={value} value={value}>{name}</option>)}</select></label><button type="submit"><Search size={15}/>搜索</button></form><EntityPage key={JSON.stringify(filter)} fixed={fixed} filter={filter} selectedId={selectedId} pick={pick}/></aside>;
}
function EntityPage({ fixed, filter, selectedId, pick }: { fixed: FixedScope; filter: { text: string; type: string }; selectedId?: string; pick: PickObject }) {
  const result = usePage(fixed, { kind: 'entities', status: 'all', ...(filter.text ? { text: filter.text } : {}), ...(filter.type ? { entityType: filter.type as EntityType } : {}) }, 12);
  if (result.error) return <RequestProblem message={result.error}/>;
  if (!result.data) return <p className="network-loading" role="status">正在读取对象…</p>;
  return <><ul className="network-entity-list">{result.data.items.map(item => item.content.kind === 'entity' ? <li key={item.target.id}><button className={item.target.id === selectedId ? 'selected' : ''} aria-pressed={item.target.id === selectedId} onClick={() => pick({ id: item.target.id, label: item.content.kind === 'entity' ? item.content.name : '' })}><span className="network-entity-kind">{entityTypeName(item.content)}{item.status === 'retracted' ? ' · 已撤回' : ''}</span><strong>{item.content.name}</strong><span>{shorten(item.content.description, 65)}</span><small>首次/更正记录 · 第 {item.recordedChapter} 章 · 版本 {item.target.version}</small></button></li> : null)}</ul>{!result.data.items.length ? <p className="network-empty-note">当前范围没有匹配的对象记录。可以换一个词、类型或阅读范围；这不表示故事中没有此对象。</p> : null}<PageControls page={result.data} index={result.index} next={result.next} previous={result.previous} noun="对象"/></>;
}
function FocusLoader({ fixed, selected, pick, pickLine, read }: { fixed: FixedScope; selected: Pick<NetworkEndpoint, 'id' | 'label'>; pick: PickObject; pickLine: PickObject; read: ReadSource }) {
  const filter = useContext(EvidenceFilterContext);
  const result = useNetworkRequest<NetworkQueryPage>(fixed.projectId, 'query', { scope: fixed.input, scopeKey: fixed.scopeKey, query: filteredQuery({ kind: 'neighborhood', id: selected.id }, filter), limit: 12 });
  if (result.error) return <RequestProblem message={result.error}/>;
  if (!result.data) return <p className="network-loading" role="status">正在展开 {selected.label} 的关系…</p>;
  return <Neighborhood fixed={fixed} selected={selected} first={result.data} pick={pick} pickLine={pickLine} read={read}/>;
}
function Neighborhood({ fixed, selected, first, pick, pickLine, read }: { fixed: FixedScope; selected: Pick<NetworkEndpoint, 'id' | 'label'>; first: NetworkQueryPage; pick: PickObject; pickLine: PickObject; read: ReadSource }) {
  const result = usePage(fixed, { kind: 'neighborhood', id: selected.id }, 12, first);
  const focus = first.items.find(item => item.target.id === selected.id);
  const page = result.data, records = page?.items.filter(item => item.target.id !== selected.id) ?? [];
  const neighbors = new Map<string, NetworkEndpoint>();
  for (const item of records) for (const endpoint of item.endpoints) if (endpoint.id !== selected.id && endpoint.kind === 'entity') neighbors.set(endpoint.id, endpoint);
  const visibleNeighbors = [...neighbors.values()].slice(0, 10);
  return <section className="network-neighborhood" aria-label="局部关系"><div className="network-section-title"><h3>{first.focus?.label ?? selected.label}</h3><p>一跳范围 · 图中最多显示本页 10 个相关对象，完整本页关系见下方列表。</p></div>
    {focus?.content.kind === 'entity' ? <div className="network-focus"><span className="network-badge">{entityTypeName(focus.content)}</span>{focus.status === 'retracted' ? <span className="network-badge warning">对象已撤回</span> : null}{focus.content.identity === 'unresolved' ? <span className="network-badge warning">身份尚未确定</span> : null}<p>{focus.content.description}</p>{focus.content.aliases.length ? <p className="network-small">本范围已知别名：{focus.content.aliases.join('、')}</p> : null}<RevisionAction item={focus}/><EvidenceLinks sources={focus.evidence} read={read}/><OmittedDetails item={focus}/></div> : <p className="network-small">本页未返回该对象的完整说明；可从索引缩小范围查找。</p>}
    {result.error ? <RequestProblem message={result.error}/> : !page ? <p role="status">正在读取关联页…</p> : <><LocalGraph center={first.focus ?? { id: selected.id, label: selected.label, status: 'missing' }} neighbors={visibleNeighbors} records={records} pick={pick}/>{neighbors.size > visibleNeighbors.length ? <p className="network-small">另有 {neighbors.size - visibleNeighbors.length} 个本页关联对象未画入图，可从下方列表选择。</p> : null}
      <h4 className="network-list-title">关联记录 · 文字列表</h4><ul className="network-relations">{records.map(item => <li key={item.target.id}><div className="network-relation-top"><strong>{itemName(item)}</strong><span>阅读记录章 {item.recordedChapter}{item.status === 'retracted' ? ' · 已撤回' : ''}</span>{item.content.kind === 'relation' ? <RevisionAction item={item}/> : null}</div><div className="network-endpoints">{item.endpoints.filter(endpoint => endpoint.id !== selected.id).map(endpoint => <button key={endpoint.id} disabled={endpoint.status === 'missing' || !['entity', 'storyline'].includes(endpoint.kind ?? '')} onClick={() => endpoint.kind === 'storyline' ? pickLine(endpoint) : pick(endpoint)}>{endpoint.kind === 'storyline' ? '查看这条故事线 · ' : ''}{endpoint.label}{endpoint.status !== 'active' ? ` · ${endpoint.status === 'retracted' ? '已撤回' : '资料缺失'}` : ''}</button>)}</div><SupportDetails item={item} read={read}/><EvidenceLinks sources={item.evidence} read={read}/><OmittedDetails item={item}/></li>)}</ul>{!records.length ? <p className="network-empty-note">当前阅读范围和筛选条件下，这一页没有其他关联记录。没有检索到关系，不代表两者没有关系。</p> : null}<PageControls page={page} index={result.index} next={result.next} previous={result.previous} noun="关联"/></>}
  </section>;
}
function LocalGraph({ center, neighbors, records, pick }: { center: NetworkEndpoint; neighbors: NetworkEndpoint[]; records: NetworkBrowseItem[]; pick: PickObject }) {
  const marker = useId();
  const height = Math.max(250, Math.ceil(neighbors.length / 2) * 86 + 24), mid = height / 2;
  const positions = neighbors.map((endpoint, index) => ({ endpoint, x: index % 2 ? 420 : 6, y: 22 + Math.floor(index / 2) * 86 }));
  return <div className="network-graph"><svg viewBox={`0 0 580 ${height}`} role="group" aria-label={`${center.label} 的本页局部关系图`}><title>{center.label} 的一跳关系</title><defs><marker id={marker} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto-start-reverse"><path d="M0,0 L7,3.5 L0,7" fill="#819e8b"/></marker></defs>{positions.map(({ endpoint, x, y }) => {
    const related = records.filter(item => item.endpoints.some(e => e.id === endpoint.id));
    const directed = related.filter(item => item.content.kind === 'relation' && ((item.content.from === center.id && item.content.to === endpoint.id) || (item.content.to === center.id && item.content.from === endpoint.id)));
    const outgoing = directed.some(item => item.content.kind === 'relation' && item.content.from === center.id), incoming = directed.some(item => item.content.kind === 'relation' && item.content.to === center.id);
    const kinds = directed.length ? directed : related;
    const stale = center.status !== 'active' || endpoint.status !== 'active' || kinds.some(item => item.status === 'retracted' || item.endpoints.some(e => e.status !== 'active') || !['current', 'not-applicable'].includes(item.support.status));
    const first = directed[0];
    const layers = new Set(directed.map(item => item.support.exact?.layer ?? 'missing'));
    const label = first?.content.kind === 'relation' ? layers.size > 1 ? `多类关联 ${directed.length} 项` : `${first.support.exact?.layer === 'fact' ? '' : first.support.exact ? `${layerLabels[first.support.exact.layer]}·` : '依据缺失·'}${shorten(first.content.predicate, 4)}${directed.length > 1 ? ` +${directed.length - 1}` : ''}`
      : related.some(item => item.support.exact?.holder === center.id || item.support.exact?.holder === endpoint.id) ? '人物认知'
      : related.some(item => item.content.kind === 'progress') ? '相关事件' : '同线参与';
    const x1 = x < 200 ? 213 : 367, x2 = x < 200 ? x + 154 : x;
    const labelX = (x1 + x2) / 2, labelY = (mid + y + 26) / 2;
    return <g key={`edge:${endpoint.id}`}><line x1={x1} y1={mid} x2={x2} y2={y + 26} markerEnd={outgoing ? `url(#${marker})` : undefined} markerStart={incoming ? `url(#${marker})` : undefined} className={stale ? 'network-graph-edge stale' : 'network-graph-edge'}/><rect className="network-edge-label-bg" x={labelX - 34} y={labelY - 9} width="68" height="16" rx="3"/><text className="network-edge-label" x={labelX} y={labelY + 2} textAnchor="middle">{label}{stale ? '＊' : ''}</text></g>;
  })}<g className="network-graph-center"><rect x="213" y={mid - 27} width="154" height="54" rx="8"/><text x="290" y={mid + 5} textAnchor="middle">{shorten(center.label, 11)}</text></g>{positions.map(({ endpoint, x, y }) => <g key={endpoint.id} role="button" tabIndex={0} aria-label={`展开 ${endpoint.label} 的关系`} className="network-graph-node" onClick={() => pick(endpoint)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pick(endpoint); } }}><rect x={x} y={y} width="154" height="54" rx="7"/><text x={x + 77} y={y + 24} textAnchor="middle">{shorten(endpoint.label, 11)}</text><text className="network-graph-status" x={x + 77} y={y + 42} textAnchor="middle">{endpoint.status === 'active' ? '查看关系' : endpoint.status === 'retracted' ? '对象已撤回' : '资料缺失'}</text></g>)}</svg><p>箭头表示有方向的关系；信念、计划等非事实依据会标明类别。“同线参与 / 相关事件 / 人物认知”表示共同关联。＊表示记录或端点已撤回、依据变化或缺失。完整含义与各条状态见文字列表。</p></div>;
}
function TimeDetails({ label, time }: { label: string; time: NetworkTimeView }) {
  return <div className="network-time-details"><p>{label}：{temporalLabel(time)}</p>{'expression' in time && !['unknown', 'uncertain'].includes(time.kind) ? <p className="network-small">时间用语：{time.expression}</p> : null}{'frame' in time && time.frame ? <p className="network-small">本段时间参照：{time.frame.worldId} / {time.frame.axisId} · {time.frame.coordinateSystem}</p> : null}</div>;
}
function SupportDetails({ item, read, compact = false }: { item: NetworkBrowseItem; read: ReadSource; compact?: boolean }) {
  const support = item.support, exact = support.exact;
  if (support.status === 'not-applicable') return null;
  const holder = exact?.holder ? item.endpoints.find(endpoint => endpoint.id === exact.holder) : undefined;
  const selection = item.timeSelection;
  const groupLabels = { positioned: '同参照的已知起点', timeless: '无时限规则，未排入时点', uncertain: '时间未确定', incomparable: '不同时间参照，不可比较', missing: '未标注时间或缺少支持' };
  const relationLabels = { match: '所选时点相符', outside: '在所选时点之外', uncertain: '所选时点尚不确定', incomparable: '无法与所选时点比较' };
  return <details className="network-support" open={!compact}><summary><span className={`network-badge ${support.status === 'current' ? '' : 'warning'}`}>{supportNames[support.status]}</span>{exact ? ` · ${layerLabels[exact.layer]} · ${temporalLabel(exact.time)}` : ''}{selection ? <span className="network-time-selection"> · {selection.relation ? relationLabels[selection.relation] : groupLabels[selection.group]}{selection.coordinate === undefined ? '' : ` · 已知起点 ${selection.coordinate}`}</span> : null}</summary>
    {support.status !== 'current' ? <p className="warning">{support.status === 'stale' ? '该依据后来有了新解释。下面只展示这条记录当时引用的版本，不视作当前有效事实。' : support.status === 'retracted' ? '该依据已被撤回，旧解释仅供查证。' : '无法取得这条记录的确切支持，不补写推断。'}</p> : null}
    {exact ? <><p><strong>{exact.subject}</strong> · {exact.value}</p>{exact.holder ? <p>认知持有者：{holder?.label ?? '未返回的对象'}{holder?.status === 'retracted' ? '（对象已撤回）' : ''}</p> : null}<TimeDetails label={exact.layer === 'knowledge' || exact.layer === 'belief' ? '认知存在的时期' : '依据所述时期'} time={exact.time}/>{exact.about ? <TimeDetails label="认知/意图谈到的时期" time={exact.about}/> : null}<p className="network-small">原支持来源章：{[...new Set(exact.evidence.map(source => source.chapter))].join('、') || '本页未返回'} · 与阅读记录章 {item.recordedChapter} 分开。</p><EvidenceLinks sources={exact.evidence} read={read} label="打开支持原文"/></> : null}
  </details>;
}
function OmittedDetails({ item }: { item: NetworkBrowseItem }) {
  const omitted = item.omitted;
  return omitted && (omitted.endpoints || omitted.evidence || omitted.supportEvidence) ? <p className="network-small warning">该项另有 {omitted.endpoints} 个端点、{omitted.evidence} 处记录依据、{omitted.supportEvidence} 处支持依据未在本页返回。</p> : null;
}
function EvidenceLinks({ sources, read, label = '打开记录原文' }: { sources: NetworkSourceRef[]; read: ReadSource; label?: string }) {
  return <div className="network-evidence-links">{sources.map((source, index) => <button key={`${source.revisionId}:${source.start}:${index}`} onClick={() => read(source)} title={source.preview}><FileText size={13}/>{label} · 第 {source.chapter} 章{sources.length > 1 ? ` · ${index + 1}` : ''}</button>)}</div>;
}
function SourceWindow({ fixed, source, close }: { fixed: FixedScope; source: NetworkSourceRef; close: () => void }) {
  const desk = useContext(AuthorDesk);
  const [offsets, setOffsets] = useState([0]), [index, setIndex] = useState(0);
  const result = useNetworkRequest<NetworkSourcePage>(fixed.projectId, 'source', { scope: fixed.input, scopeKey: fixed.scopeKey, source, offset: offsets[index], limit: 1200 });
  return <Modal title={`原文依据 · 第 ${source.chapter} 章`} close={close}><div className="network-source-window"><p className="network-small">来自这条记录引用的确切正文版本。后来的修订不会替换这里的原句。</p><p className="network-source-preview">{source.preview}{source.previewTruncated ? '…' : ''}</p>{result.error ? <RequestProblem message={result.error}/> : !result.data ? <p role="status">正在读取原文…</p> : <><div className="network-source-text"><mark>{result.data.text}</mark></div><p className="network-small">原文第 {result.data.start + 1}–{result.data.end} 个字符 · {result.data.truncated ? '本次只显示部分引文' : '本段已显示完整'}</p><div className="network-page-controls"><button disabled={index === 0} onClick={() => setIndex(value => value - 1)}>上一段引文</button><button disabled={result.data.nextOffset === null} onClick={() => { const next = result.data?.nextOffset; if (next !== undefined && next !== null) { setOffsets(values => [...values.slice(0, index + 1), next]); setIndex(index + 1); } }}>下一段引文</button>{desk && <button onClick={() => {
      const page = result.data;
      if (!page) return;
      close();
      desk.view({ source: source.revisionId, textHash: source.textHash, start: page.start, end: page.end, quote: page.text });
    }}>在章节中查看</button>}</div></>}<details className="network-source-identity"><summary>来源版本信息</summary><p>来源标识：{source.revisionId}</p><p>正文摘要：{source.textHash}</p><p>引用范围：{source.start}–{source.end}（按 Unicode 码点计数）</p></details></div></Modal>;
}
