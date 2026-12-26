import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { ImageOutputCursor, ImageTargetResolution, ImageTask, ImageTaskHistory, ReceivedImageOutput, StoredImageBrief, StoredImageReview } from '../../src/images/types';
import type { FullConnection as Connection, JobDetail, ProjectDetail } from './types';
import { api, messageOf } from './api';
import { time } from './labels';
import { ImageAsset } from './ImageAsset';
import { ImageReferences, outputReference } from './ImageReferences';
import { ImageRunFields, emptyImageSettings, imageSettingsProblem } from './ImageRunFields';
import { imageDirectors, pendingImageDirectors, imageOutputs, imagePath, imageReason, imageTarget, imageTasks, phaseLabels, referenceKey, targetLabel, taskLabels, taskPath } from './image-api';
import type { ImageDirectorOption, ImageRunSettings, ImageTaskDetail, ImageTaskPage, PublicImageConnection, SelectedImageReference } from './image-api';
import { acknowledgeImageLaunch, launchImageTask, useImageLaunchState } from './image-launch-state';
import type { ImageLaunchState } from './image-launch-state';
import './image-studio.css';

const CoverStudio = lazy(() => import('./CoverStudio'));

export default function ImageStudio({ detail, jobDetail, connections, readOnly, initialCandidateId, settings, billing, changed }: {
  detail: ProjectDetail; jobDetail: JobDetail | null; connections: Connection[]; readOnly: boolean; initialCandidateId?: string;
  settings: () => void; billing: (taskId?: string) => void; changed: () => void;
}) {
  const projectId = detail.project.id;
  const launch = useImageLaunchState(projectId);
  const [view, setView] = useState<'create' | 'tasks' | 'gallery' | 'cover'>('create'), [images, setImages] = useState<PublicImageConnection[]>([]);
  const [epoch, setEpoch] = useState(0), [connectionError, setConnectionError] = useState(''), [newTask, setNewTask] = useState('');
  const [references, setReferences] = useState<SelectedImageReference[]>([]), [notice, setNotice] = useState('');
  const [creationCandidate, setCreationCandidate] = useState(initialCandidateId);
  const directorKey = JSON.stringify(connections);
  const [directorState, setDirectorState] = useState<{ key: string; options: ImageDirectorOption[] } | null>(null);
  const directors = directorState?.key === directorKey ? directorState.options : pendingImageDirectors(connections);
  useEffect(() => {
    const abort = new AbortController(); setDirectorState(null);
    void imageDirectors(connections, abort.signal).then(options => { if (!abort.signal.aborted) setDirectorState({ key: directorKey, options }); });
    return () => abort.abort();
  }, [connections, directorKey, epoch]);
  useEffect(() => {
    const abort = new AbortController(); setConnectionError('');
    void api<{ connections: PublicImageConnection[] }>('/image-connections', { signal: abort.signal }).then(value => { if (!abort.signal.aborted) setImages(value.connections); }).catch(reason => { if (!abort.signal.aborted) setConnectionError(messageOf(reason)); });
    return () => abort.abort();
  }, [epoch]);
  function reference(output: ReceivedImageOutput) {
    const item = outputReference(projectId, output);
    if (!references.some(value => referenceKey(value.selection) === referenceKey(item.selection))) {
      if (references.length >= 16 || item.bytes > 14 * 1024 * 1024 || references.reduce((n, value) => n + value.bytes, item.bytes) > 32 * 1024 * 1024) { setNotice('这张图超出当前参考数量或大小上限，请先减少参考。'); return; }
      setReferences(old => [...old, item]);
    }
    setCreationCandidate(output.target.kind === 'chapter' ? output.target.candidateId : undefined);
    setView('create'); setNotice('已加入新任务的参考图片，请填写这次希望保留或修改的内容。');
  }
  return <section className="image-studio page-padding" aria-label="封面与插图"><div className="section-line"><div><h2>封面与插图</h2><p className="muted">把故事中的画面交给 Agent 构图、绘制与审查。</p></div><button onClick={() => setEpoch(value => value + 1)}>刷新图片工作台</button></div><p className="form-hint">先采用封面底图，再到“封面排版”添加书名与作者，保存完整封面。</p>
    <nav className="image-studio-tabs" aria-label="图片工作区">{([['create', '新的配图'], ['tasks', '图片任务'], ['cover', '封面排版'], ['gallery', '图片历史']] as const).map(([id, label]) => <button key={id} className={view === id ? 'active' : ''} aria-current={view === id ? 'page' : undefined} onClick={() => { setView(id); setNotice(''); }}>{label}</button>)}<button onClick={() => billing()}>查看小说费用</button></nav>
    {connectionError ? <p className="error-text" role="alert">{connectionError}</p> : null}{notice ? <p className="notice" role="status">{notice}</p> : null}
    {launch.phase !== 'clear' ? <div className="image-task-reason" role="status"><p>{launch.phase === 'pending' ? '正在确认图片任务的启动结果，暂不能再次生成。切换页面不会取消已经发送的请求。' : launch.phase === 'uncertain' ? '上次图片任务的启动结果尚未确认。请先核对最新任务列表，避免重复生成；应用不会自动取消或重试。' : '浏览器无法读取启动记录，暂不能新建图片任务。请检查浏览器存储后重新打开。'}</p>{launch.phase === 'uncertain' && view !== 'tasks' ? <button onClick={() => setView('tasks')}>查看图片任务</button> : null}</div> : null}
    {view === 'create' ? <ImageCreate detail={detail} jobDetail={jobDetail} initialCandidateId={creationCandidate} directors={directors} images={images} references={references} setReferences={setReferences} launchBlocked={launch.phase !== 'clear'} readOnly={readOnly} settings={settings} created={task => { setCreationCandidate(task.target.kind === 'chapter' ? task.target.candidateId : undefined); setReferences([]); setNewTask(task.id); setView('tasks'); changed(); }}/>
      : view === 'tasks' ? <ImageTasks key={`${projectId}:${epoch}`} projectId={projectId} initialTask={newTask} directors={directors} images={images} launch={launch} readOnly={readOnly} settings={settings} billing={billing} reference={reference} changed={changed}/>
        : view === 'cover' ? <Suspense fallback={<p role="status">正在打开封面排版…</p>}><CoverStudio key={`${projectId}:${epoch}`} projectId={projectId} projectTitle={detail.project.title} readOnly={readOnly} changed={changed} createBackground={() => { setCreationCandidate(undefined); setView('create'); }}/></Suspense>
          : <ImageGallery key={`${projectId}:${epoch}`} projectId={projectId} reference={reference} readOnly={readOnly}/>}
  </section>;
}

