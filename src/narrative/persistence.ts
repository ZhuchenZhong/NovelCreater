import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { DomainError, hashText } from '../core/domain.js';
import type { AcceptedChapter, Candidate, CanonDelta, CanonEntry, CanonSnapshot, Lease, NovelJob, Project, RunSnapshot } from '../core/types.js';
import { codePointMeter, compileSceneContext } from './context.js';
import { contextDependencies, hashNarrativeValue, narrativeDependencyId, validateNarrativePlan } from './planning.js';
import type { NarrativeMemory, NarrativePlan, NarrativeRevisionScope, NarrativeSource, PlanNode, ScenePlan } from './types.js';
import type { ChapterNarrativeContext, CompileChapterContextOptions, JobPlanBinding, NarrativeImpact, NarrativePlanDraft } from './persistence-types.js';
import { array, fields, integer, object } from './validation.js';
import { TemporalPersistence } from '../temporal/persistence.js';
import { chapterPreparation, validateChapterPreparationPlan, validateUnscopedActorBindings } from './identity-persistence.js';
import type { ChapterPreparation } from './identity-persistence.js';
import type { ApprovedCreationDesign, UpdatedCreationDesignRef } from '../creation/types.js';
import type { MaterialApplicationPlanCheckpoint } from '../creation/material-application-plan-workflow-types.js';
import type { MaterialApplicationSourceBinding } from '../creation/material-application-types.js';
import type { StructureRevisionWriterInput, StructureRevisionPreparation } from './structure-revision-persistence-types.js';
import { structureRevisionBasisHash } from './structure-revision.js';
import { creationWriterContract } from '../creation/persistence.js';
import { writerProjection } from '../creation/domain.js';

export const NARRATIVE_SCHEMA = `
CREATE TABLE IF NOT EXISTS narrative_plans (
 project_id TEXT NOT NULL REFERENCES projects(id), revision INTEGER NOT NULL, plan_id TEXT NOT NULL,
 payload TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(project_id,revision)
) STRICT;
CREATE TABLE IF NOT EXISTS narrative_heads (
 project_id TEXT PRIMARY KEY REFERENCES projects(id), revision INTEGER NOT NULL,
 FOREIGN KEY(project_id,revision) REFERENCES narrative_plans(project_id,revision)
) STRICT;
CREATE TABLE IF NOT EXISTS narrative_jobs (
 job_id TEXT PRIMARY KEY REFERENCES jobs(id), project_id TEXT NOT NULL REFERENCES projects(id),
 mode TEXT NOT NULL CHECK(mode IN ('required','legacy','source')), plan_id TEXT, plan_revision INTEGER,
 FOREIGN KEY(project_id,plan_revision) REFERENCES narrative_plans(project_id,revision)
) STRICT;
CREATE TABLE IF NOT EXISTS narrative_chapter_replans (
 job_id TEXT NOT NULL REFERENCES jobs(id), chapter INTEGER NOT NULL, plan_revision INTEGER NOT NULL,
 canon_revision INTEGER NOT NULL, PRIMARY KEY(job_id,chapter)
) STRICT;
CREATE TABLE IF NOT EXISTS narrative_contexts (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), job_id TEXT NOT NULL REFERENCES jobs(id),
 chapter INTEGER NOT NULL, plan_revision INTEGER NOT NULL, payload TEXT NOT NULL, stale_reason TEXT,
 FOREIGN KEY(project_id,plan_revision) REFERENCES narrative_plans(project_id,revision)
) STRICT;
CREATE INDEX IF NOT EXISTS narrative_contexts_by_job ON narrative_contexts(project_id,job_id,chapter);
CREATE TABLE IF NOT EXISTS candidate_contexts (
 candidate_id TEXT PRIMARY KEY REFERENCES candidates(id), context_id TEXT NOT NULL REFERENCES narrative_contexts(id)
) STRICT;
CREATE TABLE IF NOT EXISTS narrative_memory (
 project_id TEXT NOT NULL REFERENCES projects(id), entry_id TEXT NOT NULL, payload TEXT NOT NULL,
 PRIMARY KEY(project_id,entry_id)
) STRICT;
CREATE TABLE IF NOT EXISTS narrative_dependency_nodes (
 project_id TEXT NOT NULL REFERENCES projects(id), id TEXT NOT NULL, kind TEXT NOT NULL,
 PRIMARY KEY(project_id,id)
) STRICT;
CREATE TABLE IF NOT EXISTS narrative_dependency_edges (
 project_id TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
 PRIMARY KEY(project_id,from_id,to_id),
 FOREIGN KEY(project_id,from_id) REFERENCES narrative_dependency_nodes(project_id,id),
 FOREIGN KEY(project_id,to_id) REFERENCES narrative_dependency_nodes(project_id,id)
) STRICT;
CREATE INDEX IF NOT EXISTS narrative_edges_to ON narrative_dependency_edges(project_id,to_id);
`;

function fail(code: string, message: string): never { throw new DomainError(code, message); }
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
export const persistentPlanNodeId = (planId: string, revision: number, nodeId: string): string => narrativeDependencyId('plan', nodeId, `${planId}@${revision}`);
export const persistentMemoryNodeId = (entryId: string, hash: string): string => `${narrativeDependencyId('memory', entryId)}@${hash}`;
const contextNode = (id: string): string => `narrative:context:${id}`;
const candidateNode = (id: string): string => `narrative:candidate:${id}`;

/** Shared by the live transaction and backup replay; annotations never authorize rewriting intent or topology. */
export function validateTemporalChapterPlan(previous: NarrativePlan, draft: Pick<NarrativePlanDraft, 'nodes' | 'links'>, chapter: number): string[] {
  validateNarrativePlan({ ...previous, nodes: draft.nodes, links: draft.links }, previous.projectId);
  const current = previous.nodes.find(node => node.kind === 'chapter' && node.chapter === chapter);
  const missing = new Set(previous.nodes.filter(node => node.kind === 'scene' && node.parentId === current?.id && !node.timeFrame).map(node => node.id));
  if (!current || !missing.size) fail('TEMPORAL_PLAN_RECOVERY_REQUIRED', 'The current chapter has no missing time frames to recover.');
  if (draft.nodes.length !== previous.nodes.length || hashNarrativeValue(draft.links) !== hashNarrativeValue(previous.links))
    fail('INVALID_TEMPORAL_CHAPTER_PLAN', 'Time recovery cannot change plan topology.');
  const fixed = ({ storyTime: _time, timeFrame: _frame, requiredMemoryIds: _memory, requiredAssertions: _assertions, ...rest }: ScenePlan) => rest;
  for (const [index, old] of previous.nodes.entries()) {
    const next = draft.nodes[index]!;
    const unchanged = missing.has(old.id) && old.kind === 'scene' && next.kind === 'scene'
      ? !!next.timeFrame && hashNarrativeValue(fixed(old)) === hashNarrativeValue(fixed(next))
      : hashNarrativeValue(old) === hashNarrativeValue(next);
    if (!unchanged) fail('INVALID_TEMPORAL_CHAPTER_PLAN', 'Recover every missing frame using only its scene time and memory fields.');
  }
  return [...missing];
}

