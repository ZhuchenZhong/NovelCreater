import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import type { Project } from '../core/types.js';
import { hashNarrativeValue as hash, validateNarrativePlan } from '../narrative/planning.js';
import type { NarrativePlan } from '../narrative/types.js';
import { loadStructureRevisionPreparation, loadStructureRevisionPublication, loadStructureRevisionWriter } from '../narrative/structure-revision-persistence.js';
import { validateCreationDesignRef, isUpdatedCreationDesignRef } from './design-ref.js';
import type { CreationDesignRef } from './types.js';
import { validateMaterialApplicationSource } from './material-application-persistence.js';
import { MaterialApplicationPlanPersistence } from './material-application-plan-persistence.js';
import { createMaterialApplicationPlanReadHost } from './material-application-plan-store-host.js';
import type { MaterialApplicationPlanCheckpoint } from './material-application-plan-workflow-types.js';
import type { MaterialApplicationAdoption, MaterialApplicationAdoptionRecord, MaterialApplicationPlanRef,
  MaterialApplicationPublication } from './material-application-adoption-types.js';

export { MATERIAL_APPLICATION_ADOPTION_TABLES, MATERIAL_APPLICATION_ADOPTION_SCHEMA } from './material-application-adoption-schema.js';
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
const integer = (value: unknown, min = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
function need(value: unknown, code = 'MATERIAL_APPLICATION_ADOPTION_CHANGED'): asserts value {
  if (!value) throw new DomainError(code, 'Material adoption requires its complete checkpoint, exact private writer and atomic publication.');
}
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  need(value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join() === [...fields].sort().join());
}
function ref(value: unknown): asserts value is MaterialApplicationPlanRef {
  exact(value, ['id', 'revision', 'hash']); need(identifier(value.id) && integer(value.revision, 1) && digest(value.hash));
}
export function validateMaterialApplicationAdoption(value: unknown): asserts value is MaterialApplicationAdoption {
  const structural = (value as { version?: unknown } | null)?.version === 'material-application-adoption-v2';
  exact(value, ['version', 'projectId', 'applicationId', 'parentTaskId', 'applicationHash', 'evidenceHash', 'checkpointHash',
    'workHash', 'draftHash', 'candidateRef', 'parentRef', 'source', 'initialPlan', 'writerJobId', 'createdAt', 'hash', ...(structural ? ['structure'] : [])]);
  need((value.version === 'material-application-adoption-v1' || structural) && identifier(value.projectId) && identifier(value.applicationId)
    && identifier(value.parentTaskId) && integer(value.createdAt));
  for (const key of ['applicationHash', 'evidenceHash', 'checkpointHash', 'workHash', 'draftHash', 'hash']) need(digest(value[key]));
  validateCreationDesignRef(value.candidateRef); need(isUpdatedCreationDesignRef(value.candidateRef)); validateCreationDesignRef(value.parentRef);
  validateMaterialApplicationSource(value.source); ref(value.initialPlan);
  need(value.source.sourceBasis.projectId === value.projectId && same(value.candidateRef, value.source.candidateRef)
    && same(value.parentRef, value.source.parentRef) && value.applicationHash === value.source.applicationHash
    && value.parentTaskId === value.candidateRef.taskId && (value.writerJobId === null || identifier(value.writerJobId)));
  if (structural) {
    exact(value.structure, ['preparationId','manifestHash','outputCount','finalChapterCount','execution']);
    const s = value.structure;
    need(identifier(s.preparationId) && digest(s.manifestHash) && integer(s.outputCount) && Number(s.outputCount) <= 10000
      && integer(s.finalChapterCount) && Number(s.finalChapterCount) <= 10000
      && value.source.version === 'material-application-source-v2' && value.source.scope.kind === 'rewrite-from'
      && value.source.chapterCount > 0 && s.finalChapterCount === value.source.scope.chapter - 1 + Number(s.outputCount)
      && s.execution === (Number(s.outputCount) > 0 ? 'writer' : 'direct-publication')
      && (value.writerJobId !== null) === (s.execution === 'writer'));
  } else need((value.writerJobId !== null) === (value.source.scope.kind === 'rewrite-from' && value.source.chapterCount > 0));
  const { hash: stored, ...body } = value; need(hash(body) === stored && Buffer.byteLength(JSON.stringify(value)) <= 65536);
}
function validatePublication(value: unknown, adoption: MaterialApplicationAdoption): asserts value is MaterialApplicationPublication {
  const structural = adoption.version === 'material-application-adoption-v2';
  exact(value, ['version', 'projectId', 'applicationId', 'adoptionHash', 'planRef', 'canonRevision', 'chapterCount', 'writerJobId', 'createdAt', 'hash',
    ...(structural ? ['structurePublication'] : [])]);
  need(value.version === (structural ? 'material-application-publication-v2' : 'material-application-publication-v1') && value.projectId === adoption.projectId
    && value.applicationId === adoption.applicationId && value.adoptionHash === adoption.hash && value.writerJobId === adoption.writerJobId
    && integer(value.createdAt) && value.createdAt >= adoption.createdAt && integer(value.canonRevision) && integer(value.chapterCount));
  ref(value.planRef); const { hash: stored, ...body } = value; need(digest(stored) && hash(body) === stored);
  if (structural) {
    exact(value.structurePublication, ['id','hash']); need(identifier(value.structurePublication.id) && digest(value.structurePublication.hash));
  }
  need(value.chapterCount === (structural ? adoption.structure.finalChapterCount : adoption.source.chapterCount));
}
function planAt(db: DatabaseSync, projectId: string, expected: MaterialApplicationPlanRef): NarrativePlan {
  const row = db.prepare('SELECT plan_id,payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, expected.revision);
  need(row && row.plan_id === expected.id); const plan = parse<NarrativePlan>(row.payload);
  validateNarrativePlan(plan, projectId); need(plan.revision === expected.revision && plan.id === expected.id && hash(plan) === expected.hash); return plan;
}
/** Retained immutable history only: this reader grants no writer or replay
 * authority when replaceable application/preparation work is absent. */
export function readMaterialApplicationAdoption(db: DatabaseSync, projectId: string, applicationId: string): MaterialApplicationAdoption | null {
  const row = db.prepare('SELECT * FROM material_application_adoptions WHERE project_id=? AND application_id=?').get(projectId, applicationId);
  if (!row) return null;
  const adoption = parse<MaterialApplicationAdoption>(row.payload); validateMaterialApplicationAdoption(adoption);
  need(adoption.projectId === projectId && adoption.applicationId === applicationId && adoption.hash === row.hash && adoption.createdAt === row.created_at);
  return adoption;
}
export function materialApplicationAdoptionHistoryPresent(db: DatabaseSync, adoption: MaterialApplicationAdoption): boolean {
  if (adoption.version !== 'material-application-adoption-v2') return true;
  return !!db.prepare('SELECT 1 FROM material_applications WHERE project_id=? AND id=?').get(adoption.projectId, adoption.applicationId)
    && !!db.prepare('SELECT 1 FROM structure_revision_preparations WHERE project_id=? AND id=?').get(adoption.projectId, adoption.structure.preparationId)
    && !!db.prepare('SELECT 1 FROM narrative_plans WHERE project_id=? AND revision=?').get(adoption.projectId, adoption.initialPlan.revision)
    && !!db.prepare('SELECT 1 FROM material_application_plan_work WHERE project_id=? AND application_id=? AND work_hash=?')
      .get(adoption.projectId, adoption.applicationId, adoption.workHash)
    && (!adoption.writerJobId || !!db.prepare('SELECT 1 FROM structure_revision_writers WHERE project_id=? AND job_id=?').get(adoption.projectId, adoption.writerJobId));
}
export function loadMaterialApplicationAdoption(db: DatabaseSync, projectId: string, applicationId: string): MaterialApplicationAdoptionRecord | null {
  const adoption = readMaterialApplicationAdoption(db, projectId, applicationId);
  if (!adoption) {
    need(!db.prepare('SELECT 1 FROM material_application_publications WHERE project_id=? AND application_id=?').get(projectId, applicationId)); return null;
  }
  need(materialApplicationAdoptionHistoryPresent(db, adoption), 'MATERIAL_APPLICATION_HISTORY_MISSING');
  const app = db.prepare('SELECT header,source,parent_task_id FROM material_applications WHERE project_id=? AND id=?').get(projectId, applicationId);
  need(app && app.parent_task_id === adoption.parentTaskId && same(parse(app.source), adoption.source));
  const initial = planAt(db, projectId, adoption.initialPlan); need(same(initial.creationRef, adoption.candidateRef));
  need(!adoption.source.planRef || initial.id === adoption.source.planRef.id && initial.revision > adoption.source.planRef.revision);
  // The writer loader already replays its exact preparation and manifest. Reuse
  // that proof within this call instead of reopening all impact sources twice.
  const structuralWriter = adoption.version === 'material-application-adoption-v2' && adoption.writerJobId
    ? loadStructureRevisionWriter(db, projectId, adoption.writerJobId) : null;
  if (adoption.version === 'material-application-adoption-v2' && adoption.writerJobId) need(structuralWriter);
  const structure = adoption.version === 'material-application-adoption-v2'
    ? structuralWriter?.preparation ?? loadStructureRevisionPreparation(db, projectId, adoption.structure.preparationId) : null;
  if (structure && adoption.version === 'material-application-adoption-v2') {
    need(structure.version === 'structure-revision-preparation-v4' && structure.manifest
      && structure.manifest.hash === adoption.structure.manifestHash && structure.manifest.outputs.length === adoption.structure.outputCount
      && structure.manifest.finalChapterCount === adoption.structure.finalChapterCount
      && same(structure.targetDesignRef, adoption.candidateRef) && same(structure.materialOrigin, {
        applicationId, parentTaskId: adoption.parentTaskId, headerHash: hash(parse(app.header)), applicationHash: adoption.applicationHash,
        evidenceHash: adoption.evidenceHash, checkpointHash: adoption.checkpointHash, workHash: adoption.workHash, draftHash: adoption.draftHash })
      && same(initial.structureRevision, { preparationId: structure.id, manifestHash: structure.manifest.hash }));
    if (adoption.writerJobId) {
      need(structuralWriter && structuralWriter.preparation.id === adoption.structure.preparationId
        && structuralWriter.preparation.id === structure.id && same(structuralWriter.binding.initialPlanRef, adoption.initialPlan));
    }
  }
  if (adoption.writerJobId) {
    const revision = db.prepare('SELECT * FROM revision_jobs WHERE project_id=? AND job_id=?').get(projectId, adoption.writerJobId);
    need(revision && adoption.source.scope.kind === 'rewrite-from' && revision.target_chapter === adoption.source.scope.chapter
      && revision.original_chapter_count === adoption.source.chapterCount && revision.expected_canon_revision === adoption.source.canonRevision
      && revision.expected_policy_hash === adoption.source.policyHash && revision.expected_plan_revision === (adoption.source.planRef?.revision ?? null));
    const prefix = db.prepare('SELECT canon_revision FROM revision_originals WHERE project_id=? AND job_id=? AND chapter=?')
      .get(projectId, adoption.writerJobId, Number(revision.target_chapter) - 1);
    need(initial.createdAgainstCanonRevision === (prefix?.canon_revision ?? 0)
      && (Number(revision.target_chapter) === 1 || prefix));
    const local = db.prepare("SELECT * FROM material_application_steps WHERE project_id=? AND application_id=? AND kind='write'").get(projectId, applicationId);
    const retained = db.prepare("SELECT * FROM material_application_anchors WHERE project_id=? AND application_id=? AND kind='write'").get(projectId, applicationId);
    need(local && retained && same(local, retained) && local.child_id === adoption.writerJobId);
    const payload = parse<{ basisHash: string; header: unknown }>(local.payload);
    need(payload.basisHash === adoption.hash && same(payload.header, parse(app.header)) && hash(payload) === local.hash);
  } else need(initial.createdAgainstCanonRevision === (structure ? structure.basis.originals[structure.startChapter - 2]?.canonRevision ?? 0 : adoption.source.canonRevision));
  const published = db.prepare('SELECT * FROM material_application_publications WHERE project_id=? AND application_id=?').get(projectId, applicationId);
  if (!published) return { adoption, publication: null };
  const publication = parse<MaterialApplicationPublication>(published.payload); validatePublication(publication, adoption);
  need(publication.hash === published.hash && publication.createdAt === published.created_at);
  const finalPlan = planAt(db, projectId, publication.planRef); need(same(finalPlan.creationRef, adoption.candidateRef));
  if (adoption.writerJobId) {
    const revision = db.prepare('SELECT status,working_canon_revision FROM revision_jobs WHERE project_id=? AND job_id=?').get(projectId, adoption.writerJobId);
    need(revision?.status === 'published' && revision.working_canon_revision === publication.canonRevision);
    const writerPlan = db.prepare('SELECT plan_id,plan_revision FROM narrative_jobs WHERE project_id=? AND job_id=?').get(projectId, adoption.writerJobId);
    need(writerPlan?.plan_id === publication.planRef.id && writerPlan.plan_revision === publication.planRef.revision
      && finalPlan.id === initial.id && finalPlan.revision >= initial.revision);
    const lastContext = db.prepare(`SELECT np.plan_id,nc.plan_revision,
        json_extract(nc.payload,'$.planId') AS context_plan_id,
        json_extract(nc.payload,'$.planRevision') AS context_plan_revision FROM revision_staged s
      JOIN candidate_contexts cc ON cc.candidate_id=s.candidate_id JOIN narrative_contexts nc ON nc.id=cc.context_id
      JOIN narrative_plans np ON np.project_id=nc.project_id AND np.revision=nc.plan_revision
      WHERE s.project_id=? AND s.job_id=? AND s.chapter=? AND nc.project_id=s.project_id AND nc.job_id=s.job_id AND nc.chapter=s.chapter`)
      .get(projectId, adoption.writerJobId, adoption.version === 'material-application-adoption-v2' ? adoption.structure.finalChapterCount : adoption.source.chapterCount);
    need(lastContext?.plan_id === publication.planRef.id && lastContext.plan_revision === publication.planRef.revision
      && lastContext.context_plan_id === publication.planRef.id && lastContext.context_plan_revision === publication.planRef.revision);
    // Chapter replanning may change content, but never the adopted topology.
    const topology = (plan: NarrativePlan) => ({ nodes: plan.nodes.map(n => ({ id: n.id, kind: n.kind, parentId: n.parentId, order: n.order,
      ...('chapter' in n ? { chapter: n.chapter } : {}) })), links: plan.links });
    need(same(topology(initial), topology(finalPlan)));
  } else need(same(publication.planRef, adoption.initialPlan) && publication.canonRevision === initial.createdAgainstCanonRevision);
  if (publication.version === 'material-application-publication-v2') {
    need(adoption.version === 'material-application-adoption-v2');
    const actual = loadStructureRevisionPublication(db, projectId, adoption.structure.preparationId);
    need(actual && actual.id === publication.structurePublication.id && actual.hash === publication.structurePublication.hash
      && actual.manifestHash === adoption.structure.manifestHash && actual.chapterCount === publication.chapterCount
      && actual.canonRevision === publication.canonRevision && same(actual.planRef, publication.planRef)
      && (actual.version === 'structure-revision-publication-v2' ? actual.writerJobId : null) === adoption.writerJobId);
  }
  return { adoption, publication };
}
/** Compact authority is safe only after full Store adoption or archive replay.
 * It never follows the current design, avoiding an authority/source cycle. */
export function loadMaterialApplicationDesignAuthority(db: DatabaseSync, project: Project, design: CreationDesignRef, jobId?: string): MaterialApplicationAdoption {
  need(isUpdatedCreationDesignRef(design), 'CREATION_BINDING');
  const row = db.prepare('SELECT application_id FROM material_application_adoptions WHERE project_id=? AND json_extract(payload,\'$.parentTaskId\')=?')
    .get(project.id, design.taskId);
  need(row, 'CREATION_UPDATE_NOT_ACTIVATED');
  const record = loadMaterialApplicationAdoption(db, project.id, String(row.application_id));
  need(record && same(record.adoption.candidateRef, design) && (record.publication || jobId !== undefined && record.adoption.writerJobId === jobId), 'CREATION_UPDATE_NOT_ACTIVATED');
  return record.adoption;
}
export function replayMaterialApplicationAdoption(db: DatabaseSync, adoption: MaterialApplicationAdoption) {
  need(db.isTransaction, 'MATERIAL_APPLICATION_TRANSACTION_REQUIRED');
  const host = createMaterialApplicationPlanReadHost(db);
  const source = host.planningSource(adoption.projectId, adoption.applicationId);
  const planner = new MaterialApplicationPlanPersistence(db, host);
  const progress = planner.progress(adoption.projectId, adoption.applicationId);
  const checkpoint = progress.checkpoint as MaterialApplicationPlanCheckpoint | null;
  need(checkpoint?.status === 'prepared' && checkpoint.draft && checkpoint.hash === adoption.checkpointHash
    && checkpoint.applicationHash === adoption.applicationHash && checkpoint.evidenceHash === adoption.evidenceHash
    && checkpoint.draft.hash === adoption.draftHash && progress.workHash === adoption.workHash
    && source.application.hash === adoption.applicationHash && source.evidence.hash === adoption.evidenceHash);
  const initial = planAt(db, adoption.projectId, adoption.initialPlan);
  need(same({ nodes: initial.nodes, links: initial.links }, checkpoint.draft.plan)
    && initial.createdAgainstCanonRevision === source.application.planRequest.basis.prefixCanonRevision);
  if (adoption.version === 'material-application-adoption-v2') {
    need(checkpoint.version === 'material-application-plan-checkpoint-v2' && checkpoint.structure);
    const prep = loadStructureRevisionPreparation(db, adoption.projectId, adoption.structure.preparationId), expected = checkpoint.structure;
    need(prep.version === 'structure-revision-preparation-v4' && same(prep.basis, expected.basis) && prep.basisHash === expected.basisHash
      && prep.nodeNamespace === expected.nodeNamespace && same(prep.materialReads, expected.reads) && same(prep.manifest, expected.manifest)
      && expected.manifest.hash === adoption.structure.manifestHash && expected.manifest.outputs.length === adoption.structure.outputCount
      && expected.manifest.finalChapterCount === adoption.structure.finalChapterCount);
  } else need(checkpoint.version === 'material-application-plan-checkpoint-v1' || checkpoint.structure === null);
  if (adoption.writerJobId) {
    const originals = db.prepare('SELECT chapter,candidate_id,canon_revision FROM revision_originals WHERE project_id=? AND job_id=? ORDER BY chapter')
      .all(adoption.projectId, adoption.writerJobId).map(row => ({ chapter: row.chapter, candidateId: row.candidate_id, canonRevision: row.canon_revision }));
    need(source.application.reading && same(originals, source.application.reading.chapters.map(chapter => ({
      chapter: chapter.chapter, candidateId: chapter.candidateId, canonRevision: chapter.canonRevision }))));
  }
  return { adoption, checkpoint, application: source.application, targets: source.targets };
}
export function getMaterialApplicationWritingSource(db: DatabaseSync, projectId: string, jobId: string) {
  const row = db.prepare('SELECT application_id FROM material_application_adoptions WHERE project_id=? AND json_extract(payload,\'$.writerJobId\')=?').get(projectId, jobId);
  need(row, 'MATERIAL_APPLICATION_WRITER_NOT_FOUND');
  const record = loadMaterialApplicationAdoption(db, projectId, String(row.application_id)); need(record?.adoption.writerJobId === jobId);
  return replayMaterialApplicationAdoption(db, record.adoption);
}
export function validateMaterialApplicationAdoptions(db: DatabaseSync): void {
  for (const row of db.prepare('SELECT project_id,application_id FROM material_application_adoptions ORDER BY created_at,application_id').all()) {
    const retained = readMaterialApplicationAdoption(db, String(row.project_id), String(row.application_id)); need(retained);
    if (!materialApplicationAdoptionHistoryPresent(db, retained)) {
      need(!db.prepare('SELECT 1 FROM material_application_publications WHERE project_id=? AND application_id=?').get(retained.projectId, retained.applicationId));
      continue;
    }
    const record = loadMaterialApplicationAdoption(db, String(row.project_id), String(row.application_id)); need(record);
    need(record.adoption.writerJobId !== null || record.publication !== null);
    replayMaterialApplicationAdoption(db, record.adoption);
  }
  need(!db.prepare('SELECT 1 FROM material_application_publications p LEFT JOIN material_application_adoptions a ON a.application_id=p.application_id AND a.project_id=p.project_id WHERE a.application_id IS NULL').get());
  // Material preparations are admitted together with their immutable handoff.
  // A retained handoff may outlive replaceable history, never the converse.
  for (const row of db.prepare("SELECT project_id,id,payload FROM structure_revision_preparations WHERE json_extract(payload,'$.version')='structure-revision-preparation-v4'").iterate()) {
    const prep = parse<import('../narrative/structure-revision-persistence-types.js').StructureRevisionPreparation>(row.payload);
    need(prep.materialOrigin && prep.manifest);
    const adoption = readMaterialApplicationAdoption(db, String(row.project_id), prep.materialOrigin.applicationId);
    need(adoption?.version === 'material-application-adoption-v2' && materialApplicationAdoptionHistoryPresent(db, adoption)
      && adoption.structure.preparationId === row.id && prep.id === row.id && prep.projectId === row.project_id
      && adoption.structure.manifestHash === prep.manifest.hash && adoption.structure.outputCount === prep.manifest.outputs.length
      && adoption.structure.finalChapterCount === prep.manifest.finalChapterCount
      && same(adoption.candidateRef, prep.targetDesignRef) && adoption.parentTaskId === prep.materialOrigin.parentTaskId
      && (['applicationHash','evidenceHash','checkpointHash','workHash','draftHash'] as const).every(key =>
        adoption[key] === prep.materialOrigin![key]));
  }
}
