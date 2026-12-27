import { useContext, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowUpRight, Play, Pause, Square, ArrowRight, Settings2, RotateCcw } from 'lucide-react';
import type { Budget, Connection, JobDetail, JobEvent, ProjectDetail, PublicJob } from './types';
import { api, messageOf, projectPath } from './api';
import { number, time, activityLabel, checkLabels, reasonLabel } from './labels';
import { Status } from './primitives';
import { StageChoices, StageUsage, WritingHint } from './WritingStages';
import { downloadText } from './author-desk';
import { AgentWorkspace, entryRef, type AgentTarget } from './WorkspacePanels';
import { ManageUsage } from './ManageUsage';
import { JobRecoveryPanel } from './JobRecovery';
import { ImportReviewControl } from './ImportReviewControl';
import { PlanningActivity } from './PlanningCoverage';
import { CreationRestart } from './CreationRestart';

export function WritingControl({ detail, jobDetail, showActivity, connections, allowFixture, refresh, selectJob, settings, extensions, billing, materialUpdate, structurePlan }: { detail: ProjectDetail; jobDetail: JobDetail | null; showActivity: boolean; connections: Connection[]; allowFixture: boolean; refresh: () => void; selectJob: (id: string) => void; settings: () => void; extensions: () => void; billing: () => void; materialUpdate: (taskId: string) => void; structurePlan: (taskId: string) => void }) {
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [cancelConfirm, setCancelConfirm] = useState(false); const [resuming, setResuming] = useState(false);
  const { visit } = useContext(AgentWorkspace);
  const saved = detail.writingPreferences;
  const [chapters, setChapters] = useState(saved?.targetChapters ?? 1);
  const usable = connections.filter(connection => connection.kind !== 'api' || connection.hasCredential);
  if (allowFixture) usable.push({ kind: 'api', id: 'fixture', revision: 0, displayName: '离线验证（模拟）', hasCredential: true, profile: { id: 'fixture', protocol: 'openai-responses', baseUrl: '', modelId: 'fixture' } });
  const unfinishedJob = detail.jobs.find(job => !['completed', 'cancelled'].includes(job.status));
  const requiresOpeningRestart = detail.creationSummary?.status === 'blocked'
    || !!detail.creationSummary?.round && detail.creationSummary.status === 'pending' && !unfinishedJob;
  const job = jobDetail?.job;
  const source = connections.find(connection => connection.id === jobDetail?.connectionId);
  const currentIsActive = !!jobDetail?.active;
  const isImport = job?.kind === 'import';
  const completionManaged = !!job?.bookCompletionTaskId;
  const materialManaged = !!job?.materialUpdateTaskId, structureManaged = !!job?.structurePlanTaskId;
  const managed = completionManaged || materialManaged || structureManaged;
  const canResume = !managed && (!isImport || !!jobDetail?.import?.configured) && !jobDetail?.recovery?.needsConfiguration && !!jobDetail?.recoverable && !detail.jobs.some(item => item.id !== job?.id && (item.status === 'running' || item.status === 'queued'));
  async function action(kind: 'pause' | 'cancel' | 'resume', budget?: Budget, pauseAfterChapter = false) {
    if (!job || managed) return; setBusy(true); setError('');
    try { await api(`${projectPath(detail.project.id)}/jobs/${encodeURIComponent(job.id)}/${kind}`, { method: 'POST', body: budget ? { budget, ...(pauseAfterChapter ? { pauseAfterChapter } : {}) } : {} }); if (mounted.current) { setResuming(false); setCancelConfirm(false); refresh(); } }
    catch (err) { if (mounted.current) setError(messageOf(err)); } finally { if (mounted.current) setBusy(false); }
  }
  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const data = new FormData(event.currentTarget); const budget = readBudget(data); setBusy(true); setError('');
    if (data.has('invalidStage')) { setBusy(false); setError('请重新选择不可用的模型。'); return; }
    const stages = { ...(data.get('planningId') ? { planningId: String(data.get('planningId')) } : {}),
      ...(data.get('reviewId') ? { reviewId: String(data.get('reviewId')) } : {}),
      ...(data.has('pauseAfterDesign') ? { pauseAfterDesign: true } : {}) };
    try { const result = await api<{ job: PublicJob }>(`${projectPath(detail.project.id)}/jobs`, { method: 'POST', body: { connectionId: String(data.get('connectionId')), targetChapters: Number(data.get('chapters')), budget, ...stages, ...(data.has('pauseAfterChapter') ? { pauseAfterChapter: true } : {}) } }); if (mounted.current) { selectJob(result.job.id); refresh(); } }
    catch (err) { if (mounted.current) setError(messageOf(err)); } finally { if (mounted.current) setBusy(false); }
  }
  if (detail.archive?.archived ?? detail.project.archive?.archived) return <aside className="inspector writing-control"><h2>小说已归档</h2><p className="muted">在“备份与归档”中取消归档后可继续写作。</p>{job?.structurePlanTaskId ? <button onClick={() => structurePlan(job.structurePlanTaskId!)}>打开结构改稿</button> : job?.materialUpdateTaskId ? <button onClick={() => materialUpdate(job.materialUpdateTaskId!)}>打开材料更新</button> : null}</aside>;
  return <aside className="inspector writing-control"><h2 className="sr-only">写作控制</h2>{job ? <section className="current-task"><div className="section-line"><h3>{job.revision?.selection ? '选段改稿' : job.kind === 'import' ? '导入稿件审查' : job.kind === 'revision' ? '修订任务' : '当前任务'}</h3>{job.kind === 'append' && job.status === 'completed' ? <span className="status status-completed"><i/>本批完成</span> : <Status job={job}/>}</div>{jobDetail?.connectionId && !source && !(allowFixture && jobDetail.connectionId === 'fixture') ? <p className="warning">已保存的写作连接不可用</p> : null}{job.revision?.selection ? <div className="writing-next">
      {jobDetail?.selection?.replacement
        ? detail.chapters.some(row => row.candidateId === jobDetail.selection?.source)
          ? <button className="text-button" onClick={() => visit('suggestion')}>查看第 {job.startChapter} 章的选段建议<ArrowUpRight size={13}/></button>
          : <button className="text-button" onClick={() => downloadText('第' + job.startChapter + '章-选段建议', jobDetail.selection!.replacement!)}>下载第 {job.startChapter} 章的旧版建议</button>
        : <span>第 {job.startChapter} 章 · {job.status === 'cancelled' ? '已取消' : '生成选段建议'}</span>}
    </div> : <><p className="task-progress"><strong>{job.completedChapters}</strong><span>/ {job.targetChapters} 章</span></p><progress value={job.completedChapters} max={job.targetChapters} aria-label="本次章节完成进度"/><p className="muted">{isImport && job.phase === 'draft' ? '准备来源章节' : activityLabel(job)} · 从第 {job.startChapter} 章开始</p>{job.kind === 'revision' ? <p className="form-hint">{job.revision?.status === 'published' ? '整批修订已发布，历史版本已保留。' : job.revision?.status === 'discarded' ? '修订已取消，原正式版本保持不变。' : '正在独立修订工作区复核后文，原正式版本保持可读。'}</p> : null}</>}{job.reason && job.reason !== 'selection-ready' ? <p className="reason-note">{reasonLabel(job.reason)}</p> : null}{jobDetail && <WritingHint detail={jobDetail}/>}{jobDetail?.creation?.state?.status === 'blocked' ? <p className="warning">开书设计已达到自动尝试或返修上限。材料保存在“规划”和“任务”中。{completionManaged ? '请到“整本审读”中的原自动成书任务，选择“修改要求并重新设计”；全程总预算与历史用量保留。' : materialManaged ? '请从所属材料更新任务处理，当前不支持单独重开其开书设计。' : '可在下方修改要求并重新设计；累计用量与预算保留。'}</p> : null}{completionManaged ? <p className="book-review-notice">由自动成书或修订任务统一控制。请在“整本审读”中暂停、继续或取消，总预算不会在此子任务中重置。</p> : null}<div>{materialManaged ? <p className="book-review-notice">由材料更新统一安排修订、核验和生效，共用原总预算。<button className="text-button" onClick={() => materialUpdate(job.materialUpdateTaskId!)}>打开材料更新</button></p> : null}{structureManaged ? <p className="book-review-notice">属于结构改稿，由原任务统一安排规划、改写与核查，共用总预算。<button className="text-button" onClick={() => structurePlan(job.structurePlanTaskId!)}>打开结构改稿</button></p> : null}</div><div className="control-actions">{!managed && currentIsActive ? <button onClick={() => { void action('pause'); }} disabled={busy}><Pause size={15}/>暂停</button> : canResume ? <button onClick={() => setResuming(!resuming)} disabled={busy}><Play size={15}/>{isImport ? (job.completedChapters || job.candidateId ? '继续审查' : '开始审查') : '继续任务'}</button> : null}{!managed && job.status !== 'completed' && job.status !== 'cancelled' ? <button className="subtle" onClick={() => setCancelConfirm(true)} disabled={busy}><Square size={13}/>取消任务</button> : null}</div>{cancelConfirm && !managed ? <div className="inline-confirm"><p>{job.kind === 'revision' ? '取消后停止这批修订，保留原正式版本。尚未发布的修订稿仍可查看。' : '取消后将停止此批次，已接受稿件会保留。'}</p><button onClick={() => setCancelConfirm(false)} disabled={busy}>保留任务</button><button className="danger" onClick={() => { void action('cancel'); }} disabled={busy}>确认取消</button></div> : null}</section> : null}
    {showActivity && jobDetail && !job?.revision?.selection ? <RecentActivity events={jobDetail.events} chapters={detail.chapters}/> : null}
    {jobDetail?.planningAmendment ? <section className="inspector-section planning-activity" aria-label="本任务未来剧情调整"><h3>本任务未来剧情调整</h3><p>{jobDetail.planningAmendment.status === 'started' ? currentIsActive ? '正在调整未来剧情' : job?.status === 'cancelled' ? '任务已取消，本次调整未完成' : '本次调整尚未完成' : jobDetail.planningAmendment.status === 'applied' ? '此任务已保存未来剧情调整' : '此任务暂未找到可行的调整'}</p><p className="form-hint">第 {jobDetail.planningAmendment.attempt} 次尝试。{jobDetail.planningAmendment.status === 'applied' ? '改前与改后内容保存在“规划”的调整历史中。后续正文按任务进度继续。' : currentIsActive ? 'Agent 正在核对未来安排与已写正文的依赖。' : '已保存的依据和用量会保留；具体原因见任务状态与“规划”中的记录。'}</p></section> : null}
    {jobDetail ? <CreationRestart detail={jobDetail} refresh={refresh}/> : null}
    {detail.planningCoverage && !isImport && job?.kind !== 'revision' ? <details className="planning-disclosure"><summary>规划进展</summary><PlanningActivity detail={detail} job={job}/></details> : null}
    {jobDetail ? <details className="inspector-section usage"><summary>用量明细</summary><div className="section-line"><h3>{structureManaged ? '本次改写用量' : materialManaged ? '本次修订用量' : '本次用量'}</h3><button className="text-button" onClick={billing}>{structureManaged ? '查看改稿总费用' : '查看费用'}</button></div><dl>
      {source && source.kind !== 'api' ? <div><dt>当前连接</dt><dd>{source.kind === 'local' ? source.displayName + ' · ' + source.profile.modelId : source.kind === 'copilot' ? 'Copilot 订阅' : 'ChatGPT 套餐'}</dd></div> : null}
      <div><dt>模型请求</dt><dd>{number(jobDetail.usage.totalRequests)} {!structureManaged ? <span>/ {jobDetail.budget?.maxRequests ?? '—'}</span> : null}</dd></div><div><dt>已知输入 token</dt><dd>{number(jobDetail.usage.knownInputTokens)}</dd></div><div><dt>已知输出 token</dt><dd>{number(jobDetail.usage.knownOutputTokens)}</dd></div>{jobDetail.usage.pendingRequests ? <div><dt>等待结算</dt><dd>{jobDetail.usage.pendingRequests} 次</dd></div> : null}{jobDetail.usage.unknownRequests ? <div className="warning"><dt>用量未知</dt><dd>{jobDetail.usage.unknownRequests} 次</dd></div> : null}</dl><StageUsage detail={jobDetail} connections={connections}/><p className="form-hint">仅统计服务商返回的 token，不代表实际金额。{structureManaged ? '此处仅列本次改写用量；规划与改写共用总预算，查看改稿总费用可见完整合计。' : materialManaged ? '此处为修订子任务用量；查看费用可见整次材料更新的合计。' : ''}</p>{source?.kind === 'chatgpt' ? <ManageUsage/> : null}</details> : null}
    {jobDetail?.recovery && !['completed', 'cancelled'].includes(jobDetail.job.status) ? <JobRecoveryPanel key={`${jobDetail.job.id}:${detail.restoration?.generation ?? 0}`} detail={jobDetail} connections={connections} allowFixture={allowFixture} refresh={refresh} settings={settings} extensions={extensions}/> : null}
    {isImport && jobDetail?.import && !jobDetail.recovery?.needsConfiguration && !currentIsActive && !['completed', 'cancelled'].includes(jobDetail.job.status) ? <ImportReviewControl key={jobDetail.job.id} detail={jobDetail} connections={connections} allowFixture={allowFixture} refresh={refresh} settings={settings}/> : null}
    {resuming && canResume ? <form className="stack-form inspector-section" onSubmit={event => { event.preventDefault(); const data = new FormData(event.currentTarget); void action('resume', readBudget(data), data.has('pauseAfterChapter')); }}><h3>{isImport ? '开始或继续审查' : '继续写作'}</h3><p className="form-hint">预算沿用累计用量，提高上限不会清空已用次数。</p><BudgetFields budget={jobDetail?.budget ?? undefined}/>
      {job?.kind === 'append' && job.targetChapters - job.completedChapters > 1 ? <ChapterCheckpoint/> : null}
      <button className="primary" disabled={busy}><RotateCcw size={16}/>{busy ? '正在继续…' : isImport ? '按此预算开始审查' : '按此预算继续'}</button></form> : null}
    {!unfinishedJob && !resuming && !requiresOpeningRestart ? <details className="inspector-section next-batch" open={!detail.chapters.length}><summary>{job ? '安排下一批' : '开始写作'}</summary>{!usable.length ? <><button className="primary full-width" onClick={settings}><Settings2 size={16}/>配置模型连接<ArrowRight size={16}/></button></> : <form className="stack-form" onSubmit={start}><fieldset disabled={busy}><StageChoices usable={usable} saved={saved}/>
      <label>本次章节数<input type="number" name="chapters" defaultValue={saved?.targetChapters ?? 1} required min={1} max={10000} onChange={event => setChapters(event.target.valueAsNumber)}/></label>
      {!detail.chapters.length && !detail.activeDesignRef && <label className="chapter-checkpoint"><input type="checkbox" name="pauseAfterDesign" defaultChecked={saved?.pauseAfterDesign}/>开书设计完成后暂停</label>}
      {chapters > 1 ? <ChapterCheckpoint initial={saved?.pauseAfterChapter}/> : null}
      <details className="model-disclosure"><summary>预算设置{saved && <span>{number(saved.budget.maxRequests)} 次</span>}</summary><BudgetFields budget={saved?.budget}/></details><button className="primary full-width" disabled={busy}><Play size={16}/>{busy ? '正在启动…' : '开始写作'}</button></fieldset><p className="form-hint">关闭页面后任务仍会运行</p></form>}</details> : unfinishedJob && unfinishedJob.id !== job?.id ? <button onClick={() => selectJob(unfinishedJob.id)}>查看未完成的任务</button> : null}{!unfinishedJob && requiresOpeningRestart ? <p className="form-hint">{completionManaged ? '请到“整本审读”中的原自动成书任务，选择“修改要求并重新设计”；全程总预算与历史用量保留。' : materialManaged ? '请从所属材料更新任务处理，当前不支持单独重开其开书设计。' : '请在原开书任务中修改要求并重新设计；新建批次不会重置尝试次数或累计用量。'}</p> : null}{error ? <p role="alert" className="error-text">{error}</p> : null}
  </aside>;
}
// Only render milestones recorded by the worker. Polls with no new events
// keep the same keys and do not replay the entrance transition.
function milestone({ type, data }: JobEvent) {
  const chapter = typeof data.chapter === 'number' ? '第 ' + data.chapter + ' 章' : '本章';
  switch (type) {
    case 'creation.submitted': return '已保存开书设计记录';
    case 'plan.created': case 'plan.activated': return '已更新写作规划';
    case 'context.compiled': return '已整理写作资料';
    case 'candidate.saved': return chapter + '候选稿已保存';
    case 'check.recorded': {
      const kind = data.kind;
      const label = kind === 'continuity' || kind === 'state' || kind === 'style' ? checkLabels[kind] : '审稿';
      if (data.status === 'pass') return label + ' · 通过';
      if (data.status === 'fail') return label + ' · 未通过';
      if (data.status === 'unavailable') return label + ' · 暂无结果';
      return label + ' · 已记录';
    }
    case 'chapter.committed': return chapter + '已收入正式稿';
    case 'chapter.staged': return chapter + '已复核';
    case 'revision.published': return '修订稿已发布';
    case 'plan.amendment-applied': return '已调整未来剧情';
    default: return null;
  }
}

