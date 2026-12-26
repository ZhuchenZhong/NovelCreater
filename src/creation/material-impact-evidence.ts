import type { CreationDesignRef, UpdatedCreationDesignRef } from './types.js';
import type { CreationMaterialChangeBasis } from './material-change-types.js';
import type { CreationMaterialUpdateScope } from './material-update-types.js';
import type { BookRepairTargetCommitment } from '../book-closure/repair-target-types.js';
import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { planProtectionHash } from '../narrative/future-planning-domain.js';
import { replayBookReviewSynthesisRun } from '../book-closure/synthesis-persistence.js';
import { bookSourceReviewAuthority } from '../book-closure/source-review-persistence.js';
import { bookIssueReviewFinished } from '../book-closure/issue-review-persistence.js';
import { closureInventoryAssessmentsHash, validateClosureInventoryAssessments } from '../book-closure/inventory-assessment.js';
import { bookRepairIssueTargets, bookRepairTargetBasis } from '../book-closure/repair-target-persistence.js';
import { compileBookRepairTargetCommitment } from '../book-closure/repair-target-domain.js';
import type { BookReviewBasis } from '../book-closure/task-types.js';
import type { ClosureIssueVersion } from '../book-closure/ledger-types.js';
import { MaterialApplicationPersistence, loadMaterialApplicationSource } from './material-application-persistence.js';
import { reopenEmptyMaterialUpdateApplication } from './material-update-application.js';

/** A host-replayed immutable planning source, never activation permission or a
 * claim that an unfinished novel has passed its final whole-book review. */
interface MaterialImpactEvidenceIdentity {
  version: 'material-impact-evidence-v1';
  projectId: string;
  applicationId: string;
  applicationHash: string;
  candidateRef: UpdatedCreationDesignRef;
  parentRef: CreationDesignRef;
  scope: CreationMaterialUpdateScope;
  sourceBasis: CreationMaterialChangeBasis;
  hash: string;
}

export interface ReviewedMaterialImpactEvidence extends MaterialImpactEvidenceIdentity {
  kind: 'reviewed';
  childId: string;
  basisHash: string;
  runId: string;
  leafSetHash: string;
  sourceManifestHash: string;
  sourceAuthorityHash: string;
  ledgerRevision: number;
  ledgerHash: string;
  adoptedWorkSetHash: string;
  targetUniverse: BookRepairTargetCommitment;
}

export interface NoManuscriptMaterialImpactEvidence extends MaterialImpactEvidenceIdentity {
  kind: 'no-manuscript';
  reason: 'empty-manuscript';
  reading: null;
  planRequestHash: string;
  protectionHash: string;
}

export type MaterialImpactEvidence = ReviewedMaterialImpactEvidence | NoManuscriptMaterialImpactEvidence;

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
function need(value: unknown, code = 'MATERIAL_IMPACT_EVIDENCE_CHANGED'): asserts value {
  if (!value) throw new DomainError(code, 'Material impact evidence requires the exact application and complete original source, issue and accounting history.');
}
function identifier(value: unknown): asserts value is string {
  need(typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(value));
}
function forbidden(): never { throw new Error('Material impact evidence replay cannot execute or capture replacement sources.'); }
function applicationReader(db: DatabaseSync) {
  return new MaterialApplicationPersistence(db, { now: forbidden, generation: forbidden, assertAvailable: forbidden,
    prepare: forbidden, createReview: forbidden, stopReview: forbidden, resumeReview: forbidden, stopWriter: forbidden, resumeWriter: forbidden,
    compileImpactEvidence: forbidden, replayImpactEvidence: forbidden });
}
function finish<T extends Omit<MaterialImpactEvidence, 'hash'>>(body: T): T & { hash: string } {
  const value = { ...body, hash: hash(body) };
  need(Buffer.byteLength(JSON.stringify(value)) <= 65536, 'MATERIAL_IMPACT_EVIDENCE_LIMIT');
  return value;
}

/** The original request/raw/delivery identities remain distinct from parsed
 * submissions. This is called only after exact execution and synthesis replay. */
