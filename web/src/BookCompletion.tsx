import { EvidenceLink } from './primitives';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Pause, Play, ReceiptText, RotateCcw, Square } from 'lucide-react';
import { api, messageOf, projectPath } from './api';
import { number, reasonLabel, time } from './labels';
import { BudgetFields, readBudget } from './WritingControl';
import { RepairTargetsPanel } from './RepairTargetsPanel';
import { TaskConnectionRecovery } from './TaskConnectionRecovery';
import { BookCompletionCreationRestart } from './CreationRestart';
import type { FullConnection as Connection, PublicJob } from './types';
import type { BookCompletionExpectation, BookCompletionTask, BookCompletionVerificationRetryState, BookRepairContext, CreateBookCompletion } from '../../src/book-closure/completion-types';

type Detail = { task: BookCompletionTask; active: boolean; latestRepair: BookRepairContext | null; verificationRetry: BookCompletionVerificationRetryState | null; localPublicationReady?: boolean };
const reasons: Record<string, string> = {
  BOOK_VISUAL_REQUIREMENT_DESCRIPTION_REQUIRED: '这张必需参考图没有明确的作者要求，无法核查；请补充要求并在创作设计中采用相应材料版本。',
  'user-paused': '已暂停。已保存的稿件、评审依据与累计用量会保留。', 'user-cancelled': '已取消。已有稿件和历史用量仍可查看。',
  'book-completion-restored': '任务从备份恢复后已暂停。继续使用原连接和固定总预算，历史用量不会清零。',
  'project-archived': '小说归档时已暂停。取消归档后可继续。',
  'book-review-source-changed': '评审依据已变化，当前结果不能授权下一轮修订。',
  'book-repair-plan-unavailable': '没有完整可执行的修订方案，任务已停止。',
  'book-repair-planning-incomplete': '正在等待全部修订意见分配到具体章节，已保存的规划不会丢失。',
  'book-repair-planning-unavailable': '部分意见还无法形成具体修改方案，尚不能开始正文修订。',
  BOOK_REPAIR_WORK_INCOMPLETE: '修订目标尚未全部应用并通过当前候选稿的检查，本轮修订尚未完成。已保存进度与正式稿保留。',
  'book-repair-work-incomplete': '修订目标尚未全部应用并通过当前候选稿的检查，本轮修订尚未完成。已保存进度与正式稿保留。',
  'book-repair-work-unavailable': '部分修订目标暂时无法处理或核实，本轮修订尚未完成。已保存进度与正式稿保留；直接继续不会清除已保存的不可用判断。',
  'book-review-evidence-unavailable': '部分来源或议题仍缺少判断依据，暂不能自动修订。',
  'book-repair-round-limit': '已达到固定修订轮数上限。', 'book-repair-no-progress': '连续多轮没有取得足够进展，已停止自动修订。',
  'book-repair-no-text-change': '本轮写作没有改变正式正文，未创建新的复评。',
  'book-structure-needs-writing': '结构调整已发布，当前没有正式正文。需要继续创作后重新整书审读；这不表示小说已完成。历史用量仍保留。',
  BOOK_COMPLETION_HISTORY_MISSING: '当前备份缺少已发生的子任务，历史用量已保留。请恢复较新的完整备份。',
  BOOK_COMPLETION_REQUEST_LIMIT: '整书任务的总请求预算已耗尽。', BOOK_COMPLETION_TOKEN_LIMIT: '累计已知 token 已达到预算阈值。',
  BOOK_COMPLETION_USAGE_UNKNOWN: '已有请求用量未知，已按策略停止。', BOOK_COMPLETION_SETTLEMENT_PENDING: '子任务的请求或费用尚未完成结算。',
  BOOK_COMPLETION_INPUT_LIMIT: '修订依据超过处理容量，已完整保留意见并停止。',
  BOOK_COMPLETION_EXECUTION_FAILED: '自动任务执行中断。已有稿件和历史记录已保留。',
  'review-budget-reached': '整书任务的固定总预算已达到上限，不能通过继续子任务重置。',
  'model-request-limit': '整书任务的总请求预算已耗尽。', 'model-token-limit': '累计已知 token 已达到固定预算阈值。',
  'review-usage-unknown': '已有审读请求用量未知，已按策略停止。',
  'review-context-limit': '审读依据达到处理容量，完整记录已保留，尚不能继续自动修订。',
  'review-original-invalid': '评审原件包含无法处理的字符。原始记录与费用已保留，需要重新审读当前稿本。',
  'review-connection-unavailable': '原模型连接暂不可用，请检查连接设置。',
  'review-provider-failed': '审读请求未完成。检查原模型连接后可继续。',
  'review-work-pending': '此前的审读步骤尚未完成，需要先继续该步骤。',
  'book-writing-paused': '当前写作子任务已暂停。已保存稿件和用量保留。',
  'book-writing-batch-limit': '已达到固定写作批次上限。Agent 的续写建议与已发布稿件已保留，尚未完成整书审查。',
  'book-intent-unavailable': '尚不能判断应继续写作还是进入整书审读，已保留稿件和判断记录。',
  'book-intent-source-changed': '正文、设定或规划已变化，需要按当前稿重新判断下一步。',
  'book-review-unavailable': '未取得完整可通过的整书判断，请查看本轮审读记录。',
  SESSION_DRAIN_FAILED: '请求或费用尚未完成安全结算，当前运行仍被保留。请先处理连接与结算；不能立即继续或重置总预算。',
};
function stateLabel(task: BookCompletionTask, active?: boolean) {
  if (task.status === 'completed') return task.current ? '本稿已通过 Agent 收束审查' : '历史完成结果 · 当前稿已变化';
  if (task.status === 'cancelled') return '已取消';
  if (task.reason === 'SESSION_DRAIN_FAILED') return '结算未完成 · 需要处理';
  if (['BOOK_REPAIR_WORK_INCOMPLETE', 'book-repair-work-incomplete'].includes(task.reason ?? '')) return '修订尚未完成';
  if (task.reason === 'book-repair-work-unavailable') return '修订需要处理';
  if (task.reason === 'book-repair-planning-incomplete') return '修订方案尚未完整';
  if (task.reason === 'book-repair-planning-unavailable') return '修订方案需要处理';
  if (task.reason === 'book-structure-needs-writing') return '需要继续创作';
  if (active && task.status === 'paused') return '正在停止';
  return task.status === 'paused' ? '已暂停' : active === false ? '等待继续执行' : active ? task.settings.goal ? '自动成书进行中' : '自动修订进行中' : '执行未结束';
}
function stepLabel(task: BookCompletionTask) {
  const step = task.step;
  if (!step) return '尚未建立子任务';
  if (step.payload.repair?.version === 'book-completion-repair-v3') {
    const { plan, structure } = step.payload.repair;
    return step.kind === 'publication' ? `第 ${task.repairRounds} 轮结构调整已发布 · 现有 ${structure.finalChapterCount} 章`
      : `第 ${task.repairRounds} 轮重组章节 · 从第 ${plan.action.startChapter} 章开始，形成 ${structure.outputCount} 章`;
  }
  if (step.payload.version === 'book-completion-step-v2') {
    if (step.payload.purpose === 'initial-write') return '第 1 批写作 · 构思、设计与起稿';
    if (step.payload.purpose === 'continue-write') return `第 ${task.writingBatches} 批写作 · 按上一批判断继续`;
    if (step.kind === 'review') return task.repairRounds === 0 ? '首次整书审读' : `第 ${task.repairRounds} 轮新稿复评`;
    const action = step.payload.repair?.plan.action;
    return `第 ${task.repairRounds} 轮${action?.kind === 'append' ? `修订 · 追加 ${action.chapters} 章` : action?.kind === 'revision' ? `修订 · 从第 ${action.startChapter} 章开始` : '修订'}`;
  }
  if (step.kind === 'review') return step.ordinal === 0 ? '首次整书审读' : `第 ${step.ordinal / 2} 轮新稿复评`;
  const action = step.payload.repair?.plan.action;
  return `第 ${(step.ordinal + 1) / 2} 轮${action?.kind === 'append' ? `续写 · 追加 ${action.chapters} 章` : action?.kind === 'revision' ? `修订 · 从第 ${action.startChapter} 章开始` : '写作'}`;
}

