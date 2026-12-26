import { hashText } from '../../dist/core/validation.js';
import { hashNarrativeValue as hash } from '../../dist/narrative/planning.js';
import { collectBookSourceReviewCandidates } from '../../dist/book-closure/source-review-domain.js';

export const bind = scope => ({ scopeId: `source-scope-${hash(scope)}`, scopeHash: hash(scope), scope });
export function sourceInput() {
  const basisHash = hashText('冻结小说及作者材料'), text = '𠮷她必须在结尾寄信。e\u0301这一要求不能遗漏。';
  return bind({ version: 'book-source-review-scope-v1', taskId: 'source-task', basisHash, runId: 'source-run', inputLedgerHash: hashText('frozen-ledger'),
    inventoryHash: hashText('logical inventory'), physicalInventoryHash: hashText('physical inventory'), manifestHash: hashText('complete source manifest'),
    purpose: 'source-part', source: { itemId: 'author-source', contentHash: hashText(text), kind: 'author-expectation', status: 'declared',
      origin: 'author-explicit', requiresIssue: true, requiresPixels: false }, part: { partId: 'part-1', contentHash: hashText('complete physical part') },
    grants: [{ id: 'original-window', basisHash, kind: 'author-explicit', sourceId: 'original-author-source', textHash: hashText(text), start: 10, end: 10 + [...text].length, text }], dependencies: [] });
}
export function proposal(input, overrides = {}) {
  const g = input.scope.grants[0];
  return { title: '结尾寄信', question: '她是否在结尾寄信？', rationale: '作者原句提出这项要求。', criterion: 'narrative',
    evidence: [{ grantId: g.id, start: g.start, end: g.start + 2, quote: [...g.text].slice(0, 2).join('') }], ...overrides };
}
export function submission(input, overrides = {}) {
  const retainedCandidateHashes = [...new Set(input.scope.dependencies.flatMap(d => d.candidates.map(c => c.hash)))];
  const status = input.scope.source.requiresPixels || input.scope.dependencies.some(d => d.status === 'unavailable') ? 'unavailable' : 'assessed';
  return { version: 'book-source-review-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, purpose: input.scope.purpose,
    status, summary: '本次只评估所给来源。', classification: input.scope.purpose === 'source-classify' ? status === 'unavailable' ? 'unavailable'
      : retainedCandidateHashes.length ? 'issues-linked' : 'context-only' : null,
    retainedCandidateHashes, candidates: input.scope.purpose === 'source-part' && input.scope.grants.length ? [proposal(input)] : [], ...overrides };
}
export function nextInput(input, result, purpose = 'source-reduce', id = 'result-1') {
  return bind({ ...structuredClone(input.scope), purpose, part: null, dependencies: [{ resultId: id, resultHash: hash(result), purpose: result.purpose,
    status: result.status, summary: result.summary, candidates: collectBookSourceReviewCandidates(input, result) }] });
}
