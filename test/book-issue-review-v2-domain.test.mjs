import assert from 'node:assert/strict';
import test from 'node:test';
import { Value } from 'typebox/value';
import { hashText } from '../dist/core/validation.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { closureIssueHash } from '../dist/book-closure/ledger.js';
import { compileBookIssueOriginals, verifyBookIssueOriginals, compileBookIssueNavigation, buildBookIssueReviewV2Input,
  buildBookIssueReviewV2Packet, validateBookIssueReviewV2Input, validateBookIssueReviewV2Submission, bookIssueReviewV2Schema, bookIssueReviewVisualSchema } from '../dist/book-closure/issue-review-v2-domain.js';
import { validateBookIssueReviewInput, validateBookIssueReviewSubmission } from '../dist/book-closure/issue-review-domain.js';

const code = expected => error => error?.code === expected;
function fixture(question = '她的寄信承诺是否履行？') {
  const basis = { projectId: 'project', taskId: 'task', runId: 'run', basisHash: hashText('整部冻结原稿'), inputLedgerHash: hashText('实际账本前缀') };
  const quote = '𠮷她承诺寄信。e\u0301', grant = { id: 'reresolved-original', basisHash: basis.basisHash, kind: 'prose', sourceId: 'chapter-3',
    textHash: hashText('全部章节原文'), start: 12, end: 12 + [...quote].length, text: quote };
  const body = { issueId: '议题 带历史空格', version: 1, previousHash: null, roundRevision: 1, origin: 'inferred-from-prose', mandatory: false,
    inventoryItemIds: [], title: '寄信', question, disposition: 'open', rationale: '保留实际承诺。',
    evidence: [{ grantId: 'old-grant', sourceId: grant.sourceId, textHash: grant.textHash, kind: grant.kind, start: grant.start, end: grant.end, quote }], supersededBy: null };
  const issue = { ...body, hash: closureIssueHash(body) }, originals = compileBookIssueOriginals(basis, issue, [grant]);
  return { basis, grant, issue, originals };
}
const receipt = (index = 0, status = 'ready') => ({ scopeId: `actual-scope-${index}`, resultId: `actual-result-${index}`, resultHash: hashText(`actual-result-${index}`),
  requestId: `actual-request-${index}`, summary: '保留前页实际复核结果。', pageStatus: status });
function inputFor(f, index = 0, overrides = {}) {
  const originals = f.originals.commitment, item = f.originals.pages[index];
  return buildBookIssueReviewV2Input({ version: 'book-issue-review-scope-v2', ...f.basis, issue: originals.issue, phase: 'original-page', originals,
    page: item.page, grants: item.grants, previousResult: index ? receipt(index - 1) : null, evidenceResult: null,
    coverage: { version: 'book-issue-review-coverage-v1', originalsHash: originals.hash, originalPageCount: originals.pageCount,
      adoptedOriginalPages: index, originalResultSetHash: hash([]), pendingCount: 0, pendingHash: hash([]), unavailableCount: 0,
      navigationPageCount: 0, adoptedNavigationPages: 0, navigationResultSetHash: hash([]) },
    focus: null, navigation: null, navigationRound: 0, ...overrides });
}
function decision(f, extra = {}) {
  const last = f.originals.pages.at(-1), base = inputFor(f).scope;
  const { summary: _summary, pageStatus: _status, ...evidenceResult } = receipt(last.page.index);
  return buildBookIssueReviewV2Input({ ...base, phase: 'decision', page: null, grants: last.grants, previousResult: receipt(last.page.index),
    evidenceResult, coverage: { ...base.coverage, adoptedOriginalPages: f.originals.commitment.pageCount }, ...extra });
}
function submit(input, value) { return { version: 'book-issue-review-v2', scopeId: input.scopeId, scopeHash: input.scopeHash, ...value }; }
function assess(input, disposition = 'open') {
  const g = input.scope.grants[0], prior = input.scope.evidenceResult;
  return submit(input, { action: 'assess', disposition, rationale: '依据实际交付引文保留结论。', evidence: [{ scopeId: prior.scopeId, resultId: prior.resultId,
    resultHash: prior.resultHash, grantId: g.id, start: g.start, end: g.start + 2, quote: [...g.text].slice(0, 2).join('') }] });
}
function readResult(f, text, index = 0) {
  const grant = { ...f.grant, id: `read-window-${index}`, sourceId: `chapter-${index + 1}`, textHash: hashText(text), start: 37, end: 37 + [...text].length, text };
  const body = { version: 'book-review-evidence-read-v1', taskId: f.basis.taskId, basisHash: f.basis.basisHash, manifestHash: hashText('actual-manifest'),
    windows: [{ chapter: index + 1, canonRevision: 3, grant }] };
  return { ...body, hash: hash(body) };
}