export function BookCompletion({ projectId, connections, readOnly, hasChapters, jobs, revision, settings, review, writing, refresh, billing }: {
  projectId: string; connections: Connection[]; readOnly: boolean; hasChapters: boolean; revision: number;
  jobs: PublicJob[];
  settings: () => void; review: (id: string) => void; writing: (id: string) => void; refresh: () => void; billing: (taskId: string) => void;
}) {
  const [items, setItems] = useState<BookCompletionTask[]>(), [selected, setSelected] = useState('');
  const [epoch, setEpoch] = useState(0), [error, setError] = useState(''), [open, setOpen] = useState(false);
  const path = `${projectPath(projectId)}/book-completions`, id = selected || items?.[0]?.id;
  const usable = connections.filter(connection => connection.kind !== 'api' || connection.hasCredential);
  const received = useCallback((task: BookCompletionTask) => setItems(previous => previous?.map(item => item.id === task.id ? task : item)), []);
  useEffect(() => {
    const abort = new AbortController();
    void api<{ items: BookCompletionTask[] }>(path, { signal: abort.signal }).then(value => { if (!abort.signal.aborted) { setItems(value.items); setError(''); } })
      .catch(reason => { if (!abort.signal.aborted) setError(messageOf(reason)); });
    return () => abort.abort();
  }, [path, epoch, revision]);
  return <section className="book-completion" aria-label="自动成书与修订">
    <h3>自动成书与修订</h3><p className="muted">从构思和材料开始持续写作，由 Agent 判断续写或进入整书审读；也可直接审读并修订现有稿。通过完整收束审查后才记为完成。</p>
    <details className="book-completion-new" open={open} onToggle={event => setOpen(event.currentTarget.open)}><summary>发起自动成书或修订任务</summary>
      {open ? <CompletionForm connections={usable} disabled={readOnly} hasChapters={hasChapters} settings={settings} start={async input => {
        const result = await api<{ task: BookCompletionTask }>(path, { method: 'POST', body: input });
        setSelected(result.task.id); setOpen(false); setEpoch(value => value + 1);
      }}/> : null}
      {!hasChapters ? <p className="form-hint">尚无正式正文，可直接开始持续写作。已导入的想法与材料会进入开书设计。</p> : null}
      {readOnly ? <p className="form-hint">小说已归档，历史任务仍可查阅。</p> : null}
    </details>
    {error ? <p className="error-text" role="alert">{error} <button onClick={() => setEpoch(value => value + 1)}>重新读取</button></p> : null}
    {items?.length ? <div className="book-review-history"><label>最近 100 项自动成书与修订任务<select aria-label="选择自动成书与修订任务" value={id} onChange={event => setSelected(event.target.value)}>
      {selected && !items.some(item => item.id === selected) ? <option value={selected}>当前所选任务</option> : null}
      {items.map(item => <option key={item.id} value={item.id}>{time(item.createdAt)} · {stateLabel(item)}</option>)}
    </select></label></div> : <p className="form-hint">{items ? '尚无自动成书与修订任务。' : '正在读取自动成书与修订任务…'}</p>}
    {id ? <CompletionTask key={id} path={`${path}/${encodeURIComponent(id)}`} revision={`${revision}:${epoch}`} connections={connections} jobs={jobs} readOnly={readOnly} review={review} writing={writing} settings={settings} refresh={refresh} billing={() => billing(id)} received={received} changed={() => setEpoch(value => value + 1)}/> : null}
  </section>;
}
function CompletionForm({ connections, disabled, hasChapters, settings, start }: { connections: Connection[]; disabled: boolean; hasChapters: boolean; settings: () => void; start: (input: CreateBookCompletion) => Promise<void> }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [mode, setMode] = useState(hasChapters ? 'review' : 'write-to-book');
  const requestId = useRef(crypto.randomUUID()), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy || disabled) return;
    const data = new FormData(event.currentTarget), maxRepairRounds = Number(data.get('maxRepairRounds')), maxNoProgressRounds = Number(data.get('maxNoProgressRounds'));
    if (maxNoProgressRounds > maxRepairRounds) { setError('连续无进展轮数不能超过修订轮数上限。'); return; }
    const goal = mode === 'write-to-book' ? { kind: 'write-to-book' as const, initialChapters: Number(data.get('initialChapters')), maxWritingBatches: Number(data.get('maxWritingBatches')), maxBatchChapters: Number(data.get('maxBatchChapters')) } : undefined;
    if (goal && goal.initialChapters > goal.maxBatchChapters) { setError('首批章节数不能超过每批章节上限。'); return; }
    setBusy(true); setError('');
    try { await start({ requestId: requestId.current, connectionId: String(data.get('connectionId')), budget: readBudget(data), maxRepairRounds, maxNoProgressRounds, ...(goal ? { goal } : {}) }); }
    catch (reason) { if (mounted.current) setError(messageOf(reason)); }
    finally { if (mounted.current) setBusy(false); }
  }
  return <form className="stack-form book-review-form" onSubmit={submit}><fieldset disabled={busy || disabled}>
    <label>任务目标<select aria-label="任务目标" name="goal" value={mode} onChange={event => setMode(event.target.value)}><option value="write-to-book">持续写到成书</option><option value="review" disabled={!hasChapters}>审读并修订现有稿</option></select></label>
    {connections.length ? <label>全程使用的模型<select name="connectionId">{connections.map(connection => <option key={connection.id} value={connection.id}>{connection.displayName} · {connection.kind === 'chatgpt' ? 'ChatGPT 套餐' : connection.kind === 'copilot' ? 'Copilot 订阅' : connection.profile.preset === 'openrouter' ? 'OpenRouter' : 'API'}</option>)}</select></label> : <p className="muted">先添加可用的模型连接。</p>}
    {mode === 'write-to-book' ? <><label>首批章节数<input name="initialChapters" type="number" min={1} max={100} required defaultValue={1}/></label><label>每批章节上限<input name="maxBatchChapters" type="number" min={1} max={100} required defaultValue={5}/></label><label>写作批次上限<input name="maxWritingBatches" type="number" min={1} max={1000} required defaultValue={100}/></label><p className="form-hint">每批发布后，Agent 根据已写正文与规划判断下一步。批次是执行边界，不是固定的故事结构；达到上限会暂停，不会直接判定成书。</p></> : null}
    <BudgetFields/><label>修订轮数上限<input name="maxRepairRounds" type="number" min={1} max={100} required defaultValue={3}/></label>
    <label>连续无进展轮数上限<input name="maxNoProgressRounds" type="number" min={1} max={100} required defaultValue={2}/></label>
    <p className="form-hint">材料整理、开书设计、写作、收束判断与整书评审共用固定总预算。失败或取消的请求也计入；暂停、恢复和新建子任务都不会重置预算。</p>
    <button className="primary" disabled={!connections.length || busy || disabled}><Play size={15}/>{busy ? '正在创建…' : mode === 'write-to-book' ? '开始持续写到成书' : '开始自动修订与复评'}</button>
  </fieldset>{!connections.length ? <button type="button" onClick={settings}>配置模型连接</button> : null}{error ? <p className="error-text" role="alert">{error}</p> : null}</form>;
}
function CompletionTask({ path, revision, connections, jobs, readOnly, review, writing, settings, refresh, billing, changed, received }: { path: string; revision: string; connections: Connection[]; jobs: PublicJob[]; readOnly: boolean; review: (id: string) => void; writing: (id: string) => void; settings: () => void; refresh: () => void; billing: () => void; changed: () => void; received: (task: BookCompletionTask) => void }) {
  const [detail, setDetail] = useState<Detail>(), [error, setError] = useState(''), [busy, setBusy] = useState(false), [cancel, setCancel] = useState(false), [epoch, setEpoch] = useState(0);
  const [connectionNotice, setConnectionNotice] = useState('');
  const mutation = useRef(0), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    const abort = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      const started = mutation.current;
      try { const value = await api<Detail>(path, { signal: abort.signal }); if (!abort.signal.aborted && started === mutation.current) { setDetail(value); received(value.task); } }
      catch (reason) { if (!abort.signal.aborted && started === mutation.current) setError(messageOf(reason)); }
      finally { if (!abort.signal.aborted) timer = setTimeout(() => { void read(); }, 2500); }
    }
    void read(); return () => { abort.abort(); clearTimeout(timer); };
  }, [path, revision, epoch, received]);
  async function action(kind: 'pause' | 'resume' | 'cancel' | 'retry-repair-verification') {
    if (busy || readOnly) return; mutation.current++; setBusy(true); setError(''); setConnectionNotice('');
    try {
      const expected = kind === 'retry-repair-verification' ? detail?.verificationRetry : undefined;
      if (kind === 'retry-repair-verification' && !expected?.available) return;
      await api(path + '/' + kind, { method: 'POST', body: expected?.expected ?? {} });
      if (mounted.current) { setCancel(false); changed(); }
    }
    catch (reason) { if (mounted.current) setError(messageOf(reason)); }
    finally { if (mounted.current) { mutation.current++; setEpoch(value => value + 1); setBusy(false); } }
  }
  if (!detail) return <p className={error ? 'error-text' : 'muted'} role={error ? 'alert' : undefined}>{error || '正在读取任务进度…'}</p>;
  const { task, active, latestRepair, verificationRetry } = detail, { budget } = task.settings, usage = task.usage;
  const connection = connections.find(item => item.id === task.settings.connectionId);
  const connectionUsable = connection && (connection.kind !== 'api' || connection.hasCredential);
  const terminal = task.status === 'completed' || task.status === 'cancelled';
  const goal = task.settings.goal, name = goal ? '自动成书' : '自动修订';
  const child = task.step?.kind === 'write' ? jobs.find(job => job.id === task.step?.childId) : undefined;
  const blocked = usage.totalRequests >= budget.maxRequests || (budget.maxTotalTokens !== undefined && usage.knownInputTokens + usage.knownOutputTokens >= budget.maxTotalTokens)
    || (budget.unknownUsagePolicy === 'stop' && usage.unknownRequests > 0) || ['BOOK_COMPLETION_HISTORY_MISSING', 'book-writing-batch-limit'].includes(task.reason ?? '');
  const localPublication = task.status === 'paused' && detail.localPublicationReady === true;
  return <article className="book-completion-task" aria-label={`${name}任务详情`}>
    <div className="section-line"><h4>{stateLabel(task, active)}</h4><span className="form-hint">创建于 {time(task.createdAt)}</span></div>
    <p className="book-completion-step">当前步骤 · {stepLabel(task)}</p>
    {child?.phase === 'intent' ? <p className="book-review-notice">本批正文已发布，{active && task.status === 'running' ? '正在判断' : '等待判断'}继续写作或进入整书审读。此判断使用选定正文窗口，不代表全书已经审读或完成。</p> : null}
    {task.status === 'completed' ? <p className="book-review-notice">{task.current ? '最终评审与来源校验已通过，仅适用于当前正文与设定。' : '此任务曾完成收束审查，但正文或设定已变化，需要重新审查当前稿。'}</p> : null}
    {task.reason && task.status !== 'completed' ? <p className="book-review-notice">{reasons[task.reason] ?? reasonLabel(task.reason)}<small className="book-completion-reason">{task.reason}</small></p> : null}
    {child?.reason && ['BOOK_REPAIR_WORK_INCOMPLETE', 'book-repair-work-incomplete', 'book-repair-work-unavailable'].includes(child.reason) && task.reason !== child.reason ? <p className="book-review-notice warning">{reasons[child.reason]}</p> : null}
    <div className="book-review-views"><div><strong>全程请求 · {number(usage.totalRequests)} / {number(budget.maxRequests)}</strong><p>已知输入 {number(usage.knownInputTokens)} · 输出 {number(usage.knownOutputTokens)} token</p><p>待结算 {number(usage.pendingRequests)} 次 · 用量未知 {number(usage.unknownRequests)} 次</p><small>{budget.maxTotalTokens ? `已知 token 软阈值 ${number(budget.maxTotalTokens)}。` : '未设置额外 token 阈值。'}用量未知时{budget.unknownUsagePolicy === 'stop' ? '停止' : '在请求次数上限内继续'}。</small></div>
      <div><strong>修订轮数 · {task.repairRounds} / {task.settings.maxRepairRounds}</strong><p>连续无进展上限 {task.settings.maxNoProgressRounds} 轮</p><small>固定连接 · {connection?.displayName ?? '本机连接暂不可用'}</small></div></div>
    {goal ? <p className="book-completion-batches"><strong>写作批次 · {task.writingBatches} / {goal.maxWritingBatches}</strong> · 首批 {goal.initialChapters} 章 · 每批最多 {goal.maxBatchChapters} 章。正常续写不占用修订轮次。</p> : null}
    <p className="form-hint">累计包含全部子任务和失败请求；继续任务沿用原预算。token 是服务商返回的已知用量，不是金额。</p>
    {localPublication ? <p className="book-review-notice">删章方案已完成并结清，可完成本地发布。此操作不新增模型请求；后续审读仍受原预算限制。</p> : null}
    {!connection ? <TaskConnectionRecovery<BookCompletionExpectation> path={path} label={`恢复${name}的模型连接`} successMessage="" inspectDisabled
      disabled={busy || readOnly || active || terminal} settings={settings} changed={() => {
        setConnectionNotice(`本机模型连接已恢复；总预算和历史用量不变，尚未启动生成。请核对任务状态后按原预算继续${name}。${task.step?.kind === 'write' ? '若本轮写作仍提示工具或资料连接待恢复，请先打开本轮写作的恢复设置。' : ''}`);
        setEpoch(value => value + 1); changed(); refresh();
      }}/> : connection.kind === 'api' && !connection.hasCredential && !terminal ? <p className="book-review-notice">原模型连接仍在本机，但尚未保存密钥。<button onClick={settings}>检查模型连接</button></p> : null}
    {connectionNotice ? <p role="status" className="book-review-notice">{connectionNotice}</p> : null}
    <div className="book-review-actions">
      <button onClick={billing}><ReceiptText size={15}/>查看本任务全部费用</button>
      {task.status === 'running' ? <button disabled={busy || readOnly} onClick={() => { void action('pause'); }}><Pause size={15}/>暂停{name}</button> : null}
      {task.status === 'paused' || task.status === 'running' && !active ? <button disabled={busy || readOnly || active || !localPublication && (blocked || !connectionUsable)} onClick={() => { void action('resume'); }}><Play size={15}/>{localPublication ? '完成已付费的本地发布' : `按原预算继续${name}`}</button> : null}
      {!['cancelled', 'completed'].includes(task.status) ? <button disabled={busy || readOnly} onClick={() => setCancel(true)}><Square size={13}/>取消{name}</button> : null}
      {task.step?.kind === 'review' ? <button onClick={() => review(task.step!.childId)}>查看本轮审读记录</button> : null}
      {task.step?.kind === 'write' ? <button onClick={() => writing(task.step!.childId)}>查看本轮写作与恢复设置</button> : null}
    </div>
    {cancel ? <div className="inline-confirm"><p>停止后续写作与评审，已发布的稿件和累计用量保留。</p><button disabled={busy} onClick={() => setCancel(false)}>保留任务</button><button className="danger" disabled={busy || readOnly} onClick={() => { void action('cancel'); }}>确认取消{name}</button></div> : null}
    <BookCompletionCreationRestart task={task} child={child} disabled={busy || readOnly || active} refresh={() => {
      mutation.current++; setEpoch(value => value + 1); changed(); refresh();
    }}/>
    {verificationRetry ? <section className="book-review-notice" aria-label="重新核验当前候选稿">
      <h4>第 {verificationRetry.chapter} 章 · 重新核验当前候选稿</h4>
      <p>此候选稿的修订目标核验暂时无法完成。重新核验保持候选稿与正式原稿不变，从首页重新检查本章全部修订目标；旧判断与费用记录保留。</p>
      <p>已额外重试 {number(verificationRetry.attempt)} / {number(verificationRetry.maxRetries)} 次。此操作会新增模型用量，继续计入本任务的原总预算；普通继续不会新增核验尝试。</p>
      <p className="form-hint">此操作仅重试当前候选稿的目标核验。通过后仍需完成发布和新稿整书复评，不能据此判定整书完成。</p>
      {verificationRetry.reason ? <p className="warning">{verificationRetry.reason}</p> : null}
      <button disabled={!verificationRetry.available || busy || readOnly || active || blocked || !connectionUsable} onClick={() => { void action('retry-repair-verification'); }}><RotateCcw size={15}/>重新核验此候选稿</button>
    </section> : null}
    {latestRepair ? <RepairContext repair={latestRepair} review={review} path={path}/> : <p className="form-hint">{localPublication ? '删章方案已保存，尚未发布。' : '尚无已采用的自动修订方案。'}</p>}
    {error ? <p role="alert" className="error-text">{error}</p> : null}
  </article>;
}
function RepairContext({ repair, review, path }: { repair: BookRepairContext; review: (id: string) => void; path: string }) {
  const { plan } = repair;
  const issueCount = repair.version !== 'book-completion-repair-v1' ? repair.targets.issueCount : repair.issues.length;
  const concernCount = repair.version !== 'book-completion-repair-v1' ? repair.targets.concernCount : repair.concerns.length;
  return <details className="book-review-finding book-completion-repair"><summary>第 {repair.round} 轮修订依据 · {number(issueCount)} 项议题 / {number(concernCount)} 项整书意见</summary>
    <p className="form-hint">这些意见来自修订前的完整评审，是写作输入；新稿仍需重新审读。</p>
    <h4>{plan.action.kind === 'append' ? `追加 ${plan.action.chapters} 章` : `从第 ${plan.action.startChapter} 章开始${plan.action.kind === 'structure' ? '重组章节' : '修订'}`}</h4>
    <p className="book-review-summary">{plan.reason}</p><p className="book-review-summary">{plan.instruction}</p>
    {repair.version !== 'book-completion-repair-v1' ? <section className="book-review-notice" aria-label="修订目标目录与规划">
      <strong>修订目标目录 · 共 {number(repair.targets.count)} 项</strong>
      <p>待处理议题 {number(repair.targets.issueCount)} 项 · 整书意见 {number(repair.targets.concernCount)} 项</p>
      <p>{repair.version === 'book-completion-repair-v3'
        ? `已保存完整结构方案：受影响部分形成 ${number(repair.structure.outputCount)} 章，全书调整为 ${number(repair.structure.finalChapterCount)} 章。`
        : `已保存 ${number(repair.planning.workItemCount)} 条章节修改安排，覆盖本目录全部目标。`}</p>
      <p className="form-hint">可查看每项目标的完整依据、章节安排和修改核验进度。规划已保存不表示正文已修订；逐项修改和候选稿检查完成后，仍需对新稿重新审读。</p>
      <RepairTargetsPanel key={`${repair.source.resultId}:${repair.round}`} path={`${path}/repair-targets?round=${repair.round}`}/>
    </section> : <>
      {repair.issues.map(issue => <details className="book-review-finding" key={issue.hash}><summary>{issue.title}</summary><p className="book-review-summary">{issue.question}</p><p className="book-review-summary">{issue.rationale}</p>{issue.evidence.map((evidence, index) => <blockquote key={index}><p>{evidence.quote}</p><footer><EvidenceLink evidence={evidence} prose={evidence.kind === 'prose'}/>第 {evidence.start + 1}–{evidence.end} 字符</footer></blockquote>)}</details>)}
      {repair.concerns.map(concern => <details className="book-review-finding" key={concern.hash}><summary>{concern.title}</summary><p className="book-review-summary">{concern.detail}</p>{concern.evidence.map((evidence, index) => <blockquote key={index}><p>{evidence.quote}</p><footer><EvidenceLink evidence={evidence} prose={evidence.kind === 'prose'}/>第 {evidence.start + 1}–{evidence.end} 字符</footer></blockquote>)}</details>)}
    </>}
    <button onClick={() => review(repair.source.taskId)}>查看修订前评审记录</button>
  </details>;
}
