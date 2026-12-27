import { EvidenceLink } from './primitives';
import { useEffect, useState } from 'react';
import type { PlanningAmendmentDetail, PlanningAmendmentPage, PlanningAmendmentSummary } from '../../src/narrative/future-planning-types';
import type { NarrativePlan, PlanLink, PlanNode } from '../../src/narrative/types';
import type { ProjectDetail } from './types';
import { api, messageOf, projectPath } from './api';
import { number, time } from './labels';
import { PlanActors } from './PlanActors';
import './planning-amendments.css';

const fieldNames: Record<string, string> = { id: '独立规划记录', title: '标题', intent: '创作意图', parentId: '所属章节或分卷', order: '排列次序', chapter: '章节编号', targetCharacters: '预计篇幅', storyTime: '故事时间', timeFrame: '时间参照', actors: '人物与动机', viewpoint: '视角', intendedChange: '场景变化', requiredMemoryIds: '所需正史依据', requiredAssertions: '所需历史声明', kind: '规划层级' };
const nodeKinds = { book: '全书', volume: '分卷', chapter: '章节', scene: '场景' };
const relationNames: Record<PlanLink['relation'], string> = { causes: '形成原因', enables: '提供前提', 'setup-payoff': '铺垫与兑现' };
const chapterLabel = (chapter: number | null) => chapter === null ? '全书或分卷层级' : `第 ${chapter} 章`;
function Summary({ item }: { item: PlanningAmendmentSummary }) {
  return <><div className="section-line"><strong>{item.status === 'applied' ? item.sourcePlanRevision === item.resultPlanRevision ? '已复核未来剧情安排' : '已自动调整未来剧情' : '本次未能完成调整'}</strong><small>{time(item.createdAt)}</small></div><p>{item.rationale}</p><p className="form-hint">{item.status === 'applied' ? `规划版本 ${item.sourcePlanRevision} → ${item.resultPlanRevision}` : `保留规划版本 ${item.sourcePlanRevision}`} · 第 {item.attempt} 次尝试</p><p className="form-hint">{item.affectedChapters.length ? `涉及第 ${item.affectedChapters.join('、')} 章` : '没有章节改动'} · {number(item.changedNodes)} 个规划节点 · {number(item.changedLinks)} 处关联变化</p></>;
}

export function PlanningAmendments({ detail, plan, selectScene }: { detail: ProjectDetail; plan: NarrativePlan | null; selectScene: (chapter: number, sceneId: string) => void }) {
  return <AmendmentHistory key={`${detail.project.id}:${detail.restoration?.generation ?? 0}`} detail={detail} plan={plan} selectScene={selectScene}/>;
}

