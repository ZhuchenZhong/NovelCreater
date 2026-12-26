import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, RefreshCw } from 'lucide-react';
import type {
  BookRepairTargetDetail, BookRepairTargetDirectory, BookRepairTargetField, BookRepairTargetFieldPage,
  BookRepairTargetListItem, BookRepairTargetPlanningPage, BookRepairTargetRows, BookRepairTargetSelection,
  BookRepairTargetViewBinding, BookRepairTargetWorkPage,
} from '../../src/book-closure/repair-target-view-types';
import { api, messageOf } from './api';
import { number } from './labels';
import { usePage, Pager, PageState } from './book-review-pagination';
import { BookIssueVisualEvidence } from './BookIssueVisualEvidence';

const fieldPageSize = 1000;
const planningLabels = { 'not-started': '尚未开始规划', partial: '正在逐页规划', assessed: '章节安排已保存', unavailable: '暂不能形成方案' };
const pageLabels = { 'not-started': '尚未处理', pending: '等待结果采用', assessed: '规划结果已采用', unavailable: '暂不可用' };
const workLabels = { 'not-started': '尚未处理', pending: '等待结果采用', changed: '修改结果已采用', unchanged: '已采用 · 本页无需改动',
  satisfied: '本页核验通过', unresolved: '本页仍需修改', unavailable: '本页暂不可处理' };
const candidateLabels = { draft: '修改中的草稿', 'current-candidate': '当前候选稿', staged: '已保存的修订私稿', published: '当前正式正文', historical: '历史稿件' };
const manuscriptLabels = { 'not-started': '新稿尚未进入整书复评', 'in-progress': '新稿整书复评中', complete: '新稿已通过整书收束审查', 'needs-work': '新稿复评仍需处理' };

function query(path: string, values: Record<string, string | number>) {
  const params = new URLSearchParams(Object.entries(values).map(([key, value]) => [key, String(value)]));
  return `${path}${path.includes('?') ? '&' : '?'}${params}`;
}
function bindingQuery(binding: BookRepairTargetViewBinding) {
  return new URLSearchParams({ runId: binding.runId, finalResultId: binding.finalResultId, targetSetHash: binding.targetSetHash }).toString();
}
function bindDirectory(page: BookRepairTargetDirectory) { return page.snapshot ? bindingQuery(page.snapshot) : ''; }
function childPath(path: string, targetIndex: number, binding: BookRepairTargetViewBinding, suffix = '') {
  const [base, existing] = path.split('?');
  return `${base}/${targetIndex}${suffix}?${existing ? `${existing}&` : ''}${bindingQuery(binding)}`;
}
function useRead<T>(path: string, revision: number) {
  const [state, setState] = useState<{ path: string; value: T }>();
  const [error, setError] = useState<{ path: string; message: string }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    void api<T>(path, { signal: abort.signal }).then(value => {
      if (!abort.signal.aborted) { setState({ path, value }); setError(undefined); }
    }).catch(reason => { if (!abort.signal.aborted) setError({ path, message: messageOf(reason) }); });
    return () => abort.abort();
  }, [path, revision, retry]);
  return { value: state?.path === path ? state.value : undefined, error: error?.path === path ? error.message : '', retry: () => setRetry(value => value + 1) };
}
function Status({ value, label }: { value: string; label: string }) {
  return <span className="repair-targets-status" data-status={value}>{label}</span>;
}
function Selection({ selection }: { selection: BookRepairTargetSelection }) {
  return <p className="repair-targets-meta">
    {selection.round === null ? '本次终审的固定修订依据' : `第 ${selection.round} 轮的固定修订依据`}
    {selection.sourceCurrent ? ' · 对应当前稿本' : ' · 来源为历史稿本'}
    {selection.completionTaskId ? ` · ${selection.activeRepair ? '本轮是当前修订步骤' : '本轮不是当前修订步骤'} · ${manuscriptLabels[selection.manuscriptReview]}` : ''}
  </p>;
}

