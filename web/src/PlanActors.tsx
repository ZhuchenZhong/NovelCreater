import type { SceneActor } from '../../src/narrative/types';

export function PlanActors({ actors }: { actors: SceneActor[] }) {
  if (!actors.length) return <>未指定人物</>;
  return <ul className="plan-actors">{actors.map(actor => <li key={actor.id}>
    <span>{actor.id}：{actor.desire}</span>
    {actor.identity?.kind === 'entity' ? <details><summary>已关联人物</summary><p className="form-hint">人物改名后仍沿用这一身份。关联依据：{actor.identity.target.id} · 版本 {actor.identity.target.version}</p></details>
      : <small className="muted">{!actor.identity ? '旧计划尚未确认身份' : actor.identity.reason === 'new' ? '新登场，尚未关联人物' : '身份待确认'} · 起稿前由 Agent 核对</small>}
  </li>)}</ul>;
}
