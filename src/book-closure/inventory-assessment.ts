import { DomainError } from '../core/domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import type { ClosureIssueVersion } from './ledger-types.js';
import type {
  ClosureInventoryAssessment, ClosureInventoryAssessmentAuthority, ClosureInventoryAssessmentAuthorityV2, ClosureInventoryAssessmentCoverage,
  ClosureInventoryAssessmentV3, ClosureInventoryAssessmentAuthorityV3,
} from './inventory-assessment-types.js';
import { validateClosureSourceReviewCoverage } from './source-review-coverage.js';
import { validateBookSourceCandidateJson } from './source-candidate-domain.js';
import { verifyBookSourceRegistration } from './source-registration-domain.js';
import type { BookSourceRegistrationMapping } from './source-registration-types.js';

export const CLOSURE_INVENTORY_ASSESSMENT_LIMITS = Object.freeze({ maxItems: 250000, maxRequiredIssues: 100000,
  maxIssuesPerItem: 128, maxAssessmentsPerReceipt: 128, maxProvidedItemsPerReceipt: 512, maxSubmissionBytes: 262144 });
const INVALID = 'INVALID_CLOSURE_INVENTORY_ASSESSMENT';
const dispositions = ['issues-linked', 'context-only', 'historical', 'unavailable'];
const origins = ['author-explicit', 'approved-design', 'inferred-from-prose', 'agent-artistic-choice'];
function check(value: unknown, code = INVALID): asserts value {
  if (!value) throw new DomainError(code, 'Source review must cover the frozen inventory without inventing or waiving obligations.');
}
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value));
  check((Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}
function text(value: unknown, max = 256): asserts value is string {
  check(typeof value === 'string' && value.trim().length && [...value].length <= max && !/[\uD800-\uDFFF\u0000]/u.test(value));
}
function hash(value: unknown): asserts value is string { check(typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)); }
function list(value: unknown, max: number): asserts value is unknown[] { check(Array.isArray(value) && value.length <= max); }
function ids(value: unknown, max: number): asserts value is string[] {
  list(value, max); for (const item of value) text(item); check(new Set(value).size === value.length);
}
export function closureInventoryAssessmentHash(value: Omit<ClosureInventoryAssessment, 'hash'>): string { return hashNarrativeValue(value); }
export function closureInventoryAssessmentV3Hash(value: Omit<ClosureInventoryAssessmentV3, 'hash'>): string { return hashNarrativeValue(value); }
export function validateClosureInventoryAssessmentV3(value: unknown): asserts value is ClosureInventoryAssessmentV3 {
  validateBookSourceCandidateJson(value);
  exact(value, ['version', 'id', 'basisHash', 'inventoryHash', 'itemId', 'contentHash', 'disposition', 'registration', 'rationale', 'hash']);
  check(value.version === 'closure-inventory-assessment-v3'); text(value.id); text(value.itemId); text(value.rationale, 2000);
  for (const key of ['basisHash', 'inventoryHash', 'contentHash', 'hash']) hash(value[key]);
  check(dispositions.includes(String(value.disposition)));
  exact(value.registration, ['rootHash', 'lastBatchHash', 'ledgerHash']); hash(value.registration.rootHash); hash(value.registration.ledgerHash);
  if (value.registration.lastBatchHash !== null) hash(value.registration.lastBatchHash);
  const { hash: _hash, ...body } = value;
  check(hashNarrativeValue(body) === value.hash, 'CLOSURE_INVENTORY_ASSESSMENT_CHANGED');
}
function isV2(authority: ClosureInventoryAssessmentAuthority): authority is ClosureInventoryAssessmentAuthorityV2 {
  return !!authority && typeof authority === 'object' && 'version' in authority && authority.version === 'closure-inventory-assessment-authority-v2';
}
function isV3(authority: ClosureInventoryAssessmentAuthority): authority is ClosureInventoryAssessmentAuthorityV3 {
  return !!authority && typeof authority === 'object' && 'version' in authority && authority.version === 'closure-inventory-assessment-authority-v3';
}
/** A commitment only; callers must validate admission and full coverage separately. */
export function closureInventoryAssessmentsHash(authority: ClosureInventoryAssessmentAuthority): string {
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  if (isV3(authority)) return hashNarrativeValue({ version: authority.version, basisHash: authority.basisHash,
    inventoryHash: authority.inventoryHash, physicalInventoryHash: authority.physicalInventoryHash,
    items: [...authority.items].sort((a, b) => compare(a.id, b.id)),
    assessments: [...authority.assessments].sort((a, b) => compare(a.itemId, b.itemId)).map(item => item.hash),
    registrations: [...authority.registrations].sort((a, b) => compare(a.root.candidateSet.basis.sourceId, b.root.candidateSet.basis.sourceId))
      .map(item => ({ rootHash: item.root.hash, batches: item.batches.map(batch => ({ scopeHash: batch.scopeHash,
        batchHash: batch.batch.hash, receiptHash: hashNarrativeValue(batch.receipt) })) })), sourceReviewHash: hashNarrativeValue(authority.sourceReview) });
  const common = { basisHash: authority.basisHash, inventoryHash: authority.inventoryHash,
    items: [...authority.items].sort((a, b) => compare(a.id, b.id)),
    requiredIssues: [...authority.requiredIssues].sort((a, b) => compare(a.issueId, b.issueId)),
    assessments: [...authority.assessments].sort((a, b) => compare(a.itemId, b.itemId)).map(item => item.hash) };
  return hashNarrativeValue(isV2(authority) ? { ...common, version: authority.version, physicalInventoryHash: authority.physicalInventoryHash,
    sourceReviewHash: hashNarrativeValue(authority.sourceReview) } : common);
}

