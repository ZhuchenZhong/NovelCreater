import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Pause, Play, RefreshCw, Square } from 'lucide-react';
import type { publicStructurePlan } from '../../src/app/structure-plan-api';
import type { FullConnection as Connection, ProjectDetail } from './types';
import { api, messageOf, projectPath } from './api';
import { readBudget } from './WritingControl';
import { RevisionModelFields } from './RevisionModelFields';
import { number, time } from './labels';
import './material-updates.css';

type View = ReturnType<typeof publicStructurePlan>;
type Page = { items: View[]; total: number; nextOffset: number | null };
interface Proposal {
  completedWork: number; status: 'planning' | 'prepared' | 'unavailable'; reason: string | null;
  startChapter: number | null; sourceChapterCount: number; finalChapterCount: number | null;
  patchBatches: number; deletedChapterCount: number;
  items: { chapter: number; seed: 'draft' | 'reuse'; sourceChapters: number[] }[]; total: number; nextOffset: number | null;
}
const statuses: Record<View['task']['status'], string> = {
  running: '正在阅读与规划', ready: '结构方案已准备好', writing: '正在改写与核查', completed: '改稿已正式采用',
  paused: '已暂停', cancelled: '已取消', unavailable: '当前要求未形成可执行方案',
};
const base = (id: string) => `${projectPath(id)}/structure-plans`;
const path = (projectId: string, id: string) => `${base(projectId)}/${encodeURIComponent(id)}`;
const terminal = (view: View) => ['completed', 'cancelled', 'unavailable'].includes(view.task.status);
const reason = (value: string | null) => {
  if (!value) return '';
  if (/REQUEST_LIMIT|TOKEN_LIMIT|BUDGET_EXCEEDED/u.test(value)) return '本次改稿的总预算已达到上限，规划和写作的用量都保留在同一任务中。';
  if (/SETTLEMENT|USAGE_UNKNOWN|DRAIN|ACCOUNTING/u.test(value)) return '请求或用量尚未确认，请查看本次费用。';
  if (/RESTORED|HISTORY_MISSING|RECOVERY_UNAVAILABLE/u.test(value)) return '当前记录不足以继续，请检查备份与恢复状态；已发生的用量保留。';
  if (/SOURCE_CHANGED|CONNECTION_CHANGED/u.test(value)) return '任务依据或模型连接已变化，请查看当前正式稿和连接设置。';
  if (value === 'user-paused') return '已暂停，方案、私有草稿与累计用量均已保留。';
  if (value === 'user-cancelled') return '已取消，原稿与历史用量保留。';
  if (value === 'restored') return '已从备份恢复，历史方案与用量已保留；继续前请确认原模型连接。';
  if (value.startsWith('structure-plan-')) return '规划暂未能继续，已有方案与用量已保留，请检查模型连接与当前要求。';
  return /^[A-Z_]+$/u.test(value) ? '任务需要处理，请检查模型连接、费用记录与当前改稿状态。' : value;
};

