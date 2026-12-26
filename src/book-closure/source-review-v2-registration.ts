import type { DatabaseSync } from 'node:sqlite';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { compileBookSourceCandidateSet } from './source-candidate-domain.js';
import { bookSourceCandidateBasis } from './source-review-v2-domain.js';
import { compileBookSourceRegistrationRoot, verifyBookSourceRegistration } from './source-registration-domain.js';
import { closureInventoryAssessmentV3Hash } from './inventory-assessment.js';
import { validateClosureSourceReviewCoverage } from './source-review-coverage.js';
import { grant, requiresIssue, sourceGraph } from './source-review-persistence.js';
import { sourceV2Need as need, sourceV2Same as same } from './source-review-v2-work.js';
import type { SourceV2Work } from './source-review-v2-work.js';
import type { Frozen } from './source-review-persistence.js';
import type { BookReviewSynthesisRun } from './synthesis-persistence-types.js';
import type { BookSourceRegistrationEntry, BookSourceRegistrationRoot, BookSourceRegistrationProof, BookSourceRegistrationCompiledBatch } from './source-registration-types.js';
import type { ClosureInventoryAssessmentV3, ClosureInventoryAssessmentReceiptV2 } from './inventory-assessment-types.js';
import type { ClosureLedger } from './ledger-types.js';
import { compileBookVisualRequirement, bookVisualRequirementDescriptionGrants } from './visual-requirement.js';

export type SourceV2Row = Record<string, string | number | bigint | Uint8Array | null>;
export const sourceV2Parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
export function sourceV2Bounded(value: unknown, maximum = 262144): string {
  const text = JSON.stringify(value); need(Buffer.byteLength(text) <= maximum, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); return text;
}
export function sourceV2Registration(run: BookReviewSynthesisRun, frozen: Frozen, current: SourceV2Work) {
  need(current.result && current.input.scope.purpose === 'source-classify');
  const entries: BookSourceRegistrationEntry[] = current.records.map(record => {
    const candidate = record.candidate, membership = new Set(candidate.evidence.map(evidence => evidence.sourceId));
    let changed = true;
    while (changed) { changed = false; for (const item of frozen.manifest.items)
      if (!membership.has(item.itemId) && item.children.some(child => membership.has(child.itemId))) { membership.add(item.itemId); changed = true; } }
    const originals = [...membership].map(id => frozen.logical.get(id)); need(originals.every(Boolean) && membership.has(current.input.scope.source.itemId));
    const origin = originals.some(item => item!.origin === 'author-explicit') ? 'author-explicit'
      : originals.some(item => item!.origin === 'approved-design') ? 'approved-design' : current.input.scope.source.origin;
    const mandatory = originals.some(item => requiresIssue(item!)) || originals.some(item => item!.origin === 'approved-design' && ['active', 'declared', 'open-ended'].includes(item!.status));
    const grants = candidate.evidence.map(evidence => {
      const original = frozen.logical.get(evidence.sourceId); need(original);
      const value = grant(original, run.basisHash, evidence.start, evidence.end);
      need(value.kind === evidence.kind && value.textHash === evidence.textHash && value.text === evidence.quote); return value;
    });
    const visualSources = candidate.criterion !== 'narrative' ? [] : [...new Set(candidate.evidence.map(value => value.sourceId))]
      .filter(id => !frozen.legacyVisualRequirementSources?.has(id))
      .map(id => ({ item: frozen.logical.get(id)!, requirement: compileBookVisualRequirement(frozen.logical.get(id)!) }))
      .filter(value => value.requirement !== undefined);
    // A visual target has one immutable picture. Cross-picture obligations must
    // be split into separate producer-owned candidates, never pick one picture.
    need(visualSources.length <= 1, 'BOOK_SOURCE_REVIEW_VISUAL_SCOPE');
    const visual = visualSources[0];
    if (visual) {
      const descriptions = bookVisualRequirementDescriptionGrants(visual.item, run.basisHash);
      need(candidate.evidence.some(ref => descriptions.some(source => ref.sourceId === source.sourceId && ref.textHash === source.textHash
        && ref.kind === source.kind && ref.start >= source.start && ref.end <= source.end
        && [...source.text].slice(ref.start - source.start, ref.end - source.start).join('') === ref.quote)), 'BOOK_SOURCE_REVIEW_EVIDENCE');
    }
    return { record, allocation: { localKey: candidate.hash, issueId: `source-issue-${hash({ taskId: run.taskId, candidateHash: candidate.hash })}`,
      origin, mandatory, inventoryItemIds: [...membership].sort(), sourceGrantIds: [...new Set(grants.map(value => value.id))].sort() },
      grants: [...new Map(grants.map(value => [value.id, value])).values()],
      ...(visual?.requirement ? { visualRequirement: structuredClone(visual.requirement) } : {}) };
  });
  const root = compileBookSourceRegistrationRoot(compileBookSourceCandidateSet(bookSourceCandidateBasis(current.input.scope), current.records).commitment,
    { scopeId: current.input.scopeId, scopeHash: current.input.scopeHash, resultId: current.result.id, resultHash: current.result.hash,
      requestId: current.result.requestId, inputLedgerHash: current.input.scope.inputLedgerHash }, entries);
  return { root, entries };
}
export interface SourceV2Decision {
  version: 'book-source-decision-v2'; assessment: ClosureInventoryAssessmentV3;
  receipt: ClosureInventoryAssessmentReceiptV2; registration: BookSourceRegistrationRoot;
}
export function sourceV2Decision(run: BookReviewSynthesisRun, frozen: Frozen, current: SourceV2Work, prior: SourceV2Work[],
  root: BookSourceRegistrationRoot, proofs: BookSourceRegistrationProof[], ledger: ClosureLedger): SourceV2Decision {
  need(current.result && current.result.submission.classification);
  const completion = verifyBookSourceRegistration(root, proofs, new Map(ledger.issues.map(issue => [issue.issueId, issue])));
  const { graph, proofs: sources } = sourceGraph(run, frozen, current, prior);
  const reviewed = validateClosureSourceReviewCoverage(frozen.manifest, run.basisHash, graph, sources).items[0]; need(reviewed);
  const body: Omit<ClosureInventoryAssessmentV3, 'hash'> = { version: 'closure-inventory-assessment-v3',
    id: `source-assessment-${hash({ scopeId: current.input.scopeId, resultId: current.result.id })}`, basisHash: run.basisHash,
    inventoryHash: run.logicalInventoryHash, itemId: current.input.scope.source.itemId, contentHash: current.input.scope.source.contentHash,
    disposition: current.result.submission.classification, registration: completion, rationale: current.result.submission.summary };
  const assessment = { ...body, hash: closureInventoryAssessmentV3Hash(body) };
  const { pixelsReviewed: _pixels, ...review } = reviewed;
  const receipt: ClosureInventoryAssessmentReceiptV2 = { version: 'closure-inventory-assessment-receipt-v2', id: `source-classification-${current.result.id}`,
    basisHash: run.basisHash, inventoryHash: run.logicalInventoryHash, physicalInventoryHash: run.physicalInventoryHash, kind: 'assessment', status: 'valid',
    submissionHash: current.result.hash, assessmentHashes: [assessment.hash], sourceReviews: [review] };
  return { version: 'book-source-decision-v2', assessment, receipt, registration: root };
}
export function assertSourceV2Decision(row: SourceV2Row | undefined, expected: SourceV2Decision, run: BookReviewSynthesisRun, current: SourceV2Work): void {
  need(current.result && row && row.id === expected.assessment.id && row.project_id === run.projectId && row.task_id === run.taskId
    && row.run_id === run.id && row.version === 2 && row.scope_id === current.input.scopeId && row.request_id === current.result.requestId
    && row.item_id === expected.assessment.itemId && row.content_hash === expected.assessment.contentHash && row.hash === hash(expected)
    && same(sourceV2Parse(row.payload), expected) && Number.isSafeInteger(row.created_at) && Number(row.created_at) >= 0);
}
/** Reopen the complete stored scope/round/receipt and immutable issue versions.
 * A compact proof blob by itself never establishes a registration batch. */
