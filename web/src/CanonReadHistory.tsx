import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { CanonReadDetail, CanonReadManifest, CanonScopeSummary } from '../../src/canon/types';
import { api, messageOf, projectPath } from './api';
import { checkLabels, layerLabels, number, time } from './labels';
import { Evidence, Modal, RawData } from './primitives';
import { AssertionDetails } from './TemporalDetails';
import { PlanActors } from './PlanActors';

interface HistoryPage { scopes: CanonScopeSummary[]; nextBefore: number | null }
const operations = { plan: '近期规划', replan: '调整本章规划', draft: '起稿', review: '审稿', revise: '返修' };
const label = (scope: Pick<CanonScopeSummary, 'operation' | 'checkKind'>) => scope.checkKind ? checkLabels[scope.checkKind] : operations[scope.operation];
const planRelations = { causes: '形成原因', enables: '提供前提', 'setup-payoff': '铺垫与兑现' };

function SearchRead({ read }: { read: Extract<CanonReadDetail, { kind: 'search' }> }) {
  const futurePlan = read.query.view === 'plan-edit';
  const planRead = futurePlan || read.returnedPlanNodes !== undefined;
  return <>
    <strong>{read.planFragment ? '分段读取计划节点' : read.returnedNetworkRecords !== undefined ? `查找故事网络${read.query.query ? `“${read.query.query}”` : ''}` : planRead ? `${futurePlan ? '查阅未来规划' : '查找旧计划'}${read.query.query ? `“${read.query.query}”` : ''}` : read.query.query ? `查找“${read.query.query}”` : read.query.subjects?.length ? `查找主体“${read.query.subjects.join('、')}”` : read.query.entryIds?.length ? '按设定编号查找' : '按范围翻阅设定'}</strong>
    {read.planFragment ? <><p>计划节点 {read.planFragment.nodeId} · 字符 {number(read.planFragment.start + 1)}–{number(read.planFragment.end)} / 共 {number(read.planFragment.total)} 字符</p><p className="muted">本次返回分段，不单独计作完整节点。只有累计提供完整内容后，才计入下方的完整计划节点。</p></> : <p>返回 {read.returnedNetworkRecords !== undefined ? `${read.returnedNetworkRecords} 条完整网络记录` : futurePlan ? `${read.returnedPlanNodes ?? 0} 个完整计划节点 · ${read.returnedPlanLinks ?? 0} 条计划关联` : read.returnedPlanNodes !== undefined ? `${read.returnedPlanNodes} 个计划节点（含祖先路径）` : read.returnedAssertions !== undefined ? `${read.returnedAssertions} 条历史声明` : `${read.returnedEntries} 条完整设定`} · {read.truncated ? '还有下一页' : '本次查询已到末页'}{read.incomplete ? ' · 有未解决或未完整提供的材料' : ''}</p>}
    {planRead ? <p className="muted">计划版本 {read.planRevision ?? '尚未建立'} · 创作意图，不能据此认定正文已发生或伏笔已兑现</p> : null}
    {read.history?.point ? <p className="muted">查询故事坐标 {read.history.point.at} · {read.history.point.frame.coordinateSystem}</p> : null}
    {read.history ? <p className="muted">{read.history.unresolvedCount} 条时间关系待查 · {read.history.unannotatedLegacyCount} 条旧设定尚未标注时间 · {read.history.outsideCount} 条声明不覆盖本次时点</p> : null}
  </>;
}

function PlanLinks({ manifest }: { manifest: CanonReadManifest }) {
  if (!manifest.planLinks?.length) return null;
  const nodes = new Map(manifest.planNodes?.map(node => [node.id, node]));
  return <><h4>当时读取的计划关联 · {manifest.planLinks.length} 条</h4><p className="form-hint">仅列实际返回的关联。知道关联中的节点编号，不代表已读取该节点或它的祖先；未完整提供的节点会直接显示编号。</p>{manifest.planLinks.map(link => <details className="canon-read-entry" key={JSON.stringify(link)}><summary>{planRelations[link.relation]} · {nodes.get(link.from)?.title ?? link.from} → {nodes.get(link.to)?.title ?? link.to}</summary><RawData value={link} label="查看当时完整计划关联"/></details>)}</>;
}

