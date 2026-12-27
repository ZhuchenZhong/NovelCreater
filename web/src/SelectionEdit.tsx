import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, ChevronUp, X } from 'lucide-react';
import { api, messageOf, projectPath } from './api';
import { downloadText, useDesk } from './author-desk';
import type { EditSelection } from './author-desk';
import type { SelectionMode, SelectionProposal } from '../../src/core/selection';
import type { Connection, PublicJob } from './types';
import { Modal } from './primitives';
import { readBudget } from './WritingControl';
import { ChapterModelFields, useRevisionModel } from './RevisionModelFields';
import { AgentWorkspace } from './WorkspacePanels';
import { changeExcerpt, selectionDiff } from './chapter-diff';
import { replaceText, type DraftBuffer } from './draft-buffer';
import './selection-edit.css';

const titles: Record<SelectionMode, string> = { polish: '润色', expand: '扩写', shorten: '缩写', rewrite: '改写' };

export async function manuscriptHash(body: string) {
  const buffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return Array.from(new Uint8Array(buffer), n => n.toString(16).padStart(2, '0')).join('');
}

export function EditActions({ open }: { open: (mode: SelectionMode) => void }) {
  return <div className="edit-actions">{(Object.keys(titles) as SelectionMode[]).map(mode =>
    <button type="button" key={mode} onClick={() => open(mode)}>{titles[mode]}</button>)}</div>;
}

export function SelectionDialog({ edit, connections, allowFixture, close, started }: {
  edit: EditSelection; connections: Connection[]; allowFixture: boolean; close: () => void; started: (job: string) => void;
}) {
  const desk = useDesk(), { source, start, end, body, chapter, mode, draft } = edit;
  const quote = Array.from(body).slice(start, end).join('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [instruction, setInstruction] = useState('');
  const model = useRevisionModel(connections, allowFixture, undefined,
    { maxRequests: '4', maxTotalTokens: '', unknownUsagePolicy: 'stop' });
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !desk.canSuggest || !model.selected || !quote.trim()) return;
    const data = new FormData(e.currentTarget);
    setBusy(true); setError('');
    try {
      if (draft) {
        await draft.flush();
        if (draft.dirty || draft.snapshot().current.body !== body) { setError('草稿有变化，请保存后重新选段。'); return; }
      }
      const bodyHash = await manuscriptHash(body);
      if (model.selected.id !== 'fixture') {
        const latest = await api<{ connections: Connection[] }>('/connections');
        if (!model.matches(latest.connections)) { setError('连接已变更，请重新选择模型。'); return; }
      }
      if (!alive.current) return;
      const result = await api<{ job: PublicJob }>(projectPath(desk.projectId) + '/selections', {
        method: 'POST', body: { selection: { generation: desk.generation, chapter, source, start, end, mode, quote, instruction, bodyHash },
          connectionId: model.selected.id, budget: readBudget(data) },
      });
      if (alive.current) started(result.job.id);
    } catch (err) {
      setError(err instanceof Error && 'code' in err && err.code === 'DESK_CONFLICT'
        ? '本章另有草稿。请在最新草稿中选取要改的文字。' : messageOf(err));
    } finally { if (alive.current) setBusy(false); }
  }
  return <Modal title={titles[mode] + '选段'} close={close} locked={busy}>
    <form className="selection-form stack-form" onSubmit={submit}>
      <blockquote>{quote}</blockquote>
      <textarea autoFocus aria-label="选段要求" rows={3} maxLength={1200} value={instruction} disabled={busy}
        onChange={e => setInstruction(e.target.value)} placeholder="还有什么要求？（可选）"/>
      <fieldset disabled={busy}><ChapterModelFields model={model}/></fieldset>
      <small>发送选段、要求和前后各最多 400 字，计入模型用量。</small>
      {error && <p className="error-text" role="alert">{error}</p>}
      <button className="primary" disabled={!model.selected || busy || !desk.canSuggest}>{busy ? '正在提交…' : '生成修改建议'}</button>
    </form>
  </Modal>;
}