test('explicit visual issue assessment binds author requirement and maps matches/conflicts/unclear without upgrading legacy scopes', () => {
  const f = fixture(); f.issue.origin = 'author-explicit'; f.issue.mandatory = true;
  const { hash: _hash, ...body } = f.issue; f.issue.hash = closureIssueHash(body);
  f.originals = compileBookIssueOriginals(f.basis, f.issue, [f.grant]);
  const requirementBody = { version: 'book-visual-requirement-v1', sourceId: 'image-source', sourceHash: hash('image-source'),
    image: { version: 'book-source-image-v1', source: { materialId: 'image-material', version: 1, hash: hash('image-material') }, artifactHash: hash('image-artifact'),
      view: { hash: hash('png'), bytes: 80, mimeType: 'image/png', width: 8, height: 8, colourSpace: 'srgb', bitDepth: 8 } },
    author: { purpose: 'requirement', reference: { target: 'character', description: '人物必须穿蓝衣。', focus: ['衣着'] } } };
  const visualRequirement = { ...requirementBody, hash: hash(requirementBody) }, input = decision(f, { visualRequirement }), old = decision(f);
  for (const [relation, disposition] of [['matches', 'resolved'], ['conflicts', 'open'], ['unclear', 'unavailable']]) {
    const output = { ...assess(input, disposition), visualAssessment: { requirementHash: visualRequirement.hash, observation: '根据实际图片和正文逐项比较衣着。', relation } };
    assert.deepEqual(validateBookIssueReviewV2Submission(output, input), output); assert(Value.Check(bookIssueReviewVisualSchema, output));
    assert.equal(Value.Check(bookIssueReviewV2Schema, output), false, 'historical tool schema remains unchanged');
    const missing = { ...output }; delete missing.visualAssessment; assert.throws(() => validateBookIssueReviewV2Submission(missing, input));
    assert.throws(() => validateBookIssueReviewV2Submission({ ...output, disposition: disposition === 'open' ? 'resolved' : 'open' }, input));
    assert.throws(() => validateBookIssueReviewV2Submission({ ...output, visualAssessment: { ...output.visualAssessment, requirementHash: hash('other') } }, input));
    assert.throws(() => validateBookIssueReviewV2Submission({ ...output, scopeId: old.scopeId, scopeHash: old.scopeHash }, old));
  }
  const blocked = decision(f, { visualRequirement, coverage: { ...input.scope.coverage, unavailableCount: 1 } });
  assert.throws(() => validateBookIssueReviewV2Submission({ ...assess(blocked, 'resolved'), visualAssessment: {
    requirementHash: visualRequirement.hash, observation: '不能用当前页覆盖先前无法核验。', relation: 'matches' } }, blocked));
  assert.throws(() => decision(f, { visualRequirement, reviewMode: 'unsupported' }));
  const page = inputFor(f, 0, { visualRequirement });
  assert.throws(() => validateBookIssueReviewV2Submission({ ...submit(page, { action: 'page', status: 'ready', summary: '读页。' }),
    visualAssessment: { requirementHash: visualRequirement.hash, observation: '过早关闭。', relation: 'matches' } }, page));
});

test('V2 retains a legal 50000-Chinese-code-point issue and its complete original quotes in bounded inputs', () => {
  const f = fixture('中'.repeat(49998) + '𠮷终'), documents = f.originals.pages.filter(item => item.page.kind === 'issue-document');
  assert.ok(Buffer.byteLength(JSON.stringify(f.issue)) > 120000);
  assert.deepEqual(JSON.parse(documents.map(item => item.page.page.text).join('')), f.issue);
  assert.deepEqual(f.originals.pages.filter(item => item.page.kind === 'original-grants').flatMap(item => item.grants), [f.grant]);
  verifyBookIssueOriginals(f.basis, f.issue, [f.grant], f.originals.commitment, f.originals.pages);
  for (const [index] of f.originals.pages.entries()) {
    const input = inputFor(f, index), packet = buildBookIssueReviewV2Packet(input);
    validateBookIssueReviewInput(input); assert.ok([...packet.text].length <= 60000); assert.ok(Buffer.byteLength(packet.text) <= 120000);
    assert.deepEqual(validateBookIssueReviewV2Submission(submit(input, { action: 'page', status: 'ready', summary: '完整阅读本页。' }), input).status, 'ready');
  }
  const changed = structuredClone(f.originals); changed.pages[0].page.page.text += '删改';
  assert.throws(() => verifyBookIssueOriginals(f.basis, f.issue, [f.grant], changed.commitment, changed.pages));
  assert.throws(() => verifyBookIssueOriginals(f.basis, f.issue, [f.grant], f.originals.commitment, f.originals.pages.slice(1)));
  const other = { ...f.grant, text: '伪'.repeat([...f.grant.text].length) };
  assert.throws(() => compileBookIssueOriginals(f.basis, f.issue, [other]));
});

