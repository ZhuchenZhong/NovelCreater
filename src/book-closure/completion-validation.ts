import { DomainError } from '../core/validation.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import type { BookRepairContext } from './completion-types.js';
import { validateBookRepairTargetCommitment } from './repair-target-domain.js';

// Called both during archive replay and inside the isolated transport worker.
// Importing the completion store here would pull SQLite and the schema runtime into that worker.
export function need(value: unknown, code = 'BOOK_COMPLETION_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'The book completion task requires its original budget, complete repair evidence and current published manuscript.');
}
export const integer = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
export const text = (v: unknown, max = 200): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(v);
export function object(v: unknown, keys: string[]): asserts v is Record<string, unknown> {
  need(v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join() === [...keys].sort().join());
}
export const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

export function validateRepairShape(value: unknown): asserts value is BookRepairContext {
  need(value && typeof value === 'object'); const version = (value as Record<string, unknown>).version;
  const v3 = version === 'book-completion-repair-v3';
  need(version === 'book-completion-repair-v1' || version === 'book-completion-repair-v2' || v3);
  const v2 = version === 'book-completion-repair-v2' || v3;
  object(value, ['version', 'completionTaskId', 'round', 'source', 'plan', 'expectedCandidateId',
    ...(v2 ? ['targets', 'planning', 'problemFingerprint'] : ['issues', 'concerns']), ...(v3 ? ['structure'] : [])]);
  need(text(value.completionTaskId) && integer(value.round, 1, 100) && (value.expectedCandidateId === null || text(value.expectedCandidateId)));
  object(value.source, ['taskId', 'runId', 'resultId', 'resultHash', 'basisHash']);
  const source = value.source; need(text(source.taskId) && text(source.runId) && text(source.resultId) && digest(source.resultHash) && digest(source.basisHash));
  object(value.plan, ['version', 'action', 'reason', 'instruction', 'newConcernIndices', ...(v2 ? ['targets'] : ['issues', 'concernHashes'])]);
  const plan = value.plan; need(plan.version === (v3 ? 'book-repair-plan-v3' : v2 ? 'book-repair-plan-v2' : 'book-repair-plan-v1'));
  need(plan.action && typeof plan.action === 'object'); const kind = (plan.action as Record<string, unknown>).kind;
  need(v3 ? kind === 'structure' : kind === 'revision' || kind === 'append'); object(plan.action, ['kind', kind !== 'append' ? 'startChapter' : 'chapters']);
  need(kind !== 'append' ? integer(plan.action.startChapter, 1, 10000) : integer(plan.action.chapters, 1, 100));
  need(typeof plan.reason === 'string' && plan.reason.trim().length > 0 && [...plan.reason].length <= 2000
    && typeof plan.instruction === 'string' && plan.instruction.trim().length > 0 && [...plan.instruction].length <= 4000);
  need(Array.isArray(plan.newConcernIndices) && plan.newConcernIndices.length <= 16
    && plan.newConcernIndices.every(i => integer(i, 0, 15)) && new Set(plan.newConcernIndices).size === plan.newConcernIndices.length);
  if (!v2) { need(Array.isArray(value.issues) && Array.isArray(value.concerns) && Array.isArray(plan.issues) && Array.isArray(plan.concernHashes)); return; }
  validateBookRepairTargetCommitment(value.targets); validateBookRepairTargetCommitment(plan.targets);
  need(hash(value.targets.basis) === hash(plan.targets.basis) && value.targets.basis.taskId === source.taskId
    && value.targets.basis.runId === source.runId && value.targets.basis.basisHash === source.basisHash && digest(value.problemFingerprint));
  object(value.planning, ['version', 'taskId', 'runId', 'basisHash', 'finalResultId', 'finalResultHash', 'targetSet', 'resultSetHash', 'workItemCount',
    ...(v3 ? ['checkpointHash', 'structureBasisHash', 'manifestHash', 'finalChapterCount'] : [])]);
  const planning = value.planning; validateBookRepairTargetCommitment(planning.targetSet);
  need(planning.version === (v3 ? 'book-repair-planning-completion-v2' : 'book-repair-planning-completion-v1') && planning.taskId === source.taskId && planning.runId === source.runId
    && planning.basisHash === source.basisHash && planning.finalResultId === source.resultId && planning.finalResultHash === source.resultHash
    && hash(planning.targetSet) === hash(value.targets) && digest(planning.resultSetHash)
    && integer(planning.workItemCount, v3 ? 0 : value.targets.count, v3 ? Number.MAX_SAFE_INTEGER : value.targets.count * 16));
  if (v3) {
    const hasDocumentVersion = Object.hasOwn(value.structure ?? {}, 'targetDocumentVersion');
    object(value.structure, ['preparationId', 'manifestHash', 'outputCount', 'finalChapterCount', 'execution',
      ...(hasDocumentVersion ? ['targetDocumentVersion'] : [])]);
    const structure = value.structure;
    if (hasDocumentVersion) need(structure.execution === 'writer' && structure.targetDocumentVersion === 2);
    need(digest(planning.checkpointHash) && digest(planning.structureBasisHash) && digest(planning.manifestHash)
      && text(structure.preparationId) && structure.manifestHash === planning.manifestHash
      && integer(structure.outputCount, 0, 10000) && integer(structure.finalChapterCount, 0, 10000)
      && structure.finalChapterCount === Number(plan.action.startChapter) - 1 + structure.outputCount
      && planning.finalChapterCount === structure.finalChapterCount
      && structure.execution === (structure.outputCount === 0 ? 'direct-publication' : 'writer') && value.expectedCandidateId !== null);
  }
}
