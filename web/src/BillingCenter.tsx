import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { RefreshCw, ChevronLeft, ChevronRight, ReceiptText } from 'lucide-react';
import type { BillingFilters, BillingPage, BillingRequest, BillingRow, BillingSource } from '../../src/billing/types';
import type { Project, ProjectDetail, PublicJob } from './types';
import { api, messageOf, projectPath } from './api';
import { Modal } from './primitives';
import { billingDate, billingOperations, billingSources, costLabel, exactNumber, imageBillingStages, requestStatuses, rowActivity, rowTarget, usd } from './billing-format';
import { ManageUsage } from './ManageUsage';
import './billing.css';

export interface BillingStart { projectId?: string; jobId?: string; imageTaskId?: string; imageStage?: BillingFilters['imageStage']; bookReviewTaskId?: string; creationUpdateTaskId?: string; bookCompletionTaskId?: string; structurePlanTaskId?: string }
interface RequestRead { request: BillingRequest; reconciliation: { eligible: boolean; reason: null | 'not-openrouter' | 'generation-missing' | 'connection-missing' | 'connection-changed' | 'image-task' } }
const reconcileReasons = { 'not-openrouter': '该请求不是 OpenRouter 请求。', 'generation-missing': '未收到服务商生成编号，无法核对。', 'connection-missing': '原连接已删除，无法使用原凭据核对。', 'connection-changed': '原连接已变更，不能用新凭据核对旧请求。', 'image-task': '图片任务暂不支持补查，以收到的费用记录为准。' };
const observationSources = { 'response-header': '响应头', 'response-usage': '请求返回用量', generation: '服务商账单核对', 'image-response': '图片请求返回用量', 'image-response-header': '图片响应头' };
const costReasons: Record<string, string> = { 'subscription-not-priced': '订阅请求不按 API 单价折算。', 'no-price-snapshot': '没有请求当时的有效报价，不能补算费用。', 'routed-model-price-unknown': '实际路由模型与配置不同，缺少对应报价。', 'unknown-tokens': '未收到完整 token 用量，不能估算。', 'request-charge-unconfirmed': '这次尝试未完成且没有使用 token，尚不能确认服务商是否收取按次费用。', 'unsupported-pricing': '报价含尚不能确认的计价条件，未进行估算。', 'unknown-cache-tokens': '缺少影响计费的缓存用量，不能估算。', 'ambiguous-cache-tokens': '缓存用量归属不清，不能估算。', 'catalog-text-v1': '按请求当时的目录报价和已知文本用量估算。', 'provider-observations-disagree': '服务商返回的费用或生成编号不一致。', 'invalid-provider-amount': '服务商金额格式无效，未作为零费用。', 'image-pricing-not-estimated': '图片报价可能按图片、分辨率或图像 token 等条件计费，目前不据此补算；未提供金额不表示零费用。' };
function queryString(filters: BillingFilters): string { const params = new URLSearchParams(); for (const [key, value] of Object.entries(filters)) if (value !== undefined && value !== '') params.set(key, String(value)); return params.toString(); }
function Cost({ row }: { row: BillingRow }) {
  if (row.mode === 'subscription') return <span className="billing-subscription">订阅用量<small>未提供逐次金额</small></span>;
  return <span className={`billing-cost billing-cost-${row.cost.status}`}><strong>{row.cost.amount === null ? row.subject.kind === 'image-task' && row.cost.status === 'unknown' ? '实际费用未知' : costLabel(row.cost) : usd(row.cost.amount)}</strong>{row.cost.amount !== null ? <small>{costLabel(row.cost)}</small> : null}</span>;
}
function Count({ value }: { value: string | number }) { return <>{exactNumber(value)}</>; }