/** Human inspection only: all reads use a frozen final result and target root. */
export function RepairTargetsPanel({ path }: { path: string }) {
  const [open, setOpen] = useState(false), id = useId();
  return <div className="repair-targets">
    <button className="repair-targets-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
      {open ? <ChevronUp size={15}/> : <ChevronDown size={15}/>} {open ? '收起修订目标详情' : '查看完整修订目标'}
    </button>
    {open ? <div id={id}><TargetDirectory key={path} path={path}/></div> : null}
  </div>;
}
function TargetDirectory({ path }: { path: string }) {
  const [revision, setRevision] = useState(0), [selected, setSelected] = useState<number | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const result = usePage<BookRepairTargetListItem, BookRepairTargetDirectory>(path, revision, bindDirectory);
  const directory = result.page;
  return <section aria-label="完整修订目标" className="repair-targets-content">
    <div className="section-line"><h4>修订目标</h4><button onClick={() => setRevision(value => value + 1)}><RefreshCw size={14}/>刷新目标进度</button></div>
    <p className="form-hint">查看完整依据和已保存进度。浏览、翻页不会发起模型请求，也不会标记 Agent 已读或目标已解决。</p>
    <PageState error={result.error} retry={result.retry}>
      {!directory ? <p className="repair-targets-empty">正在读取修订目标…</p> : !directory.supported || !directory.snapshot ?
        <p className="repair-targets-empty">{directory.reason === 'legacy-review' ? '这份历史评审沿用旧版修订依据，请查看原有议题和意见记录。' : '终审尚未形成可查看的完整修订目标目录。'}</p> : <>
        <p className="repair-targets-meta">共 {number(directory.total)} 项 · 议题 {number(directory.issueCount)} 项 · 整书意见 {number(directory.concernCount)} 项</p>
        <Selection selection={directory.selection}/>
        {directory.items.length ? <div className="repair-targets-catalog">{directory.items.map(item => <article key={item.targetIndex} className="repair-targets-row" data-repair-target={item.targetIndex} aria-current={item.targetIndex === selected ? 'true' : undefined}>
          <div><h5>{item.targetIndex + 1}. {item.title}</h5><p className="repair-targets-meta">{item.kind === 'issue' ? '议题' : '整书意见'} · 规划已采用 {item.planning.adoptedPages} / {item.planning.pageCount} {item.planning.structure ? '个步骤' : '页'}</p>
            <Status value={item.planning.status} label={planningLabels[item.planning.status]}/>
            {item.planning.structure ? <p className="repair-targets-meta">新章分配：{item.planning.structure.outputChapters.join('、') || '暂无'}；删除旧稿 {item.planning.structure.deletedSourceCount} 份{item.planning.structure.deletedSourceCount ? item.planning.structure.deletionVerified ? ' · 删除核验已采用' : ' · 删除尚待核验' : ''}</p> : null}
            <p className="repair-targets-meta">摘要 · {item.excerpt}</p>
          </div>
          <button onClick={event => { opener.current = event.currentTarget; setSelected(item.targetIndex); }} aria-label={`查看目标 ${item.targetIndex + 1} 详情`}>查看详情</button>
        </article>)}</div> : <p className="repair-targets-empty">这份目录没有待处理目标。</p>}
        <Pager page={directory} offset={result.offset} previousOffset={result.previousOffset} change={value => { setSelected(null); result.setOffset(value); }} label="修订目标目录分页"/>
        {selected !== null ? <TargetDetail key={`${directory.snapshot.targetSetHash}:${selected}`} path={childPath(path, selected, directory.snapshot)} basePath={path}
          targetIndex={selected} binding={directory.snapshot} revision={revision} close={() => { setSelected(null); opener.current?.focus(); }}/> : null}
      </>}
    </PageState>
  </section>;
}
function TargetDetail({ path, basePath, targetIndex, binding, revision, close }: {
  path: string; basePath: string; targetIndex: number; binding: BookRepairTargetViewBinding; revision: number; close: () => void;
}) {
  const detail = useRead<BookRepairTargetDetail>(path, revision);
  const [tab, setTab] = useState<'body' | 'planning' | 'work'>('body');
  const section = useRef<HTMLElement | null>(null), loadedIndex = detail.value?.target.targetIndex;
  useEffect(() => {
    if (loadedIndex !== undefined) { section.current?.focus({ preventScroll: true }); section.current?.scrollIntoView({ block: 'start' }); }
  }, [loadedIndex]);
  return <section ref={section} tabIndex={-1} className="repair-targets-detail" aria-label="修订目标详情" data-repair-target-detail={targetIndex}>
    <div className="section-line"><h4>目标 {targetIndex + 1}{detail.value ? ` · ${detail.value.target.title}` : ''}</h4><button onClick={close}>关闭详情</button></div>
    <PageState error={detail.error} retry={detail.retry}>
      {detail.value ? <>
        <Selection selection={detail.value.selection}/>
        {detail.value.target.identity.kind === 'issue' ? <BookIssueVisualEvidence projectId={detail.value.snapshot.projectId} taskId={detail.value.snapshot.taskId}
          issue={detail.value.target.identity}/> : null}
        <nav className="segmented book-review-tabs" aria-label="目标详情内容">
          <button className={tab === 'body' ? 'active' : ''} aria-pressed={tab === 'body'} onClick={() => setTab('body')}>完整依据</button>
          <button className={tab === 'planning' ? 'active' : ''} aria-pressed={tab === 'planning'} onClick={() => setTab('planning')}>章节安排</button>
          <button className={tab === 'work' ? 'active' : ''} aria-pressed={tab === 'work'} onClick={() => setTab('work')}>修改与核验</button>
        </nav>
        {tab === 'body' ? <TargetFields path={childPath(basePath, targetIndex, binding, '/field')} fields={detail.value.fields} revision={revision}/>
          : tab === 'planning' ? <TargetPlanning path={childPath(basePath, targetIndex, binding, '/planning')} revision={revision}/>
          : <TargetWork path={childPath(basePath, targetIndex, binding, '/work')} revision={revision}/>}
      </> : <p className="repair-targets-empty">正在读取目标详情…</p>}
    </PageState>
  </section>;
}
function TargetFields({ path, fields, revision }: { path: string; fields: BookRepairTargetField[]; revision: number }) {
  const [selected, setSelected] = useState('');
  const current = fields.find(field => field.field === selected) ?? fields.find(field => field.field === 'question' || field.field === 'detail') ?? fields[0];
  return <section className="repair-targets-field" aria-label="完整目标依据">
    <p className="form-hint">以下按字段展示完整保存内容，长字段可逐页读取。这里只展示此项意见的依据，不代表整本小说原文。</p>
    {current ? <>
      <label>选择正文或证据<select value={current.field} onChange={event => setSelected(event.target.value)}>{fields.map(field =>
        <option key={field.field} value={field.field}>{field.label} · {number(field.totalCodePoints)} 字符</option>)}</select></label>
      <FieldText key={current.field} path={query(path, { field: current.field })} field={current} revision={revision}/>
    </> : <p className="repair-targets-empty">没有可展示的目标字段。</p>}
  </section>;
}
function FieldText({ path, field, revision }: { path: string; field: BookRepairTargetField; revision: number }) {
  const [offset, setOffset] = useState(0);
  const result = useRead<BookRepairTargetFieldPage>(query(path, { offset, limit: fieldPageSize }), revision), page = result.value;
  return <PageState error={result.error} retry={result.retry}>
    {page ? <>
      <h5>{page.label}</h5>
      {field.field.endsWith('.quote') ? <blockquote><p className="repair-targets-text">{page.text || '此字段为空。'}</p>
        {field.evidence ? <footer className="repair-targets-meta">{field.evidence.chapter === null ? '当时的来源片段' : `第 ${field.evidence.chapter} 章`} · 第 {number(field.evidence.start + 1)}–{number(field.evidence.end)} 字符</footer> : null}
      </blockquote> : field.field.endsWith('.source') ? <><p className="form-hint">以下是该引文的来源记录，不是引文正文。</p><pre className="repair-targets-text repair-targets-source">{page.text}</pre></> : <p className="repair-targets-text">{page.text || '此字段为空。'}</p>}
      <nav className="book-review-pager" aria-label="目标正文字段分页">
        <button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - fieldPageSize))}>上一页</button>
        <span>{page.totalCodePoints ? `${number(page.offset + 1)}–${number(page.offset + [...page.text].length)}` : '0'} / 共 {number(page.totalCodePoints)} 字符</span>
        <button disabled={page.nextOffset === null} onClick={() => { if (page.nextOffset !== null) setOffset(page.nextOffset); }}>下一页</button>
      </nav>
    </> : <p className="repair-targets-empty">正在读取完整字段…</p>}
  </PageState>;
}
function TargetPlanning({ path, revision }: { path: string; revision: number }) {
  const result = usePage<BookRepairTargetPlanningPage, BookRepairTargetRows<BookRepairTargetPlanningPage>>(path, revision);
  return <section aria-label="目标章节安排"><p className="form-hint">每条记录对应实际目标页。规划结果已采用，才计入章节安排；规划完成不表示正文已经修改。</p>
    <PageState error={result.error} retry={result.retry}>
      {result.page ? <>
        <div className="book-review-records">{result.page.items.map(item => <article key={item.pageIndex} data-planning-page={item.pageIndex}>
          <h5>{item.structure ? `${item.structure.phase === 'assignment' ? '结构输出分配' : item.structure.phase === 'deletion-verification' ? '删除核验' : '原件阅读'} · 步骤 ${item.pageIndex + 1}` : `依据第 ${item.pageIndex + 1} 页`} · <Status value={item.status} label={pageLabels[item.status]}/></h5>
          {item.summary ? <p className="repair-targets-text">{item.summary}</p> : <p className="form-hint">尚无已采用的规划判断。</p>}
          {item.structure?.outputs.map(output => <details className="book-review-finding" key={output.nodeId} open>
            <summary>新第 {output.chapter} 章 · 结构输出</summary><p className="repair-targets-text">{output.instruction}</p>
            <ul>{output.criteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ul>
          </details>)}
          {item.structure?.deletedSourceIds.length ? <p>分配到 {item.structure.deletedSourceIds.length} 份旧稿的删除处理；是否消除问题须另看删除核验。</p> : null}
          {item.structure?.phase === 'deletion-verification' ? <p>{item.structure.supported === true ? '该页删除理由已获支持；整份方案与新稿仍须通过各自检查。' : item.structure.supported === false ? '删除理由未获支持，问题仍未解决。' : '尚未采用删除判断。'}</p> : null}
          {item.actions.map((action, index) => <details className="book-review-finding" key={index} open>
            <summary>{action.startChapter === action.endChapter ? `第 ${action.startChapter} 章` : `第 ${action.startChapter}–${action.endChapter} 章`} · 修改安排 {index + 1}</summary>
            <p className="repair-targets-text">{action.instruction}</p><strong>验收条件</strong><ul>{action.criteria.map((criterion, n) => <li key={n}>{criterion}</li>)}</ul>
          </details>)}
          {item.status === 'unavailable' ? <p className="warning">此页尚不能形成可执行方案，完整目标仍保留。</p> : null}
        </article>)}</div>
        {!result.page.items.length ? <p className="repair-targets-empty">尚无此目标的章节安排。</p> : null}
        <Pager page={result.page} offset={result.offset} previousOffset={result.previousOffset} change={result.setOffset} label="目标规划记录分页"/>
      </> : <p className="repair-targets-empty">正在读取章节安排…</p>}
    </PageState>
  </section>;
}
function TargetWork({ path, revision }: { path: string; revision: number }) {
  const result = usePage<BookRepairTargetWorkPage, BookRepairTargetRows<BookRepairTargetWorkPage>>(path, revision);
  return <section aria-label="目标修改与核验"><p className="form-hint">修改与核验分别记录。核验只适用于所列候选稿与尝试；历史尝试的已通过页不会拼入当前尝试。候选稿通过也不等于已发布或新稿终审通过。</p>
    <PageState error={result.error} retry={result.retry}>
      {result.page ? <>
        <div className="book-review-records">{result.page.items.map(item => <article key={`${item.passId}:${item.actionIndex}:${item.pageIndex}`} data-work-page={item.pageIndex}>
          <h5>第 {item.chapter} 章 · {item.stage === 'apply' ? '修改' : '候选稿核验'} · 第 {item.revisionPass + 1} 次处理</h5>
          {item.stage === 'verify' ? <p className="repair-targets-meta">{item.attempt === 0 ? '首次核验' : `第 ${item.attempt} 次重新核验`} · {item.isCurrentAttempt ? '当前核验尝试' : '历史核验尝试'}</p> : null}
          <p className="repair-targets-meta">修改安排 {item.actionIndex + 1} · 依据第 {item.pageIndex + 1} 页 · {candidateLabels[item.candidateRole]}</p>
          <Status value={item.status} label={workLabels[item.status]}/>
          {item.stage === 'verify' && !item.isCurrentCandidate && item.candidateRole === 'historical' ? <p className="form-hint">这条核验属于历史候选稿，不计作当前候选稿已通过。</p> : null}
          <p className="repair-targets-meta">此目标在本次处理已采用 {number(item.adoptedPages)} / {number(item.requiredPages)} 页 · {item.passComplete ? '本次处理记录齐全' : '本次处理尚未结束'}</p>
          {item.summary ? <p className="repair-targets-text">{item.summary}</p> : null}
          {item.findings.length ? <><strong>仍需核对的内容</strong><ul>{item.findings.map((finding, n) => <li key={n}>{finding}</li>)}</ul></> : null}
          {item.status === 'unavailable' ? <p className="warning">{item.stage === 'verify' && !item.isCurrentAttempt ? '此不可用判断保留在历史尝试中，当前结果请查看最新核验尝试。' : '已保存不可用判断；普通继续不会自动清除它。'}</p> : null}
          {item.candidateId ? <details><summary>对应稿件记录</summary><p className="repair-targets-meta">稿件编号 · {item.candidateId}</p><p className="repair-targets-meta">{item.candidateRole === 'published' ? '这一版是当前正式正文。' : item.candidateRole === 'staged' ? '这一版已保存在修订工作中，尚未作为当前正式正文发布。' : '此记录本身不代表正式正文已发布。'}</p></details> : null}
        </article>)}</div>
        {!result.page.items.length ? <p className="repair-targets-empty">尚无此目标的修改或核验记录。章节安排不会自动计作修改完成。</p> : null}
        <Pager page={result.page} offset={result.offset} previousOffset={result.previousOffset} change={result.setOffset} label="目标修改核验记录分页"/>
      </> : <p className="repair-targets-empty">正在读取修改与核验记录…</p>}
    </PageState>
  </section>;
}