function AmendmentHistory({ detail, plan, selectScene }: { detail: ProjectDetail; plan: NarrativePlan | null; selectScene: (chapter: number, sceneId: string) => void }) {
  const [before, setBefore] = useState<number>(), [previousPages, setPreviousPages] = useState<Array<number | undefined>>([]);
  const [expanded, setExpanded] = useState(false), [selected, setSelected] = useState<string>(), [epoch, setEpoch] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; page: PlanningAmendmentPage }>(), [failure, setFailure] = useState<{ key: string; message: string }>();
  const base = `${projectPath(detail.project.id)}/plan-amendments`, latest = detail.planningCoverage?.latest?.id ?? 'none';
  const query = new URLSearchParams({ limit: '5', ...(before === undefined ? {} : { before: String(before) }) }).toString();
  const key = `${base}?${query}:${latest}:${epoch}`;
  useEffect(() => {
    const abort = new AbortController();
    void api<PlanningAmendmentPage>(`${base}?${query}`, { signal: abort.signal }).then(page => {
      if (!abort.signal.aborted) { setLoaded({ key, page }); setFailure(undefined); }
    }).catch(error => { if (!abort.signal.aborted) setFailure({ key, message: messageOf(error) }); });
    return () => abort.abort();
  }, [base, query, key]);
  const page = loaded?.key === key ? loaded.page : undefined, error = failure?.key === key ? failure.message : undefined;
  const rows = page ? expanded || before !== undefined ? page.items : page.items.slice(0, 1) : [];
  function refresh() { setBefore(undefined); setPreviousPages([]); setEpoch(value => value + 1); }
  return <section className="planning-amendments" aria-label="未来剧情调整"><div className="section-line"><div><h2>未来剧情调整</h2><p className="muted">正文进展改变后续安排时，Agent 会在允许的范围内改纲，并继续当前写作任务。</p></div><button onClick={refresh}>刷新调整记录</button></div>
    {error ? <p role="alert" className="error-text">{error}</p> : !page ? <p role="status" className="muted">正在读取调整记录…</p> : !page.items.length ? <p className="quiet-empty">{before === undefined ? '尚无未来剧情调整记录。需要改纲时，原因和结果会保存在这里。' : '这一页没有调整记录，请返回较新的记录。'}</p> : <>
      <ol className="amendment-list">{rows.map(item => <li key={item.id} data-amendment-id={item.id}><Summary item={item}/><button aria-expanded={selected === item.id} onClick={() => setSelected(selected === item.id ? undefined : item.id)}>{selected === item.id ? '收起这次调整' : '查看这次调整'}</button>{selected === item.id ? <AmendmentInspection key={`${item.id}:${detail.planSummary?.revision ?? 'none'}:${detail.project.canonRevision}:${latest}`} base={base} id={item.id} plan={plan} selectScene={selectScene}/> : null}</li>)}</ol>
      {!expanded && before === undefined && (page.items.length > 1 || page.nextCursor !== null) ? <button onClick={() => setExpanded(true)}>展开调整历史</button> : null}
    </>}
    {expanded || before !== undefined ? <div className="amendment-pagination"><button disabled={!previousPages.length} onClick={() => { setBefore(previousPages.at(-1)); setPreviousPages(pages => pages.slice(0, -1)); setSelected(undefined); }}>较新的记录</button><span>按保存顺序查看</span><button disabled={!page || page.nextCursor === null} onClick={() => { setPreviousPages(pages => [...pages, before]); setBefore(page!.nextCursor!); setSelected(undefined); }}>更早的记录</button></div> : null}
  </section>;
}

