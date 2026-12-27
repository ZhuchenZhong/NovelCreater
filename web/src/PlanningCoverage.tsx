import { EvidenceLink } from './primitives';
import type { PlanningCoverageReceipt, PlanningCoverageView, PlanningTrigger } from '../../src/narrative/planning-coverage-types';
import type { NarrativePlan } from '../../src/narrative/types';
import type { ProjectDetail, PublicJob } from './types';
import { number, time } from './labels';
import './planning-coverage.css';

export const planningTriggerLabels: Record<PlanningTrigger, string> = {
  initial: '需要建立首次阶段细纲', 'current-chapter-missing': '下一章尚无可用细纲', 'basis-changed': '正文、设计或规划依据已变化',
  'coverage-low': '前方细纲的预计篇幅不足', 'review-due': '已到约定的复核位置', 'pending-coverage': '还有待补齐的规划事项',
  'setup-due': '有铺垫需要提前安排', 'length-drift': '实际篇幅偏离原先估计',
};
const decisions = { extend: '延伸细纲', keep: '沿用现有细纲', 'needs-replan': '需要调整未来大纲' };
const stopReasons = { 'coverage-ready': '本次覆盖需求已具备推进条件', 'phase-boundary': '暂时细化到当前阶段边界',
  'response-budget': '本次规划容量已用完，仍需补齐后续内容', 'needs-replan': '已有未来安排需要调整，暂停继续起稿' };
const budgetStops = new Set(['model-request-limit', 'model-token-limit', 'model-usage-unknown']);
function assessmentLabel(receipt: PlanningCoverageReceipt): string {
  if (receipt.version !== 2) return decisions[receipt.decision.action];
  return receipt.amendment.status === 'unavailable' ? '未来剧情调整未完成' : receipt.basis.planRevision === receipt.resultPlanRevision ? '已复核未来剧情安排' : '已自动调整未来剧情';
}

function nextStatus(view: PlanningCoverageView): string {
  if (!view.latest) return '等待首次自适应评估';
  if (!view.usable) return '上次评估的依据已变化';
  if (view.latest.version === 2 && view.latest.amendment.status === 'unavailable') return '本次未能完成未来剧情调整';
  if (view.latest.decision.action === 'needs-replan') return '需要调整未来大纲';
  if (view.latest.version === 2 && view.latest.amendment.status === 'applied') return `${assessmentLabel(view.latest)}${view.due.length ? '，仍需复核规划覆盖' : '并保存覆盖评估'}`;
  return view.due.length ? '需要再次评估规划覆盖' : '已保存覆盖评估';
}

/** The inspector always describes the official project head, not a selected historical job. */
export function PlanningActivity({ detail, job }: { detail: ProjectDetail; job?: PublicJob }) {
  const view = detail.planningCoverage;
  if (!view || job?.kind === 'import' || job?.kind === 'revision') return null;
  const waiting = !!job?.reason && budgetStops.has(job.reason), pending = view.latest?.decision.pending.length ?? 0;
  return <section className="planning-activity inspector-section" aria-label="当前正式稿规划"><h3>当前正式稿规划</h3><p>{nextStatus(view)}</p>
    {view.due.length ? <ul>{view.due.map(trigger => <li key={trigger}>{planningTriggerLabels[trigger]}</li>)}</ul> : null}
    <p className="form-hint">下一章：第 {view.currentChapter} 章。{view.plannedThroughChapter >= view.currentChapter ? `细纲已安排至第 ${view.plannedThroughChapter} 章，剩余预计 ${number(view.remainingPlannedCodePoints)} 字符。` : '前方尚无连续的章节细纲。'}</p>
    {waiting ? <p className="planning-warning">本次预算策略已停止新的请求，已保存的稿件与规划会保留。{pending ? `仍有 ${pending} 项规划事项待处理。` : ''}停止请求不表示全书已完成。</p>
      : view.latest?.decision.action === 'needs-replan' ? <p className="planning-warning">需要先调整未来大纲，已有正式稿保持可读。</p> : null}
    {job?.status === 'completed' ? <p className="form-hint">本批章节已完成。全书是否收束，需要另外核对故事线与阅读体验。</p> : null}
  </section>;
}

