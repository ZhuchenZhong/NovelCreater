import { EvidenceLink } from './primitives';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { BookOpen, Pause, Play, RefreshCw, ReceiptText, Square } from 'lucide-react';
import { api, messageOf } from './api';
import { number, time } from './labels';
import { BudgetFields, readBudget } from './WritingControl';
import type { Budget, FullConnection as Connection, ProjectDetail } from './types';
import { createReview, reviewAction, reviewPath } from './book-review-api';
import type { BookReviewTask, BookReviewUnit, ReviewDetail, ReviewRequest, StoredBookReviewAssessment } from './book-review-api';
import type { ClosureIssueVersion } from '../../src/book-closure/ledger-types';
import type { BookRepairPlanningProgress } from '../../src/book-closure/repair-planning-persistence';
import './book-review.css';
import { BookCompletion } from './BookCompletion';
import { RepairTargetsPanel } from './RepairTargetsPanel';
import { BookIssueVisualEvidence } from './BookIssueVisualEvidence';
import { usePage, Pager, PageState } from './book-review-pagination';

type ReviewDetailWithPlanning = ReviewDetail & { repairPlanning?: BookRepairPlanningProgress | null };
const views = { 'reader-sequential': '读者视角 · 正文', 'author-audit': '作者视角 · 设定与要求' };
const findingKinds = { 'reader-promise': '阅读期待', continuity: '连续性', character: '人物', language: '语言', ending: '结尾', other: '其他观察' };
const sourceKinds = { obligation: '本段提出的要求', context: '背景材料', historical: '历史记录', unsupported: '依据不足', unavailable: '尚不能判断' };
const aggregateReasons: Record<string, string> = {
  CLOSURE_ISSUES_OPEN: '仍有议题需要处理。', CLOSURE_ISSUES_UNAVAILABLE: '仍有议题缺少可作判断的依据。',
  CLOSURE_REVIEW_CONCERNS_UNRESOLVED: '整书综合发现的新问题尚待续写或修订。',
  CLOSURE_REVIEW_FINDINGS_UNRESOLVED: '部分审读意见尚未得到有效处理。',
  CLOSURE_REVIEW_UNAVAILABLE: '部分综合判断仍不能确定。', CLOSURE_UNAVAILABLE: '当前材料不足以作出完整判断。',
  CLOSURE_NEEDS_WRITING: '需要继续写作后再审查。', CLOSURE_NEEDS_REVISION: '需要修订既有稿后再审查。',
  CLOSURE_INVENTORY_INCOMPLETE: '材料来源尚未完整评述。', CLOSURE_COVERAGE_INCOMPLETE: '审读覆盖尚未完整。',
  CLOSURE_BASIS_CHANGED: '正文或设定已经变化。',
};
function aggregateLabel(value: ReviewDetail['aggregate'], current: boolean) {
  if (!value?.finalResultId) return '整书综合尚未完成';
  if (!current || !value.current) return '历史整书判断 · 已过期';
  if (value.finalVerdict === 'complete') return value.gateAllowed === true ? '本稿已通过 Agent 收束审查' : '收束审查尚未通过';
  return value.finalVerdict === 'needs-writing' ? '需要继续写作' : value.finalVerdict === 'needs-revision' ? '需要修订既有稿' : '整书判断暂不可用';
}
function requestStage(item: ReviewRequest) {
  if (item.purpose === 'book-repair-plan') return '修订方案规划';
  if (item.purpose === 'book-reduce') return '整书归并';
  if (item.purpose === 'book-reconcile') return '交叉核对';
  return item.stage === 'final-review' ? '最终评审' : item.stage === 'issue-review' ? '议题核查' : item.stage === 'synthesis' ? '材料综合' : '分段评阅';
}
const reasons: Record<string, string> = {
  'material-impact-evidence-ready': '材料变更的影响审查已保存，由材料更新继续安排改纲或正文修订。这不是整书定稿结论。',
  'review-recovery-unavailable': '已有成功请求缺少完整的恢复依据，已停止重复请求。原始结果和费用保留。',
  BOOK_VISUAL_REQUIREMENT_DESCRIPTION_REQUIRED: '这张必需参考图没有明确的作者要求，无法核查；请补充要求并在创作设计中采用相应材料版本。',
  'leaf-review-finished': '分段评阅已结束，发现的问题已登记。继续审读可以逐项查找和核对跨章节证据。',
  'issue-review-finished': '已完成本轮登记问题的核查，结论与原文依据已保存。这些结论仅覆盖已登记的问题，尚未完成全书综合评判或正文修订。',
  'book-review-passed': '本轮最终判断已保存。请以下方与当前稿绑定的整书判断和校验结果为准。',
  'book-needs-writing': '本轮整书判断建议继续写作。已有判断已保存，补写后需要对新稿重新审查。',
  'book-needs-revision': '本轮整书判断建议修订既有稿。已有判断已保存，修改后需要对新稿重新审查。',
  'book-review-unavailable': '本轮未得到可通过的收束结论。请查看整体判断与尚未满足的条件。',
  'review-context-limit': '当前问题或回读范围达到本轮处理上限，已保存现有记录，尚不能继续作出完整判断。',
  'review-original-invalid': '评审原件包含无法处理的字符。原始记录与费用已保留，需要重新审读当前稿本。',
  'book-repair-planning-incomplete': '审读已保存，修订意见尚未全部分配到具体章节。继续后将从已保存的进度规划。',
  'book-repair-planning-unavailable': '部分修订意见还无法形成具体修改方案，完整意见与用量已保留。',
  BOOK_REPAIR_WORK_INCOMPLETE: '当前候选稿尚未完成全部修订目标及检查，不能据此认定修订结束。评审依据与已保存稿件保留。',
  'review-budget-reached': '已达到本任务的固定预算。累计请求与意见已保存，暂停或恢复不会重置预算。',
  'review-usage-unknown': '上次请求用量未知，已按预算策略停止。可在费用中心查看记录。',
  'review-unit-unavailable': '有一个片段暂时无法评阅。已保存的局部意见可查阅，尚不能据此完成全书评审。',
  'review-provider-failed': '本次评阅请求未完成。检查连接后，可从未完成的单元继续。',
  'review-work-pending': '此前的审读步骤尚未完成，需要先继续该步骤。',
  'review-connection-unavailable': '模型连接暂不可用，请检查或重新选择本机连接。',
  'review-accounting-unavailable': '本次用量尚未完成结算，记录已保留。请先查看费用中心。',
  'review-capacity': '当前工作区容量校验未通过，已停止新的请求。已有意见仍可查看。',
  'review-interrupted': '运行已中断，已保存的评阅进度和用量会保留。',
  'review-connection-paused': '连接已暂停。重新连接后，可以继续未完成的单元。',
  'application-closed': '应用关闭时停止了审读。重新选择连接后可以继续。',
  'backup-restored': '审读已从备份恢复。继续前需要确认本机模型连接；历史用量不会清零。',
  'project-archived': '小说归档时停止了审读。取消归档后可继续。',
  'user-paused': '已暂停审读。已保存意见与用量保留，可稍后继续。',
  'user-cancelled': '已取消审读，历史意见与用量保留。',
};
function stateLabel(task: BookReviewTask, active = false) {
  if (!task.current || task.status === 'stale') return '来源已变化';
  if (task.reason === 'material-impact-evidence-ready') return '材料影响审查已保存';
  if (task.reason === 'leaf-review-finished') return '等待跨段汇总';
  if (task.reason === 'issue-review-finished') return '等待全书综合';
  if (task.reason === 'book-repair-planning-incomplete') return '修订方案尚未完整';
  if (task.reason === 'book-repair-planning-unavailable') return '修订方案需要处理';
  if (task.reason === 'BOOK_REPAIR_WORK_INCOMPLETE') return '修订尚未完成';
  if (['book-review-passed', 'book-needs-writing', 'book-needs-revision', 'book-review-unavailable'].includes(task.reason ?? '')) return '评审结果已保存';
  if (active && task.status !== 'running' && task.status !== 'queued') return '正在停止';
  return ({ queued: '等待开始', running: '正在评阅', paused: '已暂停', blocked: '需要处理', stale: '来源已变化', cancelled: '已取消' })[task.status];
}
function connectionLabel(connection: Connection) {
  return `${connection.displayName} · ${connection.kind === 'chatgpt' ? 'ChatGPT 套餐' : connection.kind === 'copilot' ? 'Copilot 订阅' : connection.profile.preset === 'openrouter' ? 'OpenRouter' : 'API'}`;
}