function ImageCreate({ detail, jobDetail, initialCandidateId, directors, images, references, setReferences, launchBlocked, readOnly, settings, created }: {
  detail: ProjectDetail; jobDetail: JobDetail | null; initialCandidateId?: string; directors: ImageDirectorOption[]; images: PublicImageConnection[];
  references: SelectedImageReference[]; setReferences: (value: SelectedImageReference[]) => void; launchBlocked: boolean; readOnly: boolean; settings: () => void; created: (value: ImageTask) => void;
}) {
  const [choice, setChoice] = useState(initialCandidateId ?? 'cover'), [target, setTarget] = useState<ImageTargetResolution>();
  const [targetError, setTargetError] = useState(''), [targetLoading, setTargetLoading] = useState(false), [intent, setIntent] = useState('');
  const [run, setRun] = useState<ImageRunSettings>(emptyImageSettings), [briefBudget, setBriefBudget] = useState(4), [reviewBudget, setReviewBudget] = useState(3), [maxRevisions, setMaxRevisions] = useState(2), [autoAdopt, setAutoAdopt] = useState(true);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''); const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const rounds = 1 + maxRevisions;
  const minimum = (references.length + (choice === 'cover' ? 1 : 2)) * rounds;
  const privateCandidate = jobDetail?.candidateStatus === 'staged' ? jobDetail.candidate : null;
  const choiceAvailable = choice === 'cover' || detail.chapters.some(chapter => chapter.candidateId === choice) || privateCandidate?.id === choice;
  const choiceRole = choice === 'cover' ? 'cover' : detail.chapters.some(chapter => chapter.candidateId === choice) ? 'official' : privateCandidate?.id === choice ? 'private' : 'unavailable';
  useEffect(() => {
    const abort = new AbortController(); setTarget(undefined); setTargetError(''); setTargetLoading(true);
    if (!choiceAvailable) { setTargetLoading(false); setTargetError('此前选择的稿件已换版或不再可用，请重新选择配图位置。'); return () => abort.abort(); }
    if (choice === 'cover' && detail.creationSummary?.status !== 'ready') { setTargetLoading(false); setTargetError('先完成开书设计，再为这本小说创作封面底图。'); return () => abort.abort(); }
    void imageTarget(detail.project.id, choice === 'cover' ? { kind: 'cover' } : { kind: 'chapter', candidateId: choice }, abort.signal)
      .then(value => { if (!abort.signal.aborted) setTarget(value); }).catch(reason => { if (!abort.signal.aborted) setTargetError(messageOf(reason)); }).finally(() => { if (!abort.signal.aborted) setTargetLoading(false); });
    return () => abort.abort();
  }, [detail.project.id, detail.project.title, detail.creationSummary?.hash, detail.creationSummary?.status, choice, choiceAvailable, choiceRole]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!target || !choiceAvailable || launchBlocked || busy || readOnly || targetLoading) return;
    const issue = imageSettingsProblem(run, images, references.length, directors); if (issue) { setError(issue); return; }
    setBusy(true); setError('');
    try {
      const task = await launchImageTask(detail.project.id, { target: target.target, intent, references: references.map(value => value.selection),
        policy: { maxBriefRequests: Math.max(minimum, briefBudget), maxGenerationRequests: rounds, maxReviewRequests: Math.max(rounds, reviewBudget), maxRevisions, autoAdopt }, ...run });
      if (mounted.current) created(task);
    } catch (reason) { if (mounted.current) setError(messageOf(reason)); } finally { if (mounted.current) setBusy(false); }
  }
  return <form aria-label="图片创作" className="image-create" onSubmit={submit}><fieldset disabled={busy || readOnly}><label>配图位置<select value={choice} onChange={event => { if (event.target.value !== choice) { setTarget(undefined); setChoice(event.target.value); } }}><option value="cover">封面底图</option>{!choiceAvailable ? <option value={choice} disabled>原稿件已换版，请重新选择</option> : null}{detail.chapters.map(chapter => <option key={chapter.candidateId} value={chapter.candidateId}>第 {chapter.chapter} 章 · 正式稿</option>)}{privateCandidate ? <option value={privateCandidate.id}>第 {privateCandidate.chapter} 章 · 已复核私稿</option> : null}</select></label>
    {targetLoading ? <p role="status" className="muted">正在确认稿件版本…</p> : targetError ? <p className="warning" role="status">{targetError}</p> : target ? <p className="form-hint">已选择{targetLabel(target.target)}。{target.binding ? '采用新图时会检查并更新此位置的图片。' : '生成结果只绑定本次选择的版本。'}</p> : null}
    <label>图片想法<textarea rows={4} maxLength={4000} value={intent} onChange={event => setIntent(event.target.value)} placeholder="例如：画渡口重逢的一刻，人物背对镜头，雾气里隐约露出旧船。也可以留空，让 Agent 根据故事构图。"/></label>
    <ImageReferences projectId={detail.project.id} selected={references} change={setReferences} disabled={busy || readOnly}/>
    <h3>模型与画面</h3><ImageRunFields directors={directors} images={images} value={run} change={setRun} disabled={busy || readOnly} settings={settings}/>
    <label>最多自动修改<select value={maxRevisions} onChange={event => setMaxRevisions(Number(event.target.value))}>{[0, 1, 2, 3].map(count => <option key={count} value={count}>{count === 0 ? '不自动修改' : `${count} 次`}</option>)}</select></label>
    <p className="form-hint">审图发现问题时，Agent 根据原图和报告调整构图后重新绘制。本次最多绘制 {rounds} 张；无法判断时停止，不自动重绘。每次图片与费用都保留。</p>
    <details className="image-advanced"><summary>本次请求预算</summary><div className="image-field-grid"><label>构图请求上限<input type="number" min={minimum} max={100} step={1} value={Math.max(minimum, briefBudget)} onChange={event => setBriefBudget(Number(event.target.value))}/></label><label>审图请求上限<input type="number" min={rounds} max={100} step={1} value={Math.max(rounds, reviewBudget)} onChange={event => setReviewBudget(Number(event.target.value))}/></label></div><p className="form-hint">按当前参考和最多 {rounds} 轮计算，构图至少预留 {minimum} 次请求。绘图上限 {rounds} 次，审图上限 {Math.max(rounds, reviewBudget)} 次；这些是整个任务的累计上限，暂停恢复不会重置。</p></details>
    <label className="image-checkbox"><input type="checkbox" checked={autoAdopt} onChange={event => setAutoAdopt(event.target.checked)}/><span>审图通过后自动采用</span></label>
    </fieldset>{error ? <p className="error-text" role="alert">{error}</p> : null}<div className="form-actions left"><button className="primary" disabled={busy || readOnly || launchBlocked || !choiceAvailable || !target || targetLoading || !run.directorConnectionId || !run.imageConnectionId}>{busy ? '正在启动…' : '开始生成'}</button></div>{readOnly ? <p className="muted">小说已归档，仍可在图片历史中查看和下载。</p> : null}</form>;
}