function AmendmentInspection({ base, id, plan, selectScene }: { base: string; id: string; plan: NarrativePlan | null; selectScene: (chapter: number, sceneId: string) => void }) {
  const [value, setValue] = useState<PlanningAmendmentDetail>(), [error, setError] = useState(''), [epoch, setEpoch] = useState(0);
  useEffect(() => {
    const abort = new AbortController(); setError('');
    void api<PlanningAmendmentDetail>(`${base}/${encodeURIComponent(id)}`, { signal: abort.signal }).then(detail => { if (!abort.signal.aborted) setValue(detail); }).catch(reason => { if (!abort.signal.aborted) setError(messageOf(reason)); });
    return () => abort.abort();
  }, [base, id, epoch]);
  if (error) return <div className="amendment-detail"><p className="error-text" role="alert">{error}</p><button onClick={() => setEpoch(n => n + 1)}>重新读取这次调整</button></div>;
  if (!value) return <p role="status">正在读取准确的改前与改后内容…</p>;
  const amendment = value.receipt.version === 2 ? value.receipt.amendment : null;
  const canLocate = plan?.revision === value.summary.resultPlanRevision;
  return <section className="amendment-detail" aria-label="这次调整的详情"><p className="notice">{value.current ? '这是当前规划对应的调整记录。' : '这是历史调整记录；当前规划或正文依据已有后续变化。'} 下方按当时的两个规划版本比较。</p>
    <h3>调整原因</h3><p>{value.summary.rationale}</p><p className="form-hint">依据当时已接受的 {number(value.receipt.basis.accepted.chapterCount)} 章正文，准备第 {value.receipt.basis.chapter} 章。全书是否收束仍需另外评估。</p>
    {value.nodes.length ? <section aria-label="规划改前与改后"><h3>改了哪些安排</h3>{value.nodes.map(change => <article className="amendment-node" key={change.id}><h4>{nodeKinds[(change.after ?? change.before)!.kind]} · {(change.after ?? change.before)!.title}</h4><p className="amendment-change-location">{change.before ? chapterLabel(change.beforeChapter) : '新增'} → {change.after ? chapterLabel(change.afterChapter) : '移除'}</p><p className="form-hint">{change.changedFields.map(field => fieldNames[field] ?? field).join('、') || '节点新增或移除'}</p><div className="amendment-comparison"><NodeVersion label="原安排" node={change.before} chapter={change.beforeChapter}/><NodeVersion label="新安排" node={change.after} chapter={change.afterChapter}/></div>{canLocate && change.after?.kind === 'scene' && change.afterChapter !== null ? <button onClick={() => selectScene(change.afterChapter!, change.id)}>查看当前场景：第 {change.afterChapter} 章 · {change.after.title}</button> : null}</article>)}</section> : <p className="policy-note">本次没有修改规划节点。{value.summary.status === 'unavailable' ? '现有安排继续保留。' : '相关判断与后续复核条件已保存。'}</p>}
    {value.addedLinks.length || value.removedLinks.length ? <section className="amendment-links" aria-label="规划关联变化"><h3>关联变化</h3><LinkChanges label="移除关联" links={value.removedLinks} detail={value} side="before"/><LinkChanges label="新增关联" links={value.addedLinks} detail={value} side="after"/></section> : null}
    {value.protected.length ? <details className="amendment-protected"><summary>受保护的写作依据 · {value.protected.length} 项</summary><p>这些规划曾用于已接受正文，普通未来改纲不能改动。列出保护范围不表示每一项都阻碍了这次调整；具体困难见调整原因。</p>{value.protected.map(item => <article key={item.nodeId}><strong>{item.title}</strong><p>已被第 {[...new Set(item.reasons.map(reason => reason.chapter))].join('、')} 章正文引用。</p></article>)}</details> : null}
    {amendment?.observationRetractions.length ? <details><summary>重新判断的正文进展 · {amendment.observationRetractions.length} 项</summary>{amendment.observationRetractions.map((item, index) => <article key={index}><p>{item.reason}</p>{item.evidence.map((span, n) => <blockquote key={n}><p>{span.quote}</p><footer><EvidenceLink evidence={span}/>正式正文 · 第 {span.start + 1}–{span.end} 字符</footer></blockquote>)}</article>)}</details> : null}
    {value.receipt.decision.pending.length ? <section className="amendment-pending"><h3>仍待处理</h3>{value.receipt.decision.pending.map(item => <p key={item.key}>{item.reason}<small>再处理条件：{item.reviewWhen}</small></p>)}</section> : null}
  </section>;
}

function NodeVersion({ label, node, chapter }: { label: string; node: PlanNode | null; chapter: number | null }) {
  return <section className="amendment-version" aria-label={label}><h5>{label}</h5>{node ? <><strong>{node.title}</strong><p className="form-hint">{chapterLabel(chapter)}</p><p>{node.intent}</p>{node.kind === 'chapter' ? <p>预计 {number(node.targetCharacters)} 字符</p> : node.kind === 'scene' ? <dl><dt>场景变化</dt><dd>{node.intendedChange}</dd><dt>视角</dt><dd>{node.viewpoint ?? '外部视角'}</dd><dt>人物与动机</dt><dd><PlanActors actors={node.actors}/></dd><dt>故事时间</dt><dd>{node.storyTime}{node.timeFrame ? ` · ${node.timeFrame.coordinateSystem}` : ' · 尚未声明时间参照'}</dd><dt>指定资料</dt><dd>{node.requiredMemoryIds.length} 项正史依据 · {node.requiredAssertions?.length ?? 0} 条历史声明</dd></dl> : null}<details><summary>查看此版本的完整安排</summary><pre className="amendment-raw">{JSON.stringify(node, null, 2)}</pre></details></> : <p className="muted">此版本中没有这一安排。</p>}</section>;
}

function LinkChanges({ label, links, detail, side }: { label: string; links: PlanLink[]; detail: PlanningAmendmentDetail; side: 'before' | 'after' }) {
  const endpoint = (id: string) => {
    const node = detail.linkNodes.find(item => item.id === id)?.[side];
    return node ? `${node.chapter === null ? '' : `第 ${node.chapter} 章 · `}${node.title}` : '该版本中的规划节点';
  };
  return links.length ? <div><h4>{label}</h4><ul>{links.map((link, index) => <li key={index}>{endpoint(link.from)} → {endpoint(link.to)}<small>{relationNames[link.relation]}</small></li>)}</ul></div> : null;
}