test('actual navigation windows are continuously split for escaping and non-BMP bytes without changing their originals', () => {
  const f = fixture(), { summary: _summary, pageStatus: _status, ...command } = receipt();
  const originals = [readResult(f, '𠮷'.repeat(8000)), readResult(f, '\u0001'.repeat(7999) + '终', 1)], frozen = structuredClone(originals);
  const compiled = compileBookIssueNavigation(f.basis, command, 'read', originals);
  assert.ok(compiled.pages.length > 2); assert.equal(compiled.commitment.resultHash, hash(originals)); assert.deepEqual(originals, frozen);
  for (const original of originals) {
    const g = original.windows[0].grant, segments = compiled.pages.flatMap(item => item.grants).filter(item => item.sourceId === g.sourceId);
    assert.equal(segments.map(item => item.text).join(''), g.text);
    let next = g.start; for (const segment of segments) { assert.equal(segment.start, next); assert.equal(segment.textHash, g.textHash); next = segment.end; }
    assert.equal(next, g.end);
  }
  for (const [index, item] of compiled.pages.entries()) {
    assert.ok([...JSON.stringify(item)].length <= 12000); assert.ok(Buffer.byteLength(JSON.stringify(item)) <= 32000);
    const base = decision(f).scope;
    const input = buildBookIssueReviewV2Input({ ...base, phase: 'navigation-page', navigation: compiled.commitment, navigationRound: 1, evidenceResult: null,
      page: item.page, grants: item.grants, coverage: { ...base.coverage, navigationPageCount: compiled.pages.length, adoptedNavigationPages: index } });
    assert.ok(Buffer.byteLength(buildBookIssueReviewV2Packet(input).text) <= 120000);
    assert.throws(() => validateBookIssueReviewV2Submission(submit(input, { action: 'page', status: 'needs-evidence', summary: '缺页。' }), input));
  }
});

test('missing original or navigation coverage cannot become a decision; pending and unavailable cannot be erased by final prose', () => {
  const f = fixture(), complete = decision(f), base = complete.scope;
  assert.throws(() => buildBookIssueReviewV2Input({ ...base, coverage: { ...base.coverage, adoptedOriginalPages: base.originals.pageCount - 1 } }));
  assert.throws(() => buildBookIssueReviewV2Input({ ...base, coverage: { ...base.coverage, navigationPageCount: 2, adoptedNavigationPages: 1 } }));
  const pending = decision(f, { coverage: { ...base.coverage, pendingCount: 1 }, focus: { originalPageIndex: 0, lastResult: receipt(0, 'needs-evidence') } });
  assert.throws(() => validateBookIssueReviewV2Submission(assess(pending, 'resolved'), pending), code('BOOK_ISSUE_REVIEW_PENDING_EVIDENCE'));
  assert.doesNotThrow(() => validateBookIssueReviewV2Submission(assess(pending), pending));
  const unavailable = decision(f, { coverage: { ...base.coverage, unavailableCount: 1 } });
  for (const disposition of ['open', 'resolved', 'deliberately-open', 'not-an-obligation'])
    assert.throws(() => validateBookIssueReviewV2Submission(assess(unavailable, disposition), unavailable), code('BOOK_ISSUE_REVIEW_UNAVAILABLE'));
  assert.doesNotThrow(() => validateBookIssueReviewV2Submission(assess(unavailable, 'unavailable'), unavailable));
  const reopened = decision(f, { coverage: { ...base.coverage, pendingCount: 1, unavailableCount: 1 }, focus: { originalPageIndex: 0, lastResult: receipt(0, 'unavailable') } });
  assert.doesNotThrow(() => validateBookIssueReviewV2Submission(assess(reopened, 'unavailable'), reopened));
});