/** Validates structural coverage and the host's evidence commitments, not transport
 * or whether a literary judgment is true. issueHeads must be the current heads of
 * an already validated ledger; the closure gate supplies them itself.
 */
export function validateClosureInventoryAssessments(
  authority: ClosureInventoryAssessmentAuthority, basisHash: string, issueHeads: ReadonlyMap<string, ClosureIssueVersion>,
): ClosureInventoryAssessmentCoverage {
  if (isV3(authority)) return validateV3(authority, basisHash, issueHeads);
  exact(authority, isV2(authority) ? ['version', 'basisHash', 'inventoryHash', 'physicalInventoryHash', 'sourceReview', 'items', 'requiredIssues', 'assessments', 'receipts']
    : ['basisHash', 'inventoryHash', 'items', 'requiredIssues', 'assessments', 'receipts']);
  hash(basisHash); hash(authority.inventoryHash); check(authority.basisHash === basisHash, 'CLOSURE_BASIS_CHANGED');
  list(authority.items, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxItems);
  list(authority.requiredIssues, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxRequiredIssues);
  list(authority.assessments, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxItems);
  list(authority.receipts, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxItems);
  const memberships = new Map<string, Set<string>>();
  const includesItem = (issueId: string, itemId: string): boolean => {
    const head = issueHeads.get(issueId); if (!head) return false;
    let members = memberships.get(issueId);
    if (!members) { members = new Set(head.inventoryItemIds); memberships.set(issueId, members); }
    return members.has(itemId);
  };
  const required = new Map<string, string>();
  for (const issue of authority.requiredIssues) {
    exact(issue, ['issueId', 'origin', 'reviewMode']); text(issue.issueId);
    check(origins.includes(issue.origin) && ['narrative', 'unsupported'].includes(issue.reviewMode) && !required.has(issue.issueId));
    required.set(issue.issueId, issue.origin);
    const head = issueHeads.get(issue.issueId);
    check(head && head.mandatory && head.origin === issue.origin, 'CLOSURE_AUTHOR_REQUIREMENT');
    if (issue.reviewMode === 'unsupported') check(head.disposition === 'unavailable', 'CLOSURE_REVIEW_PROOF_UNSUPPORTED');
  }
  const items = new Map<string, ClosureInventoryAssessmentAuthorityV2['items'][number]>(), assignedRequirements = new Set<string>();
  for (const item of authority.items) {
    exact(item, ['id', 'contentHash', 'requiresIssue', 'requiredIssueIds']); text(item.id); hash(item.contentHash);
    check(typeof item.requiresIssue === 'boolean' && !items.has(item.id));
    ids(item.requiredIssueIds, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxIssuesPerItem);
    check(item.requiresIssue || item.requiredIssueIds.length === 0);
    if (item.requiresIssue) check(item.requiredIssueIds.length > 0, 'CLOSURE_AUTHOR_REQUIREMENT');
    for (const issueId of item.requiredIssueIds) {
      check(required.has(issueId) && includesItem(issueId, item.id), 'CLOSURE_AUTHOR_REQUIREMENT');
      assignedRequirements.add(issueId);
    }
    items.set(item.id, item);
  }
  check([...required.keys()].every(issueId => assignedRequirements.has(issueId)), 'CLOSURE_AUTHOR_REQUIREMENT');
  const byHash = new Map<string, ClosureInventoryAssessment>(), byItem = new Map<string, ClosureInventoryAssessment>(), assessmentIds = new Set<string>();
  for (const assessment of authority.assessments) {
    exact(assessment, ['id', 'basisHash', 'inventoryHash', 'itemId', 'contentHash', 'disposition', 'issueIds', 'rationale', 'hash']);
    text(assessment.id); text(assessment.itemId); hash(assessment.contentHash); hash(assessment.hash); text(assessment.rationale, 2000);
    check(assessment.basisHash === basisHash && assessment.inventoryHash === authority.inventoryHash, 'CLOSURE_BASIS_CHANGED');
    check(dispositions.includes(assessment.disposition)); ids(assessment.issueIds, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxIssuesPerItem);
    const { hash: _hash, ...content } = assessment;
    check(closureInventoryAssessmentHash(content) === assessment.hash, 'CLOSURE_INVENTORY_ASSESSMENT_CHANGED');
    check(!assessmentIds.has(assessment.id) && !byHash.has(assessment.hash) && !byItem.has(assessment.itemId), 'CLOSURE_INVENTORY_ASSESSMENT_CHANGED');
    const item = items.get(assessment.itemId);
    check(item && item.contentHash === assessment.contentHash, 'CLOSURE_INVENTORY_CHANGED');
    if (assessment.disposition === 'issues-linked') check(assessment.issueIds.length > 0);
    if (assessment.disposition === 'context-only' || assessment.disposition === 'historical') check(assessment.issueIds.length === 0);
    for (const issueId of assessment.issueIds) check(includesItem(issueId, item.id), 'CLOSURE_INVENTORY_ISSUE_CHANGED');
    if (item.requiresIssue) check(assessment.disposition === 'issues-linked'
      && item.requiredIssueIds.every(issueId => assessment.issueIds.includes(issueId)), 'CLOSURE_AUTHOR_REQUIREMENT');
    assessmentIds.add(assessment.id); byHash.set(assessment.hash, assessment); byItem.set(assessment.itemId, assessment);
  }
  const receipts = new Set<string>(), admitted = new Set<string>();
  if (isV2(authority)) {
    hash(authority.physicalInventoryHash); exact(authority.sourceReview, ['manifest', 'graph', 'proofs']);
    const { manifest, graph, proofs } = authority.sourceReview;
    check(manifest.inventoryHash === authority.inventoryHash && manifest.physicalInventoryHash === authority.physicalInventoryHash, 'CLOSURE_INVENTORY_CHANGED');
    const coverage = validateClosureSourceReviewCoverage(manifest, basisHash, graph, proofs);
    const reviewed = new Map(coverage.items.map(item => [item.itemId, item]));
    check(manifest.items.length === items.size && manifest.items.every(item => items.get(item.itemId)?.contentHash === item.contentHash), 'CLOSURE_INVENTORY_CHANGED');
    const pixelsRequired = new Set(manifest.items.filter(item => item.requiresPixels).map(item => item.itemId));
    for (const receipt of authority.receipts) {
      exact(receipt, ['version', 'id', 'basisHash', 'inventoryHash', 'physicalInventoryHash', 'kind', 'status', 'submissionHash', 'assessmentHashes', 'sourceReviews']);
      check(receipt.version === 'closure-inventory-assessment-receipt-v2'); text(receipt.id); hash(receipt.submissionHash);
      check(!receipts.has(receipt.id)); receipts.add(receipt.id);
      check(receipt.basisHash === basisHash && receipt.inventoryHash === authority.inventoryHash
        && receipt.physicalInventoryHash === authority.physicalInventoryHash, 'CLOSURE_BASIS_CHANGED');
      check(receipt.kind === 'assessment' && receipt.status === 'valid', 'CLOSURE_INVENTORY_ASSESSMENT_REQUIRED');
      ids(receipt.assessmentHashes, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxAssessmentsPerReceipt); check(receipt.assessmentHashes.length > 0);
      list(receipt.sourceReviews, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxProvidedItemsPerReceipt);
      const supplied = new Set<string>();
      for (const source of receipt.sourceReviews) {
        exact(source, ['itemId', 'contentHash', 'rootId', 'rootHash', 'coverageHash']); text(source.itemId); hash(source.contentHash);
        text(source.rootId); hash(source.rootHash); hash(source.coverageHash);
        const verified = reviewed.get(source.itemId);
        check(verified && !supplied.has(source.itemId) && verified.contentHash === source.contentHash && verified.rootId === source.rootId
          && verified.rootHash === source.rootHash && verified.coverageHash === source.coverageHash, 'CLOSURE_INVENTORY_SOURCE_NOT_PROVIDED'); supplied.add(source.itemId);
      }
      const batch: ClosureInventoryAssessment[] = [];
      for (const assessmentHash of receipt.assessmentHashes) {
        hash(assessmentHash); const assessment = byHash.get(assessmentHash);
        check(assessment && !admitted.has(assessmentHash), 'CLOSURE_INVENTORY_ASSESSMENT_CHANGED');
        check(supplied.has(assessment.itemId), 'CLOSURE_INVENTORY_SOURCE_NOT_PROVIDED');
        check(!pixelsRequired.has(assessment.itemId) || assessment.disposition === 'unavailable', 'CLOSURE_SOURCE_PIXELS_NOT_REVIEWED');
        admitted.add(assessmentHash); batch.push(assessment);
      }
      check(Buffer.byteLength(JSON.stringify(batch), 'utf8') <= CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxSubmissionBytes);
    }
  } else for (const receipt of authority.receipts) {
    exact(receipt, ['id', 'basisHash', 'inventoryHash', 'kind', 'status', 'submissionHash', 'assessmentHashes', 'providedItems']);
    text(receipt.id); hash(receipt.submissionHash); check(!receipts.has(receipt.id)); receipts.add(receipt.id);
    check(receipt.basisHash === basisHash && receipt.inventoryHash === authority.inventoryHash, 'CLOSURE_BASIS_CHANGED');
    check(receipt.kind === 'assessment' && receipt.status === 'valid', 'CLOSURE_INVENTORY_ASSESSMENT_REQUIRED');
    ids(receipt.assessmentHashes, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxAssessmentsPerReceipt);
    check(receipt.assessmentHashes.length > 0);
    list(receipt.providedItems, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxProvidedItemsPerReceipt);
    const provided = new Map<string, string>();
    for (const source of receipt.providedItems) {
      exact(source, ['itemId', 'contentHash']); text(source.itemId); hash(source.contentHash);
      check(!provided.has(source.itemId) && items.get(source.itemId)?.contentHash === source.contentHash, 'CLOSURE_INVENTORY_CHANGED');
      provided.set(source.itemId, source.contentHash);
    }
    const batch: ClosureInventoryAssessment[] = [];
    for (const assessmentHash of receipt.assessmentHashes) {
      hash(assessmentHash); const assessment = byHash.get(assessmentHash);
      check(assessment && !admitted.has(assessmentHash), 'CLOSURE_INVENTORY_ASSESSMENT_CHANGED');
      check(provided.get(assessment.itemId) === assessment.contentHash, 'CLOSURE_INVENTORY_SOURCE_NOT_PROVIDED');
      admitted.add(assessmentHash); batch.push(assessment);
    }
    check(Buffer.byteLength(JSON.stringify(batch), 'utf8') <= CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxSubmissionBytes);
  }
  check(byItem.size === items.size && [...items.keys()].every(itemId => byItem.has(itemId)), 'CLOSURE_INVENTORY_INCOMPLETE');
  check(admitted.size === byHash.size, 'CLOSURE_INVENTORY_ASSESSMENT_REQUIRED');
  check(!authority.assessments.some(item => item.disposition === 'unavailable'), 'CLOSURE_INVENTORY_UNAVAILABLE');
  return { inventoryHash: authority.inventoryHash, itemIds: [...items.keys()].sort(),
    assessmentsHash: closureInventoryAssessmentsHash(authority) };
}

