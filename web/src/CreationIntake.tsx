import { DocumentNotice } from './DocumentMaterial';
import { useEffect, useRef, useState } from 'react';
import type { CreationState, MaterialIntakeResult, CreationSourceUse, MaterialImageIntakeSubmission } from '../../src/creation/types';
import type { MaterialEvidence, MaterialTextEvidence, MaterialTextPage, MaterialVersion } from '../../src/materials/types';
import { api, messageOf, projectPath } from './api';
import { imageTargets } from './ImageMaterial';
import { ExactImageSource } from './ExactImageSource';

const purposes = { requirement: '明确要求', idea: '创作想法', research: '研究资料', style: '文风参考', 'existing-prose': '已有文字' };
function TextSourceQuote({ projectId, evidence }: { projectId: string; evidence: MaterialTextEvidence }) {
  const [open, setOpen] = useState(false), [value, setValue] = useState<{ material: MaterialVersion; page: MaterialTextPage }>(), [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    const stop = new AbortController(); let active = true;
    const query = new URLSearchParams({ materialId: evidence.source.materialId, version: String(evidence.source.version), hash: evidence.source.hash });
    void Promise.all([
      api<{material: MaterialVersion}>(`${projectPath(projectId)}/materials/version?${query}`, { signal: stop.signal }),
      api<MaterialTextPage>(`${projectPath(projectId)}/materials/text?${query}&offset=${evidence.start}&limit=4000`, { signal: stop.signal }),
    ]).then(([source, page]) => { if (active) setValue({ material: source.material, page }); }).catch(reason => { if (active) setError(messageOf(reason)); });
    return () => { active = false; stop.abort(); };
  }, [open, projectId, evidence.source.materialId, evidence.source.version, evidence.source.hash, evidence.start]);
  return <blockquote><p>{evidence.quote}</p><footer>原材料第 {evidence.start + 1}–{evidence.end} 字符 · 版本 {evidence.source.version} <button className="text-button" onClick={() => { setOpen(v => !v); setError(''); }}>{open ? '收起原文' : '查看原文'}</button></footer>{open ? error ? <p role="alert">{error}</p> : value ? <div><strong>{value.material.title}</strong>{value.page.document ? <DocumentNotice document={value.page.document} segments={value.page.document.segments}/> : null}<pre className="creation-sample">{value.page.text}</pre>{value.page.nextOffset !== null ? <small>仅展示这一窗口，其余原文可在创作材料中分页查看。</small> : null}</div> : <p>正在读取确切来源版本…</p> : null}</blockquote>;
}
function imageEvidenceTarget(path: string): string {
  const names: Record<string, string> = { observations: '图片观察', proposals: '创作提案', requirements: '明确要求', uncertainties: '待确认内容', conflicts: '冲突说明' };
  const parts = path.split('/');
  return names[parts[1] ?? ''] && /^\d+$/u.test(parts[2] ?? '') ? `第 ${Number(parts[2]) + 1} 条${names[parts[1]!]}` : '整理说明';
}
function SourceQuote({ projectId, evidence }: { projectId: string; evidence: MaterialEvidence }) {
  if (!('kind' in evidence)) return <TextSourceQuote projectId={projectId} evidence={evidence}/>;
  return <blockquote><p>{evidence.basis === 'visual' ? '图片观察依据：对应原图中的视觉信息，不是文字引文。' : `用户说明：“${evidence.quote}”`}</p>
    <footer>{evidence.basis === 'user-description' ? `用户说明第 ${evidence.start + 1}–${evidence.end} 字符 · ` : ''}图片版本 {evidence.source.version} · 用于{imageEvidenceTarget(evidence.path)}</footer>
    <ExactImageSource projectId={projectId} source={evidence.source} artifactHash={evidence.artifactHash} viewHash={evidence.viewHash}/></blockquote>;
}
function ImageFindings({ submission }: { submission: MaterialImageIntakeSubmission }) {
  return <div aria-label="图片整理内容">
    <h4>图片观察</h4>{submission.observations.length ? <ul>{submission.observations.map(item => <li key={item.key}>{item.certainty === 'uncertain' ? '尚不确定' : '模型观察'}：{item.text}</li>)}</ul> : <p className="muted">没有记录视觉观察。</p>}
    <h4>创作提案</h4>{submission.proposals.length ? <ul>{submission.proposals.map(item => <li key={item.key}>{item.text}<small>（依据：{item.basedOn.map(key => submission.observations.find(value => value.key === key)?.text ?? key).join('；')}）</small></li>)}</ul> : <p className="muted">没有采用图片衍生提案。</p>}
    <h4>用户明确要求</h4>{submission.requirements.length ? <ul>{submission.requirements.map(item => <li key={item.key}>{item.text}</li>)}</ul> : <p className="muted">没有从用户说明中登记明确要求。</p>}
    <h4>待确认内容</h4>{submission.uncertainties.length ? <ul>{submission.uncertainties.map(item => <li key={item.key}>{item.text}</li>)}</ul> : <p className="muted">没有另列待确认内容；这不表示图中所有细节都已读取。</p>}
  </div>;
}
export function DesignSourceUses({ uses, results }: { uses: CreationSourceUse[] | undefined; results: MaterialIntakeResult[] }) {
  if (!uses?.length) return null;
  return <details><summary>使用的材料依据 · {uses.length} 处</summary>{uses.map((use, index) => <p key={index}>{results.find(result => result.ref.hash === use.intake.hash && result.ref.workItemId === use.intake.workItemId)?.submission.summary ?? '历史整理结果'}：{use.rationale}</p>)}</details>;
}
export function CreationIntake({ projectId, state, results, saved, readOnly = false }: { projectId: string; state: CreationState; results: MaterialIntakeResult[]; saved(): void; readOnly?: boolean }) {
  const [conflictId, setConflictId] = useState(''), [decision, setDecision] = useState(''), [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  if (!state.intake) return null;
  async function resolve() {
    if (readOnly) return;
    const stop = new AbortController(); controller.current?.abort(); controller.current = stop;
    setBusy(true); setError('');
    try {
      await api(`${projectPath(projectId)}/creation/conflicts/resolve`, { method: 'POST', signal: stop.signal, body: { expected: { revision: state.revision, hash: state.hash }, resolution: { conflictId, decision, reason } } });
      if (stop.signal.aborted) return;
      setConflictId(''); setDecision(''); setReason(''); saved();
    } catch (error) { if (!stop.signal.aborted) setError(messageOf(error)); }
    finally { if (!stop.signal.aborted) setBusy(false); }
  }
  return <section className="creation-intake" aria-label="材料整理与来源"><h3>材料整理 · {state.intake.completed.length}/{state.intake.workItems.length} 批已保存</h3>
    <p className="form-hint">本次设计固定使用开书时选中的版本。后续上传或改用途不会替换这些依据；原材料已读与已被设计采用分别记录。</p>
    {state.intake.completed.length < state.intake.workItems.length ? <p>Agent 将先完成剩余材料，再进入构思。每批结果会保存；已完成的批次不会因恢复任务而重做。</p> : null}
    <details><summary>开书时选中的材料 · {state.input.sources.length} 份</summary>{state.input.version !== 'creation-input-v1' ? state.input.sources.map((source, index) => {
      const image = 'kind' in source && source.kind === 'image' ? source : undefined;
      const work = state.intake!.workItems.filter(item => item.kind === 'image' ? item.image.source.materialId === source.source.materialId : item.spans.some(span => span.source.materialId === source.source.materialId));
      const complete = work.length > 0 && work.every(item => state.intake!.completed.some(ref => ref.workItemId === item.id));
      return <div key={source.source.materialId}><p>材料 {index + 1} · {purposes[source.purpose]} · 版本 {source.source.version} · {image ? `图片 ${image.image.view.width} × ${image.image.view.height}` : `${'codePoints' in source ? source.codePoints.toLocaleString('zh-CN') : ''} 字符`} · {complete ? '已完成整理' : '待完成整理'}</p>{image ? <div><p>{imageTargets[image.reference.target]} · {image.reference.description || '未填写用户说明'}</p>{image.reference.focus.length ? <p>关注点：{image.reference.focus.join('、')}</p> : null}<ExactImageSource projectId={projectId} source={image.source} artifactHash={image.image.artifactHash} viewHash={image.image.view.hash}/></div> : 'document' in source && source.document ? <DocumentNotice document={source.document}/> : null}</div>;
    }) : null}</details>
    {results.map((result, index) => <details key={result.ref.hash}><summary>第 {index + 1} 批 · {result.submission.disposition === 'use' ? '整理为设计参考' : '说明不采用'}</summary><p>{result.submission.summary}</p><p className="muted">{result.submission.reason}</p>{result.submission.kind === 'image' ? <ImageFindings submission={result.submission}/> : result.submission.facts.length ? <ul>{result.submission.facts.map(fact => <li key={fact.key}>{fact.authority === 'requirement' ? '明确要求' : fact.authority === 'suggestion' ? '建议' : '参考'}：{fact.text}</li>)}</ul> : null}<details><summary>核对原材料引用 · {result.submission.sourceUses.length} 处</summary>{result.submission.sourceUses.map((evidence,index) => <SourceQuote key={index} projectId={projectId} evidence={evidence}/>)}</details></details>)}
    {state.intake.conflicts.length ? <section><h4>需要取舍的要求</h4><p className="form-hint">{readOnly ? '此处仅查看本轮保存的取舍记录。' : '先暂停写作，再保存你的决定。全部冲突处理后，可从写作控制继续。'}</p>{state.intake.conflicts.map(conflict => <article key={conflict.id}><p>{conflict.description}</p>{conflict.resolution ? <p className="positive">已决定：{conflict.resolution.decision}（{conflict.resolution.reason}）</p> : readOnly ? <p className="muted">本轮未保存取舍。</p> : <button disabled={busy} onClick={() => { setConflictId(conflict.id); setDecision(''); setReason(''); }}>处理这项冲突</button>}</article>)}{conflictId && !readOnly ? <form onSubmit={event => { event.preventDefault(); void resolve(); }}><label>你的决定<textarea aria-label="冲突处理决定" required maxLength={1000} value={decision} onChange={event => setDecision(event.target.value)} disabled={busy}/></label><label>取舍理由<textarea aria-label="冲突处理理由" required maxLength={1000} value={reason} onChange={event => setReason(event.target.value)} disabled={busy}/></label><button disabled={busy || !decision.trim() || !reason.trim()}>{busy ? '保存中…' : '保存取舍'}</button></form> : null}{error ? <p className="error-text" role="alert">{error}</p> : null}</section> : null}
  </section>;
}
