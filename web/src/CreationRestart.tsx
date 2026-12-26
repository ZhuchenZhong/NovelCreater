import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { CreationRestartInput, CreationRestartView } from '../../src/creation/types';
import type { BookCompletionCreationRestartExpectation, BookCompletionCreationRestartInput, BookCompletionCreationRestartView, BookCompletionTask } from '../../src/book-closure/completion-types';
import type { MaterialPurpose, MaterialVersionRef } from '../../src/materials/types';
import type { Budget, JobDetail, PublicJob, Usage } from './types';
import { api, messageOf, projectPath } from './api';
import { Modal } from './primitives';
import { number } from './labels';

interface SourceChoice { source: MaterialVersionRef; title: string; purpose: MaterialPurpose }
interface RestartRead { restart: CreationRestartView | null; currentMaterials: SourceChoice[]; selectedMaterials: SourceChoice[]; parentExpected?: BookCompletionCreationRestartExpectation }
interface ParentRestartRead extends Omit<RestartRead, 'restart'> { restart: BookCompletionCreationRestartView | null }
const purposes: Record<MaterialPurpose, string> = { requirement: '明确要求', idea: '创作想法', research: '研究资料', style: '文风参考', 'existing-prose': '已有文字' };

export function CreationRestart({ detail, refresh }: { detail: JobDetail; refresh(): void }) {
  const [open, setOpen] = useState(false);
  const state = detail.creation?.state;
  if (!state || detail.creation?.design || detail.job.kind !== 'append' || detail.job.bookCompletionTaskId || detail.job.materialUpdateTaskId
    || !(state.status === 'blocked' || state.round && state.status === 'pending')) return null;
  return <section className="inspector-section creation-restart-entry">
    <h3>调整开书要求</h3><p className="form-hint">可以在原小说、原任务中重新设计。旧要求与评审会保留，累计用量和预算不会重置。</p>
    <button disabled={detail.active || !['paused', 'blocked', 'cancelled'].includes(detail.job.status)} onClick={() => setOpen(true)}>修改要求并重新设计</button>
    {detail.active ? <p className="form-hint">请先暂停，并等待正在进行的请求与记录完成。</p> : null}
    {open ? <RestartDialog key={detail.job.id} path={`${projectPath(detail.job.projectId)}/jobs/${encodeURIComponent(detail.job.id)}/creation/restart`} parent={false}
      usage={detail.usage} budget={detail.budget} refresh={refresh} close={() => setOpen(false)}/> : null}
  </section>;
}

export function BookCompletionCreationRestart({ task, child, disabled, refresh }: { task: BookCompletionTask; child?: PublicJob; disabled: boolean; refresh(): void }) {
  const [open, setOpen] = useState(false);
  if (!task.settings.goal || task.step?.ordinal !== 0 || task.step.kind !== 'write' || task.step.payload.purpose !== 'initial-write'
    || !['paused', 'cancelled'].includes(task.status) || !child?.activity?.startsWith('creation-')) return null;
  return <section className="inspector-section creation-restart-entry" aria-label="调整自动成书的开书要求">
    <h4>调整开书要求</h4><p className="form-hint">首批设计尚未通过时，可在同一自动成书任务中修改要求。原写作批次、历史记录和全程总预算都会保留。</p>
    {task.status === 'cancelled' ? <p className="form-hint">保存新要求会重新打开这项原任务并保持暂停，原总预算不变。</p> : null}
    <button disabled={disabled} onClick={() => setOpen(true)}>修改要求并重新设计</button>
    {open ? <RestartDialog key={task.id} path={`${projectPath(task.projectId)}/book-completions/${encodeURIComponent(task.id)}/creation/restart`} parent
      usage={task.usage} budget={task.settings.budget} refresh={refresh} close={() => setOpen(false)}/> : null}
  </section>;
}

