import { EvidenceLink } from './primitives';
import { useEffect, useState } from 'react';
import type { BookIssueVisualEvidence as VisualEvidence, BookIssueVisualQuery } from '../../src/book-closure/issue-visual-view';
import { api, messageOf } from './api';
import { reviewPath } from './book-review-api';
import { ExactImageSource } from './ExactImageSource';
import { imageTargets } from './ImageMaterial';
import { number } from './labels';

const relations = { matches: '正文与图片要求相符', conflicts: '正文与图片要求冲突', unclear: '尚不能确定是否相符' };
const phases = { registered: '已登记要求，尚未独立核查', reading: '正在核查原件与正文', decision: '已准备判断，尚无已采用结论', assessed: '已保存独立核查结论' };

/** Browsing does not request inference or grant agent reading authority. */
export function BookIssueVisualEvidence({ projectId, taskId, issue }: { projectId: string; taskId: string; issue: BookIssueVisualQuery }) {
  const [open, setOpen] = useState(false), [retry, setRetry] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; value: VisualEvidence | null }>(), [failure, setFailure] = useState<{ key: string; message: string }>();
  const query = new URLSearchParams({ version: String(issue.version), hash: issue.hash });
  const path = `${reviewPath(projectId, taskId)}/issues/${encodeURIComponent(issue.issueId)}/visual?${query}`;
  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    void api<VisualEvidence | null>(path, { signal: abort.signal }).then(value => {
      if (!abort.signal.aborted) { setLoaded({ key: path, value }); setFailure(undefined); }
    }).catch(reason => { if (!abort.signal.aborted) setFailure({ key: path, message: messageOf(reason) }); });
    return () => abort.abort();
  }, [open, path, retry]);
  const value = loaded?.key === path ? loaded.value : undefined, error = failure?.key === path ? failure.message : '';
  return <section aria-label="图片要求与正文核查" className="book-review-finding">
    <button className="text-button" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? '收起图片要求核查' : '查看图片要求核查'}</button>
    {open ? <>
      <p className="form-hint">这里只查看保存的证据，不发起模型请求，也不标记要求已满足。</p>
      {error ? <div><p role="alert" className="error-text">{error}</p><button onClick={() => setRetry(value => value + 1)}>重新读取</button></div> : value === undefined ? <p role="status">正在读取确切图片要求与核查记录…</p> : value === null ? <p className="muted">这项议题没有独立的图片要求记录。历史来源判断不会被自动升级为视觉核查。</p> : <>
        <p className={value.binding.current ? 'form-hint' : 'warning'}>{value.binding.current ? '这份核查对应当前稿本。' : '这份核查对应历史稿本，不能作为当前正文已满足要求的依据。'}{value.binding.latestIssueVersion !== value.binding.issue.version ? ' 当前展示的是这项议题的旧版本。' : ''}</p>
        <h5>作者的明确要求</h5><blockquote><p>{value.requirement.author.reference.description}</p><footer>{imageTargets[value.requirement.author.reference.target]}参考 · 图片版本 {value.requirement.image.source.version}</footer></blockquote>
        {value.requirement.author.reference.focus.length ? <p className="form-hint">指定关注点：{value.requirement.author.reference.focus.join('、')}</p> : null}
        <ExactImageSource key={value.requirement.hash} projectId={projectId} source={value.requirement.image.source}
          artifactHash={value.requirement.image.artifactHash} viewHash={value.requirement.image.view.hash}/>
        <p><strong>{phases[value.progress.phase]}</strong></p>
        {value.reviews.map(review => <div key={review.resultId} data-visual-review={review.resultId}>
          <h5>{relations[review.assessment.relation]}</h5><p><strong>模型的视觉观察：</strong>{review.assessment.observation}</p>
          <p className="form-hint">视觉观察是模型判断，不是作者原话；结论只针对这次固定图片与正文。</p>
          <h5>实际核查的正文证据</h5>
          {review.evidence.length ? review.evidence.map((evidence, index) => <blockquote key={`${evidence.candidateId}:${evidence.start}:${index}`}><p>{evidence.quote}</p>
            <footer><EvidenceLink evidence={evidence}/>第 {evidence.chapter} 章 · 第 {number(evidence.start + 1)}–{number(evidence.end)} 字符 · 当时的固定稿件</footer></blockquote>) : <p className="warning">没有可展示的正文引文，不能据此声称正文已满足图片要求。</p>}
        </div>)}
        <p className="form-hint">修改候选稿、发布新稿和新稿整书复核是后续独立步骤；本项通过不等于整书完成。</p>
      </>}
    </> : null}
  </section>;
}