function ImageTasks({ projectId, initialTask, directors, images, launch, readOnly, settings, billing, reference, changed }: {
  projectId: string; initialTask: string; directors: ImageDirectorOption[]; images: PublicImageConnection[]; launch: ImageLaunchState; readOnly: boolean;
  settings: () => void; billing: (taskId: string) => void; reference: (output: ReceivedImageOutput) => void; changed: () => void;
}) {
  const [page, setPage] = useState<ImageTaskPage>(), [selected, setSelected] = useState(initialTask), [error, setError] = useState(''), [epoch, setEpoch] = useState(0), [loading, setLoading] = useState(false);
  const [before, setBefore] = useState<ImageOutputCursor>();
  const [checkedLaunch, setCheckedLaunch] = useState('');
  useEffect(() => {
    const abort = new AbortController(); let timer: ReturnType<typeof setTimeout>; setLoading(true); setPage(undefined); setError(''); setCheckedLaunch('');
    async function read() {
      try { const value = await imageTasks(projectId, before, abort.signal); if (abort.signal.aborted) return; setPage(value); setSelected(old => old || value.tasks[0]?.id || ''); setError(''); if (!before && launch.phase === 'uncertain') setCheckedLaunch(launch.snapshot); if (value.tasks.some(task => task.active)) timer = setTimeout(() => { void read(); }, 2500); }
      catch (reason) { if (!abort.signal.aborted) { setCheckedLaunch(''); setError(messageOf(reason)); } } finally { if (!abort.signal.aborted) setLoading(false); }
    }
    void read(); return () => { abort.abort(); clearTimeout(timer); };
  }, [projectId, before?.createdAt, before?.id, epoch, launch.snapshot]);
  return <div className="image-tasks"><div className="section-line"><h3>图片任务</h3><button disabled={loading} onClick={() => setEpoch(value => value + 1)}>刷新任务</button></div>{error ? <p className="error-text" role="alert">{error}</p> : null}
    {page?.tasks.length ? <div className="image-task-list">{page.tasks.map(task => <button key={task.id} data-image-task-id={task.id} className={selected === task.id ? 'selected' : ''} onClick={() => setSelected(task.id)}><span><strong>{targetLabel(task.target)}</strong><small>{time(task.createdAt)}</small></span><span>{taskLabels[task.status]}{task.active ? task.status === 'running' ? ` · ${phaseLabels[task.phase]}` : ' · 正在收尾' : ''}</span></button>)}</div> : !loading ? <p className="muted">尚无图片任务。先从“新的配图”开始。</p> : <p role="status">正在读取任务…</p>}
    <div className="image-pagination">{before ? <button onClick={() => { setBefore(undefined); setSelected(''); }}>返回最新任务</button> : null}{page?.nextCursor ? <button onClick={() => { setBefore(page.nextCursor!); setSelected(''); }}>更早的任务</button> : null}</div>
    {launch.phase === 'uncertain' ? <div className="image-task-reason"><p>核对最新列表中的任务与开始时间后，再决定是否新建。此确认仅解除当前浏览器页面的启动保护，不会取消或重试已有任务。</p><button disabled={readOnly || loading || !!error || !!before || checkedLaunch !== launch.snapshot} onClick={() => { try { acknowledgeImageLaunch(projectId, checkedLaunch); setCheckedLaunch(''); } catch (reason) { setError(messageOf(reason)); } }}>已核对最新任务，允许新建</button></div> : null}
    {selected ? <ImageTaskView key={selected} projectId={projectId} taskId={selected} directors={directors} images={images} readOnly={readOnly} settings={settings} billing={() => billing(selected)} reference={reference} changed={() => { setEpoch(value => value + 1); changed(); }}/> : null}
  </div>;
}

