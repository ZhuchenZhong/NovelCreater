import type { CreationSourceUse } from '../../src/creation/types';
import type { MaterialUpdateIntakeEvidence } from '../../src/creation/material-update-design';
import type { MaterialUpdateIntakeResult } from '../../src/creation/material-update-intake-types';
import { ExactImageSource } from './ExactImageSource';

export function MaterialUpdateSourceUses({ uses, results }: { uses: CreationSourceUse[] | undefined; results: MaterialUpdateIntakeResult[] }) {
  if (!uses?.length) return null;
  return <details><summary>使用的更新材料依据 · {uses.length} 处</summary>{uses.map((use, index) => {
    const result = results.find(item => item.guide.ref.hash === use.intake.hash && item.guide.ref.workItemId === use.intake.workItemId);
    return <p key={index}>{result?.submission.summary ?? '历史材料依据'}：{use.rationale}</p>;
  })}</details>;
}

/** Updated intake has its own scope and evidence types; never impersonates an
 * opening-job intake receipt or offers controls for the old creation state. */
export function MaterialUpdateSources({ projectId, intake }: { projectId: string; intake: MaterialUpdateIntakeEvidence }) {
  return <section className="creation-intake" aria-label="更新材料整理与来源"><h3>更新材料整理与来源</h3>
    <p className="form-hint">以下是本次材料更新实际采用的整理结果和取舍，使用固定的来源版本。</p>
    {intake.results.map((result, index) => {
      const value = result.submission;
      return <details key={result.hash}><summary>第 {index + 1} 批 · {value.disposition === 'use' ? '整理为设计参考' : '说明不采用'}</summary>
        <p>{value.summary}</p><p className="muted">{value.reason}</p>
        {value.kind === 'image' ? <>
          <h4>图片观察</h4><ul>{value.observations.map(item => <li key={item.key}>{item.certainty === 'uncertain' ? '尚不确定' : '模型观察'}：{item.text}</li>)}</ul>
          <h4>创作提案</h4><ul>{value.proposals.map(item => <li key={item.key}>{item.text}</li>)}</ul>
          <h4>用户明确要求</h4><ul>{value.requirements.map(item => <li key={item.key}>{item.text}</li>)}</ul>
          <h4>待确认内容</h4><ul>{value.uncertainties.map(item => <li key={item.key}>{item.text}</li>)}</ul>
        </> : value.facts.length ? <ul>{value.facts.map(item => <li key={item.key}>{item.authority === 'requirement' ? '明确要求' : item.authority === 'suggestion' ? '建议' : '参考'}：{item.text}</li>)}</ul> : null}
        <details><summary>原材料依据 · {value.sourceUses.length} 处</summary>{value.sourceUses.map((evidence, i) =>
          'kind' in evidence ? <blockquote key={i}><p>{evidence.basis === 'visual' ? '依据对应原图中的视觉信息。' : evidence.quote}</p>
            <footer>图片版本 {evidence.source.version}{evidence.basis === 'user-description' ? ` · 用户说明第 ${evidence.start + 1}–${evidence.end} 字符` : ''}</footer>
            <ExactImageSource projectId={projectId} source={evidence.source} artifactHash={evidence.artifactHash} viewHash={evidence.viewHash}/></blockquote>
            : <blockquote key={i}><p>{evidence.quote}</p><footer>原材料版本 {evidence.source.version} · 第 {evidence.start + 1}–{evidence.end} 字符</footer></blockquote>)}</details>
      </details>;
    })}
    {intake.conflicts.length ? <div><h4>材料取舍</h4>{intake.conflicts.map(conflict => <article key={conflict.id}><p>{conflict.description}</p>
      <p className={conflict.resolution ? 'positive' : 'warning'}>{conflict.resolution ? `已决定：${conflict.resolution.decision}（${conflict.resolution.reason}）` : '尚待处理'}</p></article>)}</div> : null}
  </section>;
}