export default function StructureRevisions({ detail, connections, readOnly, changed, billing, writing, focusTaskId }: {
  detail: ProjectDetail; connections: Connection[]; readOnly: boolean; changed(): void; billing(taskId: string): void; writing(jobId: string): void; focusTaskId?: string;
}) {
  const projectId = detail.project.id;
  const [page, setPage] = useState<Page>(), [offset, setOffset] = useState(0), [epoch, setEpoch] = useState(0);
  const [selected, setSelected] = useState(focusTaskId ?? ''), [view, setView] = useState<View>(), [error, setError] = useState('');
  const [busy, setBusy] = useState(false), [formKey, setFormKey] = useState(0), [proposal, setProposal] = useState<Proposal>();
  const changedRef = useRef(changed); changedRef.current = changed;
  const attempt = useRef<{ key: string; requestId: string } | null>(null);
  const selectedId = selected || page?.items[0]?.task.id;
  const generation = detail.restoration?.generation ?? 0;
  const hasOpenJob = detail.jobs.some(job => !['completed', 'cancelled'].includes(job.status));
  useEffect(() => {
    const stop = new AbortController();
    void api<Page>(`${base(projectId)}?offset=${offset}&limit=10`, { signal: stop.signal })
      .then(value => { if (!stop.signal.aborted) { setPage(value); setError(''); } })
      .catch(value => { if (!stop.signal.aborted) setError(messageOf(value)); });
    return () => stop.abort();
  }, [projectId, generation, offset, epoch]);
  useEffect(() => {
    setView(undefined); setProposal(undefined);
    if (!selectedId) return;
    const stop = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined, previous: View['task']['status'] | undefined;
    async function read() {
      try {
        const value = await api<View>(path(projectId, selectedId!), { signal: stop.signal });
        if (stop.signal.aborted) return;
        setView(value); setError('');
        setPage(current => current ? { ...current, items: current.items.map(item => item.task.id === value.task.id ? value : item) } : current);
        if (value.task.status === 'completed' && previous !== 'completed') changedRef.current();
        previous = value.task.status;
        if (value.active) timer = setTimeout(() => void read(), 2200);
      } catch (value) { if (!stop.signal.aborted) setError(messageOf(value)); }
    }
    void read(); return () => { stop.abort(); clearTimeout(timer); };
  }, [projectId, generation, selectedId, epoch]);
  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const data = new FormData(event.currentTarget), start = String(data.get('startChapter') ?? '').trim();
    const input = { instruction: String(data.get('instruction') ?? ''), ...(start ? { startChapter: Number(start) } : {}),
      connectionId: String(data.get('connectionId') ?? ''), budget: readBudget(data) };
    const key = JSON.stringify(input);
    if (attempt.current?.key !== key) attempt.current = { key, requestId: crypto.randomUUID() };
    setBusy(true); setError('');
    try {
      const value = await api<View>(base(projectId), { method: 'POST', body: { requestId: attempt.current!.requestId, ...input } });
      attempt.current = null;
      setSelected(value.task.id); setOffset(0); setEpoch(value => value + 1); setFormKey(value => value + 1); changedRef.current();
    } catch (value) { setError(messageOf(value)); } finally { setBusy(false); }
  }
  async function control(action: 'resume' | 'pause' | 'cancel') {
    if (!view) return; setBusy(true); setError('');
    try {
      const value = await api<View>(`${path(projectId, view.task.id)}/${action}`, { method: 'POST', body: { expected: view.expectation } });
      setView(value); setEpoch(value => value + 1); changedRef.current();
    } catch (value) { setError(messageOf(value)); } finally { setBusy(false); }
  }
  async function showProposal(offset = 0) {
    if (!view) return; setBusy(true); setError('');
    try { setProposal(await api<Proposal>(`${path(projectId, view.task.id)}/proposal?offset=${offset}&limit=25`)); }
    catch (value) { setError(messageOf(value)); } finally { setBusy(false); }
  }
  return <section className="material-updates" aria-label="结构改稿">
    <div className="section-line"><div><h2>让 Agent 调整故事结构</h2><p className="muted">提出要求，由 Agent 阅读原稿与大纲，规划拆章、并章或删章，再改写并核查受影响的后文。</p></div>
      <button onClick={() => setEpoch(value => value + 1)}><RefreshCw size={14}/>刷新改稿记录</button></div>
    <details className="material-update-new"><summary>安排一次结构改稿</summary>
      <form key={formKey} className="stack-form" onSubmit={start}><fieldset disabled={readOnly || busy || hasOpenJob}>
        <label>希望怎么改<textarea name="instruction" required maxLength={8000} rows={4} placeholder="例如：合并重复的调查章节，把主角与反派第一次正面交锋提前，保留关键伏笔。"/></label>
        <label>最早允许修改的章节<input name="startChapter" type="number" min={1} max={detail.project.acceptedChapterCount + 1} placeholder="留空，由 Agent 判断"/></label>
        <p className="form-hint">填写后，之前的章节会保留。Agent 可以从更晚的章节开始；填入现有章数加一可仅追加新章节。</p>
        <RevisionModelFields connections={connections} allowFixture={false}/>
        <button className="primary" disabled={!connections.length}><Play size={16}/>规划并执行改稿</button>
      </fieldset><p className="form-hint">规划、翻页、写作和审稿共用本次总预算。正式采用前可阅读原稿，页面关闭后后台仍会继续。</p>
        {hasOpenJob ? <p className="muted">请先完成或取消当前写作任务，再安排结构改稿。</p> : null}</form>
    </details>
    {error ? <p className="error-text" role="alert">{error}</p> : null}
    {page?.items.length ? <><label className="material-update-history">改稿记录<select aria-label="选择结构改稿记录" value={selectedId ?? ''} onChange={event => setSelected(event.target.value)}>
      {selected && !page.items.some(item => item.task.id === selected) ? <option value={selected}>当前改稿任务</option> : null}
      {page.items.map(item => <option key={item.task.id} value={item.task.id}>{time(item.task.createdAt)} · {statuses[item.task.status]}</option>)}
    </select></label><div className="section-line"><button disabled={offset === 0} onClick={() => { setSelected(''); setOffset(value => Math.max(0, value - 10)); }}>上一页记录</button>
      <button disabled={page.nextOffset === null} onClick={() => { setSelected(''); setOffset(page.nextOffset!); }}>下一页记录</button></div></> : page ? <p className="muted">还没有结构改稿任务。</p> : <p className="muted">正在读取改稿记录…</p>}
    {view ? <article className="material-update-task"><h3>{view.active && terminal(view) ? '正在完成结算' : statuses[view.task.status]}</h3><p>{view.task.instruction}</p>
      <p className="muted">原稿 {number(view.task.sourceChapterCount)} 章 · 最早从第 {number(view.task.minimumStartChapter)} 章调整</p>
      <p>累计 {number(view.usage.totalRequests)} 次请求 · 已知输入 {number(view.usage.knownInputTokens)} / 输出 {number(view.usage.knownOutputTokens)} token</p>
      {view.usage.pendingRequests || view.usage.unknownRequests ? <p className="form-hint">{number(view.usage.pendingRequests)} 次待结算，{number(view.usage.unknownRequests)} 次用量未知。</p> : null}
      {view.task.reason ? <p className="policy-note">{reason(view.task.reason)}</p> : null}
      <div className="material-update-actions"><button onClick={() => billing(view.task.id)}>查看本次费用</button><button disabled={busy} onClick={() => void showProposal()}>查看结构方案</button>
        {view.adoption?.writerJobId ? <button onClick={() => writing(view.adoption!.writerJobId!)}>查看正文改稿进度</button> : null}
        {!readOnly && !terminal(view) ? <>{view.active ? <button disabled={busy} onClick={() => void control('pause')}><Pause size={14}/>暂停</button>
          : <button disabled={busy} onClick={() => void control('resume')}><Play size={14}/>继续改稿</button>}
          <button disabled={busy} onClick={() => void control('cancel')}><Square size={14}/>取消改稿</button></> : null}</div>
      {proposal ? <div className="structure-plan-proposal" aria-label="结构方案"><h4>{proposal.status === 'prepared' ? '章节调整方案' : proposal.status === 'unavailable' ? '未形成可执行方案' : '方案仍在规划中'}</h4>
        <p className="muted">已完成 {number(proposal.completedWork)} 个规划步骤{proposal.finalChapterCount !== null ? ` · 改后 ${number(proposal.finalChapterCount)} 章 · 删除 ${number(proposal.deletedChapterCount)} 章来源` : ''}</p>
        {proposal.items.length ? <table><thead><tr><th>改后章节</th><th>写法</th><th>参考原章节</th></tr></thead><tbody>{proposal.items.map(item => <tr key={item.chapter}><td>第 {item.chapter} 章</td><td>{item.seed === 'reuse' ? '沿用原文并重新核查' : '重新写作'}</td><td>{item.sourceChapters.length ? item.sourceChapters.join('、') : '新增内容'}</td></tr>)}</tbody></table> : null}
        {proposal.nextOffset !== null ? <button disabled={busy} onClick={() => void showProposal(proposal.nextOffset!)}>查看后续章节方案</button> : null}</div> : null}
    </article> : null}
  </section>;
}