function adoptedWorkSet(db: DatabaseSync, projectId: string, childId: string, runId: string): string {
  const proof = (requestId: string) => {
    const row = db.prepare(`SELECT q.binding,q.outcome,r.id raw_id,r.payload_hash,d.hash delivery_hash
      FROM book_review_requests q JOIN book_review_received_outputs r ON r.request_id=q.id AND r.project_id=q.project_id
      JOIN book_review_deliveries d ON d.request_id=q.id AND d.project_id=q.project_id AND d.task_id=q.task_id
      WHERE q.project_id=? AND q.task_id=? AND q.id=?`).get(projectId, childId, requestId);
    need(row && row.outcome !== null, 'MATERIAL_IMPACT_EVIDENCE_INCOMPLETE');
    return { requestId, bindingHash: hash(parse(row.binding)), rawId: String(row.raw_id), rawHash: String(row.payload_hash),
      deliveryHash: String(row.delivery_hash), outcomeHash: hash(parse(row.outcome)) };
  };
  const scopes = db.prepare('SELECT * FROM book_review_work_scopes WHERE project_id=? AND task_id=? AND run_id=? ORDER BY ordinal')
    .all(projectId, childId, runId);
  return hash(scopes.map(scope => {
    const identity = { ordinal: Number(scope.ordinal), scopeId: String(scope.id), scopeHash: String(scope.hash),
      stage: String(scope.stage), purpose: String(scope.purpose) };
    if (scope.stage === 'host-import') {
      const round = db.prepare('SELECT * FROM book_review_ledger_rounds WHERE project_id=? AND task_id=? AND run_id=? AND scope_id=?')
        .get(projectId, childId, runId, scope.id!);
      need(round && round.request_id === null, 'MATERIAL_IMPACT_EVIDENCE_INCOMPLETE');
      const requestId = scope.purpose === 'register-adopted-leaf-findings'
        ? parse<{ requestId: string }>(scope.payload).requestId : null;
      return { ...identity, roundId: String(round.id), roundHash: hash(parse(round.payload)), receiptHash: hash(parse(round.receipt)),
        provenanceHash: hash(parse(round.provenance)), producer: requestId === null ? null : proof(requestId) };
    }
    const result = db.prepare('SELECT * FROM book_review_work_results WHERE project_id=? AND task_id=? AND run_id=? AND scope_id=?')
      .get(projectId, childId, runId, scope.id!);
    need(result, 'MATERIAL_IMPACT_EVIDENCE_INCOMPLETE');
    return { ...identity, resultId: String(result.id), resultHash: String(result.hash), producer: proof(String(result.request_id)) };
  }));
}

/** Compile in one caller-owned read/write transaction. Current owner/fence,
 * budget admission and activation are intentionally checked by the caller;
 * historical replay must still work after pause, restore or later publication. */