export function assertSourceV2Batch(db: DatabaseSync, run: BookReviewSynthesisRun, row: SourceV2Row,
  expected: BookSourceRegistrationCompiledBatch, previous: ClosureLedger): BookSourceRegistrationProof {
  const { input, round, result, provenance } = expected;
  need(row.id === input.scopeId && row.hash === input.scopeHash && row.project_id === run.projectId && row.task_id === run.taskId && row.run_id === run.id
    && row.stage === 'host-import' && row.purpose === 'source-register' && same(sourceV2Parse(row.payload), input.scope)
    && Number.isSafeInteger(row.created_at) && Number(row.created_at) >= 0);
  need(!db.prepare('SELECT 1 FROM book_review_work_results WHERE scope_id=?').get(input.scopeId));
  const stored = db.prepare('SELECT * FROM book_review_ledger_rounds WHERE scope_id=?').get(input.scopeId);
  need(stored && stored.id === round.roundId && stored.project_id === run.projectId && stored.task_id === run.taskId && stored.run_id === run.id
    && stored.kind === 'host-import' && stored.request_id === null && stored.revision === result.receipt.revision
    && stored.input_ledger_hash === previous.hash && stored.output_ledger_hash === result.state.hash && stored.created_at === row.created_at
    && same(sourceV2Parse(stored.payload), round) && same(sourceV2Parse(stored.receipt), result.receipt) && same(sourceV2Parse(stored.provenance), provenance));
  const added = result.state.issues.slice(previous.issues.length), rows = db.prepare('SELECT * FROM book_review_issue_versions WHERE round_id=?').all(round.roundId);
  need(rows.length === added.length);
  for (const issue of added) {
    const saved = rows.find(value => value.issue_id === issue.issueId && value.version === issue.version);
    need(saved && saved.project_id === run.projectId && saved.task_id === run.taskId && saved.run_id === run.id
      && saved.round_revision === issue.roundRevision && saved.hash === issue.hash && saved.created_at === row.created_at && same(sourceV2Parse(saved.payload), issue));
  }
  return { scopeId: input.scopeId, scopeHash: input.scopeHash, batch: input.scope.batch, receipt: result.receipt };
}