function ImageTaskView({ projectId, taskId, directors, images, readOnly, settings, billing, reference, changed }: { projectId: string; taskId: string; directors: ImageDirectorOption[]; images: PublicImageConnection[]; readOnly: boolean; settings: () => void; billing: () => void; reference: (output: ReceivedImageOutput) => void; changed: () => void }) {
  const [detail, setDetail] = useState<ImageTaskDetail>(), [epoch, setEpoch] = useState(0), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [run, setRun] = useState<ImageRunSettings>(emptyImageSettings), [notice, setNotice] = useState(''); const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    const abort = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try { const value = await api<ImageTaskDetail>(taskPath(projectId, taskId), { signal: abort.signal }); if (abort.signal.aborted) return; setDetail(value); setError(''); if (value.active || ['running', 'queued'].includes(value.task.status)) timer = setTimeout(() => { void read(); }, 1200); }
      catch (reason) { if (!abort.signal.aborted) setError(messageOf(reason)); }
    }
    void read(); return () => { abort.abort(); clearTimeout(timer); };
  }, [projectId, taskId, epoch]);
  const output = detail?.history.outputs.at(-1), review = output ? detail?.history.reviews.filter(item => item.outputId === output.id).at(-1) : undefined;
  async function action(name: 'pause' | 'cancel' | 'resume' | 'adopt') {
    if (!detail || busy || readOnly) return;
    if (name === 'resume') { const issue = imageSettingsProblem(run, images, detail.task.context.references.length, directors); if (issue) { setError(issue); return; } }
    if (name === 'adopt' && (!output || !review)) return;
    setBusy(true); setError(''); setNotice('');
    try {
      await api(`${taskPath(projectId, taskId)}/${name}`, { method: 'POST', body: name === 'resume' ? run : name === 'adopt' ? { outputId: output!.id, reviewId: review!.id, expectedBindingRevision: detail.binding?.revision ?? 0 } : {} });
      if (mounted.current) { setNotice(name === 'adopt' ? '图片已采用。' : name === 'pause' ? '已请求暂停，正在等待本次调用收尾。' : name === 'cancel' ? '已取消任务，已保存结果和费用会保留。' : '任务正在继续。'); setEpoch(value => value + 1); changed(); }
    } catch (reason) { if (mounted.current) setError(messageOf(reason)); } finally { if (mounted.current) setBusy(false); }
  }
  const task = detail?.task, ended = task && ['completed', 'cancelled'].includes(task.status);
  const canResume = task && !detail?.active && !ended && detail?.progress.canResume;
  const limits = task ? { brief: task.policy.maxBriefRequests, generate: task.policy.maxGenerationRequests, review: task.policy.maxReviewRequests } : null;
  return <section className="image-task-detail" aria-label="图片任务详情">{error ? <p className="error-text" role="alert">{error}</p> : null}{notice ? <p className="notice" role="status">{notice}</p> : null}{detail && task && limits ? <><div className="section-line"><h3>{targetLabel(task.target)}</h3><button onClick={billing}>查看本次费用</button></div><p className="image-task-status" role="status">{taskLabels[task.status]}{detail.active ? task.status === 'running' ? ` · 正在${phaseLabels[task.phase]}` : ' · 正在收尾' : ''}</p><p className="image-round-progress" role="status">第 {detail.progress.round} 轮 · 已生成 {detail.progress.generated} 张 · 最多绘制 {detail.progress.maxGenerations} 张{detail.progress.maxRevisions ? ` · 最多自动修改 ${detail.progress.maxRevisions} 次` : ' · 本任务未授权自动修改'}{detail.progress.next === 'repair' ? ' · 将根据审图反馈修改构图' : ''}</p><ol className="image-stage-progress">{(['brief', 'generate', 'review'] as const).map(stage => <li key={stage} className={task.phase === stage ? 'current' : ''}><strong>{phaseLabels[stage]}</strong><span>{detail.history.requestCounts[stage]} / {limits[stage]} 次请求</span></li>)}</ol>{task.reason || detail.progress.reason ? <p className="image-task-reason">{imageReason(detail.progress.reason ?? task.reason)}</p> : null}
      {detail.history.openRequests.length ? <p className="form-hint">仍有 {detail.history.openRequests.length} 项请求等待收尾，暂停后可能继续收到图片或费用记录。</p> : null}
      <div className="image-task-actions">{!ended ? <><button disabled={busy || readOnly || !detail.active || task.status === 'paused'} onClick={() => { void action('pause'); }}>暂停任务</button><button disabled={busy || readOnly} onClick={() => { void action('cancel'); }}>取消任务</button></> : null}<button disabled={busy} onClick={() => setEpoch(value => value + 1)}>刷新详情</button></div>
      {task.context.intent ? <details className="image-advanced"><summary>本次图片想法</summary><p>{task.context.intent}</p></details> : null}
      {detail.history.briefs.at(-1) ? <details className="image-advanced"><summary>查看最新构图方案</summary><ImageBriefDetails brief={detail.history.briefs.at(-1)!}/></details> : null}
      {output ? <article className="image-task-output" data-output-id={output.id}><h3>最新收到的图片</h3><ImageAsset path={`${imagePath(projectId)}/${encodeURIComponent(output.id)}/view`} downloadPath={`${imagePath(projectId)}/${encodeURIComponent(output.id)}/raw`} alt={`${targetLabel(output.target)}预览`}/>{review ? <ImageReviewDetails review={review}/> : <p className="muted">图片已保存，等待有效的审图报告。</p>}<div className="image-task-actions">{review?.payload.status === 'pass' && detail.progress.next === 'adopt' && !ended ? <button className="primary" disabled={busy || readOnly || detail.active} onClick={() => { void action('adopt'); }}>采用这张图片</button> : null}{detail.binding?.outputId === output.id ? <p className="positive">此图已采用 · 版本 {detail.binding.revision}</p> : null}<button disabled={readOnly || busy} onClick={() => reference(output)}>用作新图参考</button></div>{detail.binding && detail.binding.outputId !== output.id && !ended ? <p className="form-hint">当前位置已有采用图片；采用本图会更新该位置，旧图仍保存在历史中。</p> : null}</article> : <p className="muted">尚未收到完整图片，已产生的请求可在费用中心查看。</p>}
      <ImageTaskHistoryDetails projectId={projectId} history={detail.history}/>
      {canResume ? <form className="image-resume" aria-label="继续图片任务" onSubmit={event => { event.preventDefault(); void action('resume'); }}><h3>继续任务</h3><p className="form-hint">重新选择本机连接；已保存的构图与图片会复用，不会因重新打开页面自动付费。</p><ImageRunFields directors={directors} images={images} value={run} change={setRun} disabled={busy || readOnly} settings={settings}/><button className="primary" disabled={busy || readOnly}>继续任务</button></form> : null}
    </> : !error ? <p role="status">正在读取任务详情…</p> : null}</section>;
}

