import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { NetworkPersistence } from '../network/persistence.js';
import type { NetworkRecord, NetworkTarget } from '../network/types.js';
import { TemporalPersistence } from '../temporal/persistence.js';
import { sameActorTarget, validatePlanActorBindings } from './actor-identity.js';
import { hashNarrativeValue, validateNarrativePlan } from './planning.js';
import type { NarrativePlan, ScenePlan } from './types.js';
import type { NarrativePlanDraft } from './persistence-types.js';
import type { CanonReadScope } from '../canon/types.js';

export interface ChapterPreparation {
  ready: boolean;
  identitySceneIds: string[];
  identitySlots: { sceneId: string; actorIds: string[] }[];
  missingTimeSceneIds: string[];
}
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const fail = (code: string, message: string): never => { throw new DomainError(code, message); };

/** Legacy plans may omit identity, but a host call is not a substitute for reading a new entity. */
export function validateUnscopedActorBindings(previous: NarrativePlan | null, next: Pick<NarrativePlanDraft, 'nodes'>): void {
  const scenes = next.nodes.filter((node): node is ScenePlan => node.kind === 'scene')
    .map(scene => ({ ...scene, actors: scene.actors.filter(actor => actor.identity) }));
  validatePlanActorBindings(previous, { nodes: scenes }, [], scenes.map(scene => scene.id));
}

/** Exact identity decisions can survive renames, but never a sibling branch or retraction. */
export function identityTargetValidator(db: DatabaseSync, projectId: string, canonRevision: number): (target: NetworkTarget) => boolean {
  const current = new Map(new NetworkPersistence(db).load(projectId, canonRevision).records.map(record => [record.id, record]));
  const ancestors = new Set<number>();
  const parent = db.prepare(`SELECT json_extract(c.payload,'$.baseCanonRevision') AS parent
    FROM chapter_versions v JOIN candidates c ON c.id=v.candidate_id AND c.project_id=v.project_id
    WHERE v.project_id=? AND v.canon_revision=?`);
  let revision = canonRevision;
  while (revision !== 0) {
    if (ancestors.has(revision)) fail('CORRUPT_DATA', 'The identity prefix contains a cycle.');
    ancestors.add(revision);
    const row = parent.get(projectId, revision);
    if (!row || !Number.isSafeInteger(row.parent) || Number(row.parent) < 0 || Number(row.parent) >= revision)
      fail('CORRUPT_DATA', 'The identity prefix is incomplete.');
    revision = Number(row!.parent);
  }
  const exact = db.prepare('SELECT canon_revision,payload FROM network_changes WHERE project_id=? AND object_id=? AND object_version=?');
  const cache = new Map<string, boolean>();
  return target => {
    const key = JSON.stringify(target); if (cache.has(key)) return cache.get(key)!;
    const head = current.get(target.id);
    const valid = head?.status === 'active' && head.content.kind === 'entity' && exact.all(projectId, target.id, target.version).some(row => {
      if (!ancestors.has(Number(row.canon_revision))) return false;
      const record = parse<NetworkRecord>(row.payload);
      return record.status === 'active' && record.content.kind === 'entity' && sameActorTarget(record, target);
    });
    cache.set(key, valid); return valid;
  };
}

export function assertPlanIdentityTargets(db: DatabaseSync, projectId: string, canonRevision: number, scenes: ScenePlan[]): void {
  const targets = scenes.flatMap(scene => scene.actors.flatMap(actor => actor.identity?.kind === 'entity' ? [actor.identity.target] : []));
  if (!targets.length) return;
  const valid = identityTargetValidator(db, projectId, canonRevision);
  if (!targets.every(valid)) fail('ACTOR_IDENTITY_REQUIRED', 'An actor identity must be an active entity with an exact decision in this canonical prefix.');
}

