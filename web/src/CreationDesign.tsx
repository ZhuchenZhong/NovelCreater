import { CreationIntake, DesignSourceUses } from './CreationIntake';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ApprovedCreationDesign, CreationArchitecture, CreationDesignRef, CreationDirection, CreationFoundation, CreationMaterial, CreationOpenQuestion, CreationReview, CreationState, CreationRoundSummary, MaterialIntakeResult } from '../../src/creation/types';
import type { MaterialUpdateDesignEvidence } from '../../src/creation/material-update-design';
import { MaterialUpdateSources, MaterialUpdateSourceUses } from './MaterialUpdateSources';
import type { CreationSummary } from './types';
import { api, messageOf, projectPath } from './api';
import { creationStages } from './labels';
import './creation-design.css';

const stages = ['direction', 'foundation', 'architecture', 'review'] as const;
const dimensions = { experience: '阅读体验', genre: '题材', reading: '阅读方式', narration: '叙述方式', voice: '语言与声音', structure: '结构' };
const aspects = { intent: '创作意图', 'characters-world': '人物与世界', 'whole-book': '全书结构', 'current-arc': '当前篇章', voice: '语言与声音' };
const assessments = { adequate: '可进入下一步', 'needs-revision': '需要调整', uncertain: '尚不能判断', 'not-applicable': '不适用' };
const reviewLabels = { ready: '设计评审通过', revise: '需要修改设计', unavailable: '评审暂不可用' };
const scopes = { book: '全书', 'current-arc': '当前篇章', opening: '开篇' };
const origins = { 'user-request': '用户要求', 'agent-choice': 'Agent 选择', 'method-reference': '方法参考' };
const strengths = { required: '必须遵守', preference: '偏好', exploration: '待探索' };

export function creationStatus(summary: CreationSummary): string {
  if (summary.intake && summary.intake.completed < summary.intake.total) return `整理创作材料 · ${summary.intake.completed}/${summary.intake.total} 批`;
  if (summary.intake?.unresolved) return '材料要求存在冲突，需要取舍';
  return summary.status === 'ready' ? '设计评审通过' : summary.status === 'blocked' ? '开书设计需要处理' : `${creationStages[summary.stage]} · 第 ${summary.cycle} 轮`;
}

