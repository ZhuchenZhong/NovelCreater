import assert from 'node:assert/strict';

/** Controlled provider response using only exact inputs actually seen on the
 * wire and the current host-supplied adopted-result identity. */
export function issuePageResponse(input, history, { resolve = true } = {}) {
  assert.equal(input.scope.version, 'book-issue-review-scope-v2');
  const common = { version: 'book-issue-review-v2', scopeId: input.scopeId, scopeHash: input.scopeHash };
  if (input.scope.phase !== 'decision') return { ...common, action: 'page', status: 'ready', summary: '本页已逐字检查，后续结论由宿主按完整页记录复核。' };
  if (resolve && input.scope.navigationRound === 0) return { ...common, action: 'search', query: { query: '终于把旧信' } };
  const evidence = input.scope.evidenceResult; assert(evidence);
  const source = history.find(item => item.scopeId === evidence.scopeId); assert(source);
  const grant = source.scope.grants.find(item => !resolve || item.text.includes('终于把旧信')); assert(grant);
  const points = [...grant.text], quote = resolve ? '终于把旧信' : points.slice(0, 2).join('');
  const offset = resolve ? [...grant.text.slice(0, grant.text.indexOf(quote))].length : 0;
  return { ...common, action: 'assess', disposition: resolve ? 'resolved' : 'open',
    rationale: resolve ? '第三章的精确原文证明旧信已交还。' : '当前材料不足以认定该义务已经履行。',
    evidence: [{ scopeId: evidence.scopeId, resultId: evidence.resultId, resultHash: evidence.resultHash,
      grantId: grant.id, start: grant.start + offset, end: grant.start + offset + [...quote].length, quote }] };
}