function milestoneTarget(event: JobEvent, chapters: ProjectDetail['chapters']): AgentTarget {
  const { type, data } = event;
  if (type === 'chapter.committed' && typeof data.chapter === 'number' &&
    chapters.some(item => item.chapter === data.chapter && item.candidateId === data.candidateId)) return data.chapter;
  const entry = entryRef(event);
  if (entry) return entry;
  if (type === 'creation.submitted') return 'design';
  if (type.startsWith('plan.')) return 'plan';
  if (type === 'context.compiled') return 'canon';
  return 'jobs';
}
function RecentActivity({ events, chapters }: { events: JobEvent[]; chapters: ProjectDetail['chapters'] }) {
  const { visit } = useContext(AgentWorkspace);
  const rows: { event: JobEvent; text: string }[] = [];
  for (let i = events.length - 1; i >= 0 && rows.length < 3; i--) {
    const event = events[i], text = milestone(event);
    if (!text || text === rows.at(-1)?.text) continue;
    rows.push({ text, event });
  }
  if (!rows.length) return null;
  return <ol className="agent-activity" aria-label="最近进展">
    {rows.reverse().map(({ text, event }) => <li key={event.sequence}>
      <button className="text-button" onClick={() => visit(milestoneTarget(event, chapters))}><span>{text}</span><ArrowUpRight size={12}/></button><time title={time(event.createdAt)} dateTime={new Date(event.createdAt).toISOString()}>
        {new Date(event.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
      </time>
    </li>)}
  </ol>;
}

function ChapterCheckpoint({ initial }: { initial?: boolean }) {
  return <label className="chapter-checkpoint"><input type="checkbox" name="pauseAfterChapter" defaultChecked={initial}/>写完一章后暂停</label>;
}

export function readBudget(data: FormData): Budget { const limit = String(data.get('maxTotalTokens') ?? '').trim(); return { maxRequests: Number(data.get('maxRequests')), ...(limit ? { maxTotalTokens: Number(limit) } : {}), unknownUsagePolicy: String(data.get('unknownUsagePolicy')) as Budget['unknownUsagePolicy'] }; }
export const defaultRequestLimit = 100;
export interface BudgetDraft {
  maxRequests: string;
  maxTotalTokens: string;
  incompleteTokens?: boolean;
  unknownUsagePolicy: Budget['unknownUsagePolicy'];
}
export function BudgetFields({ budget, onEdit }: { budget?: Budget | BudgetDraft; onEdit?: (value: BudgetDraft) => void }) {
  const tokens = useRef<HTMLInputElement>(null);
  const incomplete = !!(budget && 'incompleteTokens' in budget && budget.incompleteTokens);
  const values: BudgetDraft = {
    maxRequests: String(budget?.maxRequests ?? defaultRequestLimit),
    maxTotalTokens: String(budget?.maxTotalTokens ?? ''),
    unknownUsagePolicy: budget?.unknownUsagePolicy ?? 'stop',
    incompleteTokens: incomplete,
  };
  return <>
    <label>请求次数上限<input type="number" name="maxRequests" required min={1} max={1000000} defaultValue={values.maxRequests}
      onInput={event => onEdit?.({ ...values, maxRequests: event.currentTarget.value })}/></label>
    <label>已知 token 软阈值 {!incomplete && <span className="optional">可选</span>}
      <input ref={tokens} type="number" name="maxTotalTokens" min={1} max={Number.MAX_SAFE_INTEGER} defaultValue={values.maxTotalTokens}
        required={incomplete} placeholder={incomplete ? '请重新输入阈值' : '不设置额外阈值'}
        onInput={event => onEdit?.({ ...values, maxTotalTokens: event.currentTarget.value, incompleteTokens: event.currentTarget.validity.badInput })}/>
    </label>
    {incomplete ? <button className="text-button" type="button" onClick={() => {
      if (tokens.current) { tokens.current.value = ''; tokens.current.focus(); }
      onEdit?.({ ...values, maxTotalTokens: '', incompleteTokens: false });
    }}>不设阈值</button> : <p className="form-hint">达到阈值后停止下一次请求，单次输出可能超出。</p>}
    <label>用量未知时<select name="unknownUsagePolicy" defaultValue={values.unknownUsagePolicy}
      onChange={event => onEdit?.({ ...values, unknownUsagePolicy: event.currentTarget.value as Budget['unknownUsagePolicy'] })}>
      <option value="stop">停止，等待处理</option><option value="allow-with-request-cap">在请求次数上限内继续</option>
    </select></label>
  </>;
}