export default function BillingCenter({ projects, initial = {} }: { projects: Project[]; initial?: BillingStart }) {
  const [filters, setFilters] = useState<BillingFilters>({ ...(initial.projectId ? { projectId: initial.projectId } : {}), ...(initial.jobId ? { jobId: initial.jobId } : {}), ...(initial.imageTaskId ? { imageTaskId: initial.imageTaskId } : {}), ...(initial.imageStage ? { imageStage: initial.imageStage } : {}), ...(initial.bookReviewTaskId ? { bookReviewTaskId: initial.bookReviewTaskId } : {}), ...(initial.creationUpdateTaskId ? { creationUpdateTaskId: initial.creationUpdateTaskId } : {}), ...(initial.bookCompletionTaskId ? { bookCompletionTaskId: initial.bookCompletionTaskId } : {}), ...(initial.structurePlanTaskId ? { structurePlanTaskId: initial.structurePlanTaskId } : {}), limit: 25 }), [projectId, setProjectId] = useState(initial.projectId ?? ''), [jobId, setJobId] = useState(initial.jobId ?? ''), [imageTaskId, setImageTaskId] = useState(initial.imageTaskId ?? ''), [imageStage, setImageStage] = useState(initial.imageStage ?? '');
  const [bookReviewTaskId, setBookReviewTaskId] = useState(initial.bookReviewTaskId ?? '');
  const [creationUpdateTaskId, setCreationUpdateTaskId] = useState(initial.creationUpdateTaskId ?? '');
  const [bookCompletionTaskId, setBookCompletionTaskId] = useState(initial.bookCompletionTaskId ?? '');
  const [structurePlanTaskId, setStructurePlanTaskId] = useState(initial.structurePlanTaskId ?? '');
  const [jobs, setJobs] = useState<{ projectId: string; rows: PublicJob[] }>(), [jobsError, setJobsError] = useState('');
  const [formRevision, setFormRevision] = useState(0);
  const [pages, setPages] = useState<Array<string | undefined>>([undefined]), [refresh, setRefresh] = useState(0), [result, setResult] = useState<{ key: string; data: BillingPage }>();
  const [error, setError] = useState<{ key: string; message: string }>(), [formError, setFormError] = useState(''), [notice, setNotice] = useState(''), [selected, setSelected] = useState<string>();
  const query = queryString({ ...filters, cursor: pages.at(-1) }), key = `${query}:${refresh}`;
  useEffect(() => {
    const controller = new AbortController(); let active = true;
    void api<BillingPage>(`/billing?${query}`, { signal: controller.signal }).then(data => { if (active) { setResult({ key, data }); setError(undefined); } }).catch(reason => { if (active) setError({ key, message: messageOf(reason) }); });
    return () => { active = false; controller.abort(); };
  }, [query, key]);
  useEffect(() => {
    if (!projectId) { setJobs(undefined); setJobsError(''); return; }
    const controller = new AbortController(); let active = true; setJobsError('');
    void api<ProjectDetail>(projectPath(projectId), { signal: controller.signal }).then(value => { if (active) setJobs({ projectId, rows: value.jobs }); }).catch(reason => { if (active) setJobsError(messageOf(reason)); });
    return () => { active = false; controller.abort(); };
  }, [projectId]);
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const data = new FormData(event.currentTarget), fromText = String(data.get('from') ?? ''), toText = String(data.get('to') ?? '');
    const from = fromText ? new Date(`${fromText}T00:00:00`).getTime() : undefined;
    const end = toText ? new Date(`${toText}T00:00:00`) : undefined; if (end) end.setDate(end.getDate() + 1);
    const to = end?.getTime();
    if ((from !== undefined && !Number.isFinite(from)) || (to !== undefined && !Number.isFinite(to)) || (from !== undefined && to !== undefined && from >= to)) { setFormError('请选择有效的日期范围，结束日期不能早于开始日期。'); return; }
    const source = String(data.get('source') ?? ''), modelId = String(data.get('modelId') ?? '').trim(), operation = String(data.get('operation') ?? '');
    const imageTask = imageTaskId.trim(), bookTask = bookReviewTaskId.trim(), updateTask = creationUpdateTaskId.trim(), completionTask = bookCompletionTaskId.trim(), structureTask = structurePlanTaskId.trim();
    setFilters({ ...(projectId ? { projectId } : {}), ...(projectId && jobId ? { jobId } : {}), ...(imageTask ? { imageTaskId: imageTask } : {}), ...(bookTask ? { bookReviewTaskId: bookTask } : {}), ...(updateTask ? { creationUpdateTaskId: updateTask } : {}), ...(completionTask ? { bookCompletionTaskId: completionTask } : {}), ...(structureTask ? { structurePlanTaskId: structureTask } : {}), ...(imageStage ? { imageStage: imageStage as BillingFilters['imageStage'] } : {}), ...(source ? { source: source as BillingSource } : {}), ...(modelId ? { modelId } : {}), ...(operation ? { operation: operation as BillingFilters['operation'] } : {}), ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }), limit: Number(data.get('limit')) });
    setPages([undefined]); setRefresh(value => value + 1); setFormError(''); setNotice('');
  }
  const page = result?.key === key ? result.data : undefined, failure = error?.key === key ? error.message : undefined;
  const reset = () => { setPages([undefined]); setRefresh(value => value + 1); };
  function showTask(row: BillingRow) {
    setProjectId(row.projectId); setJobId(row.jobId ?? ''); setImageTaskId(row.imageTaskId ?? ''); setImageStage('');
    setBookReviewTaskId(row.subject.kind === 'book-review' ? row.subject.taskId : '');
    setCreationUpdateTaskId(row.subject.kind === 'creation-update' || row.subject.kind === 'material-application-plan' ? row.subject.taskId : '');
    setBookCompletionTaskId(''); setStructurePlanTaskId(row.subject.kind === 'structure-plan' ? row.subject.taskId : '');
    setFilters({ projectId: row.projectId, ...(row.subject.kind === 'structure-plan' ? { structurePlanTaskId: row.subject.taskId } : row.subject.kind === 'image-task' ? { imageTaskId: row.subject.taskId } : row.subject.kind === 'book-review' ? { bookReviewTaskId: row.subject.taskId } : row.subject.kind === 'creation-update' || row.subject.kind === 'material-application-plan' ? { creationUpdateTaskId: row.subject.taskId } : { jobId: row.subject.jobId }), limit: 25 });
    setFormRevision(value => value + 1); setFormError(''); setNotice(filters.bookCompletionTaskId ? '已缩小为此请求所属的单个子任务，已清除自动成书／修订任务及其他筛选。' : '已显示此任务的全部用量，其他筛选已清除。'); setSelected(undefined); reset();
  }
  return <section className="billing-page page-padding"><div className="page-heading"><div><h1>用量与费用</h1><p>查看本应用记录的请求、用量和费用。</p></div><button onClick={reset}><RefreshCw size={16}/>刷新账目</button></div>
    <p className="policy-note">包括失败、取消、归档小说和未发布修订的请求。服务商报告、估算与未知分别统计；这里不是账号总账单。</p>
    {filters.bookCompletionTaskId ? <p className="policy-note" aria-label="自动成书与修订费用范围">当前按一项自动成书／修订任务汇总，包含各轮写作、修订、审读与判断请求，以及从备份回退后保留的历史请求。其他已应用的来源、模型、步骤和日期筛选仍会缩小结果。</p> : null}
    {filters.structurePlanTaskId ? <p className="policy-note" aria-label="结构改稿费用范围">当前汇总本次结构规划与正文改稿，包含失败、取消及从备份回退后保留的请求。每次实际调用只计一次。</p> : null}
    <form key={formRevision} className="billing-filters" onSubmit={apply} aria-label="费用筛选"><label>小说<select value={projectId} onChange={event => { setProjectId(event.target.value); setJobId(''); setImageTaskId(''); setImageStage(''); setBookReviewTaskId(''); setCreationUpdateTaskId(''); setBookCompletionTaskId(''); setStructurePlanTaskId(''); }}><option value="">全部小说（含归档）</option>{projects.map(project => <option key={project.id} value={project.id}>{project.title}{project.archive?.archived ? ' · 已归档' : ''}</option>)}</select></label>
      <label>任务<select value={jobId} disabled={!projectId || jobs?.projectId !== projectId} onChange={event => { setJobId(event.target.value); if (event.target.value) { setImageTaskId(''); setImageStage(''); setBookReviewTaskId(''); setCreationUpdateTaskId(''); setBookCompletionTaskId(''); setStructurePlanTaskId(''); } }}><option value="">全部写作任务</option>{jobId && jobs?.projectId === projectId && !jobs.rows.some(job => job.id === jobId) ? <option value={jobId}>历史任务 · {jobId.slice(0, 8)}</option> : null}{jobs?.projectId === projectId ? jobs.rows.map(job => <option key={job.id} value={job.id}>第 {job.startChapter}–{job.startChapter + job.targetChapters - 1} 章 · {job.kind === 'revision' ? '修订' : job.kind === 'import' ? '来源稿审查' : '写作'} · {job.id.slice(0, 8)}</option>) : null}</select></label>
      <label>图片任务编号<input value={imageTaskId} maxLength={200} placeholder="完整任务编号，可留空" onChange={event => { setImageTaskId(event.target.value); if (event.target.value) { setJobId(''); setBookReviewTaskId(''); setCreationUpdateTaskId(''); setBookCompletionTaskId(''); setStructurePlanTaskId(''); } }}/></label>
      <label>图片阶段<select value={imageStage} onChange={event => { setImageStage(event.target.value); if (event.target.value) { setJobId(''); setBookReviewTaskId(''); setCreationUpdateTaskId(''); setBookCompletionTaskId(''); setStructurePlanTaskId(''); } }}><option value="">全部阶段</option>{Object.entries(imageBillingStages).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>整本审读任务编号<input value={bookReviewTaskId} maxLength={200} placeholder="完整任务编号，可留空" onChange={event => { setBookReviewTaskId(event.target.value); if (event.target.value) { setJobId(''); setImageTaskId(''); setImageStage(''); setCreationUpdateTaskId(''); setBookCompletionTaskId(''); setStructurePlanTaskId(''); } }}/></label>
      <label>材料更新任务编号<input value={creationUpdateTaskId} maxLength={200} placeholder="完整任务编号，可留空" onChange={event => { setCreationUpdateTaskId(event.target.value); if (event.target.value) { setJobId(''); setImageTaskId(''); setImageStage(''); setBookReviewTaskId(''); setBookCompletionTaskId(''); setStructurePlanTaskId(''); } }}/></label>
      <label>自动成书／修订任务编号<input value={bookCompletionTaskId} maxLength={200} placeholder="完整任务编号，可留空" onChange={event => { setBookCompletionTaskId(event.target.value); setStructurePlanTaskId(''); if (event.target.value) { setJobId(''); setImageTaskId(''); setImageStage(''); setBookReviewTaskId(''); setCreationUpdateTaskId(''); } }}/></label>
      <label>结构改稿任务编号<input value={structurePlanTaskId} maxLength={200} placeholder="完整任务编号，可留空" onChange={event => { setStructurePlanTaskId(event.target.value); if (event.target.value) { setJobId(''); setImageTaskId(''); setImageStage(''); setBookReviewTaskId(''); setCreationUpdateTaskId(''); setBookCompletionTaskId(''); } }}/></label>
      <label>服务来源<select name="source" defaultValue=""><option value="">全部来源</option>{Object.entries(billingSources).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>配置模型<input name="modelId" maxLength={200} placeholder="完整模型 ID，可留空"/></label>
      <label>步骤<select name="operation" defaultValue=""><option value="">全部步骤</option>{Object.entries(billingOperations).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>开始日期<input name="from" type="date"/></label><label>结束日期<input name="to" type="date"/></label><label>每页请求<select name="limit" defaultValue="25"><option value="10">10 条</option><option value="25">25 条</option><option value="50">50 条</option></select></label>
      <button className="primary">应用筛选</button><p className="form-hint">日期按本机时区，包含所选结束日。图片任务可按编号或阶段筛选；“步骤”用于文字请求。模型筛选使用发起请求时配置的模型；实际路由见详情。</p>
    </form>{jobsError ? <p className="error-text">任务列表：{jobsError}</p> : null}{formError ? <p className="error-text" role="alert">{formError}</p> : null}{notice ? <p className="notice" role="status">{notice}</p> : null}
    {failure ? <div className="error-text" role="alert"><p>{failure}</p><button onClick={reset}>从首页重新读取</button></div> : !page ? <p className="billing-loading" aria-busy="true">正在读取账目…</p> : <>
      <div className="billing-totals" aria-label="全部筛选结果汇总"><article><span>服务商报告金额</span><strong>{usd(page.summary.actualRequests ? page.summary.actualUSD : null)}</strong><small>{page.summary.actualRequests} 次请求提供金额</small></article><article><span>仅有估算</span><strong>{usd(page.summary.estimatedRequests ? page.summary.estimatedUSD : null)}</strong><small>{page.summary.estimatedRequests} 次 · 不与实际金额重复相加</small></article><article><span>金额未提供 / 待核实</span><strong>{page.summary.unknownRequests} / {page.summary.conflictRequests}</strong><small>次请求 · 未提供金额包含订阅请求，不表示零费用</small></article></div>
      <div className="billing-usage-summary"><p><strong><Count value={page.summary.totalRequests}/></strong> 次请求 · <Count value={page.summary.pendingRequests}/> 次结果未结算 · <Count value={page.summary.failedRequests}/> 次失败 · <Count value={page.summary.cancelledRequests}/> 次取消</p><p>已知输入 <Count value={page.summary.knownInputTokens}/> token · 已知输出 <Count value={page.summary.knownOutputTokens}/> token · {page.summary.unknownTokenRequests} 次 token 未知</p><p className="billing-subscription-note">其中订阅请求 {page.summary.subscriptionRequests} 次，只统计用量，不套用 API 单价。此数与上方金额状态重叠，不重复相加。</p><small>汇总覆盖全部筛选结果，不只当前页。</small></div>
      <div className="billing-request-list" aria-label="请求账目">{page.rows.length ? page.rows.map(row => <button key={row.id} className="billing-request-row" onClick={() => setSelected(row.id)}><div><strong>{row.projectTitle}</strong><small>{rowTarget(row)} · {rowActivity(row)} · {billingDate(row.createdAt)}</small><p>{billingSources[row.source]} · {row.modelId}</p><small>{row.displayName} · {requestStatuses[row.status]}</small></div><Cost row={row}/><ChevronRight size={17}/></button>) : <div className="quiet-empty"><ReceiptText size={25}/><p>没有符合条件的请求。历史未报告的金额不会补成零。</p></div>}</div>
      <div className="billing-pagination"><button disabled={pages.length === 1} onClick={() => setPages(value => value.slice(0, -1))}><ChevronLeft size={15}/>上一页</button><span>第 {pages.length} 页 · 本页 {page.rows.length} 条</span><button disabled={!page.nextCursor} onClick={() => setPages(value => [...value, page.nextCursor!])}>下一页<ChevronRight size={15}/></button></div>
    </>}
    {selected ? <RequestDetails key={selected} id={selected} close={() => setSelected(undefined)} showTask={showTask} changed={() => { reset(); setNotice('费用核对已保存，列表已刷新到首页。'); }}/> : null}
  </section>;
}

function RequestDetails({ id, close, changed, showTask }: { id: string; close: () => void; changed: () => void; showTask: (row: BillingRow) => void }) {
  const mounted = useRef(true);
  const [read, setRead] = useState<RequestRead>(), [error, setError] = useState(''), [busy, setBusy] = useState(false), [retry, setRetry] = useState(0), [notice, setNotice] = useState('');
  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController(); let active = true; setError('');
    void api<RequestRead>(`/billing/requests/${encodeURIComponent(id)}`, { signal: controller.signal }).then(value => { if (active) setRead(value); }).catch(reason => { if (active) setError(messageOf(reason)); });
    return () => { mounted.current = false; active = false; controller.abort(); };
  }, [id, retry]);
  async function reconcile() {
    if (!read?.reconciliation.eligible || read.request.subject.kind === 'image-task') return;
    setBusy(true); setError(''); setNotice('');
    try { const value = await api<RequestRead>(`/billing/requests/${encodeURIComponent(id)}/reconcile`, { method: 'POST', body: {} }); if (mounted.current) { setRead(value); setNotice('已读取服务商账单资料，未生成新内容。'); changed(); } }
    catch (reason) { if (mounted.current) setError(messageOf(reason)); } finally { if (mounted.current) setBusy(false); }
  }
  const row = read?.request;
  const bookReference = row?.subject.kind === 'book-review'
    ? row.subject.stage === 'leaf' ? `审读片段编号：${row.subject.unitId}`
      : `${'scopePurpose' in row.subject ? { 'book-reduce': '整书归并', 'book-reconcile': '交叉核对', 'book-final': '最终评审', 'book-repair-plan': '修订方案规划' }[row.subject.scopePurpose]
        : row.subject.stage === 'issue-review' ? '议题复核' : '材料综合'}范围编号：${row.subject.scopeId}`
    : '';
  return <Modal title="请求用量与费用" locked={busy} close={close}><div className="billing-detail">{error ? <p className="error-text" role="alert">{error}</p> : null}{notice ? <p className="notice" role="status">{notice}</p> : null}{!row ? <><p>正在读取请求账目…</p>{error ? <button onClick={() => setRetry(value => value + 1)}>重新读取</button> : null}</> : <>
    <p>{row.projectTitle} · {rowTarget(row)} · {rowActivity(row)}</p><p className="muted">{billingDate(row.createdAt)} · {requestStatuses[row.status]}</p><div className="billing-detail-cost"><Cost row={row}/></div>
    {row.status === 'pending' ? <p className="policy-note">尚未记录请求结果，可能仍在运行，也可能曾被中断。核对金额不会把结果改为成功。</p> : null}
    {row.mode !== 'subscription' && row.cost.status === 'actual' && row.cost.estimatedAmount !== null ? <p className="form-hint">原估算 {usd(row.cost.estimatedAmount)}，仅作比较，不重复累计。</p> : null}
    {row.cost.status === 'conflict' ? <p className="warning">不同费用证据不一致，暂不选取其中一项作为实际金额，请核对来源。</p> : null}
    {row.cost.reason && costReasons[row.cost.reason] ? <p className="form-hint">{costReasons[row.cost.reason]}</p> : null}
    {row.mode === 'subscription' ? <p className="policy-note">这是订阅额度中的请求，不代表逐请求美元账单，也不表示免费。</p> : null}
    <section className="billing-task-reference"><p className="form-hint">{row.subject.kind === 'structure-plan' ? '结构改稿任务编号' : row.subject.kind === 'image-task' ? '图片任务编号' : row.subject.kind === 'book-review' ? '整本审读任务编号' : row.subject.kind === 'creation-update' || row.subject.kind === 'material-application-plan' ? '材料更新任务编号' : '所属任务编号'}：{row.subject.kind === 'writing-job' ? row.subject.jobId : row.subject.taskId}</p>{row.subject.kind === 'image-task' ? <p className="form-hint">本次尝试编号：{row.subject.attemptId} · {row.subject.target.kind === 'cover' ? `请求时书名：${row.subject.target.title}` : `请求时稿件编号：${row.subject.target.candidateId}`}。以上为请求时保存的记录。</p> : row.subject.kind === 'book-review' ? <p className="form-hint">{bookReference}。按请求时固定的正文与设定版本记录；请求成功不代表整本小说已完成审查。</p> : row.subject.kind === 'creation-update' || row.subject.kind === 'material-application-plan' ? <p className="form-hint">范围编号：{row.subject.scopeId}。按请求时固定的材料与设计版本记录；请求成功不代表更新已采用或已有稿件已完成修订。</p> : null}<button disabled={busy} onClick={() => showTask(row)}>查看此任务全部用量</button></section>
    <dl><div><dt>计费来源</dt><dd>{billingSources[row.source]}</dd></div><div><dt>请求时连接</dt><dd>{row.displayName}</dd></div><div><dt>配置模型</dt><dd>{row.modelId}</dd></div><div><dt>实际模型</dt><dd>{row.actualModel ?? '服务商未报告'}</dd></div><div><dt>实际提供商</dt><dd>{row.upstreamProvider ?? '服务商未报告'}</dd></div><div><dt>输入 / 输出 token</dt><dd>{row.usage.status === 'known' ? `${exactNumber(row.usage.inputTokens)} / ${exactNumber(row.usage.outputTokens)}` : '未知'}</dd></div>{row.usage.status === 'known' ? <><div><dt>其中缓存读取</dt><dd>{row.usage.cachedInputTokens === null ? '未知' : exactNumber(row.usage.cachedInputTokens)}</dd></div><div><dt>其中推理</dt><dd>{row.usage.reasoningTokens === null ? '未知' : exactNumber(row.usage.reasoningTokens)}</dd></div></> : null}<div><dt>缓存写入 token</dt><dd>{row.cachedWriteTokens === null ? '服务商未报告' : exactNumber(row.cachedWriteTokens)}</dd></div></dl><p className="form-hint">缓存与推理细分不再加到输入、输出总数上。费用是否已知与 token 是否已知分别判断。</p>
    <section className="billing-reconcile"><h3>核对费用</h3>{row.subject.kind === 'image-task' ? <p className="muted">{reconcileReasons['image-task']}</p> : read?.reconciliation.eligible ? <><p>只读取这次请求的服务商账单资料，不重新生成正文。</p><button disabled={busy} onClick={() => { void reconcile(); }}>{busy ? '正在核对…' : '核对 OpenRouter 费用'}</button></> : <p className="muted">{read?.reconciliation.reason ? reconcileReasons[read.reconciliation.reason] : '这次请求暂不支持核对。'}</p>}{row.source === 'chatgpt' ? <ManageUsage/> : null}</section>
    <details className="billing-observations"><summary>费用来源与记录 · {row.observations.length} 项</summary>{row.observations.length ? row.observations.map(observation => <article key={observation.id}><strong>{observationSources[observation.source]} · {billingDate(observation.observedAt)}</strong><p>{observation.cost ? usd(observation.cost.amount) : observation.costError === 'invalid' ? '返回金额格式无效，未计作零' : observation.costError === 'unsupported' ? '此接口未提供可确认的美元金额' : '未报告金额'}</p>{observation.generationId ? <p>服务商生成编号：{observation.generationId}</p> : null}{observation.actualModel ? <p>实际模型：{observation.actualModel}</p> : null}{observation.upstreamProvider ? <p>提供商：{observation.upstreamProvider}</p> : null}{observation.source === 'image-response' || observation.source === 'image-response-header' ? <>{observation.providerRequestId ? <p>服务商请求编号：{observation.providerRequestId}</p> : null}{observation.cost ? <p>原始金额记录：{observation.cost.raw}</p> : null}{observation.source === 'image-response' ? <><p>输入 / 输出 token：{observation.usage.inputTokens === null ? '未知' : exactNumber(observation.usage.inputTokens)} / {observation.usage.outputTokens === null ? '未知' : exactNumber(observation.usage.outputTokens)}{observation.usage.status === 'unknown' ? '（不完整或无效，未计入已知用量）' : ''}</p><p>其中图像输入 / 文字输入：{observation.usage.inputImageTokens === null ? '未知' : exactNumber(observation.usage.inputImageTokens)} / {observation.usage.inputTextTokens === null ? '未知' : exactNumber(observation.usage.inputTextTokens)}</p><p>其中图像输出 / 文字输出：{observation.usage.outputImageTokens === null ? '未知' : exactNumber(observation.usage.outputImageTokens)} / {observation.usage.outputTextTokens === null ? '未知' : exactNumber(observation.usage.outputTextTokens)}</p><p className="form-hint">图像、文字与缓存 token 是细分记录，不额外叠加到输入、输出总数。</p></> : null}</> : null}</article>) : <p>没有收到费用证据。</p>}<p className="form-hint">请求编号：{row.id}</p><p className="form-hint">服务商生成编号：{row.generationId ?? '未记录'}</p></details>
    </>}</div></Modal>;
}
