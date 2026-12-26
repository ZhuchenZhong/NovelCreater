import type { TemporalContent, TemporalDelta, TemporalExtent, TemporalInterpretation } from '../../src/temporal/types';
import { Evidence } from './primitives';
import { layerLabels } from './labels';

export function timeDescription(time: TemporalExtent): string {
  switch (time.kind) {
    case 'unannotated': return '尚未标注时间';
    case 'unknown': return `时间未知：${time.expression}`;
    case 'uncertain': return `时间尚不确定：${time.expression}`;
    case 'point': return `在故事坐标 ${time.at} 观察到`;
    case 'interval': return `从故事坐标 ${time.from} 起，到 ${time.until} 之前`;
    case 'ongoing': return `已知从故事坐标 ${time.from} 持续至 ${time.through}；之后未确定`;
    case 'timeless': return '有依据的无时限规则';
  }
}
function Content({ content }: { content: TemporalContent }) {
  return <><strong>{layerLabels[content.entry.layer]} · {content.entry.subject}{content.entry.holder ? ` · ${content.entry.holder}` : ''}</strong><p>{content.entry.value}</p>
    <p className="form-hint">{timeDescription(content.time)}</p>
    {content.about ? <p className="form-hint">内容所述时期：{timeDescription(content.about)}</p> : null}
    {'frame' in content.time && content.time.frame ? <details><summary>时间参照说明</summary><p>{content.time.frame.coordinateSystem}</p><small>{content.time.frame.worldId} · {content.time.frame.axisId}</small></details> : null}
    <Evidence spans={content.entry.evidence}/>
    {'evidence' in content.time ? <details><summary>时间解释的正文依据</summary><Evidence spans={content.time.evidence}/></details> : null}</>;
}
export function TemporalChanges({ delta }: { delta: TemporalDelta }) {
  const names = { assert: '新增声明', amend: '修正解释', end: '结束状态', retract: '撤回认定' };
  return <div className="proposed-delta"><h4>拟议故事变更</h4>{delta.operations.length ? delta.operations.map((operation, index) => <div key={index}>
    <h5>{names[operation.op]}{'target' in operation ? ` · 基于解释版本 ${operation.target.interpretationVersion}` : ''}</h5>
    {'content' in operation ? <Content content={operation.content}/> : null}
    {operation.op === 'assert' ? <p className="muted">{operation.activate ? '同时更新活动正史' : '保存为历史声明'}</p> : <p>{operation.reason}</p>}
    {operation.op === 'end' ? <p>结束于故事坐标 {operation.until}，该坐标不再属于原状态。</p> : null}
    {operation.op === 'retract' ? <p className="form-hint">原记录仍保留；撤回不会自动恢复更早的解释。</p> : null}
    <Evidence spans={operation.evidence}/>
  </div>) : <p className="muted">本章没有声明变更。</p>}</div>;
}
export function AssertionDetails({ item }: { item: TemporalInterpretation }) {
  return <details className="canon-read-entry"><summary>{item.content.entry.subject} · {[...item.content.entry.value].slice(0, 60).join('')}{[...item.content.entry.value].length > 60 ? '…' : ''} · 解释版本 {item.interpretationVersion}{item.status === 'retracted' ? ' · 已撤回' : ''}</summary>
    <Content content={item.content}/>{item.reason ? <p>{item.reason}</p> : null}
    {item.status === 'retracted' ? <p className="warning">这条认定已撤回，不能据此当作已确认事实。</p> : null}</details>;
}