function ImageBriefDetails({ brief }: { brief: StoredImageBrief }) {
  const value = brief.payload;
  return <><h4>画面用途</h4><p>{value.purpose}</p><h4>构图</h4><p>{value.composition}</p><h4>绘图描述</h4><p>{value.prompt}</p>{value.required.length ? <><h4>需要保留</h4><ul>{value.required.map((item, index) => <li key={index}>{item}</li>)}</ul></> : null}{value.excluded.length ? <><h4>需要避免</h4><ul>{value.excluded.map((item, index) => <li key={index}>{item}</li>)}</ul></> : null}{value.sourceUses.length ? <><h4>来源使用</h4><ul>{value.sourceUses.map(item => <li key={item.id}>{item.rationale}</li>)}</ul></> : null}{value.references.length ? <><h4>参考图用途</h4><ul>{value.references.map(item => <li key={item.id}>{item.purpose}</li>)}</ul></> : null}<p className="form-hint">画面比例 {value.output.aspectRatio}{value.output.leaveTitleSpace ? ' · 留出标题位置' : ''}</p></>;
}

function ImageReviewDetails({ review }: { review: StoredImageReview }) {
  return <div className="image-review" data-review-id={review.id}><h3>{review.payload.status === 'pass' ? '审图通过' : review.payload.status === 'fail' ? '审图发现问题' : '暂时无法判断'}</h3><p>{review.payload.summary}</p>{review.payload.issues.length ? <ul>{review.payload.issues.map((item, index) => <li key={index}><strong>{item.severity === 'major' ? '需要修改' : '建议调整'}</strong>：{item.message}</li>)}</ul> : null}</div>;
}