/** Inspection only: the Agent performs retrieval as part of its existing writing task. */
export function CanonReadHistory({ projectId, jobId }: { projectId: string; jobId: string }) {
  const path = `${projectPath(projectId)}/jobs/${encodeURIComponent(jobId)}/canon-reads`;
  const [page, setPage] = useState<HistoryPage>();
  const [scopes, setScopes] = useState<CanonScopeSummary[]>([]);
  const [selected, setSelected] = useState<string>();
  const [manifest, setManifest] = useState<CanonReadManifest>();
  const [error, setError] = useState(''), [detailError, setDetailError] = useState('');
  const [busy, setBusy] = useState(false), [epoch, setEpoch] = useState(0);
  const generation = useRef(0);
  useEffect(() => {
    const current = ++generation.current, abort = new AbortController(); setBusy(true);
    void api<HistoryPage>(path, { signal: abort.signal }).then(result => {
      if (current === generation.current && !abort.signal.aborted) { setPage(result); setScopes(result.scopes); setError(''); }
    }).catch(err => { if (!abort.signal.aborted && current === generation.current) setError(messageOf(err)); })
      .finally(() => { if (!abort.signal.aborted && current === generation.current) setBusy(false); });
    return () => { abort.abort(); generation.current++; };
  }, [path, epoch]);
  useEffect(() => {
    setManifest(undefined); setDetailError('');
    if (!selected) return;
    const abort = new AbortController();
    void api<{ manifest: CanonReadManifest }>(`${path}/${encodeURIComponent(selected)}`, { signal: abort.signal })
      .then(result => { if (!abort.signal.aborted) setManifest(result.manifest); })
      .catch(err => { if (!abort.signal.aborted) setDetailError(messageOf(err)); });
    return () => abort.abort();
  }, [path, selected, epoch]);
  async function older() {
    if (page?.nextBefore == null || busy) return;
    const current = ++generation.current; setBusy(true); setError('');
    try {
      const result = await api<HistoryPage>(`${path}?before=${page.nextBefore}`);
      if (current === generation.current) { setPage(result); setScopes(old => [...old, ...result.scopes.filter(item => !old.some(previous => previous.id === item.id))]); }
    } catch (err) { if (current === generation.current) setError(messageOf(err)); }
    finally { if (current === generation.current) setBusy(false); }
  }
  return <section className="canon-read-history" aria-label="正史查证记录">
    <div className="section-line"><h2>正史查证记录</h2><button disabled={busy} onClick={() => setEpoch(value => value + 1)}><RefreshCw size={14}/>刷新查证记录</button></div>
    <p className="muted">Agent 先读取本章资料，再按需查找设定、原文、计划和故事网络。以下记录说明实际提供了哪些材料，不表示已经检查全书；搜索无命中也不证明某件事不存在。计划节点按完整提供的内容计数，分段读取见材料详情。</p>
    {error ? <p className="error-text" role="alert">{error}</p> : null}
    {scopes.length ? <ol className="canon-scope-list">{scopes.map(scope => <li key={scope.id} data-canon-scope-id={scope.id}>
      <div><strong>第 {scope.chapter} 章 · {label(scope)}</strong><small>{time(scope.createdAt)} · 正史版本 {scope.canonRevision}</small>
        <p>起始包 {number(scope.seedCount)} 条设定 · 追加读取 {number(scope.readCount)} 次 · 可用材料 {number(scope.providedEntryCount)} 条设定{scope.providedAssertionCount ? `、${number(scope.providedAssertionCount)} 条历史声明` : ''}{scope.providedPlanNodeCount ? `、${number(scope.providedPlanNodeCount)} 个完整计划节点` : ''}{scope.providedPlanLinkCount ? `、${number(scope.providedPlanLinkCount)} 条计划关联` : ''}{scope.providedNetworkRecordCount ? `、${number(scope.providedNetworkRecordCount)} 条故事网络记录` : ''}</p>
        <small>{scope.binding ? '已关联本次产物' : scope.sealed ? '读取已结束' : '尚未交付产物，准备材料不代表模型已收到'}{scope.readCount ? ` · 追加材料 ${number(scope.resultUnits)} 字符` : ''}</small></div>
      <button aria-expanded={selected === scope.id} onClick={() => setSelected(selected === scope.id ? undefined : scope.id)}>查看查证材料</button>
    </li>)}</ol> : page ? <p className="quiet-empty">此任务暂无查证记录。早期版本未记录的读取不会补记为已核验。</p> : <p className="muted">正在读取查证记录…</p>}
    {page?.nextBefore != null ? <button disabled={busy} onClick={() => void older()}>加载更早查证记录</button> : null}
    {selected ? <Modal variant="backup" title="本次查证材料" close={() => setSelected(undefined)}><section className="canon-read-details" aria-label="当时提供的材料">
      {detailError ? <p className="error-text" role="alert">{detailError}</p> : manifest ? <>
        <p className="muted">第 {manifest.scope.chapter} 章 · {label(manifest.scope)} · 正史版本 {manifest.scope.canonRevision} · {manifest.scope.audience.kind === 'author' ? '作者审查范围，保留人物认知区别' : '本章场景范围'}</p>
        <p className="form-hint">下方保留当时提供的内容。人物所知、所信、未来计划与已发生事实分别标注；原文引用也不自动代表当前设定。</p>
        <p className="form-hint">当时活动正史共 {number(manifest.totalEntries)} 条；本次提供 {number(manifest.entries.length)} 条活动设定和 {number(manifest.assertions?.length ?? 0)} 条历史声明。遗漏条目可能需要另行查询，也可能不属于本次写作视角。</p>
        {manifest.reads.length ? <><h4>追加查证过程</h4><ol className="canon-query-list">{manifest.reads.map(read => <li key={read.id}>{read.kind === 'search' ? <SearchRead read={read}/> : <><strong>读取原文窗口</strong><p>字符 {read.start + 1}–{read.end} · {number(read.resultUnits)} 字符材料</p></>}</li>)}</ol></> : null}
        <h4>提供的设定 · {manifest.entries.length} 条</h4>
        {manifest.entries.map(entry => <details className="canon-read-entry" key={entry.id}><summary><span>{layerLabels[entry.layer]}</span> {entry.subject}{entry.holder ? ` · 认知归属：${entry.holder}` : ''}</summary><p>{entry.value}</p><Evidence spans={entry.evidence}/></details>)}
        {manifest.assertions?.length ? <><h4>当时读取的历史声明</h4><p className="form-hint">同一条目在不同阶段的状态分别保留。时间关系以该次查询的参照系为准，未知边界不代表永久成立。</p>{manifest.assertions.map(item => <AssertionDetails key={`${item.assertionId}:${item.interpretationVersion}`} item={item}/>)}</> : null}
        {!manifest.entries.length && !manifest.assertions?.length ? <p className="muted">本次没有提供设定条目或历史声明。</p> : null}
        {manifest.planNodes?.length ? <><h4>当时读取的计划 · {manifest.planNodes.length} 个完整节点</h4><p className="form-hint">仅列当时完整提供的创作意图，不保证包含全部祖先节点或关联。真实发生情况仍须核对正式稿；计划中的记忆编号不代表本次已经读取其证据。</p>{manifest.planNodes.map(node => <details className="canon-read-entry" key={node.id}><summary>{node.kind === 'scene' ? '场景' : node.kind === 'chapter' ? `第 ${node.chapter} 章` : node.kind === 'volume' ? '分卷' : '全书'} · {node.title}</summary><p>{node.intent}</p>{node.kind === 'scene' ? <><p>预期变化：{node.intendedChange}</p><div>人物与动机：<PlanActors actors={node.actors}/></div></> : null}</details>)}</> : null}
        <PlanLinks manifest={manifest}/>
        {manifest.networkRecords?.length ? <><h4>当时读取的故事网络 · {manifest.networkRecords.length} 条</h4><p className="form-hint">保留实际返回的完整版本。关系里的对象编号、搜索省略提示不表示已经读过该对象；时间与认知依据见历史声明。网络记录属于作者查证资料，不自动成为角色所知。</p>{manifest.networkRecords.map(record => <details className="canon-read-entry" key={`${record.id}:${record.version}`}><summary>{record.content.kind === 'entity' || record.content.kind === 'storyline' ? record.content.name : record.content.kind === 'relation' ? record.content.predicate : record.content.summary} · 版本 {record.version}{record.status === 'retracted' ? ' · 已撤回' : ''}</summary><p>{record.content.kind === 'entity' ? record.content.description : record.content.kind === 'storyline' ? record.content.summary : record.content.kind === 'progress' ? record.content.change ?? record.content.reason : '该关系的端点和精确支持版本保留在原始记录中。'}</p><Evidence spans={record.evidence}/><RawData value={record} label="查看当时完整网络记录"/></details>)}</> : null}
        <h4>原文窗口 · {manifest.windows.length} 段</h4>
        {manifest.windows.map((window, index) => <details className="canon-read-entry" key={`${window.revisionId}:${window.start}:${index}`}><summary>第 {window.chapter} 章 · 字符 {window.start + 1}–{window.end}</summary><pre className="extension-text-preview">{window.text}</pre></details>)}
        <RawData value={manifest.reads} label={`查看追加读取详情（${manifest.reads.length} 次）`}/>
      </> : <p className="muted">正在读取当时提供的材料…</p>}
    </section></Modal> : null}
  </section>;
}
