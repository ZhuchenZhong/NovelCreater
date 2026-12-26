import type { DatabaseSync } from 'node:sqlite';
import { DomainError, hashText } from '../core/domain.js';
import type { Candidate, CanonEntry, CheckReport } from '../core/types.js';
import type { CanonReadScope } from '../canon/types.js';
import { retrievalContext } from '../agent/canon-seed.js';
import { hashNarrativeValue as hash } from './planning.js';
import { loadStructureRevisionWriter } from './structure-revision-persistence.js';
import type { StructureWritingScope, StructureRevisionRunInput } from './structure-writing-types.js';
import type { ChapterNarrativeContext } from './persistence-types.js';
import type { NarrativePlan } from './types.js';

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
function need(value: unknown): asserts value {
  if (!value) throw new DomainError('STRUCTURE_WRITING_CHANGED', 'Structural writing must retain its exact output, private prefix and frozen host context.');
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Shared historical content check. It grants neither a current lease nor
 * permission to adopt a paid reply; the live host checks those separately. */
export function validateStructureWritingScopeBasis(db: DatabaseSync, scope: StructureWritingScope): void {
  need(db.isTransaction);
  const writer = loadStructureRevisionWriter(db, scope.projectId, scope.jobId); need(writer);
  const { preparation, manifest, binding } = writer;
  const output = manifest.outputs.find(item => item.chapter === scope.chapter); need(output);
  const revision: StructureRevisionRunInput = { version: 'structure-revision-run-v1', requestId: scope.jobId,
    instruction: preparation.instruction, targetChapter: preparation.startChapter,
    manifestRef: { preparationId: preparation.id, hash: manifest.hash }, output };
  need(hash(scope.revision) === hash(revision) && scope.input.operation === scope.operation
    && hash(scope.input.context.revision) === hash(revision));
  const context = scope.input.context;
  need(object(context.project) && object(context.canon) && object(context.retrieval)
    && context.chapter === scope.chapter && context.project.id === scope.projectId
    && context.project.policyHash === preparation.basis.policyHash && context.project.acceptedChapterCount === scope.chapter - 1);
  const predecessor = scope.chapter === preparation.startChapter
    ? preparation.basis.originals.find(item => item.chapter === scope.chapter - 1)?.canonRevision ?? 0
    : db.prepare('SELECT canon_revision FROM revision_staged WHERE project_id=? AND job_id=? AND chapter=?')
      .get(scope.projectId, scope.jobId, scope.chapter - 1)?.canon_revision;
  need(predecessor !== undefined && context.canon.revision === predecessor && context.project.canonRevision === predecessor);
  const snapshot = db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(scope.projectId, predecessor); need(snapshot);
  const canonRow = db.prepare('SELECT payload FROM canon_read_scopes WHERE project_id=? AND job_id=? AND id=?')
    .get(scope.projectId, scope.jobId, String(context.retrieval.scopeId)); need(canonRow);
  const canonScope = parse<CanonReadScope>(canonRow.payload);
  need(canonScope.revisionJobId === scope.jobId && canonScope.operation === scope.operation && canonScope.chapter === scope.chapter
    && canonScope.canonRevision === predecessor && canonScope.policyHash === preparation.basis.policyHash
    && canonScope.planRevision !== null && canonScope.planRevision >= binding.initialPlanRef.revision
    && hash(context.retrieval) === hash(retrievalContext(canonScope, parse<CanonEntry[]>(snapshot.entries).length)));
  const { retrieval: _retrieval, structureSource: _structureSource, ...sourceContext } = context;
  need(canonScope.inputHash === hashText(JSON.stringify({ operation: scope.operation, context: sourceContext,
    candidate: scope.input.candidate, checkKind: scope.input.kind, reports: scope.input.reports })));
  const planRow = db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(scope.projectId, canonScope.planRevision); need(planRow);
  const plan = parse<NarrativePlan>(planRow.payload);
  need(plan.id === binding.initialPlanRef.id && object(plan.structureRevision)
    && hash(plan.structureRevision) === hash({ preparationId: preparation.id, manifestHash: manifest.hash }));
  if (scope.input.candidate) {
    const row = db.prepare('SELECT payload FROM candidates WHERE project_id=? AND job_id=? AND id=?')
      .get(scope.projectId, scope.jobId, scope.input.candidate.id); need(row);
    const candidate = parse<Candidate>(row.payload);
    need(hash(candidate) === hash(scope.input.candidate) && candidate.chapter === scope.chapter && candidate.baseCanonRevision === predecessor
      && canonScope.candidateId === candidate.id && canonScope.candidateTextHash === candidate.textHash);
  } else need(canonScope.candidateId === null);
  for (const item of scope.input.reports ?? []) {
    need(object(item) && typeof item.id === 'string');
    const row = db.prepare('SELECT payload FROM reports WHERE project_id=? AND id=?').get(scope.projectId, item.id); need(row);
    const report = parse<CheckReport>(row.payload);
    // The writer's existing feedback projection excludes a checker's proposed
    // state delta; that proposal is not permission for a prose revision.
    const { proposedDelta: _proposal, ...feedback } = report;
    need(hash(feedback) === hash(item) && report.candidateId === scope.input.candidate?.id);
  }
  if (context.narrative !== undefined) {
    need(object(context.narrative) && typeof context.narrative.contextId === 'string');
    const row = db.prepare('SELECT payload FROM narrative_contexts WHERE project_id=? AND job_id=? AND id=?')
      .get(scope.projectId, scope.jobId, context.narrative.contextId); need(row);
    const narrative = parse<ChapterNarrativeContext>(row.payload);
    need(narrative.ready && narrative.chapter === scope.chapter && narrative.canonRevision === predecessor
      && narrative.planRevision === canonScope.planRevision && narrative.id === canonScope.contextId
      && narrative.text === context.narrative.text && context.narrative.planRevision === narrative.planRevision
      && hash(context.narrative.evidence) === hash(narrative.manifest.sceneManifests.flatMap(scene => scene.selected.flatMap(item => item.evidence))));
  } else need(canonScope.contextId === null);
}

/** Editorial material only. Caller must never promote this into canon-source
 * authority; source pages remain restricted by the frozen output ranges. */
export function resolveStructureWritingSource(db: DatabaseSync, scope: StructureWritingScope, revisionId: string): { text: string; textHash: string } {
  need(db.isTransaction);
  const writer = loadStructureRevisionWriter(db, scope.projectId, scope.jobId); need(writer);
  const output = writer.manifest.outputs.find(item => item.chapter === scope.chapter);
  need(output && output.sources.some(item => item.revisionId === revisionId));
  const original = writer.preparation.basis.originals.find(item => item.candidateId === revisionId); need(original);
  const row = db.prepare('SELECT payload FROM candidates WHERE project_id=? AND id=?').get(scope.projectId, revisionId); need(row);
  const candidate = parse<Candidate>(row.payload);
  need(candidate.id === original.candidateId && candidate.chapter === original.chapter && candidate.baseCanonRevision === original.baseCanonRevision
    && candidate.textHash === original.textHash && hashText(candidate.text) === original.textHash);
  return { text: candidate.text, textHash: candidate.textHash };
}