export function compileMaterialImpactEvidence(db: DatabaseSync, projectId: string, applicationId: string): MaterialImpactEvidence {
  need(db.isTransaction, 'MATERIAL_IMPACT_EVIDENCE_TRANSACTION_REQUIRED'); identifier(projectId); identifier(applicationId);
  const source = loadMaterialApplicationSource(db, projectId, applicationId);
  const steps = applicationReader(db).impactSourceHistory(projectId, applicationId);
  const common = { version: 'material-impact-evidence-v1' as const, projectId, applicationId, applicationHash: source.applicationHash,
    candidateRef: structuredClone(source.candidateRef), parentRef: structuredClone(source.parentRef),
    scope: structuredClone(source.scope), sourceBasis: structuredClone(source.sourceBasis) };
  if (source.chapterCount === 0) {
    need(steps.length === 0 && source.canonRevision === 0, 'MATERIAL_IMPACT_EVIDENCE_CHANGED');
    const original = reopenEmptyMaterialUpdateApplication(db, projectId, source);
    need(original.reading === null && original.planRequest.basis.mode === 'empty-book' && original.hash === source.applicationHash);
    return finish({ ...common, kind: 'no-manuscript' as const, reason: 'empty-manuscript' as const, reading: null,
      planRequestHash: original.planRequest.hash, protectionHash: planProtectionHash(original.protection) });
  }
  // Only the original sealed review defines this source. Later writer history
  // may survive independently of a restored snapshot and is validated by its
  // own adoption/execution caller, never recursively through this ancestor.
  need(steps.length === 1 && steps[0]!.ordinal === 0 && steps[0]!.kind === 'review', 'MATERIAL_IMPACT_EVIDENCE_INCOMPLETE');
  const childId = steps[0]!.childId;
  const child = db.prepare('SELECT basis,request_hash FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, childId);
  need(child, 'MATERIAL_IMPACT_EVIDENCE_INCOMPLETE');
  const basis = parse<BookReviewBasis>(child.basis);
  need(basis.version === 'book-review-basis-v3' && basis.projectId === projectId && basis.sourceCount === source.chapterCount
    && same(basis.materialImpact, { version: 'material-impact-source-v1', applicationId, applicationHash: source.applicationHash,
      taskId: source.candidateRef.taskId, inputHash: source.candidateRef.inputHash, candidateRef: source.candidateRef,
      parentRef: source.parentRef, scope: source.scope, sourceBasis: source.sourceBasis, restorationGeneration: source.restorationGeneration }));
  need(child.request_hash === hash({ version: 'material-impact-request-v1', applicationId, applicationHash: source.applicationHash,
    readingLimits: basis.reading.limits, inventoryLimits: basis.inventoryLimits }));
  const runs = db.prepare('SELECT id FROM book_review_closure_runs WHERE project_id=? AND task_id=?').all(projectId, childId);
  need(runs.length === 1, 'MATERIAL_IMPACT_EVIDENCE_INCOMPLETE');
  const { run, ledger } = replayBookReviewSynthesisRun(db, projectId, String(runs[0]!.id));
  need(run.taskId === childId && run.basisHash === basis.basisHash && run.importedLeafCount === run.leafCount,
    'MATERIAL_IMPACT_EVIDENCE_INCOMPLETE');
  need(!db.prepare(`SELECT 1 FROM book_review_requests WHERE project_id=? AND task_id=? AND outcome IS NULL LIMIT 1`).get(projectId, childId)
    && !db.prepare(`SELECT 1 FROM billing_requests WHERE project_id=? AND outcome IS NULL
      AND json_extract(snapshot,'$.subject.kind')='book-review' AND json_extract(snapshot,'$.subject.taskId')=? LIMIT 1`).get(projectId, childId),
  'MATERIAL_IMPACT_EVIDENCE_INCOMPLETE');
  need(bookIssueReviewFinished(db, run, ledger), 'MATERIAL_IMPACT_EVIDENCE_INCOMPLETE');
  const heads = [...new Map(ledger.issues.map(issue => [issue.issueId, issue])).values()]
    .sort((a, b) => a.issueId.localeCompare(b.issueId, 'en'));
  need(!heads.some(issue => issue.disposition === 'unavailable'), 'MATERIAL_IMPACT_EVIDENCE_UNAVAILABLE');
  const authority = bookSourceReviewAuthority(db, run, ledger);
  validateClosureInventoryAssessments(authority, run.basisHash, new Map<string, ClosureIssueVersion>(heads.map(issue => [issue.issueId, issue])));
  const targets = bookRepairIssueTargets(db, run, heads, authority);
  return finish({ ...common, kind: 'reviewed' as const, childId, basisHash: run.basisHash, runId: run.id,
    leafSetHash: run.leafSetHash, sourceManifestHash: run.sourceManifestHash, sourceAuthorityHash: closureInventoryAssessmentsHash(authority),
    ledgerRevision: ledger.revision, ledgerHash: ledger.hash, adoptedWorkSetHash: adoptedWorkSet(db, projectId, childId, run.id),
    targetUniverse: compileBookRepairTargetCommitment(bookRepairTargetBasis(run), targets) });
}

/** Exact historical reconstruction, not shape-only acceptance of a self-signed
 * descriptor. Missing source, scope, registration, raw or bill invalidates it. */
export function replayMaterialImpactEvidence(db: DatabaseSync, expected: MaterialImpactEvidence): void {
  need(expected && typeof expected === 'object' && !Array.isArray(expected)
    && expected.version === 'material-impact-evidence-v1');
  identifier(expected.projectId); identifier(expected.applicationId);
  need(same(compileMaterialImpactEvidence(db, expected.projectId, expected.applicationId), expected));
}