interface Host {
  now(): number;
  assertLease(lease: Lease): NovelJob;
  project(id: string): Project;
  job(projectId: string, jobId: string): NovelJob;
  /** Read within the store's existing transaction; must not BEGIN a nested transaction or load prose. */
  runSnapshot(projectId: string, jobId: string): RunSnapshot;
  acceptedRevision(projectId: string, jobId: string, revisionId: string): AcceptedChapter | undefined;
  event(projectId: string, jobId: string, type: string, data: Record<string, unknown>): void;
  creativeDesign(projectId: string, jobId: string): ApprovedCreationDesign | null;
}

/** Uses the parent's SQLite transaction. Never starts nested transactions or performs network I/O. */
export class NarrativePersistence {
  constructor(private readonly db: DatabaseSync, private readonly host: Host) {}

  migrateSourceMode(): void {
    const sql = String(this.db.prepare("SELECT sql FROM sqlite_schema WHERE name='narrative_jobs'").get()?.sql ?? '');
    if (sql.includes("'source'")) return;
    this.db.exec(`CREATE TABLE narrative_jobs_v8 (
      job_id TEXT PRIMARY KEY REFERENCES jobs(id), project_id TEXT NOT NULL REFERENCES projects(id),
      mode TEXT NOT NULL CHECK(mode IN ('required','legacy','source')), plan_id TEXT, plan_revision INTEGER,
      FOREIGN KEY(project_id,plan_revision) REFERENCES narrative_plans(project_id,revision)
    ) STRICT;
    INSERT INTO narrative_jobs_v8 SELECT * FROM narrative_jobs;
    DROP TABLE narrative_jobs;
    ALTER TABLE narrative_jobs_v8 RENAME TO narrative_jobs;`);
  }