function ImageTaskHistoryDetails({ projectId, history }: { projectId: string; history: ImageTaskHistory }) {
  const [open, setOpen] = useState(false), [selectedOutput, setSelectedOutput] = useState('');
  const outputs = new Map<string, ReceivedImageOutput[]>(), reviews = new Map<string, StoredImageReview[]>();
  for (const output of history.outputs) outputs.set(output.briefId, [...(outputs.get(output.briefId) ?? []), output]);
  for (const review of history.reviews) reviews.set(review.outputId, [...(reviews.get(review.outputId) ?? []), review]);
  const briefs = new Set(history.briefs.map(brief => brief.id));
  const retained = history.outputs.filter(output => !briefs.has(output.briefId));
  function outputCard(output: ReceivedImageOutput) {
    return <article key={output.id} data-history-output-id={output.id}><h4>生成图片 · {time(output.createdAt)}</h4><button onClick={() => setSelectedOutput(value => value === output.id ? '' : output.id)}>{selectedOutput === output.id ? '收起历史图片' : '查看历史图片'}</button>{selectedOutput === output.id ? <ImageAsset path={`${imagePath(projectId)}/${encodeURIComponent(output.id)}/view`} downloadPath={`${imagePath(projectId)}/${encodeURIComponent(output.id)}/raw`} alt={`${targetLabel(output.target)}历史图片`} compact/> : null}{reviews.get(output.id)?.map(review => <ImageReviewDetails key={review.id} review={review}/>)}{!reviews.has(output.id) ? <p className="muted">尚无已保存的审图报告。</p> : null}</article>;
  }
  return <details className="image-advanced" onToggle={event => setOpen(event.currentTarget.open)}><summary>完整创作历史 · {history.briefs.length} 份构图 / {history.outputs.length} 张图片 / {history.reviews.length} 份审图</summary>{open ? <div aria-label="完整图片创作历史">{history.briefs.map((brief, index) => <section key={brief.id} data-history-brief-id={brief.id}><h3>构图方案 {index + 1} · {time(brief.createdAt)}</h3><ImageBriefDetails brief={brief}/>{outputs.get(brief.id)?.map(outputCard)}{!outputs.has(brief.id) ? <p className="muted">此方案尚无完整图片；请求状态与费用仍保留。</p> : null}</section>)}{retained.length ? <section><h3>恢复后保留的图片</h3><p className="form-hint">原任务步骤已不在当前版本中，收到的原图仍保留。</p>{retained.map(outputCard)}</section> : null}{!history.briefs.length && !history.outputs.length ? <p className="muted">尚无已保存的构图或图片。</p> : null}</div> : null}</details>;
}

