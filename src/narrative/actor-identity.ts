import { DomainError } from '../core/domain.js';
import type { NetworkRecord, NetworkTarget } from '../network/types.js';
import type { ActorBinding, ActorIdentity, ActorIdentityMode, NarrativePlan, PlanNode, SceneActor, ScenePlan } from './types.js';
import { fields, id, integer, object, fail } from './validation.js';

const PLAN = 'INVALID_NARRATIVE_PLAN';
export function validateActorIdentity(value: ActorIdentity): void {
  object(value, PLAN);
  if (value.kind === 'entity') {
    fields(value, ['kind', 'target'], [], PLAN); object(value.target, PLAN);
    fields(value.target, ['id', 'version', 'hash'], [], PLAN); id(value.target.id, PLAN); integer(value.target.version, 1, PLAN);
    if ([...value.target.id].length > 256 || !Number.isSafeInteger(value.target.version) || typeof value.target.hash !== 'string' || !/^[a-f0-9]{64}$/u.test(value.target.hash)) fail(PLAN, 'Identity targets require an exact version and hash.');
  } else {
    fields(value, ['kind', 'reason'], [], PLAN);
    if (value.kind !== 'unbound' || !['new', 'unresolved'].includes(value.reason)) fail(PLAN, 'An actor needs an explicit bound or unbound identity.');
  }
}
export const sameActorTarget = (a: NetworkTarget, b: NetworkTarget): boolean => a.id === b.id && a.version === b.version && a.hash === b.hash;

/** Shared proposal precheck. Current branch membership and liveness remain host checks. */
export function validatePlanActorBindings(previous: NarrativePlan | null, next: { nodes: PlanNode[] }, provided: NetworkRecord[], sceneIds: string[]): void {
  const selected = new Set(sceneIds);
  for (const scene of next.nodes) {
    if (scene.kind !== 'scene' || !selected.has(scene.id)) continue;
    const oldScene = previous?.nodes.find(node => node.id === scene.id && node.kind === 'scene') as ScenePlan | undefined;
    for (const actor of scene.actors) {
      if (!actor.identity) throw new DomainError('ACTOR_IDENTITY_REQUIRED', 'Every actor needs an explicit identity decision.');
      validateActorIdentity(actor.identity);
      if (actor.identity.kind !== 'entity') continue;
      const target = actor.identity.target, old = oldScene?.actors.find(item => item.id === actor.id)?.identity;
      if (old?.kind === 'entity' && sameActorTarget(old.target, target)) continue;
      if (!provided.some(record => record.status === 'active' && record.content.kind === 'entity' && sameActorTarget(record, target))) {
        throw new DomainError('CANON_IDENTITY_NOT_PROVIDED', 'A new or changed actor binding requires the complete entity version from this read scope.');
      }
    }
  }
}

/** Stable mode never treats names or plan slots as knowledge-holder identities. */
export function sceneActorBindings(scene: ScenePlan): ActorBinding[] {
  return scene.actors.map(actor => {
    if (!actor.identity) throw new DomainError('ACTOR_IDENTITY_REQUIRED', 'The scene needs an explicit identity decision before drafting.');
    validateActorIdentity(actor.identity);
    return { actorId: actor.id, entityId: actor.identity.kind === 'entity' ? actor.identity.target.id : null };
  });
}
export function sceneActorIds(scene: ScenePlan, mode?: ActorIdentityMode): Set<string> {
  return new Set(mode ? sceneActorBindings(scene).flatMap(binding => binding.entityId ? [binding.entityId] : []) : scene.actors.map(actor => actor.id));
}
export function sceneHolders(scene: ScenePlan, mode?: ActorIdentityMode): Set<string> {
  if (!mode) return new Set(scene.viewpoint === null ? scene.actors.map(actor => actor.id) : [scene.viewpoint]);
  return new Set(sceneActorBindings(scene).flatMap(binding => (scene.viewpoint === null || binding.actorId === scene.viewpoint) && binding.entityId ? [binding.entityId] : []));
}

/** Exact binding targets and author decisions remain in plan audit, not writer prose input. */
export function writerPlanNode(node: { kind: string; actors?: SceneActor[] }, mode?: ActorIdentityMode): unknown {
  if (!mode || node.kind !== 'scene' || !node.actors) return node;
  return { ...node, actors: node.actors.map(({ identity, ...actor }) => ({ ...actor, entityId: identity?.kind === 'entity' ? identity.target.id : null })) };
}