export default function BookReview({ projectId, chapters, jobs, connections, readOnly, settings, billing, completionBilling, materialUpdate, writing, refresh, focusTaskId }: {
  projectId: string; chapters: ProjectDetail['chapters']; jobs: ProjectDetail['jobs']; connections: Connection[]; readOnly: boolean; settings: () => void; billing: (taskId: string) => void; completionBilling: (taskId: string) => void; materialUpdate: (taskId: string) => void; writing: (id: string) => void; refresh: () => void; focusTaskId?: string;
}) {
  const [selected, setSelected] = useState(focusTaskId ?? ''), [revision, setRevision] = useState(0), [formKey, setFormKey] = useState(0);
  const [newReviewOpen, setNewReviewOpen] = useState(false);
  const history = usePage<BookReviewTask>(reviewPath(projectId), revision);
  const taskId = selected || history.page?.items[0]?.id;
  const usable = connections.filter(connection => connection.kind !== 'api' || connection.hasCredential);
  return <section className="page-padding book-review" aria-label="整本审读">
    <div className="section-line"><div><h2>整本审读</h2><p className="muted">固定这一版正文与设定，Agent 逐段评阅、综合材料，再核查跨章问题。</p></div><button onClick={() => setRevision(value => value + 1)}><RefreshCw size={15}/>刷新审读</button></div>
    <p className="book-review-boundary">Agent 分别保存片段意见、来源分类、议题核查与整书判断。分段评阅完成不能据此认定整书已定稿；只有最终评审与来源校验均通过，才标记本稿通过收束审查。</p>
    <BookCompletion key={projectId} projectId={projectId} connections={connections} readOnly={readOnly} hasChapters={chapters.length > 0} jobs={jobs} revision={revision} settings={settings} refresh={refresh} writing={writing} billing={completionBilling} review={id => { setSelected(id); setRevision(value => value + 1); }}/>
    <details className="book-review-new" open={newReviewOpen} onToggle={event => setNewReviewOpen(event.currentTarget.open)}><summary>发起新的整本审读</summary><ReviewForm key={formKey} connections={usable} readOnly={readOnly || !chapters.length} settings={settings} start={async input => {
      const result = await createReview(projectId, input); setSelected(result.task.id); setRevision(value => value + 1); setFormKey(value => value + 1);
    }}/>{!chapters.length ? <p className="form-hint">先写作或导入正式正文，再开始审读。</p> : null}{readOnly ? <p className="form-hint">小说已归档，历史记录仍可查阅。</p> : null}</details>
    <PageState error={history.error} retry={history.retry}>{history.page ? history.page.total ? <div className="book-review-history"><label>审读历史<select aria-label="选择审读任务" value={taskId ?? ''} onChange={event => setSelected(event.target.value)}>{selected && !history.page.items.some(item => item.id === selected) ? <option value={selected}>当前所选审读</option> : null}{history.page.items.map(task => <option key={task.id} value={task.id}>{time(task.createdAt)} · {stateLabel(task)} · {task.basis.reading.chapterCount} 章</option>)}</select></label><Pager page={history.page} offset={history.offset} change={value => { setSelected(''); history.setOffset(value); }} label="审读历史分页"/></div> : <p className="muted">尚无整本审读记录。</p> : <p className="muted">正在读取审读历史…</p>}</PageState>
    {taskId ? <ReviewTask key={taskId} projectId={projectId} taskId={taskId} revision={revision} connections={usable} readOnly={readOnly} chapters={chapters} settings={settings} billing={() => billing(taskId)} materialUpdate={materialUpdate} changed={() => setRevision(value => value + 1)}/> : null}
  </section>;
}
function ReviewForm({ connections, readOnly, settings, start, runtimeBudget }: {
  connections: Connection[]; readOnly: boolean; settings: () => void;
  start: (input: { requestId: string; connectionId: string; budget: Budget }) => Promise<void>; runtimeBudget?: Budget;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const requestId = useRef(crypto.randomUUID()), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy || readOnly) return;
    const data = new FormData(event.currentTarget); setBusy(true); setError('');
    try { await start({ requestId: requestId.current, connectionId: String(data.get('connectionId')), budget: runtimeBudget ?? readBudget(data) }); }
    catch (reason) { if (mounted.current) setError(messageOf(reason)); }
    finally { if (mounted.current) setBusy(false); }
  }
  return <form className="stack-form book-review-form" onSubmit={submit}><fieldset disabled={busy || readOnly}>
    {connections.length ? <label>审读模型<select name="connectionId">{connections.map(connection => <option key={connection.id} value={connection.id}>{connectionLabel(connection)}</option>)}</select></label> : <p className="muted">先添加可用的 API、OpenRouter、ChatGPT 或 Copilot 连接。</p>}
    {runtimeBudget ? <p className="form-hint">沿用原预算：{number(runtimeBudget.maxRequests)} 次请求{runtimeBudget.maxTotalTokens ? `，${number(runtimeBudget.maxTotalTokens)} 已知 token 软阈值` : ''}。历史请求累计计入，不重新计数。</p> : <><BudgetFields/><p className="form-hint">分段评阅与后续核查共用这份固定预算，失败与取消的请求也计入；达到上限后停止。</p></>}
    <button className="primary" disabled={!connections.length || busy || readOnly}><Play size={15}/>{busy ? '正在提交…' : runtimeBudget ? '按原预算继续审读' : '开始审读与核查'}</button>
  </fieldset>{!connections.length ? <button type="button" onClick={settings}>配置模型连接</button> : null}{error ? <p className="error-text" role="alert">{error}</p> : null}</form>;
}
function ReviewTask({ projectId, taskId, revision, connections, readOnly, chapters, settings, billing, materialUpdate, changed }: {
  projectId: string; taskId: string; revision: number | string; connections: Connection[]; readOnly: boolean; chapters: ProjectDetail['chapters']; settings: () => void; billing: () => void; materialUpdate: (taskId: string) => void; changed: () => void;
}) {
  const [detail, setDetail] = useState<ReviewDetailWithPlanning>(), [error, setError] = useState(''), [epoch, setEpoch] = useState(0);
  const [busy, setBusy] = useState(false), [resume, setResume] = useState(false), [cancel, setCancel] = useState(false);
  const [tab, setTab] = useState<'assessments' | 'issues' | 'units' | 'requests'>('assessments');
  const mounted = useRef(true), mutation = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    const abort = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      const started = mutation.current;
      try {
        const value = await api<ReviewDetailWithPlanning>(reviewPath(projectId, taskId), { signal: abort.signal });
        if (!abort.signal.aborted && started === mutation.current) { setDetail(value); setError(''); }
      } catch (reason) { if (!abort.signal.aborted && started === mutation.current) setError(messageOf(reason)); }
      finally { if (!abort.signal.aborted) timer = setTimeout(() => { void read(); }, 2500); }
    }
    void read(); return () => { abort.abort(); clearTimeout(timer); };
  }, [projectId, taskId, revision, epoch]);
  async function action(kind: 'pause' | 'cancel' | 'resume', input?: { connectionId: string; budget: Budget }) {
    if (busy || readOnly || detail?.bookCompletionTaskId || detail?.materialUpdateTaskId) return; mutation.current++; setBusy(true); setError('');
    try { await reviewAction(projectId, taskId, kind, input); if (mounted.current) { setResume(false); setCancel(false); changed(); } }
    catch (reason) { if (mounted.current) { setError(messageOf(reason)); throw reason; } }
    finally { if (mounted.current) { setBusy(false); setEpoch(value => value + 1); } }
  }
  if (!detail) return <PageState error={error} retry={() => setEpoch(value => value + 1)}><p className="muted">正在读取审读进度…</p></PageState>;
  const { task, progress, runtime, active, repairPlanning } = detail;
  const completionManaged = !!detail.bookCompletionTaskId;
  const materialManaged = !!detail.materialUpdateTaskId, managed = completionManaged || materialManaged;
  const finished = !!detail.aggregate?.finalResultId;
  const stale = !task.current || task.status === 'stale';
  const budget = runtime?.policy.budget;
  const stoppedByBudget = task.reason === 'review-budget-reached' || !!budget && (progress.usage.totalRequests >= budget.maxRequests || !!budget.maxTotalTokens && progress.usage.knownInputTokens + progress.usage.knownOutputTokens >= budget.maxTotalTokens);
  const canResume = !managed && !readOnly && !active && !stale && !finished && !stoppedByBudget && !progress.unavailableUnits && !['cancelled', 'stale'].includes(task.status);
  const recordRevision = [revision, epoch, progress.usage.totalRequests, progress.usage.pendingRequests, progress.assessedUnits, progress.unavailableUnits,
    detail.issues?.assessedIssues, detail.issues?.navigationRequests, detail.issues?.issueCount, detail.issues?.pageRequests, detail.issues?.needsEvidencePages,
    detail.sources?.classifiedSources, detail.sources?.partRequests, detail.sources?.reduceRequests,
    detail.aggregate?.reduceRequests, detail.aggregate?.reconcileRequests, detail.aggregate?.finalResultId,
    repairPlanning?.plannedTargets, repairPlanning?.unavailableTargets, repairPlanning?.pendingScopeId].join(':');
  return <section className="book-review-task" aria-label="所选审读任务" data-review-task={task.id}>
    <div className="section-line"><div><h3>{!stale && finished ? aggregateLabel(detail.aggregate, !stale) : stateLabel(task, active)}</h3><p className="muted">{time(task.createdAt)} 发起 · 固定 {number(task.basis.reading.chapterCount)} 章</p></div><button onClick={billing}><ReceiptText size={15}/>本次审读费用</button></div>
    {stale ? <p className="book-review-notice warning">正文或设定已变化。这份意见对应发起时的旧版本，不能继续用于当前版本的完成判定；可另建当前版本审读。</p> : null}
    {task.reason ? <p className="book-review-notice">{reasons[task.reason] ?? '任务已停止。请查看局部意见与请求记录，再决定是否继续。'}</p> : null}
    <div className="book-review-progress"><div><strong>{number(progress.assessedUnits)}</strong><span> / {number(progress.totalUnits)} 个单元已评阅</span></div><progress value={progress.assessedUnits} max={Math.max(1, progress.totalUnits)} aria-label="分段评阅进度"/><p className="form-hint">单元可能是半章、跨章正文或一页设定，不等于章节数。仅已保存的有效评阅计入；取回资料不计作已评阅。</p>{progress.unavailableUnits ? <p className="warning">{number(progress.unavailableUnits)} 个单元暂不可评阅。</p> : null}
      {progress.byView ? <div className="book-review-views">{(['reader-sequential', 'author-audit'] as const).map(view => <div key={view}><strong>{views[view]}</strong><p>{number(progress.byView[view].assessedUnits)} / {number(progress.byView[view].totalUnits)} 单元已评阅</p>{progress.byView[view].unavailableUnits ? <small>{number(progress.byView[view].unavailableUnits)} 个暂不可评阅</small> : null}</div>)}</div> : null}
    </div>
    {detail.sources ? <section className="book-review-notice" aria-label="材料综合进度"><strong>材料综合 · {number(detail.sources.classifiedSources)} / {number(detail.sources.sourceCount)} 个来源已保存分类</strong>
      <p>分片评述 {number(detail.sources.partRequests)} 次 · 依赖合并 {number(detail.sources.reduceRequests)} 次</p>
      <p className="form-hint">只统计已采用的记录。片段意见不计作完整来源分类，来源已分类也不代表其中的要求已经解决。</p>
      {detail.sources.unavailableSources ? <p className="warning">其中 {number(detail.sources.unavailableSources)} 个来源尚不能判断，已保留限制。</p> : null}
    </section> : null}
    {detail.issues ? <section className="book-review-notice" aria-label="议题核查进度"><strong>议题核查 {number(detail.issues.assessedIssues)} / {number(detail.issues.issueCount)} 项</strong>
      <p>已查找或回读 {number(detail.issues.navigationRequests)} 次{detail.issues.pageRequests !== undefined ? <> · 原件及证据页已评阅 {number(detail.issues.pageRequests)} 次</> : null}</p>
      {detail.issues.needsEvidencePages ? <p className="warning">{number(detail.issues.needsEvidencePages)} 页仍待补充依据。</p> : null}
      {detail.issues.unavailableIssues ? <p className="warning">{number(detail.issues.unavailableIssues)} 项本轮尚不能判断。</p> : null}
      <p className="form-hint">页评阅不计作议题判断完成；核查过的问题仍可能需要补写或修订。</p>
    </section> : null}
    {detail.aggregate ? <section className="book-review-notice" aria-label="整书判断"><strong>{aggregateLabel(detail.aggregate, !stale)}</strong>
      <p>整书归并 {number(detail.aggregate.reduceRequests)} 次 · 交叉核对 {number(detail.aggregate.reconcileRequests)} 次</p>
      {detail.aggregate.finalSummary ? <p>{detail.aggregate.finalSummary}</p> : <p className="form-hint">仅已采用的综合记录计入。分段与议题检查完成后，仍需要完整的整体判断。</p>}
      {detail.aggregate.gateAllowed === false && detail.aggregate.gateReasons.length ? <ul>{[...new Set(detail.aggregate.gateReasons.map(reason => aggregateReasons[reason] ?? '本轮来源或判断记录尚未满足完整校验条件。'))].map(reason => <li key={reason}>{reason}</li>)}</ul> : null}
      {finished ? <p className="form-hint">这是针对发起时固定稿件保存的 Agent 判断，未自动修改正文，也不代表人类读者的文学验收。正文或设定变化后，需要审查新版本。</p> : null}
    </section> : null}
    {repairPlanning?.required ? <section className="book-review-notice" aria-label="修订方案规划">
      <strong>{repairPlanning.ready ? '修订方案已保存' : repairPlanning.unavailableTargets ? '部分目标尚无可执行方案' : '修订方案尚未完整'}</strong>
      <p>{number(repairPlanning.plannedTargets)} / {number(repairPlanning.targetCount)} 项修订目标已形成章节修改安排</p>
      <progress value={repairPlanning.plannedTargets} max={Math.max(1, repairPlanning.targetCount)} aria-label="修订目标规划进度"/>
      {repairPlanning.unavailableTargets > 0 ? <p className="warning">{number(repairPlanning.unavailableTargets)} 项暂不能形成方案，仍保留在目录中。</p> : null}
      <p className="form-hint">只统计已采用的规划。可展开完整目标查看逐项依据与章节安排；规划完成后，正文仍需逐项修订、检查，并对新稿重新审读。</p>
      <RepairTargetsPanel path={`${reviewPath(projectId, taskId)}/repair-targets`}/>
    </section> : null}
    <div className="book-review-usage"><span>请求 {number(progress.usage.totalRequests)}{budget ? ` / ${number(budget.maxRequests)}` : ''}</span><span>已知输入 {number(progress.usage.knownInputTokens)} token</span><span>已知输出 {number(progress.usage.knownOutputTokens)} token</span>{progress.usage.pendingRequests ? <span>待结算 {number(progress.usage.pendingRequests)} 次</span> : null}{progress.usage.unknownRequests ? <span className="warning">用量未知 {number(progress.usage.unknownRequests)} 次</span> : null}</div>
    {completionManaged ? <p className="book-review-notice">此审读由上方的自动成书或修订任务统一控制。请在那里暂停、继续或取消；此处仍可查看评审记录与费用。</p> : null}
    <div>{materialManaged ? <p className="book-review-notice">此处只审查本次材料变更的影响，进度由材料更新统一控制。<button className="text-button" onClick={() => materialUpdate(detail.materialUpdateTaskId!)}>打开材料更新</button></p> : null}</div><div className="book-review-actions">{!managed && active && ['running', 'queued'].includes(task.status) ? <button disabled={busy || readOnly} onClick={() => { void action('pause').catch(() => {}); }}><Pause size={15}/>暂停审读</button> : canResume ? <button disabled={busy} onClick={() => setResume(value => !value)}><Play size={15}/>继续审读</button> : null}{!managed && !readOnly && !['cancelled', 'stale'].includes(task.status) && !finished ? <button className="subtle" disabled={busy} onClick={() => setCancel(true)}><Square size={13}/>取消审读</button> : null}</div>
    {stoppedByBudget && !finished ? <p className="form-hint">本次预算已用尽，当前任务不能再发起请求。已保存的意见和费用记录仍可查看。</p> : null}
    {cancel ? <div className="inline-confirm"><p>取消后停止此项审读，已保存意见和费用记录保留。</p><button disabled={busy} onClick={() => setCancel(false)}>保留审读</button><button className="danger" disabled={busy} onClick={() => { void action('cancel').catch(() => {}); }}>确认取消审读</button></div> : null}
    {resume && canResume ? <div className="book-review-resume"><h4>继续未完成的评阅</h4>{!runtime ? <p className="form-hint">本机执行配置尚未恢复。请重新选择连接并填写原任务预算；历史累计用量仍保留。</p> : null}<ReviewForm connections={connections} readOnly={busy} settings={settings} runtimeBudget={budget} start={input => action('resume', input)}/></div> : null}
    {error ? <p className="error-text" role="alert">{error}</p> : null}
    <nav className="segmented book-review-tabs" aria-label="审读记录"><button className={tab === 'assessments' ? 'active' : ''} onClick={() => setTab('assessments')}>局部意见</button><button className={tab === 'issues' ? 'active' : ''} onClick={() => setTab('issues')}>议题核查</button><button className={tab === 'units' ? 'active' : ''} onClick={() => setTab('units')}>评阅范围</button><button className={tab === 'requests' ? 'active' : ''} onClick={() => setTab('requests')}>请求记录</button></nav>
    {tab === 'assessments' ? <Assessments key={taskId} path={`${reviewPath(projectId, taskId)}/assessments`} revision={recordRevision} chapters={chapters}/> : tab === 'issues' ? <Issues key={taskId} projectId={projectId} taskId={taskId} path={`${reviewPath(projectId, taskId)}/issues`} revision={recordRevision} chapters={chapters}/> : tab === 'units' ? <Units key={taskId} path={`${reviewPath(projectId, taskId)}/units`} revision={0}/> : <Requests key={taskId} path={`${reviewPath(projectId, taskId)}/requests`} revision={recordRevision}/>}
  </section>;
}
function Units({ path, revision }: { path: string; revision: number | string }) {
  const query = usePage<BookReviewUnit>(path, revision);
  return <section aria-label="评阅范围"><p className="form-hint">以下是本次固定的资料范围。出现在清单中不表示模型已经读到或完成评阅。</p><PageState error={query.error} retry={query.retry}>{query.page ? <><div className="book-review-records">{query.page.items.map(unit => <article key={unit.id} data-review-unit={unit.id}><h4><BookOpen size={15}/>单元 {unit.ordinal + 1} · {views[unit.view]}</h4>{unit.prose ? unit.prose.ranges.map((range, index) => <p key={index}>第 {range.chapter} 章 · 第 {number(range.start + 1)}–{number(range.end)} 字符</p>) : <><p>设定清单第 {number((unit.inventory?.offset ?? 0) + 1)} 项起 · {number(unit.inventory?.itemIds.length ?? 0)} 项</p>{unit.inventory?.sourceParts?.some(part => part.role !== 'complete-source') ? <p className="form-hint">含来源分片或目录头；单片意见不能代表完整设定已经评阅。</p> : null}</>}</article>)}</div><Pager page={query.page} offset={query.offset} change={query.setOffset} label="评阅范围分页"/></> : <p className="muted">正在读取评阅范围…</p>}</PageState></section>;
}
function Assessments({ path, revision, chapters }: { path: string; revision: number | string; chapters: ProjectDetail['chapters'] }) {
  const query = usePage<StoredBookReviewAssessment>(path, revision);
  const chapterBySource = new Map(chapters.map(chapter => [chapter.candidateId, chapter.chapter]));
  return <section aria-label="局部评阅意见"><p className="form-hint">每份意见只针对当次提供的片段；没有提出问题，也不表示全书无问题。</p><PageState error={query.error} retry={query.retry}>{query.page ? <>{!query.page.items.length ? <p className="muted">尚无已保存的评阅意见。</p> : <div className="book-review-records">{query.page.items.map(item => <article key={item.id} data-review-assessment={item.id}><h4>{views[item.assessment.view]} · {item.assessment.status === 'assessed' ? '已评阅' : '暂不可评阅'}</h4><small>{time(item.createdAt)}</small><p className="book-review-summary">{item.assessment.summary}</p>{item.assessment.findings.map((finding, index) => <details key={index} className="book-review-finding"><summary>{finding.severity === 'concern' ? '需留意' : '观察'} · {findingKinds[finding.kind]} · {finding.statement}</summary>{finding.evidence.length ? finding.evidence.map((evidence, n) => <blockquote key={n}><p>{evidence.quote}</p><footer><EvidenceLink evidence={evidence} prose={item.assessment.view === 'reader-sequential' || chapterBySource.has(evidence.sourceId)}/>{chapterBySource.has(evidence.sourceId) ? `第 ${chapterBySource.get(evidence.sourceId)} 章` : item.assessment.view === 'reader-sequential' ? '当时的正文版本' : '当时提供的设定片段'} · 第 {number(evidence.start + 1)}–{number(evidence.end)} 字符</footer></blockquote>) : <p className="form-hint">这条局部观察未附原文引证。</p>}</details>)}{item.assessment.sourceAssessments.length ? <details className="book-review-finding"><summary>本页设定观察 · {item.assessment.sourceAssessments.length} 项</summary><p className="form-hint">这里是局部来源判断，尚不是完整作者要求的最终处置。</p>{item.assessment.sourceAssessments.map(source => <div key={source.itemId}><strong>{sourceKinds[source.disposition]}</strong><p>{source.reason}</p></div>)}</details> : null}</article>)}</div>}<Pager page={query.page} offset={query.offset} change={query.setOffset} label="局部意见分页"/></> : <p className="muted">正在读取评阅意见…</p>}</PageState></section>;
}
function Requests({ path, revision }: { path: string; revision: number | string }) {
  const query = usePage<ReviewRequest>(path, revision);
  return <section aria-label="审读请求记录"><p className="form-hint">请求成功不等于评阅意见已采用。费用和订阅用量请查看“本次审读费用”。</p><PageState error={query.error} retry={query.retry}>{query.page ? <>{query.page.items.length ? <div className="book-review-records">{query.page.items.map(item => <article key={item.id} data-review-request={item.id}><h4>{requestStage(item)} · {item.modelId} · {item.outcome ? ({ succeeded: '请求成功', failed: '请求失败', cancelled: '请求取消' })[item.outcome.status] : '等待结算'}</h4><small>{time(item.createdAt)}</small><p>{item.outcome?.usage.status === 'known' ? `输入 ${number(item.outcome.usage.inputTokens)} · 输出 ${number(item.outcome.usage.outputTokens)} token` : '用量尚未知晓'}</p></article>)}</div> : <p className="muted">尚无模型请求。</p>}<Pager page={query.page} offset={query.offset} change={query.setOffset} label="审读请求分页"/></> : <p className="muted">正在读取请求记录…</p>}</PageState></section>;
}
const issueDispositions = { open: '仍需处理', resolved: '已有解决依据', 'deliberately-open': '有意留白', 'not-an-obligation': '不构成叙事义务', superseded: '已被替代', unavailable: '暂不能判断' };
function Issues({ projectId, taskId, path, revision, chapters }: { projectId: string; taskId: string; path: string; revision: number | string; chapters: ProjectDetail['chapters'] }) {
  const query = usePage<ClosureIssueVersion>(path, revision), chapterBySource = new Map(chapters.map(chapter => [chapter.candidateId, chapter.chapter]));
  return <section aria-label="议题核查"><p className="form-hint">完整保留分段提出的问题，按最新核查结果显示。原文引用支持这项判断，不代表整本小说已经通过。</p><PageState error={query.error} retry={query.retry}>{query.page ? <>
    {!query.page.items.length ? <p className="muted">尚无已登记的议题。</p> : <div className="book-review-records">{query.page.items.map(issue => <article key={issue.issueId} data-review-issue={issue.issueId}>
      <h4>{issueDispositions[issue.disposition]} · {issue.title}</h4><p className="book-review-summary">{issue.question}</p>
      <details className="book-review-finding"><summary>查看判断与原文依据 · 第 {issue.version} 版</summary><p>{issue.version === 1 ? '此项来自分段观察，尚未完成跨章节核查。' : issue.rationale}</p>
        {issue.evidence.map((evidence, index) => <blockquote key={index}><p>{evidence.quote}</p><footer><EvidenceLink evidence={evidence} prose={evidence.kind === 'prose'}/>{evidence.kind !== 'prose' ? '当时引用的设定或作者说明' : chapterBySource.has(evidence.sourceId) ? `第 ${chapterBySource.get(evidence.sourceId)} 章` : '当时的正文版本'} · 第 {number(evidence.start + 1)}–{number(evidence.end)} 字符</footer></blockquote>)}
      </details><BookIssueVisualEvidence projectId={projectId} taskId={taskId} issue={{ issueId: issue.issueId, version: issue.version, hash: issue.hash }}/></article>)}</div>}<Pager page={query.page} offset={query.offset} change={query.setOffset} label="议题分页"/></> : <p className="muted">正在读取议题…</p>}</PageState></section>;
}