export function PlanningCoverage({ detail, plan, selectScene }: {
  detail: ProjectDetail; plan: NarrativePlan | null; selectScene: (chapter: number, sceneId: string) => void;
}) {
  const view = detail.planningCoverage, receipt = view?.latest, decision = receipt?.decision;
  const phaseName = (key: string) => view?.phaseLabels?.find(item => item.key === key)?.title ?? '故事阶段';
  const setupName = (key: string) => view?.setupLabels?.find(item => item.key === key)?.seed ?? '待安排的铺垫';
  function scenes(ids: string[]) {
    return <div className="coverage-scenes">{ids.map(id => {
      const scene = plan?.nodes.find(node => node.id === id && node.kind === 'scene');
      const chapter = scene && plan?.nodes.find(node => node.id === scene.parentId && node.kind === 'chapter');
      return scene && chapter?.kind === 'chapter' ? <button key={id} type="button" onClick={() => selectScene(chapter.chapter, id)}>查看场景：第 {chapter.chapter} 章 · {scene.title}</button> : <span key={id} className="muted">所引用的历史场景不在当前规划中</span>;
    })}</div>;
  }
  return <section className="planning-coverage" aria-label="规划覆盖情况"><div className="section-line"><div><h2>规划覆盖情况</h2><p className="muted">根据故事阶段、铺垫与实际写作进展，决定细纲需要展开多远。</p></div>{receipt ? <span className="revision-label">评估于 {time(receipt.createdAt)}</span> : null}</div>
    {!view ? <p className="policy-note">{detail.creationSummary?.status === 'ready' ? '等待首次自适应评估。下一次规划会记录覆盖范围与复核条件。' : detail.project.acceptedChapterCount || detail.jobs.length && !detail.creationSummary ? '此项目保留原有规划流程，尚无自适应覆盖记录。历史章纲仍可查看。' : '先完成开书设计，再根据全书方向与当前故事阶段展开细纲。'}</p> : <>
      <dl className="coverage-measures"><div><dt>全书目标篇幅</dt><dd>{view.target ? `${number(view.target.min)}–${number(view.target.max)} ${view.target.unit === 'han-characters' ? '汉字' : '字符'}` : '尚未确定'}</dd><small>创作目标，不代表实际完成度</small></div><div><dt>已接受正文</dt><dd>{number(view.accepted.chapterCount)} 章</dd><small>{number(view.accepted.hanCharacters)} 汉字 · {number(view.accepted.codePoints)} 字符</small></div><div><dt>前方细纲范围</dt><dd>{view.plannedThroughChapter >= view.currentChapter ? `第 ${view.currentChapter}–${view.plannedThroughChapter} 章` : '尚待安排'}</dd><small>剩余预计 {number(view.remainingPlannedCodePoints)} 字符，含标点与其他字符</small></div></dl>
      <div className={`coverage-next ${!view.usable && receipt || view.due.length ? 'needs-review' : ''}`} role="status"><strong>{nextStatus(view)}</strong>
        {receipt && !view.usable ? <p>下方保留上次评估的判断。正文、设计、规划或恢复版本已变化，需要复核后才能沿用。</p> : null}
        {view.due.length ? <ul>{view.due.map(trigger => <li key={trigger}>{planningTriggerLabels[trigger]}</li>)}</ul> : !receipt ? <p>Agent 会先核对阶段与铺垫需求，再选择细化范围。</p> : null}
      </div>
      {receipt && decision ? <><div className="coverage-assessment"><h3>上次评估 · {assessmentLabel(receipt)}</h3><p>{decision.rationale}</p><p className="coverage-stop"><strong>本次停在这里：</strong>{stopReasons[decision.stopReason]}</p><details><summary>当时为什么评估规划</summary><ul>{receipt.triggers.map(trigger => <li key={trigger}>{planningTriggerLabels[trigger]}</li>)}</ul><p className="form-hint">依据第 {receipt.basis.chapter} 章前的正文、设计版本 {'revision' in receipt.basis.creationRef ? receipt.basis.creationRef.revision : '材料更新 ' + receipt.basis.creationRef.taskId} 与规划版本 {receipt.basis.planRevision ?? '尚未建立'}。这些是历史评估依据。</p></details></div>
        <p className="policy-note">下面的阶段与铺垫表示计划准备程度。“已覆盖”不表示故事已经发生，也不表示全书完成。</p>
        <div className="coverage-grid"><section aria-label="阶段计划覆盖"><h3>阶段准备</h3>{decision.phases.length ? decision.phases.map(item => <article key={item.phaseKey}><div className="section-line"><h4>{phaseName(item.phaseKey)}</h4><span className="layer-label">{item.coverage === 'covered' ? '计划已覆盖' : '计划部分覆盖'}</span></div><p>{item.reason}</p>{scenes(item.sceneIds)}</article>) : <p className="muted">本次没有列出阶段覆盖。</p>}</section><section aria-label="铺垫计划覆盖"><h3>铺垫安排</h3>{decision.setups.length ? decision.setups.map(item => <article key={item.setupKey}><div className="section-line"><h4>{setupName(item.setupKey)}</h4><span className="layer-label">{item.disposition === 'planned' ? '已安排进细纲' : '仍待安排'}</span></div><p>{item.reason}</p>{scenes(item.sceneIds)}</article>) : <p className="muted">本次没有列出铺垫安排。</p>}</section></div>
        {decision.pending.length ? <section className="coverage-pending" aria-label="待补齐的规划"><h3>仍待处理 · {decision.pending.length} 项</h3>{decision.pending.map(item => <article key={item.key}><p>{item.reason}</p><small>再处理条件：{item.reviewWhen}</small></article>)}</section> : null}
        <section className="coverage-review" aria-label="下次规划复核"><h3>何时再次检查</h3><p>从本次评估起累计接受约 {number(decision.review.afterAcceptedCodePoints)} 字符，或前方细纲不足 {number(decision.review.minRemainingPlannedCodePoints)} 字符时，重新评估。</p>{decision.review.conditions.length ? <ul>{decision.review.conditions.map((condition, index) => <li key={index}>{condition}</li>)}</ul> : null}<p className="form-hint">以上是规划复核条件。故事中的时间、模型上下文和本批任务预算分别计算。</p></section>
        {decision.observations.length ? <details className="coverage-observations"><summary>Agent 对正文进展的判断与依据 · {decision.observations.length} 项</summary><p className="form-hint">这是带正文依据的作者判断，不会自动新增正史或人物知识。</p>{decision.observations.map((item, index) => <article key={index}><p>{item.statement}</p>{item.evidence.map((evidence, position) => <blockquote key={position}><p>{evidence.quote}</p><footer><EvidenceLink evidence={evidence}/>正式正文 · 第 {evidence.start + 1}–{evidence.end} 字符</footer></blockquote>)}</article>)}</details> : null}
      </> : null}
    </>}
  </section>;
}