  migrateLegacy(): void {
    this.db.exec("INSERT OR IGNORE INTO narrative_jobs(job_id,project_id,mode) SELECT id,project_id,'legacy' FROM jobs");
    for (const row of this.db.prepare('SELECT p.id,s.entries FROM projects p JOIN snapshots s ON s.project_id=p.id AND s.revision=p.canon_revision').all()) {
      this.updateMemory(String(row.id), { upsert: parse<CanonDelta['upsert']>(row.entries), remove: [] });
    }
  }
  initializeJob(projectId: string, jobId: string, mode: 'required' | 'legacy' | 'source'): void {
    const active = mode === 'required' ? this.getActivePlan(projectId) : null;
    this.db.prepare('INSERT INTO narrative_jobs(job_id,project_id,mode,plan_id,plan_revision) VALUES (?,?,?,?,?)')
      .run(jobId, projectId, mode, active?.id ?? null, active?.revision ?? null);
  }
  getJobPlan(projectId: string, jobId: string): JobPlanBinding {
    const row = this.db.prepare('SELECT mode,plan_id,plan_revision FROM narrative_jobs WHERE project_id=? AND job_id=?').get(projectId, jobId);
    if (!row) fail('JOB_NOT_FOUND', 'The job has no narrative binding.');
    return { mode: row.mode as JobPlanBinding['mode'], planId: row.plan_id === null ? null : String(row.plan_id), planRevision: row.plan_revision === null ? null : Number(row.plan_revision) };
  }
  getActivePlan(projectId: string): NarrativePlan | null {
    this.host.project(projectId);
    const row = this.db.prepare('SELECT p.payload FROM narrative_heads h JOIN narrative_plans p ON p.project_id=h.project_id AND p.revision=h.revision WHERE h.project_id=?').get(projectId);
    return row ? parse<NarrativePlan>(row.payload) : null;
  }
  getPlan(projectId: string, revision: number): NarrativePlan {
    const row = this.db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, revision);
    if (!row) fail('PLAN_NOT_FOUND', 'The plan revision does not exist in this project.');
    return parse<NarrativePlan>(row.payload);
  }
  getRunPlan(projectId: string, jobId: string): NarrativePlan | null {
    const binding = this.getJobPlan(projectId, jobId);
    return binding.planRevision === null ? null : this.getPlan(projectId, binding.planRevision);
  }
  private assertRevisionBoundary(job: NovelJob): void {
    if (job.kind !== 'revision') return;
    const revision = job.revision, official = this.host.project(job.projectId), active = this.getActivePlan(job.projectId);
    if (!revision || revision.status !== 'staging'
      || official.canonRevision !== revision.expectedOfficialCanonRevision
      || official.policyHash !== revision.expectedPolicyHash
      || (active?.revision ?? null) !== revision.expectedPlanRevision) fail('REVISION_CONFLICT', 'The official story, plan or policy changed during revision.');
  }
  private revisionScope(job: NovelJob, plan: NarrativePlan, canonRevision: number): NarrativeRevisionScope | undefined {
    if (job.kind !== 'revision') return undefined;
    this.assertRevisionBoundary(job);
    if (job.revision!.workingCanonRevision !== canonRevision) fail('NARRATIVE_SCOPE_MISMATCH', 'Replay snapshot does not match its job.');
    return { kind: 'revision', scopeId: job.id, targetChapter: job.revision!.targetChapter,
      originalChapterCount: job.revision!.originalChapterCount, officialCanonRevision: job.revision!.expectedOfficialCanonRevision,
      officialPlanRevision: job.revision!.expectedPlanRevision,
      workingCanonRevision: canonRevision, planRevision: plan.revision,
      ...(job.revision!.structure ? { structure: structuredClone(job.revision!.structure) } : {}) };
  }
  hasChapterReplan(projectId: string, jobId: string, chapter: number, planRevision?: number): boolean {
    integer(chapter, 1, 'INVALID_NARRATIVE_PLAN');
    if (planRevision !== undefined) integer(planRevision, 1, 'INVALID_NARRATIVE_PLAN');
    const job = this.host.job(projectId, jobId), binding = this.getJobPlan(projectId, jobId);
    if (job.kind !== 'revision' || job.revision?.status !== 'staging') return false;
    const row = this.db.prepare('SELECT plan_revision,canon_revision FROM narrative_chapter_replans WHERE job_id=? AND chapter=?').get(jobId, chapter);
    return !!row && Number(row.plan_revision) === (planRevision ?? binding.planRevision)
      && Number(row.plan_revision) === binding.planRevision && Number(row.canon_revision) === job.revision.workingCanonRevision;
  }
  saveRevisionChapterPlan(lease: Lease, draft: NarrativePlanDraft, identityReadAuthorized = false): NarrativePlan {
    const job = this.host.assertLease(lease), previous = this.getRunPlan(lease.projectId, lease.jobId);
    if (job.kind !== 'revision' || job.revision?.status !== 'staging' || !previous) fail('REVISION_PLAN_REQUIRED', 'A staged revision with an existing chapter plan is required.');
    object(draft, 'INVALID_NARRATIVE_PLAN'); array(draft.nodes, 'INVALID_NARRATIVE_PLAN');
    validateNarrativePlan({ ...previous, nodes: draft.nodes, links: draft.links }, lease.projectId);
    const chapter = job.startChapter + job.completedChapters;
    const chapterNode = previous.nodes.find(node => node.kind === 'chapter' && node.chapter === chapter);
    if (!chapterNode) fail('PLAN_CHAPTER_MISSING', 'Plan the revision chapter before replanning.');
    const editable = new Set(previous.nodes.filter(node => node.id === chapterNode.id || node.parentId === chapterNode.id).map(node => node.id));
    const nextById = new Map(draft.nodes.map(node => [node.id, node]));
    if (draft.nodes.length !== previous.nodes.length || nextById.size !== previous.nodes.length
      || hashNarrativeValue(draft.links) !== hashNarrativeValue(previous.links)) fail('INVALID_REVISION_PLAN', 'Chapter replanning cannot change the plan topology.');
    for (const old of previous.nodes) {
      const next = nextById.get(old.id);
      if (!next || (editable.has(old.id) ? next.kind !== old.kind || next.parentId !== old.parentId || next.order !== old.order
        || old.kind === 'chapter' && (next.kind !== 'chapter' || next.chapter !== old.chapter)
        : hashNarrativeValue(next) !== hashNarrativeValue(old))) fail('INVALID_REVISION_PLAN', 'Chapter replanning may edit only current chapter and scene contents.');
    }
    const plan = this.savePlan(lease, draft, identityReadAuthorized);
    this.db.prepare('INSERT INTO narrative_chapter_replans VALUES (?,?,?,?) ON CONFLICT(job_id,chapter) DO UPDATE SET plan_revision=excluded.plan_revision,canon_revision=excluded.canon_revision')
      .run(job.id, chapter, plan.revision, job.revision.workingCanonRevision);
    this.host.event(job.projectId, job.id, 'plan.chapter-replanned', { chapter, planRevision: plan.revision, canonRevision: job.revision.workingCanonRevision });
    return plan;
  }
  countTemporalPlanRecoveryAttempts(projectId: string, jobId: string, chapter: number): number {
    this.host.job(projectId, jobId); integer(chapter, 1, 'INVALID_INPUT');
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM canon_read_scopes WHERE project_id=? AND job_id=? AND json_extract(payload,'$.operation')='replan' AND json_extract(payload,'$.chapter')=?")
      .get(projectId, jobId, chapter)!.n);
  }
  getChapterPreparation(projectId: string, jobId: string, chapter: number): ChapterPreparation {
    this.host.job(projectId, jobId); integer(chapter, 1, 'INVALID_NARRATIVE_PLAN');
    const run = this.host.runSnapshot(projectId, jobId);
    return chapterPreparation(this.db, projectId, jobId, chapter, run.project.canonRevision, this.getRunPlan(projectId, jobId));
  }
  saveTemporalChapterPlan(lease: Lease, draft: NarrativePlanDraft): NarrativePlan {
    const job = this.host.assertLease(lease), previous = this.getRunPlan(lease.projectId, lease.jobId), active = this.getActivePlan(lease.projectId);
    if (job.kind !== 'append' || job.candidateId !== null || !previous || previous.revision !== active?.revision)
      fail('TEMPORAL_PLAN_RECOVERY_REQUIRED', 'Scene preparation requires the active plan of an unwritten append chapter.');
    const project = this.host.project(lease.projectId), chapter = job.startChapter + job.completedChapters;
    object(draft, 'INVALID_NARRATIVE_PLAN'); fields(draft, ['nodes', 'links', 'baseCanonRevision', 'expectedRevision'], [], 'INVALID_NARRATIVE_PLAN');
    if (draft.expectedRevision !== previous.revision) fail('PLAN_CONFLICT', 'The active plan changed while preparing the chapter.');
    if (draft.baseCanonRevision !== project.canonRevision) fail('STALE_BASIS', 'Scene preparation must use the current canon.');
    const attempts = this.countTemporalPlanRecoveryAttempts(project.id, job.id, chapter);
    if (attempts < 1 || attempts > 2) fail('TEMPORAL_PLAN_RECOVERY_LIMIT', 'Scene preparation admits at most two attempts per job chapter.');
    const preparation = chapterPreparation(this.db, project.id, job.id, chapter, project.canonRevision, previous);
    const changed = validateChapterPreparationPlan(previous, draft, preparation);
    const impact = this.impact(project.id, changed.map(id => narrativeDependencyId('plan', id, previous.id)));
    if (impact.acceptedChapters.length) fail('TEMPORAL_PLAN_PREFIX_AFFECTED', 'Scene preparation would change a plan read by an accepted chapter.');
    const plan = this.savePlan(lease, draft, true);
    this.host.event(project.id, job.id, 'plan.temporal-recovered', { chapter, previousPlanRevision: previous.revision, planRevision: plan.revision, canonRevision: project.canonRevision,
      reasons: [...(preparation.missingTimeSceneIds.length ? ['time'] : []), ...(preparation.identitySceneIds.length ? ['identity'] : [])] });
    return plan;
  }
  savePlan(lease: Lease, draft: NarrativePlanDraft, identityReadAuthorized = false): NarrativePlan {
    const job = this.host.assertLease(lease);
    const design = this.host.creativeDesign(lease.projectId, lease.jobId);
    if (job.kind === 'import') fail('IMPORT_CONTEXT_INVALID', 'Source review does not generate a replacement narrative plan.');
    this.assertRevisionBoundary(job);
    const project = job.kind === 'revision' ? this.host.runSnapshot(lease.projectId, lease.jobId).project : this.host.project(lease.projectId);
    const previous = job.kind === 'revision' ? this.getRunPlan(lease.projectId, lease.jobId) : this.getActivePlan(lease.projectId);
    object(draft, 'INVALID_NARRATIVE_PLAN'); fields(draft, ['nodes', 'links', 'baseCanonRevision', 'expectedRevision'], [], 'INVALID_NARRATIVE_PLAN');
    integer(draft.baseCanonRevision, 0, 'INVALID_NARRATIVE_PLAN');
    if (draft.expectedRevision !== null) integer(draft.expectedRevision, 1, 'INVALID_NARRATIVE_PLAN');
    if (draft.expectedRevision !== (previous?.revision ?? null)) fail('PLAN_CONFLICT', 'The active plan changed while planning.');
    if (draft.baseCanonRevision !== project.canonRevision) fail('STALE_BASIS', 'Planning must use the current canon.');
    const nextRevision = Number(this.db.prepare('SELECT COALESCE(MAX(revision),0)+1 AS revision FROM narrative_plans WHERE project_id=?').get(project.id)!.revision);
    const plan: NarrativePlan = { id: previous?.id ?? randomUUID(), projectId: project.id, revision: nextRevision,
      createdAgainstCanonRevision: project.canonRevision, nodes: structuredClone(draft.nodes), links: structuredClone(draft.links),
      ...(design ? { creationRef: design.ref } : {}),
      ...(job.revision?.structure && previous?.structureRevision ? { structureRevision: structuredClone(previous.structureRevision) } : {}) };
    validateNarrativePlan(plan, project.id);
    if (!identityReadAuthorized) validateUnscopedActorBindings(previous, plan);
    const chapter = job.startChapter + job.completedChapters;
    const chapterNode = plan.nodes.find(node => node.kind === 'chapter' && node.chapter === chapter);
    if (!chapterNode || !plan.nodes.some(node => node.kind === 'scene' && node.parentId === chapterNode.id)) fail('PLAN_CHAPTER_MISSING', 'The current chapter must have at least one scene.');
    this.db.prepare('INSERT INTO narrative_plans VALUES (?,?,?,?,?)').run(project.id, plan.revision, plan.id, JSON.stringify(plan), this.host.now());
    if (job.kind !== 'revision') this.db.prepare('INSERT INTO narrative_heads VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET revision=excluded.revision').run(project.id, plan.revision);
    this.db.prepare("UPDATE narrative_jobs SET mode='required',plan_id=?,plan_revision=? WHERE job_id=?").run(plan.id, plan.revision, job.id);
    if (previous) {
      const impact = this.invalidatePlan(project.id, previous, plan, job.kind === 'revision' ? job.id : undefined);
      this.host.event(project.id, job.id, job.kind === 'revision' ? 'plan.staged' : 'plan.activated', { planId: plan.id, revision: plan.revision, previousRevision: previous.revision, impactedContextIds: impact.contextIds, impactedAcceptedChapters: impact.acceptedChapters });
    } else this.host.event(project.id, job.id, job.kind === 'revision' ? 'plan.staged' : 'plan.created', { planId: plan.id, revision: plan.revision });
    return plan;
  }
  /** Trusted Store adoption only: the caller has replayed the paid checkpoint.
   * A newly queued revision has no lease and must not impersonate a writer. */
  stageMaterialApplicationPlan(projectId: string, jobId: string | null, checkpoint: MaterialApplicationPlanCheckpoint,
    source: MaterialApplicationSourceBinding): NarrativePlan {
    if (!this.db.isTransaction) fail('MATERIAL_APPLICATION_TRANSACTION_REQUIRED', 'Plan adoption needs its atomic transaction.');
    const official = this.host.project(projectId), previous = this.getActivePlan(projectId);
    const { hash: checkpointHash, ...body } = checkpoint;
    if (checkpoint.status !== 'prepared' || !checkpoint.draft || hashNarrativeValue(body) !== checkpointHash
      || checkpoint.applicationHash !== source.applicationHash
      || hashNarrativeValue(checkpoint.draft.creationRef) !== hashNarrativeValue(source.candidateRef)
      || official.canonRevision !== source.canonRevision || official.acceptedChapterCount !== source.chapterCount
      || official.policyHash !== source.policyHash || (previous ? hashNarrativeValue(previous) : null) !== source.sourceBasis.planHash)
      fail('MATERIAL_APPLICATION_SOURCE_CHANGED', 'The completed material plan no longer matches this official source.');
    let baseCanonRevision = official.canonRevision;
    if (jobId) {
      const job = this.host.job(projectId, jobId);
      if (job.kind !== 'revision' || job.status !== 'queued' || job.completedChapters !== 0 || job.candidateId
        || job.revision?.status !== 'staging' || source.scope.kind !== 'rewrite-from' || job.startChapter !== source.scope.chapter
        || this.db.prepare('SELECT 1 FROM narrative_contexts WHERE project_id=? AND job_id=?').get(projectId, jobId))
        fail('MATERIAL_APPLICATION_WRITER_CHANGED', 'Only the new private revision can receive this complete plan.');
      baseCanonRevision = this.host.runSnapshot(projectId, jobId).project.canonRevision;
    } else if (source.scope.kind === 'rewrite-from' && source.chapterCount > 0)
      fail('MATERIAL_APPLICATION_WRITER_REQUIRED', 'An existing manuscript needs its real revision task.');
    const revision = Number(this.db.prepare('SELECT COALESCE(MAX(revision),0)+1 AS revision FROM narrative_plans WHERE project_id=?').get(projectId)!.revision);
    const plan: NarrativePlan = { id: previous?.id ?? randomUUID(), projectId, revision, createdAgainstCanonRevision: baseCanonRevision,
      ...structuredClone(checkpoint.draft.plan), creationRef: structuredClone(source.candidateRef) };
    validateNarrativePlan(plan, projectId);
    this.db.prepare('INSERT INTO narrative_plans VALUES (?,?,?,?,?)').run(projectId, revision, plan.id, JSON.stringify(plan), this.host.now());
    if (jobId) this.db.prepare("UPDATE narrative_jobs SET mode='required',plan_id=?,plan_revision=? WHERE project_id=? AND job_id=?").run(plan.id, revision, projectId, jobId);
    return plan;
  }
  /** Called only by the sealed host preparation's start transaction, before
   * its writer binding is inserted. This records a private plan, not a head. */
  stageStructureRevisionPlan(projectId: string, jobId: string, input: StructureRevisionWriterInput): NarrativePlan {
    if (!this.db.isTransaction) fail('STRUCTURE_REVISION_TRANSACTION_REQUIRED', 'Structural staging needs one atomic transaction.');
    const job = this.host.job(projectId, jobId), official = this.host.project(projectId), source = this.getActivePlan(projectId);
    const row = this.db.prepare('SELECT status,payload,hash FROM structure_revision_preparations WHERE project_id=? AND id=?')
      .get(projectId, input.preparationId);
    const preparation = row ? parse<StructureRevisionPreparation>(row.payload) : null;
    if (!preparation || row!.status !== 'sealed' || hashNarrativeValue(preparation) !== row!.hash
      || !['structure-revision-preparation-v2', 'structure-revision-preparation-v3', 'structure-revision-preparation-v4', 'structure-revision-preparation-v5'].includes(preparation.version) || preparation.projectId !== projectId
      || preparation.basisHash !== structureRevisionBasisHash(input.basis) || preparation.startChapter !== input.startChapter
      || preparation.instruction !== input.instruction || preparation.manifest?.hash !== input.manifestHash
      || preparation.manifest.outputs.length !== input.outputCount || input.outputCount < 1
      || hashNarrativeValue(input.draft) !== preparation.manifest.planHash
      || !source || hashNarrativeValue(source) !== preparation.basis.planRef.hash
      || official.canonRevision !== input.basis.canonRevision || official.acceptedChapterCount !== input.basis.chapterCount
      || official.policyHash !== input.basis.policyHash)
      fail('STRUCTURE_REVISION_BASIS_CHANGED', 'The writer needs the exact sealed plan and official source.');
    if (preparation.version === 'structure-revision-preparation-v4'
      ? !input.targetDesignRef || hashNarrativeValue(input.targetDesignRef) !== hashNarrativeValue(preparation.targetDesignRef)
        || hashNarrativeValue(input.targetDesignRef) !== hashNarrativeValue(preparation.manifest.targetDesignRef)
      : input.targetDesignRef !== undefined)
      fail('STRUCTURE_REVISION_BASIS_CHANGED', 'Only the material preparation may change the private writer design.');
    const prefix = input.basis.originals[input.startChapter - 2]?.canonRevision ?? 0;
    if (input.prefixCanonRevision !== prefix || job.kind !== 'revision' || !job.revision || job.status !== 'queued'
      || job.completedChapters !== 0 || job.candidateId !== null || job.leaseToken !== null
      || job.startChapter !== input.startChapter || job.targetChapters !== input.outputCount
      || job.revision.status !== 'staging' || job.revision.workingCanonRevision !== prefix
      || job.revision.expectedOfficialCanonRevision !== input.basis.canonRevision
      || job.revision.originalChapterCount !== input.basis.chapterCount || job.revision.expectedPolicyHash !== input.basis.policyHash
      || job.revision.expectedPlanRevision !== source.revision
      || this.db.prepare('SELECT 1 FROM narrative_contexts WHERE project_id=? AND job_id=?').get(projectId, jobId)
      || this.db.prepare('SELECT 1 FROM structure_revision_writers WHERE project_id=? AND job_id=?').get(projectId, jobId)
      || !this.db.prepare('SELECT 1 FROM snapshots WHERE project_id=? AND revision=?').get(projectId, prefix))
      fail('STRUCTURE_REVISION_WRITER_CHANGED', 'Only the new untouched private writer can receive this structure.');
    const binding = this.getJobPlan(projectId, jobId);
    if (binding.planId !== source.id || binding.planRevision !== source.revision)
      fail('STRUCTURE_REVISION_WRITER_CHANGED', 'The new writer must still hold its initial official plan.');
    const revision = Number(this.db.prepare('SELECT COALESCE(MAX(revision),0)+1 AS revision FROM narrative_plans WHERE project_id=?').get(projectId)!.revision);
    const plan: NarrativePlan = { ...structuredClone(source), revision, createdAgainstCanonRevision: prefix,
      ...structuredClone(input.draft), ...(input.targetDesignRef ? { creationRef: structuredClone(input.targetDesignRef) } : {}),
      structureRevision: { preparationId: input.preparationId, manifestHash: input.manifestHash } };
    validateNarrativePlan(plan, projectId);
    this.db.prepare('INSERT INTO narrative_plans VALUES (?,?,?,?,?)').run(projectId, revision, plan.id, JSON.stringify(plan), this.host.now());
    this.db.prepare("UPDATE narrative_jobs SET mode='required',plan_id=?,plan_revision=? WHERE project_id=? AND job_id=?")
      .run(plan.id, revision, projectId, jobId);
    return plan;
  }
  /** Future-only/empty-book publication; written-prefix dependencies remain
   * protected. A suffix rewrite instead uses the existing publishRevision. */
  publishMaterialApplicationPlan(projectId: string, revision: number, source: MaterialApplicationSourceBinding): void {
    if (!this.db.isTransaction) fail('MATERIAL_APPLICATION_TRANSACTION_REQUIRED', 'Plan publication needs its atomic transaction.');
    const previous = this.getActivePlan(projectId), row = this.db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, revision);
    if (!row || (previous ? hashNarrativeValue(previous) : null) !== source.sourceBasis.planHash
      || source.scope.kind === 'rewrite-from' && source.chapterCount > 0)
      fail('MATERIAL_APPLICATION_SOURCE_CHANGED', 'Only the prepared future plan may replace this exact head.');
    const plan = JSON.parse(String(row.payload)) as NarrativePlan;
    if (previous && this.invalidatePlan(projectId, previous, plan).acceptedChapters.length)
      fail('REVISION_PREFIX_AFFECTED', 'The future plan changes dependencies of already accepted chapters.');
    this.db.prepare('INSERT INTO narrative_heads VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET revision=excluded.revision').run(projectId, revision);
  }
  private invalidatePlan(projectId: string, previous: NarrativePlan, plan: NarrativePlan, onlyJobId?: string, excludeJobId?: string): NarrativeImpact {
    const fingerprint = (source: NarrativePlan, node: PlanNode): string => hashNarrativeValue({ node,
      inbound: source.links.filter(link => link.to === node.id).sort((a, b) => a.from.localeCompare(b.from)) });
    const next = new Map(plan.nodes.map(node => [node.id, node]));
    const changed = previous.nodes.filter(node => !next.has(node.id) || fingerprint(previous, node) !== fingerprint(plan, next.get(node.id)!))
      .map(node => narrativeDependencyId('plan', node.id, previous.id));
    const impact = this.impact(projectId, changed);
    impact.contextIds = impact.contextIds.filter(id => {
      const row = this.db.prepare('SELECT job_id FROM narrative_contexts WHERE id=? AND project_id=?').get(id, projectId);
      return !!row && (onlyJobId === undefined || row.job_id === onlyJobId) && (excludeJobId === undefined || row.job_id !== excludeJobId);
    });
    impact.candidateIds = this.db.prepare('SELECT candidate_id FROM candidate_contexts WHERE context_id IN (SELECT value FROM json_each(?)) ORDER BY candidate_id')
      .all(JSON.stringify(impact.contextIds)).map(row => String(row.candidate_id));
    impact.acceptedChapters = this.db.prepare('SELECT chapter FROM accepted WHERE project_id=? AND candidate_id IN (SELECT value FROM json_each(?)) ORDER BY chapter')
      .all(projectId, JSON.stringify(impact.candidateIds)).map(row => Number(row.chapter));
    for (const id of impact.contextIds) this.db.prepare('UPDATE narrative_contexts SET stale_reason=? WHERE id=? AND stale_reason IS NULL').run('plan-changed', id);
    return impact;
  }
  /** Core invokes this inside the final publication transaction, after swapping accepted pointers. */
  publishRevision(projectId: string, jobId: string): void {
    const job = this.host.job(projectId, jobId), previous = this.getActivePlan(projectId), plan = this.getRunPlan(projectId, jobId);
    if (job.kind !== 'revision' || job.revision?.status !== 'staging'
      || (previous?.revision ?? null) !== job.revision.expectedPlanRevision) fail('REVISION_CONFLICT', 'The revision plan cannot be published against this official head.');
    const invalid = this.db.prepare(`SELECT nc.id FROM narrative_contexts nc
      JOIN candidate_contexts cc ON cc.context_id=nc.id JOIN accepted a ON a.candidate_id=cc.candidate_id
      WHERE nc.project_id=? AND nc.job_id=? AND nc.stale_reason IS NOT NULL LIMIT 1`).get(projectId, jobId);
    if (invalid) fail('NARRATIVE_CONTEXT_STALE', 'A staged chapter depends on an invalidated plan; replay must be restarted.');
    if (plan && previous?.revision !== plan.revision) {
      if (previous) {
        const impact = this.invalidatePlan(projectId, previous, plan, undefined, jobId);
        // A flashback's plan can be a prerequisite of an earlier reading chapter.
        // This suffix transaction may not publish a change to an unreviewed prefix.
        if (impact.acceptedChapters.some(chapter => chapter < job.revision!.targetChapter)) fail('REVISION_PREFIX_AFFECTED', 'The revised plan affects an earlier accepted chapter; restart revision from that chapter.');
      }
      this.db.prepare('INSERT INTO narrative_heads VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET revision=excluded.revision').run(projectId, plan.revision);
    }
    this.db.prepare("UPDATE narrative_contexts SET stale_reason='revision-published' WHERE project_id=? AND chapter>=? AND job_id<>? AND stale_reason IS NULL")
      .run(projectId, job.revision.targetChapter, jobId);
    this.host.event(projectId, jobId, 'plan.revision-published', { planId: plan?.id ?? null, planRevision: plan?.revision ?? null });
  }
  /** Host-only structural publication without a writer (an empty replacement
   * suffix). The caller verifies its sealed source/read journal and swaps the
   * official pointers in this same transaction; no synthetic chapter is made. */
  publishStructurePlan(projectId: string, source: NarrativePlan, draft: Pick<NarrativePlan, 'nodes' | 'links'>,
    startChapter: number, prefixCanonRevision: number, origin: NonNullable<NarrativePlan['structureRevision']>, targetDesignRef?: UpdatedCreationDesignRef): NarrativePlan {
    if (!this.db.isTransaction) fail('STRUCTURE_REVISION_TRANSACTION_REQUIRED', 'Structural publication needs one atomic transaction.');
    if (targetDesignRef) {
      const row = this.db.prepare('SELECT status,payload,hash FROM structure_revision_preparations WHERE project_id=? AND id=?').get(projectId, origin.preparationId);
      const preparation = row ? parse<StructureRevisionPreparation>(row.payload) : null;
      if (!preparation || preparation.version !== 'structure-revision-preparation-v4' || row!.status !== 'sealed'
        || hashNarrativeValue(preparation) !== row!.hash || preparation.manifest?.hash !== origin.manifestHash
        || preparation.manifest.outputs.length !== 0 || preparation.startChapter !== startChapter
        || preparation.basis.planRef.hash !== hashNarrativeValue(source) || preparation.manifest.planHash !== hashNarrativeValue(draft)
        || hashNarrativeValue(preparation.targetDesignRef) !== hashNarrativeValue(targetDesignRef)
        || hashNarrativeValue(preparation.manifest.targetDesignRef) !== hashNarrativeValue(targetDesignRef))
        fail('STRUCTURE_REVISION_BASIS_CHANGED', 'Material structural publication requires its sealed target design.');
    }
    const previous = this.getActivePlan(projectId);
    if (!previous || hashNarrativeValue(previous) !== hashNarrativeValue(source))
      fail('STRUCTURE_REVISION_BASIS_CHANGED', 'The official plan changed before structural publication.');
    integer(startChapter, 1, 'STRUCTURE_REVISION_INVALID'); integer(prefixCanonRevision, 0, 'STRUCTURE_REVISION_INVALID');
    const revision = Number(this.db.prepare('SELECT COALESCE(MAX(revision),0)+1 AS revision FROM narrative_plans WHERE project_id=?').get(projectId)!.revision);
    const plan: NarrativePlan = { ...structuredClone(source), revision, createdAgainstCanonRevision: prefixCanonRevision,
      ...structuredClone(draft), ...(targetDesignRef ? { creationRef: structuredClone(targetDesignRef) } : {}), structureRevision: structuredClone(origin) };
    validateNarrativePlan(plan, projectId);
    if (this.invalidatePlan(projectId, previous, plan).acceptedChapters.some(chapter => chapter < startChapter))
      fail('REVISION_PREFIX_AFFECTED', 'The structural plan changes a retained chapter dependency.');
    this.db.prepare('INSERT INTO narrative_plans VALUES (?,?,?,?,?)').run(projectId, revision, plan.id, JSON.stringify(plan), this.host.now());
    this.db.prepare('UPDATE narrative_heads SET revision=? WHERE project_id=?').run(revision, projectId);
    this.db.prepare("UPDATE narrative_contexts SET stale_reason='structure-revision-published' WHERE project_id=? AND chapter>=? AND stale_reason IS NULL")
      .run(projectId, startChapter);
    return plan;
  }
  rebuildMemory(projectId: string, canon: CanonSnapshot): void {
    this.db.prepare('DELETE FROM narrative_memory WHERE project_id=?').run(projectId);
    this.updateMemory(projectId, { upsert: canon.entries, remove: [] });
  }
  private memoryItem(entry: CanonEntry, sourceChapter: (revisionId: string) => number | undefined): NarrativeMemory {
    let availableFromChapter = 1;
    for (const span of entry.evidence) {
      const chapter = sourceChapter(span.revisionId);
      if (chapter === undefined) fail('INVALID_EVIDENCE', 'Indexed canon requires a source revision in the selected prefix.');
      availableFromChapter = Math.max(availableFromChapter, chapter);
    }
    return { entry, availableFromChapter,
      entityIds: [...new Set([entry.subject, ...(entry.holder ? [entry.holder] : [])])].filter(value => !/[\s\u0000-\u001f\u007f]/u.test(value)), dependsOn: [] };
  }
  updateMemory(projectId: string, delta: CanonDelta): void {
    for (const removal of delta.remove) this.db.prepare('DELETE FROM narrative_memory WHERE project_id=? AND entry_id=?').run(projectId, removal.id);
    for (const entry of delta.upsert) {
      const item = this.memoryItem(entry, revisionId => {
        const row = this.db.prepare('SELECT chapter FROM accepted WHERE project_id=? AND candidate_id=?').get(projectId, revisionId);
        return row ? Number(row.chapter) : undefined;
      });
      this.db.prepare('INSERT INTO narrative_memory VALUES (?,?,?) ON CONFLICT(project_id,entry_id) DO UPDATE SET payload=excluded.payload').run(projectId, entry.id, JSON.stringify(item));
    }
  }
  compileChapterContext(lease: Lease, options: CompileChapterContextOptions): ChapterNarrativeContext {
    const job = this.host.assertLease(lease);
    const design = this.host.creativeDesign(lease.projectId, lease.jobId);
    if (job.kind === 'import') fail('IMPORT_CONTEXT_INVALID', 'Review only the current source chapter and accepted prefix.');
    this.assertRevisionBoundary(job);
    const run = job.kind === 'revision' ? this.host.runSnapshot(lease.projectId, lease.jobId) : undefined;
    const project = run?.project ?? this.host.project(lease.projectId), binding = this.getJobPlan(project.id, job.id);
    object(options, 'INVALID_NARRATIVE_CONTEXT'); fields(options, ['budget'], [], 'INVALID_NARRATIVE_CONTEXT');
    const plan = job.kind === 'revision' ? this.getRunPlan(project.id, job.id) : this.getActivePlan(project.id);
    if (!plan || binding.planId !== plan.id || binding.planRevision !== plan.revision) fail('PLAN_REQUIRED', 'Bind the current active plan before drafting.');
    if (hashNarrativeValue(plan.creationRef ?? null) !== hashNarrativeValue(design?.ref ?? null)) fail('CREATION_BINDING', 'The plan must be created against this job\'s approved design.');
    const chapter = job.startChapter + job.completedChapters;
    const chapterNode = plan.nodes.find(node => node.kind === 'chapter' && node.chapter === chapter);
    const scenes = plan.nodes.filter((node): node is ScenePlan => node.kind === 'scene' && node.parentId === chapterNode?.id).sort((a, b) => a.order - b.order);
    if (!chapterNode || !scenes.length) fail('PLAN_CHAPTER_MISSING', 'Plan the current chapter scenes before drafting.');
    const preparation = chapterPreparation(this.db, project.id, job.id, chapter, project.canonRevision, plan);
    if (preparation.identitySceneIds.length) fail('ACTOR_IDENTITY_REQUIRED', 'Confirm the current chapter actor identities before drafting.');
    const budget = structuredClone(options.budget);
    object(budget, 'INVALID_NARRATIVE_CONTEXT'); fields(budget, ['maxUnits', 'reservedUnits'], ['maxOptionalCandidates'], 'INVALID_NARRATIVE_CONTEXT');
    integer(budget.maxUnits, 1, 'INVALID_NARRATIVE_CONTEXT'); integer(budget.reservedUnits, 0, 'INVALID_NARRATIVE_CONTEXT');
    integer(budget.maxOptionalCandidates ?? 128, 0, 'INVALID_NARRATIVE_CONTEXT');
    if (budget.reservedUnits >= budget.maxUnits) fail('INVALID_NARRATIVE_CONTEXT', 'Budget must leave room for context.');
    const revisionScope = this.revisionScope(job, plan, project.canonRevision);
    const prefixChapters = run ? new Map(this.db.prepare(`
      SELECT candidate_id,chapter FROM revision_originals WHERE job_id=? AND project_id=? AND chapter<?
      UNION ALL SELECT candidate_id,chapter FROM revision_staged WHERE job_id=? AND project_id=?`)
      .all(job.id, project.id, job.revision!.targetChapter, job.id, project.id).map(row => [String(row.candidate_id), Number(row.chapter)])) : undefined;
    const memory = { projectId: project.id, canonRevision: project.canonRevision,
      items: run ? run.canon.entries.map(entry => this.memoryItem(entry, revisionId => prefixChapters!.get(revisionId)))
        : this.db.prepare('SELECT payload FROM narrative_memory WHERE project_id=? ORDER BY entry_id').all(project.id).map(row => parse<NarrativeMemory>(row.payload)) };
    const temporal = new TemporalPersistence(this.db).load(project.id, project.canonRevision);
    const frame = { version: 'chapter-context-v1', actorIdentityMode: 'stable-v1', projectId: project.id, chapter, planId: plan.id, planRevision: plan.revision, canonRevision: project.canonRevision,
      ...(design ? { creationRef: design.ref, writerGuidance: writerProjection(design.materials, design.ref.inputHash) } : {}),
      ...(revisionScope ? { revisionScope } : {}), scenes: [] as unknown[] };
    const frameUnits = codePointMeter.count(JSON.stringify(frame)) + Math.max(0, scenes.length - 1);
    const sceneAllowance = Math.floor((budget.maxUnits - budget.reservedUnits - frameUnits) / scenes.length);
    // One transaction snapshot and one exact source read per chapter package, even
    // when several scenes independently need the same accepted revision.
    const sources = new Map<string, NarrativeSource | undefined>();
    const resolveSource = (revisionId: string): NarrativeSource | undefined => {
      if (!sources.has(revisionId)) {
        const source = this.host.acceptedRevision(project.id, job.id, revisionId);
        sources.set(revisionId, source ? { projectId: source.projectId, revisionId: source.candidateId,
          chapter: source.chapter, accepted: true, text: source.text, ...(revisionScope ? { scopeId: revisionScope.scopeId } : {}) } : undefined);
      }
      return sources.get(revisionId);
    };
    const results = sceneAllowance > 0 ? scenes.map(scene => compileSceneContext({ projectId: project.id, plan, sceneId: scene.id, memory, temporal, actorIdentityMode: 'stable-v1',
      contract: creationWriterContract(project, design),
      budget: { maxUnits: sceneAllowance, reservedUnits: 0, maxOptionalCandidates: budget.maxOptionalCandidates ?? 128 },
      ...(revisionScope ? { revisionScope } : {}),
      resolveSource,
    })) : [];
    const blockers = sceneAllowance > 0 ? results.flatMap(result => result.manifest.blockers) : [{ id: chapterNode.id, reason: 'BASE_CONTEXT_OVER_BUDGET' }];
    let output: string | null = null;
    if (results.length === scenes.length && results.every(result => result.ready)) {
      frame.scenes = results.map(result => JSON.parse(result.text!)); output = JSON.stringify(frame);
      if (codePointMeter.count(output) + budget.reservedUnits > budget.maxUnits) { blockers.push({ id: chapterNode.id, reason: 'CHAPTER_CONTEXT_OVER_BUDGET' }); output = null; }
    }
    const context: ChapterNarrativeContext = { id: randomUUID(), projectId: project.id, jobId: job.id, chapter,
      planId: plan.id, planRevision: plan.revision, canonRevision: project.canonRevision, policyHash: project.policyHash,
      ready: output !== null && blockers.length === 0, text: output, createdAt: this.host.now(), staleReason: null,
      manifest: { version: 'chapter-context-v1', sceneManifests: results.map(result => result.manifest), blockers,
        ...(design ? { creationRef: design.ref } : {}),
        ...(revisionScope ? { revisionScope } : {}),
        budget: { maxUnits: budget.maxUnits, reservedUnits: budget.reservedUnits, usedUnits: output === null ? 0 : codePointMeter.count(output), meterId: 'unicode-code-points-v1', unit: 'unicode-code-points' },
        textHash: output === null ? null : hashText(output) } };
    this.db.prepare('INSERT INTO narrative_contexts VALUES (?,?,?,?,?,?,NULL)').run(context.id, project.id, job.id, chapter, plan.revision, JSON.stringify(context));
    this.addNode(project.id, contextNode(context.id), 'context');
    if (context.ready) for (const manifest of context.manifest.sceneManifests) {
      const graph = contextDependencies(manifest, { id: contextNode(context.id), projectId: project.id, kind: 'plan' });
      const remap = new Map([
        ...manifest.planReads.map(read => [narrativeDependencyId('plan', read.id, plan.id), persistentPlanNodeId(plan.id, plan.revision, read.id)] as const),
        ...manifest.selected.map(read => [narrativeDependencyId('memory', read.id), persistentMemoryNodeId(read.id, read.entryHash)] as const),
      ]);
      for (const node of graph.nodes) this.addNode(project.id, remap.get(node.id) ?? node.id, node.id === contextNode(context.id) ? 'context' : node.kind);
      // Selector roots permit explicit retcon queries across versions. Ordinary forward
      // state changes never invalidate these roots or point back into earlier versions.
      for (const read of manifest.planReads) {
        const selector = narrativeDependencyId('plan', read.id, plan.id);
        this.addNode(project.id, selector, 'plan-selector'); this.addEdge(project.id, selector, persistentPlanNodeId(plan.id, plan.revision, read.id));
      }
      for (const read of manifest.selected) {
        const selector = narrativeDependencyId('memory', read.id);
        this.addNode(project.id, selector, 'state-selector'); this.addEdge(project.id, selector, persistentMemoryNodeId(read.id, read.entryHash));
      }
      for (const edge of graph.edges) this.addEdge(project.id, remap.get(edge.from) ?? edge.from, remap.get(edge.to) ?? edge.to);
    }
    this.host.event(project.id, job.id, 'context.compiled', { contextId: context.id, chapter, planRevision: plan.revision, ready: context.ready, blockers });
    return context;
  }
  context(projectId: string, id: string): ChapterNarrativeContext {
    const row = this.db.prepare('SELECT payload,stale_reason FROM narrative_contexts WHERE project_id=? AND id=?').get(projectId, id);
    if (!row) fail('CONTEXT_NOT_FOUND', 'Context does not belong to this project.');
    return { ...parse<ChapterNarrativeContext>(row.payload), staleReason: row.stale_reason === null ? null : String(row.stale_reason) };
  }
  candidateContext(projectId: string, candidateId: string): ChapterNarrativeContext | null {
    const row = this.db.prepare('SELECT cc.context_id FROM candidate_contexts cc JOIN candidates c ON c.id=cc.candidate_id WHERE c.project_id=? AND c.id=?').get(projectId, candidateId);
    return row ? this.context(projectId, String(row.context_id)) : null;
  }
  assertContext(lease: Lease, contextId: string | undefined): ChapterNarrativeContext | null {
    const job = this.host.assertLease(lease), binding = this.getJobPlan(lease.projectId, lease.jobId);
    const design = this.host.creativeDesign(lease.projectId, lease.jobId);
    this.assertRevisionBoundary(job);
    if (binding.mode === 'source') {
      if (job.kind !== 'import' || contextId !== undefined) fail('IMPORT_CONTEXT_INVALID', 'Source review has no invented narrative plan.');
      return null;
    }
    if (contextId === undefined && binding.mode === 'legacy') return null;
    if (typeof contextId !== 'string' || !contextId) fail('NARRATIVE_CONTEXT_REQUIRED', 'New writing jobs require a frozen narrative context.');
    const context = this.context(lease.projectId, contextId);
    if (hashNarrativeValue(context.manifest.creationRef ?? null) !== hashNarrativeValue(design?.ref ?? null)) fail('CREATION_BINDING', 'The context does not bind this job\'s approved design.');
    const project = job.kind === 'revision' ? this.host.runSnapshot(lease.projectId, lease.jobId).project : this.host.project(lease.projectId);
    const active = job.kind === 'revision' ? this.getRunPlan(lease.projectId, lease.jobId) : this.getActivePlan(lease.projectId);
    if (context.jobId !== lease.jobId || context.chapter !== job.startChapter + job.completedChapters) fail('CONTEXT_BINDING', 'Context belongs to another job or chapter.');
    if (!context.ready || context.text === null || context.staleReason !== null) fail('NARRATIVE_CONTEXT_STALE', 'Narrative context is blocked or invalidated.');
    if (context.canonRevision !== project.canonRevision || context.policyHash !== project.policyHash) fail('NARRATIVE_CONTEXT_STALE', 'Narrative context no longer describes canon/policy.');
    if (!active || context.planId !== active.id || context.planRevision !== active.revision
      || binding.planId !== active.id || binding.planRevision !== active.revision) fail('STALE_PLAN', 'The frozen plan is no longer active.');
    if (job.kind === 'revision' && !this.hasChapterReplan(lease.projectId, lease.jobId, context.chapter, context.planRevision)) fail('REVISION_PLAN_REQUIRED', 'Replan this revision chapter before saving or accepting its candidate.');
    if (hashNarrativeValue(context.manifest.revisionScope ?? null) !== hashNarrativeValue(this.revisionScope(job, active, project.canonRevision) ?? null)) fail('NARRATIVE_SCOPE_MISMATCH', 'The frozen package belongs to a different revision prefix.');
    return context;
  }
  bindCandidate(candidate: Candidate, context: ChapterNarrativeContext | null): void {
    if (!context) return;
    this.db.prepare('INSERT INTO candidate_contexts VALUES (?,?)').run(candidate.id, context.id);
    this.addNode(candidate.projectId, candidateNode(candidate.id), 'candidate');
    this.addEdge(candidate.projectId, contextNode(context.id), candidateNode(candidate.id));
  }
  assertCandidate(lease: Lease, candidateId: string): void {
    const context = this.candidateContext(lease.projectId, candidateId);
    this.assertContext(lease, context?.id);
  }
  acceptCandidate(candidate: Candidate): void {
    this.addNode(candidate.projectId, candidateNode(candidate.id), 'candidate');
    const sourceId = narrativeDependencyId('source', candidate.id);
    this.addNode(candidate.projectId, sourceId, 'chapter'); this.addEdge(candidate.projectId, candidateNode(candidate.id), sourceId);
  }
  impact(projectId: string, changedIds: string[]): NarrativeImpact {
    this.host.project(projectId); array(changedIds, 'INVALID_NARRATIVE_CHANGE');
    if (changedIds.some(value => typeof value !== 'string' || !value)) fail('INVALID_NARRATIVE_CHANGE', 'Changed dependency IDs must be strings.');
    const known = this.db.prepare('SELECT id FROM narrative_dependency_nodes WHERE project_id=? AND id IN (SELECT value FROM json_each(?))').all(projectId, JSON.stringify(changedIds)).map(row => String(row.id));
    const rows = this.db.prepare(`WITH RECURSIVE affected(id) AS (
      SELECT id FROM narrative_dependency_nodes WHERE project_id=? AND id IN (SELECT value FROM json_each(?))
      UNION SELECT e.to_id FROM narrative_dependency_edges e JOIN affected a ON a.id=e.from_id WHERE e.project_id=?
    ) SELECT n.id,n.kind FROM affected a JOIN narrative_dependency_nodes n ON n.project_id=? AND n.id=a.id ORDER BY n.id`)
      .all(projectId, JSON.stringify(known), projectId, projectId);
    const changed = new Set(known), affected = rows.filter(row => !changed.has(String(row.id)));
    const contextIds = affected.filter(row => row.kind === 'context').map(row => String(row.id).slice('narrative:context:'.length));
    const candidateIds = affected.filter(row => row.kind === 'candidate').map(row => String(row.id).slice('narrative:candidate:'.length));
    const acceptedChapters = this.db.prepare('SELECT chapter FROM accepted WHERE project_id=? AND candidate_id IN (SELECT value FROM json_each(?)) ORDER BY chapter').all(projectId, JSON.stringify(candidateIds)).map(row => Number(row.chapter));
    return { nodeIds: affected.map(row => String(row.id)), contextIds, candidateIds, acceptedChapters, unknownIds: [...new Set(changedIds)].filter(id => !changed.has(id)).sort() };
  }
  private addNode(projectId: string, id: string, kind: string): void { this.db.prepare('INSERT OR IGNORE INTO narrative_dependency_nodes VALUES (?,?,?)').run(projectId, id, kind); }
  private addEdge(projectId: string, from: string, to: string): void { this.db.prepare('INSERT OR IGNORE INTO narrative_dependency_edges VALUES (?,?,?)').run(projectId, from, to); }
}
