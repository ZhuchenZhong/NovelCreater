import type { NetworkDelta, NetworkReference, NetworkSupport } from '../../src/network/types';
import { Evidence } from './primitives';

const entityTypes = { person: '人物', item: '物品', event: '事件', place: '地点', organization: '组织', concept: '概念', custom: '自定义对象' };
const activities = { seed: '埋设', mention: '提及', advance: '推进', payoff: '兑现', defer: '延期', withdraw: '撤回', 'open-ended': '有意开放' };
const storylineTypes = { main: '主线', subplot: '支线', 'character-arc': '人物弧线', mystery: '谜题', custom: '自定义故事线' };

export function NetworkChanges({ delta }: { delta: NetworkDelta }) {
  const created = new Map(delta.operations.flatMap(operation => operation.op === 'create' && 'name' in operation.content
    ? [[operation.key, operation.content.name] as const] : []));
  const reference = (value: NetworkReference) => value.kind === 'new'
    ? `${created.get(value.key) ?? value.key}（本次新增）` : `已有对象 ${value.target.id} · 版本 ${value.target.version}`;
  const support = (value: NetworkSupport) => value.kind === 'operation-result'
    ? `依据本次时间变更第 ${value.index + 1} 项` : `依据声明 ${value.target.assertionId} · 解释版本 ${value.target.interpretationVersion}`;
  return <section className="proposed-delta"><h4>拟议故事网络变更</h4>
    <p className="form-hint">以下是候选提案，须随正文接受后才进入故事网络。对象关系的认知与时间以所引声明为准。</p>
    {delta.operations.length ? delta.operations.map((operation, index) => <div key={index}>
      <h5>{operation.op === 'create' ? '新增' : operation.op === 'amend' ? '更正' : '撤回'}{'target' in operation ? ` · 基于对象版本 ${operation.target.version}` : ''}</h5>
      {'target' in operation ? <p className="form-hint">对象：{operation.target.id}</p> : null}
      {'content' in operation ? (() => {
        const content = operation.content;
        switch (content.kind) {
          case 'entity': return <><strong>{content.entityType === 'custom' ? content.customType : entityTypes[content.entityType]} · {content.name}</strong>
            <p>{content.description}</p>{content.aliases.length ? <p>别名：{content.aliases.join('、')}</p> : null}
            <p className="form-hint">{content.identity === 'unresolved' ? '身份仍未确定' : '已明确这一叙事对象'}；同名对象不自动合并。</p></>;
          case 'storyline': return <><strong>{storylineTypes[content.storylineType]} · {content.name}</strong><p>{content.summary}</p>
            {content.participants.length ? <p>参与对象：{content.participants.map(reference).join('；')}</p> : null}</>;
          case 'relation': return <><strong>{reference(content.from)} → {content.predicate} → {reference(content.to)}</strong><p className="form-hint">{support(content.support)}</p></>;
          case 'progress': return <><strong>{activities[content.activity]} · {reference(content.storyline)}</strong><p>{content.summary}</p>
            {content.change ? <p>变化：{content.change}</p> : null}{content.reason ? <p>理由：{content.reason}</p> : null}
            {content.events.length ? <p>相关事件：{content.events.map(reference).join('；')}</p> : null}
            {content.revisitChapter !== undefined ? <p>拟于第 {content.revisitChapter} 章回访</p> : null}
            <p className="form-hint">{support(content.support)}；记录所在章不等于事件发生时间。</p></>;
        }
      })() : <p className="form-hint">原解释保留在历史中；撤回不会自动删除其他记录。</p>}
      {'reason' in operation ? <p>更正说明：{operation.reason}</p> : null}
      <Evidence spans={operation.evidence}/>
    </div>) : <p className="muted">本章没有故事网络变更。</p>}
  </section>;
}
