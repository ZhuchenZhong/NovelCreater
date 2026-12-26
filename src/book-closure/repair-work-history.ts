import { getBookStructureRepairContext } from './book-structure-repair-context.js';
import type { DatabaseSync } from 'node:sqlite';
import { assertBookCompletionStructureExecution } from '../narrative/structure-revision-persistence.js';
import { DomainError, hashPolicy, hashText, validateCandidateText, validatePolicy } from '../core/domain.js';
import type { Candidate, CanonEntry, QualityPolicy } from '../core/types.js';
import type { ChapterNarrativeContext } from '../narrative/persistence-types.js';
import type { NarrativePlan } from '../narrative/types.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { BillingPersistence } from '../billing/persistence.js';
import { normalizeModelOutcome } from '../core/model-usage.js';
import { BookAggregateReviewPersistence } from './aggregate-review-persistence.js';
import { BookRepairPlanningPersistence } from './repair-planning-persistence.js';
import { BookCompletionPersistence } from './completion-persistence.js';
import { BookRepairWorkPersistence } from './repair-work-persistence.js';
import type { BookRepairWorkContext, BookRepairWorkStart } from './repair-work-persistence.js';
import { admitBookRepairWorkResult, validateBookRepairWorkExecutionBinding, validateBookRepairWorkRetainedBinding } from './repair-work-execution-persistence.js';
import type { BookRepairWorkDelivery, BookRepairWorkRequestBinding } from './repair-work-execution-persistence.js';
import { bookRepairWorkPacketImage, validateBookRepairWorkRawOutput } from '../agent/book-repair-work-wire.js';
import type { BookRepairWorkRawOutput } from './repair-work-transport-types.js';
import { getMaterialApplicationRepairContext } from './material-application-repair-context.js';
import type { BookRepairWorkChapterBinding } from './repair-work-types.js';
import { validateBookRepairVerifyRetry } from './repair-work-validation.js';
import { loadStructureRevisionWriter } from '../narrative/structure-revision-persistence.js';
import { StructureWritingPersistence } from '../narrative/structure-writing-persistence.js';
import { resolveStructureWritingSource, validateStructureWritingScopeBasis } from '../narrative/structure-writing-basis.js';
import type { StructureWritingScope } from '../narrative/structure-writing-types.js';

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
const integer = (value: unknown, minimum = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
function need(value: unknown, code = 'BOOK_REPAIR_WORK_HISTORY_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'Repair work history must retain its exact historical manuscript basis and complete independently paid candidate coverage.');
}
function candidate(db: DatabaseSync, projectId: string, candidateId: string): Candidate {
  const row = db.prepare('SELECT project_id,job_id,payload FROM candidates WHERE project_id=? AND id=?').get(projectId, candidateId); need(row);
  const value = parse<Candidate>(row.payload); validateCandidateText(value.text);
  need(value.id === candidateId && value.projectId === projectId && value.jobId === row.job_id && value.textHash === hashText(value.text)); return value;
}

/** Exact seed proof shared by live adoption and archive replay. `live` requires
 * the original accounting/output channels to be closed; the caller still owns
 * current lease, private-head and canon-recovery authorization. The historical
 * branch checks the same actual final wire/source coverage without granting
 * those nonportable rights. Neither branch treats scratch as a Candidate. */
export function validateStructureDraftRepairSeed(db: DatabaseSync, start: BookRepairWorkStart,
  live: boolean): { scope: StructureWritingScope; text: string } {
  need(db.isTransaction && start.version === 'book-repair-work-start-v3', 'BOOK_REPAIR_WORK_STRUCTURE_SEED_CHANGED');
  const proof = start.structureDraft, b = start.chapter;
  need(proof && typeof proof === 'object' && Object.keys(proof).length === 3
    && ['requestId', 'scopeId', 'scopeHash'].every(key => Object.hasOwn(proof, key))
    && typeof proof.requestId === 'string' && proof.requestId.length > 0 && typeof proof.scopeId === 'string' && proof.scopeId.length > 0
    && typeof proof.scopeHash === 'string' && /^[a-f0-9]{64}$/u.test(proof.scopeHash)
    && start.stage === 'apply' && start.currentCandidateId === null && b.sourceCandidateId === null && b.revisionPass === 0,
  'BOOK_REPAIR_WORK_STRUCTURE_SEED_CHANGED');
  const forbidden = (): never => { throw new DomainError('BOOK_REPAIR_WORK_HISTORY_ONLY', 'Seed replay grants no live writing authority.'); };
  const writing = new StructureWritingPersistence(db, { now: forbidden, generation: forbidden, assertLease: forbidden,
    validate(scope, current) { need(!current && scope.projectId === b.projectId); validateStructureWritingScopeBasis(db, scope); },
    source: (scope, id) => resolveStructureWritingSource(db, scope, id) });
  const received = writing.received(b.projectId, proof.requestId, !live), { scope, text } = received;
  const context = scope.input.context, narrative = context.narrative as { contextId?: unknown; planRevision?: unknown } | undefined;
  const canon = context.canon as { revision?: unknown } | undefined, project = context.project as { policyHash?: unknown } | undefined;
  need(scope.id === proof.scopeId && scope.hash === proof.scopeHash && scope.projectId === b.projectId && scope.jobId === b.jobId
    && scope.chapter === b.chapter && scope.operation === 'draft' && scope.revision.output.seed === 'draft' && scope.input.candidate === undefined
    && canon?.revision === b.baseCanonRevision && project?.policyHash === b.policyHash
    && b.contextId !== null && narrative?.contextId === b.contextId && narrative.planRevision === b.planRevision
    && text === start.initialScratch.text && hashText(text) === start.initialScratch.textHash,
  'BOOK_REPAIR_WORK_STRUCTURE_SEED_CHANGED');
  need(!db.prepare('SELECT 1 FROM structure_writing_adoptions WHERE request_id=?').get(proof.requestId), 'BOOK_REPAIR_WORK_STRUCTURE_SEED_CHANGED');
  return received;
}

/** Historical checks deliberately avoid project heads, job phase/current
 * candidate, live lease/fence and mutable context stale_reason. Ordinary seeds
 * bind their text in the first work request; v3 also retains the adopted paid
 * structural draft proof. Neither kind is itself a Candidate. */
export function assertBookRepairWorkHistorical(db: DatabaseSync, start: BookRepairWorkStart): void {
  need((start?.version === 'book-repair-work-start-v1' || start?.version === 'book-repair-work-start-v2'
    || start?.version === 'book-repair-work-start-v3') && start.chapter && start.parent);
  if (start.version === 'book-repair-work-start-v2') { need(start.stage === 'verify'); validateBookRepairVerifyRetry(start.retry); }
  const b = start.chapter;
  need(integer(b.chapter, 1) && integer(b.baseCanonRevision) && integer(b.revisionPass));
  const job = db.prepare('SELECT * FROM jobs WHERE project_id=? AND id=?').get(b.projectId, b.jobId); need(job);
  need(b.authorizedRange.startChapter === job.start_chapter && b.authorizedRange.endChapter === Number(job.start_chapter) + Number(job.target_chapters) - 1
    && b.chapter >= b.authorizedRange.startChapter && b.chapter <= b.authorizedRange.endChapter, 'BOOK_REPAIR_WORK_CHAPTER');
  const snapshot = db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(b.projectId, b.baseCanonRevision); need(snapshot);
  const entries = parse<CanonEntry[]>(snapshot.entries);
  need(Array.isArray(entries) && b.canonHash === hash({ revision: b.baseCanonRevision, entries }), 'BOOK_REPAIR_WORK_CONTEXT_CHANGED');
  if (b.baseCanonRevision === 0) need(b.chapter === 1, 'BOOK_REPAIR_WORK_CHAPTER');
  else {
    const prefix = db.prepare('SELECT chapter FROM chapter_versions WHERE project_id=? AND canon_revision=?').all(b.projectId, b.baseCanonRevision);
    need(prefix.length === 1 && Number(prefix[0]!.chapter) + 1 === b.chapter, 'BOOK_REPAIR_WORK_CHAPTER');
  }
  const policyRow = db.prepare('SELECT payload FROM policy_versions WHERE project_id=? AND hash=?').get(b.projectId, b.policyHash); need(policyRow);
  const policy = parse<QualityPolicy>(policyRow.payload); validatePolicy(policy);
  need(hashPolicy(policy) === b.policyHash && b.revisionPass <= policy.maxRevisions, 'BOOK_REPAIR_WORK_REVISION_LIMIT');
  const narrativeJob = db.prepare('SELECT mode FROM narrative_jobs WHERE project_id=? AND job_id=?').get(b.projectId, b.jobId); need(narrativeJob);
  let plan: NarrativePlan | null = null;
  need((b.planRevision === null) === (b.planHash === null) && (b.contextId === null) === (b.contextHash === null));
  if (b.planRevision !== null) {
    const row = db.prepare('SELECT plan_id,payload FROM narrative_plans WHERE project_id=? AND revision=?').get(b.projectId, b.planRevision); need(row);
    plan = parse<NarrativePlan>(row.payload);
    need(plan.projectId === b.projectId && plan.id === row.plan_id && plan.revision === b.planRevision && hash(plan) === b.planHash, 'BOOK_REPAIR_WORK_CONTEXT_CHANGED');
  } else need(narrativeJob.mode !== 'required', 'BOOK_REPAIR_WORK_CONTEXT_CHANGED');
  if (b.contextId !== null) {
    const row = db.prepare('SELECT * FROM narrative_contexts WHERE project_id=? AND job_id=? AND id=?').get(b.projectId, b.jobId, b.contextId); need(row && plan);
    const context = parse<ChapterNarrativeContext>(row.payload);
    need(context.id === b.contextId && context.projectId === b.projectId && context.jobId === b.jobId && context.chapter === b.chapter
      && row.chapter === b.chapter && row.plan_revision === b.planRevision && context.planRevision === b.planRevision && context.planId === plan.id
      && context.canonRevision === b.baseCanonRevision && context.policyHash === b.policyHash && hash(context) === b.contextHash
      && context.ready && typeof context.text === 'string' && context.manifest.textHash === hashText(context.text), 'BOOK_REPAIR_WORK_CONTEXT_CHANGED');
    const revision = db.prepare('SELECT * FROM revision_jobs WHERE project_id=? AND job_id=?').get(b.projectId, b.jobId);
    const scope = context.manifest.revisionScope;
    if (revision) {
      const writer = loadStructureRevisionWriter(db, b.projectId, b.jobId);
      need(scope && same(scope, { kind: 'revision', scopeId: b.jobId, targetChapter: Number(revision.target_chapter),
        originalChapterCount: Number(revision.original_chapter_count), officialCanonRevision: Number(revision.expected_canon_revision),
        officialPlanRevision: revision.expected_plan_revision === null ? null : Number(revision.expected_plan_revision),
        workingCanonRevision: b.baseCanonRevision, planRevision: b.planRevision,
        ...(writer ? { structure: { preparationId: writer.preparation.id, manifestHash: writer.manifest.hash,
          finalChapterCount: writer.manifest.finalChapterCount, initialPlanRevision: writer.binding.initialPlanRef.revision } } : {}) }),
      'BOOK_REPAIR_WORK_CONTEXT_CHANGED');
      // An initial modeled structural draft cannot downgrade to an unchecked
      // literal seed. Reuse outputs and later ordinary revisions stay v1.
      if (start.stage === 'apply' && b.revisionPass === 0 && writer?.manifest.outputs.find(item => item.chapter === b.chapter)?.seed === 'draft')
        need(start.version === 'book-repair-work-start-v3', 'BOOK_REPAIR_WORK_STRUCTURE_SEED_CHANGED');
    }
    else need(scope === undefined, 'BOOK_REPAIR_WORK_CONTEXT_CHANGED');
  } else need(narrativeJob.mode !== 'required', 'BOOK_REPAIR_WORK_CONTEXT_CHANGED');
  if (b.sourceCandidateId === null) need(b.revisionPass === 0);
  else {
    const source = candidate(db, b.projectId, b.sourceCandidateId);
    need(source.jobId === b.jobId && source.chapter === b.chapter && source.attempt + 1 === b.revisionPass
      && source.baseCanonRevision === b.baseCanonRevision && source.policyHash === b.policyHash, 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
  }
  validateCandidateText(start.initialScratch.text); need(start.initialScratch.textHash === hashText(start.initialScratch.text));
  if (start.stage === 'verify') {
    need(typeof start.currentCandidateId === 'string'); const current = candidate(db, b.projectId, start.currentCandidateId);
    need(current.jobId === b.jobId && current.chapter === b.chapter && current.parentId === b.sourceCandidateId && current.attempt === b.revisionPass
      && current.baseCanonRevision === b.baseCanonRevision && current.policyHash === b.policyHash
      && current.text === start.initialScratch.text && current.textHash === start.initialScratch.textHash, 'BOOK_REPAIR_WORK_TEXT_CHANGED');
    const context = db.prepare('SELECT context_id FROM candidate_contexts WHERE candidate_id=?').get(current.id);
    need((context?.context_id ?? null) === b.contextId, 'BOOK_REPAIR_WORK_CONTEXT_CHANGED');
  } else need(start.stage === 'apply' && start.currentCandidateId === null);
  if (start.version === 'book-repair-work-start-v3') validateStructureDraftRepairSeed(db, start, false);
}

/** Validate all execution evidence, including requests which failed validation
 * and retained paid raw whose former job/scope was replaced. Only adopted
 * results parse tool arguments as the domain submission. A failed raw response
 * is allowed to contain malformed JSON, unknown keys or version-like strings. */
function executionArchive(db: DatabaseSync, projectId: string): void {
  const billing = new BillingPersistence(db), requests = new Map<string, BookRepairWorkRequestBinding>();
  for (const row of db.prepare('SELECT * FROM book_repair_work_requests WHERE project_id=?').iterate(projectId)) {
    const binding = parse<BookRepairWorkRequestBinding>(row.binding), requestId = String(row.id);
    validateBookRepairWorkExecutionBinding(db, projectId, requestId, binding);
    need(row.job_id === binding.jobId && integer(row.created_at));
    const scope = db.prepare('SELECT payload,hash,pass_id FROM book_repair_work_scopes WHERE id=? AND project_id=? AND job_id=?')
      .get(binding.scopeId, projectId, binding.jobId);
    need(scope && scope.hash === binding.scopeHash && same(parse(scope.payload), binding.input.scope), 'BOOK_REPAIR_WORK_SCOPE_CHANGED');
    const pass = db.prepare('SELECT payload FROM book_repair_work_passes WHERE id=? AND project_id=? AND job_id=?').get(scope.pass_id!, projectId, binding.jobId); need(pass);
    assertBookRepairWorkHistorical(db, parse<BookRepairWorkStart>(pass.payload));
    const model = db.prepare('SELECT outcome,finished_at FROM model_requests WHERE id=?').get(requestId); need(model);
    need((model.outcome === null) === (model.finished_at === null));
    if (model.outcome !== null) { normalizeModelOutcome(parse(model.outcome)); need(integer(model.finished_at) && Number(model.finished_at) >= Number(row.created_at)); }
    const ledger = billing.get(requestId);
    need(ledger.snapshot.createdAt === row.created_at);
    const outcome = model.outcome === null ? null : parse(model.outcome);
    if (!same(outcome, ledger.outcome)) {
      const claim = db.prepare("SELECT sequence FROM events WHERE project_id=? AND job_id=? AND type IN ('job.claimed','job.recovered') ORDER BY sequence LIMIT 1 OFFSET ?")
        .get(projectId, binding.jobId, binding.claimOrdinal - 1);
      need(same(outcome, { status: 'failed', usage: { status: 'unknown' }, errorCode: 'PROVIDER_ERROR' })
        && claim
        && db.prepare("SELECT 1 FROM events WHERE project_id=? AND job_id=? AND sequence>? AND type='job.restored' LIMIT 1")
          .get(projectId, binding.jobId, claim.sequence!), 'BOOK_REPAIR_WORK_REQUEST_UNSETTLED');
    }
    requests.set(requestId, binding);
  }
  const deliveries = new Map<string, BookRepairWorkDelivery>();
  for (const row of db.prepare('SELECT * FROM book_repair_work_deliveries WHERE project_id=?').iterate(projectId)) {
    const value = parse<BookRepairWorkDelivery>(row.payload), binding = requests.get(String(row.request_id)); need(binding);
    const image = bookRepairWorkPacketImage(binding.packet);
    need(image ? same(value.visual, { version: 'book-source-image-delivery-v1', image }) : !Object.hasOwn(value, 'visual'), 'BOOK_REPAIR_WORK_RECEIPT_REQUIRED');
    need(Object.keys(value).sort().join() === ['requestId', 'projectId', 'jobId', 'bindingHash', 'packetHash', 'requestHash', 'protocol', 'role', 'occurrences', 'createdAt', ...(image ? ['visual'] : [])].sort().join()
      && value.requestId === row.request_id && value.projectId === projectId && value.jobId === binding.jobId && row.job_id === binding.jobId
      && value.bindingHash === hash(binding) && value.packetHash === binding.inputHash && value.role === 'user' && value.occurrences === 1
      && typeof value.requestHash === 'string' && /^[a-f0-9]{64}$/u.test(value.requestHash) && ['openai-completions', 'openai-responses'].includes(value.protocol)
      && (binding.metadata.protocol === 'copilot-sdk' || binding.metadata.protocol === value.protocol)
      && integer(value.createdAt) && value.createdAt === row.created_at && value.createdAt >= billing.get(value.requestId).snapshot.createdAt
      && row.hash === hash(value), 'BOOK_REPAIR_WORK_RECEIPT_REQUIRED');
    deliveries.set(value.requestId, value);
  }
  for (const row of db.prepare('SELECT * FROM book_repair_work_received_outputs WHERE project_id=?').iterate(projectId)) {
    const binding = parse<BookRepairWorkRequestBinding>(row.binding), requestId = String(row.request_id);
    validateBookRepairWorkRetainedBinding(db, projectId, requestId, binding);
    const raw = parse<BookRepairWorkRawOutput>(row.payload); validateBookRepairWorkRawOutput(raw); const serialized = JSON.stringify(raw);
    need(row.id === requestId && row.payload_hash === hash(raw) && row.code_points === [...serialized].length && row.bytes === Buffer.byteLength(serialized)
      && integer(row.created_at) && row.created_at >= billing.get(requestId).snapshot.createdAt
      && (binding.metadata.protocol === 'copilot-sdk' || binding.metadata.protocol === raw.protocol), 'BOOK_REPAIR_WORK_RECEIPT_REQUIRED');
    const request = requests.get(requestId); if (request) need(same(request, binding));
    const delivery = deliveries.get(requestId); if (delivery) need(delivery.protocol === raw.protocol);
  }
}

/** Read-only factory used by Store and backup staging. No live host call is
 * reachable, and paid orphan raw never becomes authority to create a scope. */
export function validateBookRepairWorkArchive(db: DatabaseSync, projectId: string): void {
  const forbidden = (): never => { throw new DomainError('BOOK_REPAIR_WORK_HISTORY_INVALID', 'Historical repair validation cannot mutate execution or acquire live authority.'); };
  const aggregate = new BookAggregateReviewPersistence(db, { now: forbidden, generation: forbidden, assertAvailable: forbidden, adopted: forbidden });
  const planning = new BookRepairPlanningPersistence(db, { now: forbidden, generation: forbidden, assertAvailable: forbidden,
    adopted: forbidden, source: (id, runId) => aggregate.repairSource(id, runId) });
  const completion = new BookCompletionPersistence(db, { now: forbidden, generation: forbidden, assertAvailable: forbidden,
    createReview: forbidden, review: forbidden, aggregate, planning, createAppend: forbidden, createRevision: forbidden, createStructure: forbidden, job: forbidden,
    assertStructure: (id, repair, childId, kind, live) => assertBookCompletionStructureExecution(db, id, repair, childId, kind, live),
    writingBasis: forbidden, intentResult: forbidden, intentCurrent: forbidden });
  const contexts = new Map<string, BookRepairWorkContext>();
  const context = (pid: string, jobId: string, chapter?: BookRepairWorkChapterBinding): BookRepairWorkContext => {
    need(pid === projectId); const key = hash({ jobId, chapter: chapter?.chapter ?? null, planRevision: chapter?.planRevision ?? null });
    const old = contexts.get(key); if (old) return old;
    const material = getMaterialApplicationRepairContext(db, pid, jobId, chapter);
    if (material) { contexts.set(key, material); return material; }
    const parent = completion.repair(pid, jobId);
    if (parent?.version === 'book-completion-repair-v3') {
      const result = getBookStructureRepairContext(db, pid, jobId, parent, chapter); contexts.set(key, result); return result;
    }
    need(parent?.version === 'book-completion-repair-v2');
    const source = planning.completedSource(pid, parent.source.runId); need(source && source.descriptor.version === 'book-repair-planning-completion-v1' && same(source.descriptor, parent.planning));
    const result = { parent, descriptor: source.descriptor, plans: source.plans, workSources: source.workSources }; contexts.set(key, result); return result;
  };
  const reader = new BookRepairWorkPersistence(db, { now: forbidden, generation: forbidden, assertLease: forbidden, assertCurrent: forbidden,
    assertHistorical: start => assertBookRepairWorkHistorical(db, start), context, candidate: (pid, id) => candidate(db, pid, id),
    materialize: forbidden, adopted: forbidden, admit: (pid, jobId, input, requestId, submission) => admitBookRepairWorkResult(db, pid, jobId, input, requestId, submission) });
  executionArchive(db, projectId); reader.validateArchive(projectId);
  // A forged portable candidate cannot bypass the Store's V2 repair gate by
  // directly inserting it into an accepted/private-published chapter table.
  for (const row of db.prepare(`SELECT DISTINCT c.id,c.job_id FROM candidates c WHERE c.project_id=? AND (
    EXISTS(SELECT 1 FROM chapter_versions v WHERE v.project_id=c.project_id AND v.candidate_id=c.id)
    OR EXISTS(SELECT 1 FROM revision_staged s WHERE s.project_id=c.project_id AND s.candidate_id=c.id))`).iterate(projectId)) {
    const jobId = String(row.job_id);
    const step = db.prepare(`SELECT 1 FROM book_completion_steps WHERE project_id=? AND kind='write' AND child_id=?
      AND json_extract(payload,'$.repair.version') IN ('book-completion-repair-v2','book-completion-repair-v3')
      UNION SELECT 1 FROM book_completion_anchors WHERE project_id=? AND kind='write' AND child_id=?
      AND json_extract(payload,'$.repair.version') IN ('book-completion-repair-v2','book-completion-repair-v3') LIMIT 1`).get(projectId, jobId, projectId, jobId);
    const material = db.prepare("SELECT 1 FROM material_application_adoptions WHERE project_id=? AND json_extract(payload,'$.writerJobId')=?").get(projectId, jobId);
    if (step || material) { need(reader.commitCoverage(projectId, jobId, String(row.id)), 'BOOK_REPAIR_WORK_INCOMPLETE'); }
  }
}