/** A plan's output revision is the receipt key; the scope's planRevision is only its input CAS. */
export function chapterPreparation(db: DatabaseSync, projectId: string, jobId: string, chapter: number, canonRevision: number, plan: NarrativePlan | null): ChapterPreparation {
  if (!plan) return { ready: true, identitySceneIds: [], identitySlots: [], missingTimeSceneIds: [] };
  const current = plan.nodes.find(node => node.kind === 'chapter' && node.chapter === chapter);
  const scenes = plan.nodes.filter((node): node is ScenePlan => node.kind === 'scene' && node.parentId === current?.id);
  const receipt = db.prepare(`SELECT s.payload FROM canon_plan_reads p JOIN canon_read_scopes s ON s.id=p.scope_id AND s.project_id=p.project_id
    WHERE p.project_id=? AND p.plan_revision=? AND s.job_id=? AND s.sealed=1
    AND json_extract(s.payload,'$.recipeVersion') IN ('canon-read-v5','canon-read-v6')
    AND json_extract(s.payload,'$.chapter')=? AND json_extract(s.payload,'$.canonRevision')=?
    AND json_extract(s.payload,'$.operation') IN ('plan','replan')
    AND json_extract(s.payload,'$.audience.kind')='author'`).get(projectId, plan.revision, jobId, chapter, canonRevision);
  const scope = receipt ? parse<CanonReadScope>(receipt.payload) : null;
  const sourceSceneIds = new Set<string>();
  if (scope?.operation === 'plan' && scope.planRevision !== null) {
    const row = db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, scope.planRevision);
    if (!row) fail('CORRUPT_DATA', 'The identity preparation source plan is missing.');
    for (const node of parse<NarrativePlan>(row!.payload).nodes) if (node.kind === 'scene') sourceSceneIds.add(node.id);
  }
  // Appending later chapters carries old scenes verbatim. That is not a new
  // current-chapter identity decision, even when the output plan revision changes.
  const prepared = (sceneId: string): boolean => scope !== null && (scope.operation === 'replan' || !sourceSceneIds.has(sceneId));
  const hasTargets = scenes.some(scene => scene.actors.some(actor => actor.identity?.kind === 'entity'));
  const valid = hasTargets ? identityTargetValidator(db, projectId, canonRevision) : () => false;
  const identitySlots = scenes.map(scene => ({ sceneId: scene.id, actorIds: scene.actors.filter(actor => !actor.identity
    || (actor.identity.kind === 'entity' ? !valid(actor.identity.target) : !prepared(scene.id))).map(actor => actor.id) })).filter(item => item.actorIds.length);
  const hasTime = new TemporalPersistence(db).load(projectId, canonRevision).assertions.length > 0;
  const missingTimeSceneIds = hasTime ? scenes.filter(scene => !scene.timeFrame).map(scene => scene.id) : [];
  return { ready: identitySlots.length === 0 && missingTimeSceneIds.length === 0,
    identitySceneIds: identitySlots.map(item => item.sceneId), identitySlots, missingTimeSceneIds };
}

/** Narrow append recovery: only admitted slots and missing time annotations can change. */
export function validateChapterPreparationPlan(previous: NarrativePlan, draft: Pick<NarrativePlanDraft, 'nodes' | 'links'>, preparation: ChapterPreparation): string[] {
  validateNarrativePlan({ ...previous, nodes: draft.nodes, links: draft.links }, previous.projectId);
  if (preparation.ready) fail('TEMPORAL_PLAN_RECOVERY_REQUIRED', 'The current chapter needs no preparation recovery.');
  if (draft.nodes.length !== previous.nodes.length || hashNarrativeValue(draft.links) !== hashNarrativeValue(previous.links))
    fail('INVALID_TEMPORAL_CHAPTER_PLAN', 'Preparation recovery cannot change plan topology.');
  const times = new Set(preparation.missingTimeSceneIds), slots = new Map(preparation.identitySlots.map(item => [item.sceneId, new Set(item.actorIds)]));
  const changed: string[] = [];
  for (const [index, old] of previous.nodes.entries()) {
    const next = draft.nodes[index]!;
    let fixedOld: unknown = old, fixedNext: unknown = next;
    if (old.kind === 'scene' && next.kind === 'scene' && (times.has(old.id) || slots.has(old.id))) {
      const fixed = (scene: ScenePlan) => {
        const { requiredMemoryIds: _memory, requiredAssertions: _assertions, ...rest } = scene;
        const value: Partial<ScenePlan> = { ...rest, actors: scene.actors.map(actor => {
          if (!slots.get(old.id)?.has(actor.id)) return actor;
          if (!actor.identity) fail('ACTOR_IDENTITY_REQUIRED', 'Recover every admitted actor identity.');
          const { identity: _identity, ...slot } = actor; return slot;
        }) };
        if (times.has(old.id)) { delete value.storyTime; delete value.timeFrame; }
        return value;
      };
      // Old missing identities are allowed only on the original side.
      const oldForCompare = { ...old, actors: old.actors.map(actor => !actor.identity && slots.get(old.id)?.has(actor.id)
        ? { ...actor, identity: { kind: 'unbound' as const, reason: 'unresolved' as const } } : actor) };
      fixedOld = fixed(oldForCompare); fixedNext = fixed(next);
      if (times.has(old.id) && !next.timeFrame) fail('TEMPORAL_FRAME_REQUIRED', 'Recover every missing scene time frame.');
    }
    if (hashNarrativeValue(fixedOld) !== hashNarrativeValue(fixedNext))
      fail('INVALID_TEMPORAL_CHAPTER_PLAN', 'Preparation recovery can change only admitted identity, time and memory fields.');
    if (hashNarrativeValue(old) !== hashNarrativeValue(next)) changed.push(old.id);
  }
  return changed;
}