test('only decision navigates or revisits, the active navigation budget is unchanged, and evidence references retain real page identities', () => {
  const f = fixture(), page = inputFor(f), input = decision(f), good = assess(input);
  assert.throws(() => validateBookIssueReviewV2Submission(submit(page, { action: 'read', ranges: [{ candidateId: 'chapter', textHash: hashText('text'), start: 0, end: 2 }] }), page));
  for (const originalPageIndex of [0, f.originals.commitment.pageCount - 1])
    assert.doesNotThrow(() => validateBookIssueReviewV2Submission(submit(input, { action: 'revisit', originalPageIndex }), input));
  const final = decision(f, { navigationRound: 32 });
  assert.throws(() => validateBookIssueReviewV2Submission(submit(final, { action: 'revisit', originalPageIndex: 0 }), final), code('BOOK_ISSUE_REVIEW_NAVIGATION_LIMIT'));
  assert.doesNotThrow(() => validateBookIssueReviewV2Submission(assess(final), final));
  assert.deepEqual(validateBookIssueReviewSubmission(good, input), good);
  for (const bad of [{ ...good.evidence[0], resultHash: undefined }, { ...good.evidence[0], kind: 'prose' }, { ...good.evidence[0], end: good.evidence[0].end + 1 }])
    assert.throws(() => validateBookIssueReviewV2Submission({ ...good, evidence: [bad] }, input));
  assert.equal(Value.Check(bookIssueReviewV2Schema, good), true);
  assert.equal(Value.Check(bookIssueReviewV2Schema, { ...good, status: 'ready' }), false);
});

test('zero-match search has a real mandatory page and cannot fabricate evidence or cross the current query cursor', () => {
  const f = fixture(), { summary: _summary, pageStatus: _status, ...command } = receipt(), queryHash = hashText('actual-query');
  const start = { basisHash: f.basis.basisHash, queryHash, sourceOrdinal: 0, offset: 0 };
  const body = { version: 'book-review-evidence-search-v1', taskId: f.basis.taskId, basisHash: f.basis.basisHash, manifestHash: hashText('actual-manifest'),
    query: '没有字面命中', queryHash, start, matches: [], next: { ...start, sourceOrdinal: 32 }, scannedSources: 32 };
  const navigation = compileBookIssueNavigation(f.basis, command, 'search', [{ ...body, hash: hash(body) }]);
  assert.equal(navigation.pages.length, 1); assert.deepEqual(navigation.pages[0].grants, []);
  const base = decision(f).scope, input = decision(f, { navigation: navigation.commitment, navigationRound: 1,
    coverage: { ...base.coverage, navigationPageCount: 1, adoptedNavigationPages: 1 } });
  assert.doesNotThrow(() => validateBookIssueReviewV2Submission(submit(input, { action: 'search', query: { query: body.query, cursor: body.next } }), input));
  assert.throws(() => validateBookIssueReviewV2Submission(submit(input, { action: 'search', query: { query: '改词', cursor: body.next } }), input));
  // The final active operation may end with a blank/no-match page. The latest
  // result remains that page, while the retained actual quote anchor can still
  // support an honest unavailable assessment without a 33rd navigation.
  const final = decision(f, { previousResult: receipt(999), navigation: navigation.commitment, navigationRound: 32,
    coverage: { ...base.coverage, navigationPageCount: 1, adoptedNavigationPages: 1 } });
  assert.notEqual(final.scope.evidenceResult.resultId, final.scope.previousResult.resultId);
  assert.doesNotThrow(() => validateBookIssueReviewV2Submission(assess(final, 'unavailable'), final));
  const wrong = assess(final, 'unavailable'); wrong.evidence[0].quote = '虚构';
  assert.throws(() => validateBookIssueReviewV2Submission(wrong, final), code('BOOK_ISSUE_REVIEW_EVIDENCE'));
});

test('strict JSON and scope hashes reject hidden source changes before invoking getters or serializing away invalid data', () => {
  const input = inputFor(fixture()), mutations = [
    item => { item.scope.page.page.text = '\ud800'; },
    item => { item.scope.coverage.pendingCount = Number.NaN; },
    item => { item.scope.navigationRound = -0; },
    item => { item.scope.extra = undefined; },
    item => { Object.defineProperty(item.scope, 'phase', { enumerable: true, get() { throw Error('getter ran'); } }); },
  ];
  for (const mutate of mutations) { const bad = structuredClone(input); mutate(bad); assert.throws(() => validateBookIssueReviewV2Input(bad), code('BOOK_ISSUE_REVIEW_INVALID')); }
  const changed = structuredClone(input); changed.scope.runId = 'other-run';
  assert.throws(() => validateBookIssueReviewInput(changed));
});