type Choice = 'keep' | 'use';
export function ProposalReview({ edit, draft, close, applied }: {
  edit: SelectionProposal; draft: DraftBuffer; close: () => void; applied: (start: number, end: number) => void;
}) {
  const agent = useContext(AgentWorkspace);
  const { current, saving, error } = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const { quote, replacement = '' } = edit;
  const diff = useMemo(() => selectionDiff(quote, replacement), [quote, replacement]);
  const [decisions, choose] = useState<Record<number, Choice>>({});
  const [focus, setFocus] = useState(1);
  const [valid, validate] = useState<string | null>(null);
  const root = useRef<HTMLElement>(null);
  const body = current.body;
  const chars = useMemo(() => Array.from(body), [body]);
  const before = chars.slice(0, edit.start).join(''), after = chars.slice(edit.end).join('');
  const live = valid === body && body.slice(before.length, before.length + quote.length) === quote;
  const blocked = !!error || saving || !live;
  useEffect(() => {
    let active = true;
    void manuscriptHash(body).then(digest => { if (active) validate(digest === edit.bodyHash ? body : ''); });
    return () => { active = false; };
  }, [body, edit.bodyHash]);
  useLayoutEffect(() => {
    if (!live) return;
    const target = root.current?.querySelector<HTMLElement>('[data-active="true"]') ?? root.current?.querySelector('mark');
    target?.scrollIntoView({ block: 'center' });
  }, [focus, live]);
  const count = diff.count;
  const used = Object.values(decisions).filter(v => v === 'use').length;
  const at = useMemo(() => changeExcerpt(diff.runs, focus, edit.before, edit.after, decisions),
    [diff.runs, focus, edit.before, edit.after, decisions]);
  const result = diff.runs.map(run => decisions[run.change] === 'use' ? run.right : run.left).join('');
  const change = replaceText(body, before.length, before.length + quote.length, result);
  function decide(value: Choice, all = false) {
    const next = { ...decisions };
    if (all) for (let i = 1; i <= count; i++) next[i] = value;
    else next[focus] = value;
    choose(next);
    const remaining = diff.runs.map(item => item.change).filter(i => i && !next[i]);
    if (remaining.length) setFocus(remaining.find(i => i > focus) ?? remaining[0]);
  }
  function apply() {
    if (!change || blocked || !used || body !== draft.snapshot().current.body) return;
    draft.edit(change, { start: before.length, end: before.length + quote.length });
    applied(change.start, change.end);
  }
  const controls = <div className="proposal-controls">
    {count > 0 && <>
      <button aria-label="上一处修改" onClick={() => setFocus(focus === 1 ? count : focus - 1)}><ChevronUp size={15}/></button>
      <span>{focus} / {count}</span>
      <button aria-label="下一处修改" onClick={() => setFocus(focus === count ? 1 : focus + 1)}><ChevronDown size={15}/></button>
      <button onClick={() => decide('use')} aria-pressed={decisions[focus] === 'use'}><Check size={14}/>接受</button>
      <button onClick={() => decide('keep')} aria-pressed={decisions[focus] === 'keep'}><X size={14}/>拒绝</button>
      <button onClick={() => decide('use', true)}>全部接受</button>
      <button className="primary" onClick={apply} disabled={!used || blocked || !change}>写入草稿{used > 0 && ' (' + used + ')'}</button>
    </>}
    <button onClick={close} aria-label="关闭修改建议"><X size={16}/></button>
  </div>;
  return <section ref={root} className="proposal" aria-label="选段修改建议">
    <div className="proposal-head">
      {controls}
      {!count && <p>这次建议与原文相同。</p>}
      {valid !== null && !live && <p role="alert">草稿已变化，无法直接套用。<button onClick={() => downloadText('第' + edit.chapter + '章-选段建议', replacement)}>下载建议</button></p>}
      {!change && <p role="alert">写入后超过 10 万字符，请减少接受的修改。</p>}
      {!!error && <p role="alert">草稿没有保存成功，请先处理保存问题。</p>}
    </div>
    <article className="reading-pane"><div className="reading-meta">第 {edit.chapter} 章 · {titles[edit.mode]} · 已接受 {used} 处</div>
      <div className="prose">{live ? before : edit.before}
        {diff.runs.map(({ left, right, change }, i) => !change ? <span key={i}>{left}</span> :
          <mark key={i} data-active={focus === change} data-choice={decisions[change]}>
            <button type="button" title={'第 ' + change + ' 处修改'} onClick={() => setFocus(change)}>
              {left && <del>{left}</del>}{right && <ins>{right}</ins>}
            </button>
          </mark>)}
        {live ? after : edit.after}
      </div>
    </article>
    {agent.host && createPortal(<div className="proposal-summary">
      <div className="section-line"><strong>第 {edit.chapter} 章 · {titles[edit.mode]}</strong><span>{count} 处修改</span></div>
      {edit.instruction && <blockquote>{edit.instruction}</blockquote>}
      {at && <div className="proposal-excerpt" key={focus}>
        {(at.left || at.prefix || at.suffix) && <div><small>原文</small><div className="prose">{at.prefix}{at.left && <del>{at.left}</del>}{at.suffix}</div></div>}
        {(at.right || at.prefix || at.suffix) && <div><small>建议</small><div className="prose">{at.prefix}{at.right && <ins>{at.right}</ins>}{at.suffix}</div></div>}
      </div>}
      {at && <div className="proposal-controls"><span>第 {focus} 处</span>
        <button onClick={() => decide('use')} aria-pressed={decisions[focus] === 'use'}>采用此处</button><button onClick={() => decide('keep')} aria-pressed={decisions[focus] === 'keep'}>保留原句</button></div>}
      <div className="proposal-controls"><button className="primary" onClick={apply} disabled={!used || blocked || !change}>保存所选修改</button><button onClick={close}>暂不采用</button></div>
    </div>, agent.host)}
  </section>;
}