function RestartDialog({ path, parent, usage, budget, refresh, close }: { path: string; parent: boolean; usage: Usage; budget: Budget | null; refresh(): void; close(): void }) {
  const [view, setView] = useState<RestartRead>(), [title, setTitle] = useState(''), [genres, setGenres] = useState(''), [brief, setBrief] = useState('');
  const [sources, setSources] = useState<SourceChoice[]>([]), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [locked, setLocked] = useState(false), [saved, setSaved] = useState(false), [notice, setNotice] = useState('');
  const request = useRef<CreationRestartInput | BookCompletionCreationRestartInput | null>(null), pending = useRef(false), controller = useRef<AbortController | null>(null);
  async function read(signal: AbortSignal): Promise<RestartRead> {
    if (!parent) return api<RestartRead>(path, { signal });
    const result = await api<ParentRestartRead>(path, { signal });
    return { ...result, restart: result.restart?.restart ?? null, parentExpected: result.restart?.expected };
  }
  async function load() {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError('');
    const stop = new AbortController(); controller.current?.abort(); controller.current = stop;
    try {
      const next = await read(stop.signal);
      if (stop.signal.aborted) return;
      setView(next); setSources(next.currentMaterials); setTitle(next.restart?.input.project.title ?? '');
      setGenres(next.restart?.input.project.genres.join('、') ?? ''); setBrief(next.restart?.input.project.brief ?? '');
      request.current = null; setLocked(false); setNotice('');
    } catch (reason) { if (!stop.signal.aborted) setError(messageOf(reason)); }
    finally { if (!stop.signal.aborted) { pending.current = false; setBusy(false); } }
  }
  useEffect(() => { void load(); return () => { controller.current?.abort(); pending.current = false; }; }, [path]);
  async function useSelected() {
    if (pending.current || locked) return;
    pending.current = true; setBusy(true); setError('');
    const stop = new AbortController(); controller.current = stop;
    try {
      const next = await read(stop.signal);
      if (!stop.signal.aborted) {
        // Only source choices change. A different window cannot silently renew
        // this form's design/job expectation or replace the author's input.
        setSources(next.selectedMaterials);
        setNotice('已改用材料箱当前选中的确切版本。请核对下方清单；保存前不会替换原轮次。');
      }
    } catch (reason) { if (!stop.signal.aborted) setError(messageOf(reason)); }
    finally { if (!stop.signal.aborted) { pending.current = false; setBusy(false); } }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (pending.current || !view?.restart?.allowed) return;
    if (parent && !view.parentExpected) return;
    if (!request.current) {
      const restart: CreationRestartInput = { requestId: crypto.randomUUID(), expected: view.restart.expected,
        project: { title: title.trim(), genres: genres.split(/[,，、]/u).map(value => value.trim()).filter(Boolean), brief: brief.trim() },
        sources: sources.map(value => value.source) };
      request.current = parent ? { expected: view.parentExpected!, restart } : restart;
    }
    pending.current = true; setBusy(true); setLocked(true); setError('');
    const stop = new AbortController(); controller.current = stop;
    try {
      await api(path, { method: 'POST', body: request.current, signal: stop.signal });
      if (!stop.signal.aborted) { setSaved(true); refresh(); }
    } catch (reason) { if (!stop.signal.aborted) setError(messageOf(reason)); }
    finally { if (!stop.signal.aborted) { pending.current = false; setBusy(false); } }
  }
  return <Modal title="修改要求并重新设计" locked={busy} close={close}>
    <div className="creation-restart-form">
      {saved ? <><p className="positive" role="status">新一轮开书要求已保存，原任务保持暂停，尚未调用模型。</p><p>{parent ? '请在自动成书任务中核对原连接与全程累计预算，再点击“按原预算继续自动成书”。' : '请在写作控制中核对连接与累计预算，再点击“继续任务”。'}旧要求、材料和评审可在“规划”或“任务”的开书历史中查看。</p><button onClick={close}>{parent ? '返回自动成书任务' : '返回写作控制'}</button></> : <>
        <p className="policy-note">保存会开始一个新的设计轮次，保留同一小说和同一写作任务。{parent ? '原自动成书任务与首批写作安排不变。' : ''}不会自动写作，也不会清空已用额度。</p>
        <p>{parent ? '全程累计' : '累计'}已用 {number(usage.totalRequests)} 次请求 / 上限 {budget?.maxRequests ?? '未设置'}；已知输入 {number(usage.knownInputTokens)}、输出 {number(usage.knownOutputTokens)} token。{usage.unknownRequests ? `另有 ${usage.unknownRequests} 次用量未知。` : ''}</p>
        {!view ? <p role="status">{busy ? '正在读取本轮要求…' : '尚未取得本轮要求。'}</p> : !view.restart ? <p>此任务没有可重新开始的开书设计。</p> : <>
          <p className="muted">当前为第 {view.restart.round} 次开书设计。</p>
          {!view.restart.allowed ? <p role="status" className="warning">{view.restart.reason}</p> : null}
          <form className="stack-form" onSubmit={submit}>
            <fieldset disabled={busy || locked || !view.restart.allowed}>
              <label>小说名称<input required maxLength={200} value={title} onChange={event => setTitle(event.target.value)}/></label>
              <label>题材<input required maxLength={1000} value={genres} onChange={event => setGenres(event.target.value)}/></label>
              <label>创作简述<textarea required rows={7} maxLength={100000} value={brief} onChange={event => setBrief(event.target.value)}/></label>
              <h3>本次采用的材料</h3><p className="form-hint">默认复用本轮固定的版本。要采用新材料，请先在“创作材料”中保存并选入，再明确更新这里的清单。</p>
              <div className="creation-source-actions"><button type="button" onClick={() => { setSources(view.currentMaterials); setNotice('已恢复本轮固定的材料版本。'); }}>复用本轮材料</button><button type="button" onClick={() => { void useSelected(); }}>更新为材料箱选用</button><button type="button" onClick={() => { setSources([]); setNotice('本次不使用材料，仅按上方创作要求重新设计。'); }}>本次不使用材料</button></div>
              {sources.length ? <ul className="creation-restart-sources">{sources.map(item => <li key={item.source.materialId}><strong>{item.title}</strong><small>{purposes[item.purpose]} · 版本 {item.source.version}</small></li>)}</ul> : <p className="muted">没有选用材料。</p>}
            </fieldset>
            {notice ? <p role="status" className="form-hint">{notice}</p> : null}
            <button className="primary" disabled={busy || !view.restart.allowed || !title.trim() || !genres.trim() || !brief.trim()}>{busy ? '正在保存…' : locked ? '重试保存相同要求' : '保存新要求，保持暂停'}</button>
          </form>
        </>}
        {error ? <p role="alert" className="error-text">{error}</p> : null}
        {locked && error ? <p className="form-hint">重试会发送同一份要求，不会重复创建轮次。若状态已变化，可先重新核对；这会放弃表单中的未保存修改。</p> : null}
        <button className="text-button" disabled={busy} onClick={() => { void load(); }}>{locked ? '重新核对最新状态' : '重新读取要求'}</button>
      </>}
    </div>
  </Modal>;
}