/** V3 keeps each mapping batch bounded while deriving complete requirement
 * policy on the host. No model is asked to echo a cumulative issue-ID list. */
function validateV3(authority: ClosureInventoryAssessmentAuthorityV3, basisHash: string,
  issueHeads: ReadonlyMap<string, ClosureIssueVersion>): ClosureInventoryAssessmentCoverage {
  exact(authority, ['version', 'basisHash', 'inventoryHash', 'physicalInventoryHash', 'sourceReview', 'items', 'assessments', 'registrations', 'receipts']);
  hash(basisHash); hash(authority.inventoryHash); hash(authority.physicalInventoryHash);
  check(authority.basisHash === basisHash, 'CLOSURE_BASIS_CHANGED');
  list(authority.items, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxItems);
  list(authority.assessments, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxItems);
  list(authority.registrations, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxItems);
  list(authority.receipts, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxItems);
  const items = new Map<string, ClosureInventoryAssessmentAuthorityV3['items'][number]>();
  for (const item of authority.items) {
    exact(item, ['id', 'contentHash', 'requiresIssue']); text(item.id); hash(item.contentHash);
    check(typeof item.requiresIssue === 'boolean' && !items.has(item.id)); items.set(item.id, item);
  }
  exact(authority.sourceReview, ['manifest', 'graph', 'proofs']);
  const { manifest, graph, proofs } = authority.sourceReview;
  check(manifest.inventoryHash === authority.inventoryHash && manifest.physicalInventoryHash === authority.physicalInventoryHash
    && manifest.items.length === items.size && manifest.items.every(item => items.get(item.itemId)?.contentHash === item.contentHash), 'CLOSURE_INVENTORY_CHANGED');
  const coverage = validateClosureSourceReviewCoverage(manifest, basisHash, graph, proofs);
  const reviewed = new Map(coverage.items.map(item => [item.itemId, item]));
  const sourceNodes = new Map(graph.nodes.map(node => [node.id, node])), sourceProofs = new Map(proofs.map(proof => [proof.id, proof]));
  const reviewedImages = new Map<string, string>();
  for (const node of graph.nodes) {
    const proof = sourceProofs.get(node.receiptId);
    if (node.kind === 'leaf' && proof?.visual) reviewedImages.set(node.itemId, hashNarrativeValue(proof.visual.image));
  }
  const registrations = new Map<string, { value: ClosureInventoryAssessmentAuthorityV3['registrations'][number];
    completion: ClosureInventoryAssessmentV3['registration']; issueIds: Set<string> }>();
  const policies = new Map<string, BookSourceRegistrationMapping>();
  let contextHash: string | null = null;
  for (const registration of authority.registrations) {
    exact(registration, ['root', 'batches']);
    const completion = verifyBookSourceRegistration(registration.root, registration.batches, issueHeads);
    const basis = registration.root.candidateSet.basis, item = items.get(basis.sourceId);
    check(basis.basisHash === basisHash && basis.inventoryHash === authority.inventoryHash
      && basis.physicalInventoryHash === authority.physicalInventoryHash && basis.manifestHash === manifest.hash, 'CLOSURE_BASIS_CHANGED');
    const currentContext = hashNarrativeValue({ projectId: basis.projectId, taskId: basis.taskId, runId: basis.runId });
    check(contextHash === null || contextHash === currentContext, 'CLOSURE_BASIS_CHANGED'); contextHash = currentContext;
    check(item && item.contentHash === basis.sourceHash && !registrations.has(item.id), 'CLOSURE_INVENTORY_CHANGED');
    const reviewedRoot = reviewed.get(item.id), sourceNode = sourceNodes.get(reviewedRoot?.rootId ?? '');
    const sourceProof = sourceProofs.get(sourceNode?.receiptId ?? '');
    check(sourceProof && sourceProof.assessmentId === registration.root.classification.resultId
      && sourceProof.assessmentHash === registration.root.classification.resultHash
      && sourceProof.submissionHash === registration.root.classification.resultHash, 'CLOSURE_INVENTORY_ASSESSMENT_CHANGED');
    const issueIds = new Set<string>();
    for (const batch of registration.batches) for (const mapping of batch.batch.mappings) {
      if (mapping.visualRequirement) {
        const requirement = mapping.visualRequirement, visualItem = items.get(requirement.sourceId);
        check(visualItem?.contentHash === requirement.sourceHash && visualItem.requiresIssue
          && reviewed.get(requirement.sourceId)?.pixelsReviewed && reviewedImages.get(requirement.sourceId) === hashNarrativeValue(requirement.image),
        'CLOSURE_INVENTORY_ISSUE_CHANGED');
      }
      const old = policies.get(mapping.issueId);
      check(!old || old.origin === mapping.origin && old.mandatory === mapping.mandatory && old.reviewMode === mapping.reviewMode
        && old.inventoryMembershipHash === mapping.inventoryMembershipHash && old.visualRequirement?.hash === mapping.visualRequirement?.hash, 'CLOSURE_INVENTORY_ISSUE_CHANGED');
      policies.set(mapping.issueId, mapping); issueIds.add(mapping.issueId);
    }
    registrations.set(item.id, { value: registration, completion, issueIds });
  }
  check(registrations.size === items.size, 'CLOSURE_INVENTORY_INCOMPLETE');
  const required = [...policies.values()].filter(item => item.mandatory);
  check(required.length <= CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxRequiredIssues);
  // Every current mandatory issue must have an actual producer registration.
  // A later parent proposal may cite earlier child sources; those historical
  // classifications cannot be rewritten to claim they already saw that issue.
  for (const head of issueHeads.values()) if (head.mandatory)
    check(policies.get(head.issueId)?.mandatory, 'CLOSURE_AUTHOR_REQUIREMENT');
  const requiredCounts = new Map<string, number>();
  for (const policy of required) {
    const head = issueHeads.get(policy.issueId)!;
    for (const itemId of head.inventoryItemIds) check(items.has(itemId), 'CLOSURE_INVENTORY_ISSUE_CHANGED');
  }
  for (const [itemId, registration] of registrations) {
    const ownRequirements = registration.value.root.requiredIssueCount;
    if (ownRequirements > 0) check(items.get(itemId)!.requiresIssue, 'CLOSURE_AUTHOR_REQUIREMENT');
    requiredCounts.set(itemId, ownRequirements);
  }
  const byHash = new Map<string, ClosureInventoryAssessmentV3>(), byItem = new Map<string, ClosureInventoryAssessmentV3>(), assessmentIds = new Set<string>();
  for (const assessment of authority.assessments) {
    validateClosureInventoryAssessmentV3(assessment);
    check(assessment.basisHash === basisHash && assessment.inventoryHash === authority.inventoryHash, 'CLOSURE_BASIS_CHANGED');
    const item = items.get(assessment.itemId), registration = registrations.get(assessment.itemId);
    check(item && registration && item.contentHash === assessment.contentHash, 'CLOSURE_INVENTORY_CHANGED');
    check(hashNarrativeValue(assessment.registration) === hashNarrativeValue(registration.completion), 'CLOSURE_INVENTORY_ASSESSMENT_CHANGED');
    check(!assessmentIds.has(assessment.id) && !byHash.has(assessment.hash) && !byItem.has(assessment.itemId), 'CLOSURE_INVENTORY_ASSESSMENT_CHANGED');
    if (assessment.disposition === 'issues-linked') check(registration.value.root.issueCount > 0);
    if (assessment.disposition === 'context-only' || assessment.disposition === 'historical') check(registration.value.root.mappingCount === 0);
    if (item.requiresIssue) check(assessment.disposition === 'issues-linked' && (requiredCounts.get(item.id) ?? 0) > 0, 'CLOSURE_AUTHOR_REQUIREMENT');
    assessmentIds.add(assessment.id); byHash.set(assessment.hash, assessment); byItem.set(item.id, assessment);
  }
  const receipts = new Set<string>(), admitted = new Set<string>();
  const pixelsRequired = new Set(manifest.items.filter(item => item.requiresPixels).map(item => item.itemId));
  for (const receipt of authority.receipts) {
    exact(receipt, ['version', 'id', 'basisHash', 'inventoryHash', 'physicalInventoryHash', 'kind', 'status', 'submissionHash', 'assessmentHashes', 'sourceReviews']);
    check(receipt.version === 'closure-inventory-assessment-receipt-v2'); text(receipt.id); hash(receipt.submissionHash);
    check(!receipts.has(receipt.id)); receipts.add(receipt.id);
    check(receipt.basisHash === basisHash && receipt.inventoryHash === authority.inventoryHash
      && receipt.physicalInventoryHash === authority.physicalInventoryHash, 'CLOSURE_BASIS_CHANGED');
    check(receipt.kind === 'assessment' && receipt.status === 'valid', 'CLOSURE_INVENTORY_ASSESSMENT_REQUIRED');
    ids(receipt.assessmentHashes, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxAssessmentsPerReceipt); check(receipt.assessmentHashes.length > 0);
    list(receipt.sourceReviews, CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxProvidedItemsPerReceipt);
    const supplied = new Set<string>();
    for (const source of receipt.sourceReviews) {
      exact(source, ['itemId', 'contentHash', 'rootId', 'rootHash', 'coverageHash']); text(source.itemId); hash(source.contentHash);
      text(source.rootId); hash(source.rootHash); hash(source.coverageHash);
      const verified = reviewed.get(source.itemId);
      check(verified && !supplied.has(source.itemId) && verified.contentHash === source.contentHash && verified.rootId === source.rootId
        && verified.rootHash === source.rootHash && verified.coverageHash === source.coverageHash, 'CLOSURE_INVENTORY_SOURCE_NOT_PROVIDED'); supplied.add(source.itemId);
    }
    const batch: ClosureInventoryAssessmentV3[] = [];
    for (const assessmentHash of receipt.assessmentHashes) {
      hash(assessmentHash); const assessment = byHash.get(assessmentHash);
      check(assessment && !admitted.has(assessmentHash), 'CLOSURE_INVENTORY_ASSESSMENT_CHANGED');
      check(supplied.has(assessment.itemId), 'CLOSURE_INVENTORY_SOURCE_NOT_PROVIDED');
      check(receipt.submissionHash === registrations.get(assessment.itemId)!.value.root.classification.resultHash, 'CLOSURE_INVENTORY_ASSESSMENT_CHANGED');
      check(!pixelsRequired.has(assessment.itemId) || assessment.disposition === 'unavailable'
        || reviewed.get(assessment.itemId)?.pixelsReviewed === true, 'CLOSURE_SOURCE_PIXELS_NOT_REVIEWED');
      admitted.add(assessmentHash); batch.push(assessment);
    }
    check(Buffer.byteLength(JSON.stringify(batch), 'utf8') <= CLOSURE_INVENTORY_ASSESSMENT_LIMITS.maxSubmissionBytes);
  }
  check(byItem.size === items.size && [...items.keys()].every(itemId => byItem.has(itemId)), 'CLOSURE_INVENTORY_INCOMPLETE');
  check(admitted.size === byHash.size, 'CLOSURE_INVENTORY_ASSESSMENT_REQUIRED');
  check(!authority.assessments.some(item => item.disposition === 'unavailable'), 'CLOSURE_INVENTORY_UNAVAILABLE');
  return { inventoryHash: authority.inventoryHash, itemIds: [...items.keys()].sort(), assessmentsHash: closureInventoryAssessmentsHash(authority) };
}
