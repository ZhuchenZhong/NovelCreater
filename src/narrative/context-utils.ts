import type { ContextMeter, NarrativeRevisionScope } from './types.js';
import { fail, fields, id, integer, object } from './validation.js';

export function validateRevisionContextScope(scope: NarrativeRevisionScope, chapter: number, canonRevision: number, planRevision: number): void {
  const code = 'INVALID_NARRATIVE_CONTEXT';
  object(scope, code);
  fields(scope, ['kind', 'scopeId', 'targetChapter', 'originalChapterCount', 'officialCanonRevision', 'officialPlanRevision', 'workingCanonRevision', 'planRevision'], ['structure'], code);
  if (scope.kind !== 'revision') fail(code, 'Unknown narrative scope.');
  id(scope.scopeId, code); integer(scope.targetChapter, 1, code);
  integer(scope.originalChapterCount, scope.structure ? scope.targetChapter - 1 : scope.targetChapter, code);
  integer(scope.officialCanonRevision, 0, code); integer(scope.workingCanonRevision, 0, code);
  if (scope.officialPlanRevision !== null) integer(scope.officialPlanRevision, 1, code);
  integer(scope.planRevision, 1, code);
  if (scope.structure !== undefined) {
    object(scope.structure, code); fields(scope.structure, ['preparationId', 'manifestHash', 'finalChapterCount', 'initialPlanRevision'], [], code);
    id(scope.structure.preparationId, code);
    if (!/^[a-f0-9]{64}$/u.test(scope.structure.manifestHash)) fail(code, 'Invalid structural manifest hash.');
    integer(scope.structure.finalChapterCount, scope.targetChapter, code); integer(scope.structure.initialPlanRevision, 1, code);
    if (scope.planRevision < scope.structure.initialPlanRevision) fail(code, 'The private plan predates structural preparation.');
  }
  if (scope.workingCanonRevision !== canonRevision || scope.planRevision !== planRevision
    || chapter < scope.targetChapter || chapter > (scope.structure?.finalChapterCount ?? scope.originalChapterCount))
    fail('NARRATIVE_SCOPE_MISMATCH', 'Replay does not describe this snapshot, plan and chapter.');
}

export const codePointMeter: ContextMeter = Object.freeze({
  id: 'unicode-code-points-v1', unit: 'unicode-code-points', count: (value: string) => [...value].length,
});

/** Deterministic lexical fallback; hosts may prefilter larger indexes. */
export function queryTerms(value: string): Set<string> {
  const terms = new Set(value.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
  for (const run of value.match(/\p{Script=Han}+/gu) ?? []) {
    const points = [...run];
    for (let index = 0; index + 1 < points.length; index++) terms.add(points[index]! + points[index + 1]!);
  }
  return terms;
}
