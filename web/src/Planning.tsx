import { useEffect, useRef, useState } from 'react';
import type { NarrativePlan } from '../../src/narrative/types';
import type { ProjectDetail } from './types';
import { api, messageOf, projectPath } from './api';
import { Empty } from './primitives';
import { PlanActors } from './PlanActors';
import { CreationDesign } from './CreationDesign';
import { PlanningCoverage } from './PlanningCoverage';
import { PlanningAmendments } from './PlanningAmendments';

export function Planning({ detail }: { detail: ProjectDetail }) {
  const [result, setResult] = useState<{ key: string; plan: NarrativePlan | null }>(), [error, setError] = useState(''), [chapter, setChapter] = useState<number>();
  const [focusScene, setFocusScene] = useState<{ id: string; nonce: number }>();
  const sceneList = useRef<HTMLOListElement>(null);
  const key = `${detail.project.id}:${detail.planSummary?.revision ?? 'none'}:${detail.restoration?.generation ?? 0}`;
  const plan = result?.key === key ? result.plan : null;
  useEffect(() => {
    const controller = new AbortController(); let active = true; setError('');
    void api<{ plan: NarrativePlan | null }>(`${projectPath(detail.project.id)}/plan`, { signal: controller.signal })
      .then(value => { if (active) { setResult({ key, plan: value.plan }); setError(''); } }).catch(error => { if (active) setError(messageOf(error)); });
    return () => { active = false; controller.abort(); };
  }, [detail.project.id, key]);
  useEffect(() => { if (focusScene) sceneList.current?.querySelector(`[data-plan-scene-id="${CSS.escape(focusScene.id)}"]`)?.scrollIntoView({ block: 'center' }); }, [focusScene, plan]);
  const chapters = plan?.nodes.filter(node => node.kind === 'chapter').sort((a, b) => a.chapter - b.chapter) ?? [];
  const selected = chapters.find(node => node.chapter === chapter) ?? chapters.find(node => node.chapter === detail.project.acceptedChapterCount + 1) ?? chapters.at(-1);
  const scenes = plan?.nodes.filter(node => node.kind === 'scene' && node.parentId === selected?.id).sort((a, b) => a.order - b.order) ?? [];
  const selectScene = (next: number, id: string) => { setChapter(next); setFocusScene({ id, nonce: Date.now() }); };
  return <div className="page-padding planning-page"><PlanningCoverage detail={detail} plan={plan} selectScene={selectScene}/><PlanningAmendments detail={detail} plan={plan} selectScene={selectScene}/><CreationDesign projectId={detail.project.id} summary={detail.creationSummary} designRef={detail.activeDesignRef} restorationGeneration={detail.restoration?.generation} readOnly={!!(detail.archive?.archived ?? detail.project.archive?.archived)}/><div className="section-line"><div><h2>故事规划</h2><p className="muted">设计评审后，Agent 根据阶段需要细化章节与场景，随正文进展复核。</p></div>{plan ? <span className="revision-label">版本 {plan.revision}</span> : null}</div>
    {error ? <p className="error-text" role="alert">{error}</p> : !plan ? <Empty title={detail.planSummary ? '正在读取规划…' : '等待第一次规划'}>新书先完成开书设计，再展开当前故事阶段。细纲章数随篇幅与分章方式调整，不代表全书篇幅。</Empty> : <>
      <p className="policy-note">规划表达创作意图；正文接受后才形成正史。写完当前批次不会自动结束全书。</p>
      <div className="plan-outline">{plan.nodes.filter(node => node.kind === 'book' || node.kind === 'volume').map(node => <details key={node.id} open={node.kind === 'book'}><summary><span className="layer-label">{node.kind === 'book' ? '全书' : '分卷'}</span><strong>{node.title}</strong></summary><p>{node.intent}</p></details>)}</div>
      <div className="filter-row"><label>查看章节<select aria-label="查看章节" value={selected?.chapter} onChange={event => setChapter(Number(event.target.value))}>{chapters.map(node => <option key={node.id} value={node.chapter}>第 {node.chapter} 章 · {node.title}</option>)}</select></label><span className="muted">已规划 {chapters.length} 章</span></div>
      {selected ? <section className="planned-chapter"><h3>第 {selected.chapter} 章 · {selected.title}</h3><p>{selected.intent}</p><p className="muted">目标约 {selected.targetCharacters.toLocaleString('zh-CN')} 字符 · {scenes.length} 个场景</p>
        <ol className="scene-list" ref={sceneList}>{scenes.map((scene, index) => scene.kind === 'scene' ? <li key={scene.id} data-plan-scene-id={scene.id} data-focused={focusScene?.id === scene.id}><div className="section-line"><h4>{index + 1}. {scene.title}</h4><span className="layer-label">{scene.viewpoint ?? '外部视角'}</span></div><p>{scene.intent}</p><dl><dt>故事时间</dt><dd>{scene.storyTime}{scene.timeFrame ? ` · ${scene.timeFrame.coordinateSystem}` : ' · 旧版顺序坐标，尚未声明时间参照'}</dd>{scene.requiredAssertions?.length ? <><dt>历史依据</dt><dd>{scene.requiredAssertions.length} 条已指定版本的声明</dd></> : null}<dt>场景变化</dt><dd>{scene.intendedChange}</dd><dt>人物与动机</dt><dd><PlanActors actors={scene.actors}/></dd></dl>{plan.links.filter(link => link.to === scene.id).map(link => <p className="plan-link" key={`${link.from}-${link.to}`}>{link.relation === 'setup-payoff' ? '回收铺垫' : link.relation === 'causes' ? '承接原因' : '依赖前提'}：{plan.nodes.find(node => node.id === link.from)?.title ?? link.from}</p>)}</li> : null)}</ol>
      </section> : null}</>}
  </div>;
}
