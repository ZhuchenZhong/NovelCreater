import type { DatabaseSync } from 'node:sqlite';
import { DomainError, hashText } from '../core/validation.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import type { ClosureIssueVersion } from './ledger-types.js';
import type { BookAggregateConcern, BookAggregateReviewInput } from './aggregate-review-types.js';
import type { StoredBookAggregateReview } from './aggregate-review-persistence.js';
import type { BookReviewSynthesisRun } from './synthesis-persistence-types.js';
import type { BookReviewRawOutput } from './transport-types.js';
import type { BookRepairConcernTargetSource, BookRepairIssueTargetSource, BookRepairRawReference,
  BookRepairTargetBasis } from './repair-target-types.js';
import { bookSourceIssueProducerRequestId } from './source-review-persistence.js';
import type { ClosureInventoryAssessmentAuthority } from './inventory-assessment-types.js';
import type { BookVisualRequirement } from './visual-requirement.js';

function need(value: unknown): asserts value {
  if (!value) throw new DomainError('BOOK_REPAIR_TARGETS_CHANGED', 'Repair targets must reopen the exact adopted issue or concern producer and its retained original output.');
}
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;

export function bookRepairTargetBasis(run: BookReviewSynthesisRun): BookRepairTargetBasis {
  return { projectId: run.projectId, taskId: run.taskId, runId: run.id, basisHash: run.basisHash, ledgerHash: run.ledgerHash };
}

/** Called only after authoritative source/issue/aggregate replay. This reference
 * identifies original bytes; the canonical target document is a separate object. */
function original(db: DatabaseSync, run: BookReviewSynthesisRun, requestId: string): { reference: BookRepairRawReference; raw: BookReviewRawOutput } {
  const row = db.prepare('SELECT * FROM book_review_received_outputs WHERE project_id=? AND request_id=?').get(run.projectId, requestId);
  need(row);
  const raw = parse<BookReviewRawOutput>(row.payload), binding = parse<{ projectId: string; taskId: string }>(row.binding);
  need(binding.projectId === run.projectId && binding.taskId === run.taskId && row.payload_hash === hash(raw) && raw.toolCalls.length === 1);
  const call = raw.toolCalls[0]!;
  return { raw, reference: { requestId, outputId: String(row.id), outputHash: String(row.payload_hash),
    toolCallId: call.id, argumentsHash: hashText(call.arguments) } };
}

/** The current ledger has already been exactly replayed by the aggregate host.
 * Resolve each latest unresolved issue back to the round which produced it,
 * including host imports whose original request belongs to the prose leaf. */
export function bookRepairIssueTargets(db: DatabaseSync, run: BookReviewSynthesisRun, heads: ClosureIssueVersion[],
  sourceAuthority: ClosureInventoryAssessmentAuthority): BookRepairIssueTargetSource[] {
  // The caller has already replayed this exact source authority in the same
  // snapshot. Reuse its verified mappings, never replay the entire source graph
  // again for every issue and every aggregate/planning request.
  need(sourceAuthority.basisHash === run.basisHash && sourceAuthority.inventoryHash === run.logicalInventoryHash);
  const visualRequirements = new Map<string, BookVisualRequirement>();
  if ('version' in sourceAuthority && sourceAuthority.version === 'closure-inventory-assessment-authority-v3') {
    need(sourceAuthority.physicalInventoryHash === run.physicalInventoryHash);
    for (const registration of sourceAuthority.registrations) for (const batch of registration.batches) for (const mapping of batch.batch.mappings) {
      if (mapping.reviewMode !== 'visual') continue;
      need(mapping.visualRequirement);
      const previous = visualRequirements.get(mapping.issueId);
      need(!previous || hash(previous) === hash(mapping.visualRequirement));
      visualRequirements.set(mapping.issueId, mapping.visualRequirement);
    }
  }
  return heads.filter(head => ['open', 'unavailable'].includes(head.disposition)).map(issue => {
    const row = db.prepare(`SELECT i.payload, i.hash, l.kind, l.request_id, s.purpose, s.payload scope_payload
      FROM book_review_issue_versions i JOIN book_review_ledger_rounds l ON l.id=i.round_id AND l.run_id=i.run_id
      JOIN book_review_work_scopes s ON s.id=l.scope_id AND s.run_id=i.run_id
      WHERE i.project_id=? AND i.task_id=? AND i.run_id=? AND i.issue_id=? AND i.version=?`)
      .get(run.projectId, run.taskId, run.id, issue.issueId, issue.version);
    need(row && row.hash === issue.hash && hash(parse(row.payload)) === hash(issue));
    const requestId = row.kind === 'host-import'
      ? row.purpose === 'source-register' ? bookSourceIssueProducerRequestId(db, run, issue.issueId, issue.version)
        : parse<{ requestId: string }>(row.scope_payload).requestId
      : String(row.request_id);
    need(requestId);
    const visualRequirement = visualRequirements.get(issue.issueId);
    return { kind: 'issue', issue: structuredClone(issue), ledgerHash: run.ledgerHash, raw: original(db, run, requestId).reference,
      ...(visualRequirement ? { visualRequirement: structuredClone(visualRequirement) } : {}) };
  });
}

/** Every new proposal retains its actual producer and index. Equal wording in
 * two paid results is two targets; it is never silently content-deduplicated. */
export function bookRepairConcernTargets(db: DatabaseSync, run: BookReviewSynthesisRun, input: BookAggregateReviewInput,
  result: StoredBookAggregateReview, concerns: BookAggregateConcern[]): BookRepairConcernTargetSource[] {
  const source = original(db, run, result.requestId);
  need(result.scopeId === input.scopeId && hash(parse(source.raw.toolCalls[0]!.arguments)) === hash(result.submission)
    && concerns.length === result.submission.concerns.length);
  return concerns.map((concern, index) => ({ kind: 'concern', scopeId: input.scopeId, resultId: result.id,
    requestId: result.requestId, index, concern: structuredClone(concern), raw: source.reference }));
}

/** A dependency DAG may reach one producer by several paths. Merge that exact
 * producer once, reject conflicting content, and preserve distinct producers. */
export function mergeBookRepairConcerns(groups: BookRepairConcernTargetSource[][]): BookRepairConcernTargetSource[] {
  const found = new Map<string, BookRepairConcernTargetSource>();
  for (const group of groups) for (const source of group) {
    const key = JSON.stringify([source.scopeId, source.resultId, source.requestId, source.index]);
    const old = found.get(key); need(!old || hash(old) === hash(source));
    if (!old) found.set(key, source);
  }
  return [...found.values()];
}