function ImageGallery({ projectId, reference, readOnly }: { projectId: string; reference: (output: ReceivedImageOutput) => void; readOnly: boolean }) {
  const [items, setItems] = useState<ReceivedImageOutput[]>([]), [cursor, setCursor] = useState<ImageOutputCursor | null>(null), [selected, setSelected] = useState<ReceivedImageOutput>();
  const [loading, setLoading] = useState(false), [error, setError] = useState(''); const request = useRef<AbortController | null>(null);
  async function load(before?: ImageOutputCursor) {
    request.current?.abort(); const abort = new AbortController(); request.current = abort; setLoading(true); setError('');
    try { const result = await imageOutputs(projectId, before, abort.signal); if (!abort.signal.aborted) { setItems(old => before ? [...old, ...result.items] : result.items); setCursor(result.nextCursor); } }
    catch (reason) { if (!abort.signal.aborted) setError(messageOf(reason)); } finally { if (!abort.signal.aborted) setLoading(false); }
  }
  useEffect(() => { void load(); return () => request.current?.abort(); }, [projectId]);
  return <section className="image-gallery" aria-label="项目图片历史"><h3>项目图片历史</h3><p className="muted">已收到的原图单独保留；即使恢复后的版本不再包含原任务，仍可在这里查看和下载。</p>{error ? <p className="error-text" role="alert">{error}</p> : null}<div className="image-history-grid">{items.map(item => <article key={item.id} data-output-id={item.id}><strong>{targetLabel(item.target)}</strong><small>{time(item.createdAt)} · {item.artifact.view.width} × {item.artifact.view.height}</small><p>{item.brief.purpose}</p><button onClick={() => setSelected(selected?.id === item.id ? undefined : item)}>{selected?.id === item.id ? '收起图片' : '查看图片'}</button>{selected?.id === item.id ? <><ImageAsset path={`${imagePath(projectId)}/${encodeURIComponent(item.id)}/view`} downloadPath={`${imagePath(projectId)}/${encodeURIComponent(item.id)}/raw`} alt={`${targetLabel(item.target)}预览`}/><button disabled={readOnly} onClick={() => reference(item)}>用作新图参考</button></> : null}</article>)}</div>{!loading && !items.length ? <p className="muted">还没有生成图片。</p> : null}{loading ? <p role="status">正在读取图片历史…</p> : null}{cursor ? <button disabled={loading} onClick={() => { void load(cursor); }}>更多历史图片</button> : null}</section>;
}
