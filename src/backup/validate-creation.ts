import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import type { Project } from '../core/types.js';
import type { CreationDesignRef } from '../creation/types.js';
import { loadCreationState } from '../creation/persistence.js';
import { loadCreativeDesign, loadBoundCreativeDesign } from '../creation/design-storage.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import type { NarrativePlan } from '../narrative/types.js';
import type { ChapterNarrativeContext } from '../narrative/persistence-types.js';
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const equal = (a: unknown, b: unknown) => hashNarrativeValue(a) === hashNarrativeValue(b);
function check(value: unknown): asserts value { if (!value) throw new DomainError('INVALID_BACKUP', 'Opening design history or its immutable bindings are inconsistent.'); }
/** Only stored host transitions establish a redesign round. Provider text and
 * failed model arguments do not acquire authority by mentioning this shape. */
export function validateCreationArchiveSchema(db: DatabaseSync, projectId: string, schema: number): void {
  if (schema < 48) {
    check(!db.prepare(`SELECT 1 FROM book_completion_events WHERE project_id=? AND
      (type='completion.creation-restarted' OR json_extract(data,'$.version')='book-completion-creation-restart-v1') LIMIT 1`).get(projectId));
    check(!db.prepare(`SELECT 1 FROM creation_versions v WHERE v.project_id=? AND json_extract(v.payload,'$.kind')='restart' AND
      (EXISTS(SELECT 1 FROM book_completion_anchors a WHERE a.project_id=v.project_id AND a.kind='write' AND a.child_id=v.job_id)
        OR EXISTS(SELECT 1 FROM book_completion_steps s WHERE s.project_id=v.project_id AND s.kind='write' AND s.child_id=v.job_id)) LIMIT 1`).get(projectId));
  }
  if (schema >= 47) return;
  check(!db.prepare(`SELECT 1 FROM creation_versions WHERE project_id=? AND
    (json_extract(payload,'$.version')='creation-transition-v3' OR json_extract(payload,'$.kind')='restart'
      OR json_type(payload,'$.restart') IS NOT NULL OR json_type(payload,'$.round') IS NOT NULL) LIMIT 1`).get(projectId));
}
export function creationArchiveProject(db: DatabaseSync, projectId: string): Project {
  const row = db.prepare('SELECT * FROM projects WHERE id=?').get(projectId); check(row);
  return { id: projectId, title: String(row.title), brief: String(row.brief), genres: parse(row.genres),
    canonRevision: Number(row.canon_revision), acceptedChapterCount: Number(row.chapter_count), policy: parse(row.policy), policyHash: String(row.policy_hash) };
}
/** New rows are authoritative submissions plus a replayed pointer, never accepted
 * story facts. Keep old archives compatible without allowing a retained new
 * immutable reference to become a legacy, unreviewed design. */
export function validateCreationArchive(db: DatabaseSync, projectId: string, schema: number): void {
  try { validateCreationContent(db, projectId, schema); }
  catch { check(false); }
}
function validateCreationContent(db: DatabaseSync, projectId: string, schema: number): void {
  validateCreationArchiveSchema(db, projectId, schema);
  const project = creationArchiveProject(db, projectId);
  const state = loadCreationState(db, project);
  const count = Number(db.prepare('SELECT COUNT(*) AS n FROM creation_versions WHERE project_id=?').get(projectId)!.n);
  check(count === (state?.revision ?? 0));
  if (state) check(schema >= 12);
  const jobs = db.prepare('SELECT id,start_chapter FROM jobs WHERE project_id=?').all(projectId);
  check(Number(db.prepare('SELECT COUNT(*) AS n FROM creation_jobs WHERE project_id=?').get(projectId)!.n) === jobs.length);
  const references = new Map<string, CreationDesignRef | null>();
  for (const job of jobs) {
    const binding = db.prepare('SELECT * FROM creation_jobs WHERE job_id=? AND project_id=?').get(job.id!, projectId); check(binding);
    check(['required', 'legacy'].includes(String(binding.mode)) && (binding.design_revision === null) === (binding.design_hash === null));
    check(binding.design_ref === null || schema >= 45);
    const design = loadBoundCreativeDesign(db, project, String(job.id));
    if (binding.mode === 'required') {
      check(state && schema >= 12);
      if (!design) check(job.start_chapter === 1 && !db.prepare('SELECT id FROM candidates WHERE job_id=? LIMIT 1').get(job.id!));
    }
    references.set(String(job.id), design?.ref ?? null);
    const initial = db.prepare("SELECT data FROM events WHERE project_id=? AND job_id=? AND type='job.created' ORDER BY sequence LIMIT 1").get(projectId, job.id!);
    if (initial) {
      const data = parse<{ creationMode?: string }>(initial.data);
      if (data.creationMode !== undefined) check(data.creationMode === binding.mode && (data.creationMode !== 'required' || schema >= 12));
    }
  }
  for (const row of db.prepare('SELECT job_id FROM creation_versions WHERE project_id=?').iterate(projectId)) {
    const job = db.prepare('SELECT j.start_chapter,b.mode FROM jobs j JOIN creation_jobs b ON b.job_id=j.id WHERE j.id=? AND j.project_id=?').get(row.job_id!, projectId);
    check(job?.start_chapter === 1 && job.mode === 'required'
      && !db.prepare('SELECT job_id FROM revision_jobs WHERE job_id=?').get(row.job_id!)
      && !db.prepare('SELECT job_id FROM manuscript_import_jobs WHERE job_id=?').get(row.job_id!));
  }
  for (const row of db.prepare('SELECT revision,payload FROM narrative_plans WHERE project_id=?').iterate(projectId)) {
    const plan = parse<NarrativePlan>(row.payload);
    // Scoped saves and their immutable event both identify the creating job.
    const owners = db.prepare(`SELECT s.job_id FROM canon_plan_reads b JOIN canon_read_scopes s ON s.id=b.scope_id WHERE b.project_id=? AND b.plan_revision=?
      UNION SELECT job_id FROM events WHERE project_id=? AND type IN ('plan.created','plan.activated','plan.staged') AND json_extract(data,'$.revision')=?
      UNION SELECT json_extract(payload,'$.writerJobId') AS job_id FROM material_application_adoptions
        WHERE project_id=? AND json_extract(payload,'$.initialPlan.revision')=? AND json_extract(payload,'$.writerJobId') IS NOT NULL`)
      .all(projectId, row.revision!, projectId, row.revision!, projectId, row.revision!);
    for (const owner of owners) check(references.has(String(owner.job_id)) && equal(plan.creationRef ?? null, references.get(String(owner.job_id))));
    if (plan.creationRef) {
      check(schema >= 12);
      if (owners.length) for (const owner of owners) loadCreativeDesign(db, project, plan.creationRef, String(owner.job_id));
      else loadCreativeDesign(db, project, plan.creationRef);
    }
  }
  for (const row of db.prepare('SELECT job_id,payload FROM narrative_contexts WHERE project_id=?').iterate(projectId)) {
    const context = parse<ChapterNarrativeContext>(row.payload);
    check(references.has(String(row.job_id)) && equal(context.manifest.creationRef ?? null, references.get(String(row.job_id))));
    if (context.manifest.creationRef) { check(schema >= 12); loadCreativeDesign(db, project, context.manifest.creationRef, String(row.job_id)); }
  }
}
