import { hashNarrativeValue as hash } from '../../dist/narrative/planning.js';
import { closureInventoryAssessmentHash } from '../../dist/book-closure/inventory-assessment.js';
export { closureInventoryAssessmentsHash as sourceAssessmentsHash } from '../../dist/book-closure/inventory-assessment.js';

/** Synthetic host-admitted proof for domain tests; this never claims real model delivery. */
export function sourceAssessmentsFor(state, inventoryItemIds) {
  const basisHash = state.basisHash, heads = new Map(state.issues.map(issue => [issue.issueId, issue])), byItem = new Map();
  for (const issue of heads.values()) for (const itemId of issue.inventoryItemIds) {
    const linked = byItem.get(itemId) ?? []; linked.push(issue); byItem.set(itemId, linked);
  }
  const items = inventoryItemIds.map(id => {
    const requiredIssueIds = (byItem.get(id) ?? []).filter(issue => issue.mandatory).map(issue => issue.issueId);
    return { id, contentHash: hash({ originalSource: id }), requiresIssue: requiredIssueIds.length > 0, requiredIssueIds };
  });
  const inventoryHash = hash(items), includedRequirements = new Set(items.flatMap(item => item.requiredIssueIds));
  const requiredIssues = [...heads.values()].filter(issue => includedRequirements.has(issue.issueId)).map(({ issueId, origin }) => ({ issueId, origin, reviewMode: 'narrative' }));
  const assessments = items.map(item => {
    const issueIds = (byItem.get(item.id) ?? []).map(issue => issue.issueId);
    const content = { id: `assessment-${item.id}`, basisHash, inventoryHash, itemId: item.id, contentHash: item.contentHash,
      disposition: issueIds.length ? 'issues-linked' : 'context-only', issueIds, rationale: 'Fixture assessment of this exact complete source item.' };
    return { ...content, hash: closureInventoryAssessmentHash(content) };
  });
  const receipts = [];
  for (let offset = 0; offset < assessments.length; offset += 100) {
    const batch = assessments.slice(offset, offset + 100);
    receipts.push({ id: `source-receipt-${offset}`, basisHash, inventoryHash, kind: 'assessment', status: 'valid',
      submissionHash: hash({ syntheticRawAssessment: batch }), assessmentHashes: batch.map(item => item.hash),
      providedItems: batch.map(({ itemId, contentHash }) => ({ itemId, contentHash })) });
  }
  return { basisHash, inventoryHash, items, requiredIssues, assessments, receipts };
}
