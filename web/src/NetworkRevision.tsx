import { EvidenceLink } from './primitives';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { NetworkBrowseItem, NetworkBrowseScopeInput } from '../../src/network/query-types';
import type { NetworkRevisionSource } from '../../src/network/revision-types';
import type { ChapterSummary, Connection, JobDetail, PublicJob } from './types';
import { api, messageOf, projectPath } from './api';
import { Modal } from './primitives';
import { readBudget } from './WritingControl';
import { RevisionModelFields } from './RevisionModelFields';
import { layerLabels, number } from './labels';
import './network-revision.css';

export interface NetworkRevisionSelection {
  item: NetworkBrowseItem;
  label: string;
  scope: NetworkBrowseScopeInput;
  scopeKey: string;
}

function SavedSourceText({ text }: { text: string }) {
  const chars = useMemo(() => [...text], [text]);
  const [offset, setOffset] = useState(0);
  const end = Math.min(offset + 4000, chars.length);
  return <div className="network-saved-source-text"><p className="network-source-quote">{chars.slice(offset, end).join('')}</p>{chars.length > 4000 ? <div className="network-page-controls"><span>第 {offset + 1}–{end} 字，共 {number(chars.length)} 字</span><div><button disabled={!offset} onClick={() => setOffset(value => Math.max(0, value - 4000))}>上一段</button><button disabled={end === chars.length} onClick={() => setOffset(end)}>下一段</button></div></div> : null}</div>;
}

export function NetworkRevisionHistory({ projectId, sourceHash, jobDetail, back, billing }: {
  projectId: string; sourceHash: string; jobDetail: JobDetail; back: () => void; billing: () => void;
}) {
  const [source, setSource] = useState<NetworkRevisionSource | null>(null), [error, setError] = useState('');
  const [epoch, setEpoch] = useState(0);
  const jobId = jobDetail.job.id;
  useEffect(() => {
    const abort = new AbortController(); let current = true;
    setSource(null); setError('');
    void api<{ source: NetworkRevisionSource | null }>(`${projectPath(projectId)}/jobs/${encodeURIComponent(jobId)}/network-source`, { signal: abort.signal }).then(result => {
      if (!current) return;
      if (!result.source || result.source.hash !== sourceHash || result.source.projectId !== projectId || result.source.jobId !== jobId) {
        setError('修订来源与当前任务不匹配，请重新读取。'); return;
      }
      setSource(result.source);
    }).catch(err => { if (current) setError(messageOf(err)); });
    return () => { current = false; abort.abort(); };
  }, [projectId, jobId, sourceHash, epoch]);
  return source ? <NetworkRevisionSourceCard source={source} jobDetail={jobDetail} back={back} billing={billing}/> : <section className="network-revision-history" aria-label="本次网络修订来源"><h2>本次网络修订来源</h2>{error ? <><p className="error-text" role="alert">{error}</p><button onClick={() => setEpoch(value => value + 1)}>重新读取来源</button></> : <p role="status">正在读取当时的记录和来源…</p>}</section>;
}