function Fields({ values }: { values: Array<[string, ReactNode]> }) {
  return <dl className="creation-fields">{values.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}
function TextList({ values }: { values: string[] }) { return values.length ? <ul>{values.map((value, index) => <li key={index}>{value}</li>)}</ul> : <span className="muted">未列出</span>; }
function Questions({ values }: { values: CreationOpenQuestion[] }) {
  return values.length ? <section className="creation-questions"><h4>待解决的问题</h4>{values.map(item => <div key={item.key}><strong>{item.blocking ? '需先解决' : '允许后续探索'} · {item.question}</strong><p>再处理条件：{item.revisitWhen}</p></div>)}</section> : null;
}
function Direction({ content }: { content: CreationDirection }) {
  return <><h4>构思候选</h4><div className="creation-cards">{content.alternatives.map(item => <article key={item.key} className={item.key === content.selectedKey ? 'creation-chosen' : ''}><h5>{item.key === content.selectedKey ? '已选方向 · ' : ''}{item.concept}</h5><Fields values={[["吸引力", item.appeal], ["取舍", item.tradeoff]]}/></article>)}</div><p><strong>选择理由：</strong>{content.selectionReason}</p><p>目标篇幅：{content.length.min.toLocaleString('zh-CN')}–{content.length.max.toLocaleString('zh-CN')} {content.length.unit === 'han-characters' ? '汉字' : '字符'}。这是创作目标，不是完成保证。</p><h4>写作与审稿共同遵循的约定</h4><div className="creation-cards">{content.writerGuidance.map((item, index) => <article key={index}><h5>{dimensions[item.dimension]} · {scopes[item.scope]}</h5><p>{item.instruction}</p><small>{strengths[item.strength]} · 来源归因（Agent 标注）：{origins[item.origin]}</small></article>)}</div><Questions values={content.unresolved}/></>;
}
function Foundation({ content }: { content: CreationFoundation }) {
  const character = (key: string) => { const value = content.characters.find(item => item.key === key); return value ? `${value.name}（${value.role}）` : '未指明人物'; };
  return <><h4>人物</h4><div className="creation-cards">{content.characters.map(item => <article key={item.key}><h5>{item.name} · {item.role}</h5><Fields values={[["欲望", item.desire], ["内在张力", item.tension], ["人物声音", item.voice]]}/></article>)}</div><h4>人物关系</h4>{content.relationships.length ? content.relationships.map(item => <article key={item.key}><h5>{character(item.from)} → {character(item.to)}</h5><Fields values={[["关系", item.dynamic], ["压力", item.pressure]]}/></article>) : <p className="muted">未列出关系。</p>}<h4>世界与限制</h4><div className="creation-cards">{content.world.map(item => <article key={item.key}><h5>{item.name}</h5><p>{item.description}</p><Fields values={[["限制", <TextList values={item.limits}/>], ["故事用途", item.storyUse]]}/></article>)}</div>{content.secrets.length ? <details className="creation-secrets"><summary>作者可见的秘密与揭示条件 · {content.secrets.length} 项</summary><p className="policy-note">这些是未来设计，不表示读者或所有人物已经知道。</p>{content.secrets.map(item => <article key={item.key}><p>{item.truth}</p><Fields values={[["设计中的知情者", item.knowerKeys.map(character).join('、') || '未指定'], ["揭示条件", item.revealCondition]]}/></article>)}</details> : null}<h4>试写片段</h4>{content.samples.length ? content.samples.map(item => <article key={item.key}><strong>{item.purpose}</strong><p className="creation-sample">{item.text}</p><small>{item.characterKeys.map(character).join('、')}</small></article>) : <p className="muted">未保存试写片段。</p>}<Questions values={content.unresolved}/></>;
}
function Architecture({ content }: { content: CreationArchitecture }) {
  const storyline = (key: string) => content.storylines.find(item => item.key === key)?.title ?? key;
  const phase = (key: string) => content.phases.find(item => item.key === key)?.title ?? key;
  return <><Fields values={[["全书主轴", content.book.throughline], ["结尾方向（作者可见）", content.book.endingDirection], ["有意保持开放", <TextList values={content.book.deliberatelyOpen}/>]]}/><h4>多条故事线</h4><div className="creation-cards">{content.storylines.map(item => <article key={item.key}><h5>{item.title}</h5><Fields values={[["核心问题", item.question], ["变化轨迹", item.trajectory], ["如何收束", item.closure]]}/></article>)}</div><h4>全书阶段</h4><ol className="creation-phases">{content.phases.map(item => <li key={item.key}><h5>{item.title}</h5><Fields values={[["作用", item.purpose], ["进入条件", item.entry], ["退出条件", item.exit], ["关联故事线", item.storylineKeys.map(storyline).join('、')], ["篇幅考虑", item.lengthHint]]}/></li>)}</ol><h4>需要提前准备的铺垫</h4>{content.setups.length ? content.setups.map(item => <article key={item.key}><p>{item.seed}</p><small>为「{storyline(item.payoffLineKey)}」准备 · 须在「{phase(item.neededBeforePhaseKey)}」前安排</small></article>) : <p className="muted">未列出铺垫。</p>}<h4>当前篇章 · {phase(content.currentArc.phaseKey)}</h4><Fields values={[["起点", content.currentArc.entry], ["预期变化", content.currentArc.desiredChange], ["结束条件", content.currentArc.exit]]}/><ol>{content.currentArc.beats.map(item => <li key={item.key}>{item.intent}</li>)}</ol><h5>重审条件</h5><TextList values={content.currentArc.reviewTriggers}/><Questions values={content.unresolved}/></>;
}
function Review({ review, previous }: { review: CreationReview; previous: boolean }) {
  return <><p className={review.status === 'ready' ? 'positive' : 'warning'}><strong>{previous ? '上一轮 · ' : ''}{reviewLabels[review.status]}</strong></p><p>{review.summary}</p><p className="policy-note">这是设计是否可以进入写作的评审，不是整本小说的文学质量认证。</p><div className="creation-cards">{review.checks.map(item => <article key={item.aspect}><h5>{aspects[item.aspect]} · {assessments[item.assessment]}</h5><p>{item.reason}</p></article>)}</div>{review.issues.map(item => <article key={item.id} className="creation-issue"><h5>{item.severity === 'blocking' ? '需先处理' : '建议'} · {item.message}</h5><Fields values={[["影响", item.impact], ["修正建议", item.repair]]}/>{item.evidence.map((evidence, index) => <blockquote key={index}><p>{evidence.quote}</p><footer>{previous ? '上一轮' : '本轮'}设计材料 · {creationStages[evidence.material.stage]} · 第 {evidence.start + 1}–{evidence.end} 字符</footer></blockquote>)}</article>)}</>;
}
function Material({ material }: { material: CreationMaterial }) {
  return material.stage === 'direction' ? <Direction content={material.content}/> : material.stage === 'foundation' ? <Foundation content={material.content}/> : <Architecture content={material.content}/>;
}

export function CreationMaterialsView({ materials, review, stage = 'direction', previousReview = false, renderSource }: {
  materials: CreationMaterial[]; review: CreationReview | null; stage?: CreationState['stage']; previousReview?: boolean;
  renderSource?(material: CreationMaterial): ReactNode;
}) {
  return <div className="creation-materials">{stages.map(item => {
    const material = materials.find(value => value.stage === item);
    return <details key={item} open={item === stage}><summary>{creationStages[item]}<span>{material ? '已保存' : item === 'review' && review ? previousReview ? '上一轮意见' : reviewLabels[review.status] : '待生成'}</span></summary>
      <div className="creation-material-body">{material ? <><Material material={material}/>{renderSource?.(material)}</> : item === 'review' && review ? <Review review={review} previous={previousReview}/> : <p className="muted">尚无本轮材料。Agent 完成这一步后会保存结果。</p>}</div></details>;
  })}</div>;
}

interface CreationRead { intake?: MaterialIntakeResult[]; state: CreationState | null; mode?: 'required' | 'legacy'; design?: ApprovedCreationDesign | null; updateEvidence?: MaterialUpdateDesignEvidence | null }
/** Full author materials are loaded on demand, separately from the polling summary. */
export function CreationDesign({ projectId, summary, jobId, designRef, restorationGeneration = 0, readOnly = false }: { projectId: string; summary: CreationSummary | null | undefined; jobId?: string; designRef?: CreationDesignRef | null; restorationGeneration?: number; readOnly?: boolean }) {
  const [result, setResult] = useState<{ key: string; value: CreationRead }>(), [error, setError] = useState(''), [retry, setRetry] = useState(0);
  const scope = jobId ? `jobs/${encodeURIComponent(jobId)}/creation` : 'creation';
  const key = `${projectId}:${scope}:${summary?.hash ?? 'none'}:${JSON.stringify(designRef ?? null)}:${restorationGeneration}`;
  useEffect(() => {
    const controller = new AbortController(); let active = true;
    setError('');
    void api<CreationRead>(`${projectPath(projectId)}/${scope}`, { signal: controller.signal }).then(value => {
      if (active) setResult({ key, value });
    }).catch(reason => { if (active) setError(messageOf(reason)); });
    return () => { active = false; controller.abort(); };
  }, [projectId, scope, key, retry]);
  const value = result?.key === key ? result.value : undefined;
  if (error) return <section className="creation-design"><h2>开书设计</h2><p className="error-text" role="alert">{error}</p><button onClick={() => setRetry(value => value + 1)}>重新读取设计</button></section>;
  if (!value) return <section className="creation-design" aria-busy="true"><h2>开书设计</h2><p>正在读取已保存的设计…</p></section>;
  if (value.design) {
    const design = value.design, updated = 'version' in design.ref;
    const matchingState = !updated && value.state?.hash === design.ref.hash ? value.state : null;
    const update = value.updateEvidence;
    return <section className="creation-design" aria-label={jobId ? '本任务开书设计' : '项目开书设计'}>
      <div className="section-line"><div><h2>{jobId ? '本任务的开书设计' : '开书设计'}</h2><p className="muted">{jobId ? '本任务绑定的设计' : '当前正式采用的设计'} · 设计评审通过</p></div>
        <span className="revision-label">{'revision' in design.ref ? `版本 ${design.ref.revision}` : '材料更新版本'}</span></div>
      <p className="policy-note">作者视图 · 包含秘密与结尾设计。这些材料是创作意图，不是已发生的正史。</p>
      {value.state ? <CreationHistory key={`${projectId}:${summary?.hash}:${restorationGeneration}`} projectId={projectId}/> : null}
      <p className="positive">{jobId ? '本任务使用已通过评审的设计版本' : '本项目当前采用已通过评审的设计版本'} {'revision' in design.ref ? design.ref.revision : '（材料更新）'}。</p>
      {updated ? update ? <MaterialUpdateSources projectId={projectId} intake={update.intake}/> : <p className="warning">材料更新来源尚未取得，请重新读取设计。</p>
        : matchingState ? <CreationIntake key={`${projectId}:${matchingState.hash}:${restorationGeneration}`} projectId={projectId} state={matchingState} results={value.intake ?? []} readOnly={readOnly} saved={() => setRetry(v => v + 1)}/> : null}
      <CreationMaterialsView materials={design.materials} review={design.review} renderSource={material => updated
        ? update ? <MaterialUpdateSourceUses uses={material.sourceUses} results={update.intake.results}/> : null
        : <DesignSourceUses uses={material.sourceUses} results={value.intake ?? []}/>}/>
    </section>;
  }
  if (!value.state) return <section className="creation-design"><h2>{jobId ? '本次开书约定' : '开书设计'}</h2><p className="muted">{value.mode === 'legacy' ? '这个历史任务没有绑定开书设计，保留原有写作流程。' : '启动新书的第一批写作后，Agent 会先完成构思、人物世界、全书结构与设计评审，再进入章节规划。已有正文的项目保持原有流程。'}</p></section>;
  const state = value.state;
  const previousReview = !!state.review && state.review.materials.some(ref => !state.materials.some(material => material.stage === ref.stage && material.hash === ref.hash));
  return <section className="creation-design" aria-label={jobId ? '本任务开书设计' : '项目开书设计'}><div className="section-line"><div><h2>{jobId ? '本任务的开书设计' : '开书设计'}</h2><p className="muted">{creationStatus({ ...state, intake: state.intake ? { total: state.intake.workItems.length, completed: state.intake.completed.length, unresolved: state.intake.conflicts.filter(c => !c.resolution).length } : undefined, completedStages: state.materials.map(item => item.stage), reviewStatus: state.review?.status ?? null, blockReason: state.blockReason ?? null })}</p></div><span className="revision-label">版本 {state.revision}</span></div>
    <p className="policy-note">作者视图 · 包含秘密与结尾设计。这些材料是创作意图，不是已发生的正史。</p>
    <p className="muted">第 {state.round?.number ?? 1} 次开书设计 · 自动调整第 {state.cycle} 轮</p>
    {jobId ? <p className="muted">本任务尚未绑定通过评审的设计，以下显示其开书记录。</p> : null}
    <CreationHistory key={`${projectId}:${summary?.hash}:${restorationGeneration}`} projectId={projectId}/>
    <CreationInputView state={state}/>
    <CreationIntake key={`${projectId}:${state.round?.id ?? 'initial'}:${restorationGeneration}`} projectId={projectId} state={state} results={value.intake ?? []} readOnly={readOnly} saved={() => setRetry(v => v + 1)}/>
    {state.status === 'blocked' ? <p className="creation-blocked" role="status">{state.blockReason === 'intake-attempt-limit' ? '当前材料批次已达到自动尝试上限。' : state.blockReason === 'attempt-limit' ? '当前步骤已达到自动尝试上限。' : '设计已达到自动返修上限。'} 已保存材料仍可查看；继续或新建批次不会重置这个上限。</p> : state.review?.status === 'unavailable' ? <p className="warning">设计评审暂不可用，材料已保存。是否可继续，请查看写作控制中的任务状态。</p> : state.cycle > 1 && state.status === 'pending' ? <p>本轮将依据上一轮评审调整设计，尚未进入正文。</p> : null}
    <ol className="creation-step-list" aria-label="开书步骤">{stages.map((stage, index) => { const complete = stage === 'review' ? state.status === 'ready' : state.materials.some(item => item.stage === stage); return <li key={stage} className={complete ? 'complete' : state.stage === stage ? 'current' : ''}><span>{index + 1}</span><div><strong>{creationStages[stage]}</strong><small>{complete ? '已保存' : state.stage === stage ? state.status === 'blocked' ? '需要处理' : '当前步骤' : '待完成'}</small></div></li>; })}</ol>
    <CreationMaterialsView key={state.cycle} materials={state.materials} review={state.review ?? null} stage={state.stage} previousReview={previousReview}
      renderSource={material => <DesignSourceUses uses={material.sourceUses} results={value.intake ?? []}/>}/>
  </section>;
}

function CreationInputView({ state }: { state: CreationState }) {
  return <details className="creation-input"><summary>本轮创作要求</summary><Fields values={[
    ['小说名称', state.input.project.title], ['题材', state.input.project.genres.join('、')],
    ['创作简述', <p className="creation-sample">{state.input.project.brief}</p>],
  ]}/></details>;
}

function CreationHistory({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false), [page, setPage] = useState<{items:CreationRoundSummary[];nextBefore:number|null}>();
  const [selected, setSelected] = useState<number>(), [detail, setDetail] = useState<{revision:number;state:CreationState;intake:MaterialIntakeResult[]}>();
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [retry, setRetry] = useState(0);
  const listController = useRef<AbortController | null>(null), listPending = useRef(false);
  const base = `${projectPath(projectId)}/creation/rounds`;
  async function load(before?: number) {
    if (listPending.current) return; listPending.current = true;
    const stop = new AbortController(); listController.current?.abort(); listController.current = stop;
    setBusy(true); setError('');
    try {
      const next = await api<{items:CreationRoundSummary[];nextBefore:number|null}>(`${base}?limit=10${before === undefined ? '' : `&before=${before}`}`, { signal: stop.signal });
      if (!stop.signal.aborted) setPage(prior => ({ items: before === undefined ? next.items : [...(prior?.items ?? []), ...next.items], nextBefore: next.nextBefore }));
    } catch (reason) { if (!stop.signal.aborted) setError(messageOf(reason)); }
    finally { if (!stop.signal.aborted) { setBusy(false); listPending.current = false; } }
  }
  useEffect(() => { if (open) void load(); return () => { listController.current?.abort(); listPending.current = false; }; }, [open, base, retry]);
  useEffect(() => {
    if (!open || selected === undefined) return;
    const stop = new AbortController(); setError('');
    void api<{state:CreationState;intake:MaterialIntakeResult[]}>(`${base}/${selected}`, { signal: stop.signal })
      .then(value => { if (!stop.signal.aborted) setDetail({ revision: selected, ...value }); })
      .catch(reason => { if (!stop.signal.aborted) setError(messageOf(reason)); });
    return () => stop.abort();
  }, [base, open, selected, retry]);
  const shown = detail?.revision === selected ? detail : undefined;
  return <details className="creation-history" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>开书历史 · 查看旧要求与评审</summary>
    {open ? <><p className="form-hint">每次明确重新设计都会保留上一轮记录。这里仅供查看，不会重做设计或修改取舍。</p>
      <div className="creation-history-list">{page?.items.map(item => <button key={item.startRevision} aria-pressed={selected === item.endRevision} onClick={() => setSelected(item.endRevision)}>第 {item.number} 次开书设计 · {item.status === 'ready' ? '已通过' : item.status === 'blocked' ? '达到尝试上限' : '未完成'}</button>)}</div>
      {busy ? <p role="status">正在读取开书历史…</p> : null}
      {page?.nextBefore !== null && page?.nextBefore !== undefined ? <button disabled={busy} onClick={() => { void load(page.nextBefore!); }}>更早的开书记录</button> : null}
      {error ? <p role="alert" className="error-text">{error}<button onClick={() => setRetry(value => value + 1)}>重新读取历史</button></p> : null}
      {selected !== undefined ? shown ? <section aria-label="所选开书历史"><h3>第 {shown.state.round?.number ?? 1} 次开书设计 · 只读</h3>
        <CreationInputView state={shown.state}/>
        <CreationIntake key={shown.state.hash} projectId={projectId} state={shown.state} results={shown.intake} readOnly saved={() => {}}/>
        <CreationMaterialsView materials={shown.state.materials} review={shown.state.review ?? null} stage={shown.state.stage}
          previousReview={!!shown.state.review?.materials.some(ref => !shown.state.materials.some(material => material.stage === ref.stage && material.hash === ref.hash))}
          renderSource={material => <DesignSourceUses uses={material.sourceUses} results={shown.intake}/>}/>
      </section> : <p role="status">正在读取这一轮的要求和材料…</p> : null}
    </> : null}
  </details>;
}