function NetworkRevisionSourceCard({ source, jobDetail, back, billing }: {
  source: NetworkRevisionSource; jobDetail: JobDetail; back: () => void; billing: () => void;
}) {
  const record = source.reference.record, content = record.content, support = source.reference.support?.content;
  const label = content.kind === 'entity' || content.kind === 'storyline' ? content.name : content.kind === 'relation' ? `关系：${content.predicate}` : content.summary;
  return <section className="network-revision-history" aria-label="本次网络修订来源">
    <div className="section-line"><h2>本次网络修订来源</h2><button onClick={back}>返回故事网络</button></div>
    <h3>{label}</h3><p>从第 {source.chapter} 章修订至当时的第 {source.scope.headChapter} 章 · 所选记录版本 {source.target.version}</p>
    <p className="form-hint">下面保留发起时的正式稿来源，不代表当前网络仍是同一解释。返回网络查看的是当前版本；修订是否发布以任务状态为准。</p>
    <h4>你的调整要求</h4><SavedSourceText text={source.instruction}/>
    <div className="network-revision-usage"><span>累计 {number(jobDetail.usage.totalRequests)} 次模型请求</span><span>已知 token：输入 {number(jobDetail.usage.knownInputTokens)} / 输出 {number(jobDetail.usage.knownOutputTokens)}</span><button onClick={billing}>查看本任务费用</button></div>
    <details className="network-saved-source"><summary>查看当时记录和完整来源</summary>
      <p className="network-small">正式稿版本 {source.scope.headCanonRevision} · 阅读记录章 {record.recordedChapter} · {record.status === 'retracted' ? '发起时记录已撤回' : '发起时记录有效'}</p>
      {content.kind === 'entity' ? <><SavedSourceText text={content.description}/>{content.aliases.length ? <p>当时别名：{content.aliases.join('、')}</p> : null}</> : content.kind === 'storyline' || content.kind === 'progress' ? <SavedSourceText text={content.summary}/> : <p>关系含义：{content.predicate}</p>}
      {support ? <div className="network-saved-support"><h4>当时引用的解释 · {layerLabels[support.entry.layer]}</h4><p className="form-hint">{source.reference.supportStatus === 'stale' ? '发起时支持已有新解释，以下保留被引用的旧版本。' : source.reference.supportStatus === 'retracted' ? '发起时支持已撤回，以下仅供查证。' : '这是来源记录引用的确切解释，不是新稿已经成立的事实。'}</p><SavedSourceText text={`${support.entry.subject}\n${support.entry.value}`}/></div> : null}
      <h4>完整引文</h4>{source.reference.sources.map((item, index) => <details key={`${index}:${item.revisionId}:${item.start}`}><summary>第 {item.chapter} 章 · {item.origin.kind === 'network' ? '记录依据' : '支持依据'} · 第 {item.start + 1}–{item.end} 字</summary><SavedSourceText text={item.quote}/><EvidenceLink evidence={item}/><p className="network-small">正文版本：{item.revisionId}<br/>正文摘要：{item.textHash}</p></details>)}
      <details><summary>准确版本信息</summary><p className="network-small">对象标识：{source.target.id}<br/>对象摘要：{source.target.hash}<br/>来源摘要：{source.hash}<br/>恢复世代：{source.scope.restorationGeneration}</p></details>
    </details>
  </section>;
}
export function NetworkRevision({ projectId, selection, chapters, connections, allowFixture, disabled, close, started }: {
  projectId: string; selection: NetworkRevisionSelection; chapters: ChapterSummary[]; connections: Connection[];
  allowFixture: boolean; disabled: boolean; close: () => void; started: (jobId: string) => void;
}) {
  const [chapter, setChapter] = useState(''), [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const inFlight = useRef(false), mounted = useRef(true), submission = useRef<{ key: string; requestId: string } | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const original = chapters.find(item => item.chapter === Number(chapter));
  const finalChapter = chapters.at(-1)?.chapter ?? 0;
  const hasConnection = allowFixture || connections.some(connection => connection.kind !== 'api' || connection.hasCredential);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || inFlight.current || !original) return;
    const data = new FormData(event.currentTarget);
    const body = { scope: selection.scope, scopeKey: selection.scopeKey, target: selection.item.target,
      chapter: original.chapter, expectedCandidateId: original.candidateId, instruction: instruction.trim(),
      connectionId: String(data.get('connectionId')), budget: readBudget(data) };
    const key = JSON.stringify(body);
    if (submission.current?.key !== key) submission.current = { key, requestId: crypto.randomUUID() };
    inFlight.current = true; setBusy(true); setError('');
    try {
      const result = await api<{ job: PublicJob }>(`${projectPath(projectId)}/network/revisions`, {
        method: 'POST', body: { ...body, requestId: submission.current.requestId },
      });
      if (mounted.current) started(result.job.id);
    } catch (err) { if (mounted.current) setError(messageOf(err)); }
    finally { inFlight.current = false; if (mounted.current) setBusy(false); }
  }
  return <Modal title="从故事网络发起修订" locked={busy} close={close}>
    <form className="stack-form network-revision-form" onSubmit={submit} aria-label="从故事网络发起修订">
      <div className="network-revision-target"><span className="network-badge">{selection.item.content.kind === 'storyline' ? '故事线' : selection.item.content.kind === 'entity' ? '对象' : '关系'}</span><h3>{selection.label}</h3>
        <p>选中记录版本 {selection.item.target.version} · 阅读记录章 {selection.item.recordedChapter}</p>
        <p className="form-hint">系统会保存这条记录及其准确来源。记录出现的章节不等于最早需要修改的章节，请明确选择起点。</p>
      </div>
      <fieldset disabled={disabled || busy}>
        <label>从哪一章开始修订<select aria-label="修订起始章" required value={chapter} onChange={event => setChapter(event.target.value)}>
          <option value="">请选择起始章</option>{chapters.map(item => <option key={item.candidateId} value={item.chapter}>第 {item.chapter} 章</option>)}
        </select></label>
        <label>希望 Agent 怎样调整<textarea aria-label="网络修订要求" required maxLength={4000} rows={4} value={instruction} onChange={event => setInstruction(event.target.value)} placeholder="例如：让这条支线更早出现，把人物的误会保留到真相揭露，并修正后文受影响的情节。"/></label>
        <RevisionModelFields connections={connections} allowFixture={allowFixture}/>
        <p className="form-hint">{original ? `Agent 会从第 ${original.chapter} 章开始，重新检查至第 ${finalChapter} 章的规划、正文与设定。` : '选定起点后，Agent 会修订该章并重新检查全部后续已写章节。'}全部通过后一起发布，原正式版本会保留。此处不会直接修改图上的记录。</p>
        <button className="primary" disabled={busy || !hasConnection || !original || !instruction.trim()}>{busy ? '正在创建修订…' : '开始修订并复核后文'}</button>
      </fieldset>
      {disabled ? <p className="warning">当前小说不可创建修订。请先完成或取消未结束任务，或取消归档后再操作。</p> : null}
      <p className="form-hint">启动后会新增模型用量。任务中的累计请求、token 和费用会保留，可暂停、继续或取消；查看来源本身不调用模型。</p>
      {error ? <p className="error-text" role="alert">{error}</p> : null}
    </form>
  </Modal>;
}
