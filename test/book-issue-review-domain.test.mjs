import assert from 'node:assert/strict';
import test from 'node:test';
import { Value } from 'typebox/value';
import { hashText } from '../dist/core/validation.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { closureIssueHash } from '../dist/book-closure/ledger.js';
import { BOOK_ISSUE_REVIEW_LIMITS, bookIssueReviewSchema, buildBookIssueReviewPacket,
  validateBookIssueReviewInput, validateBookIssueReviewScope, validateBookIssueReviewSubmission } from '../dist/book-closure/issue-review-domain.js';
import { bookIssueReviewOperation } from '../dist/agent/book-issue-review-operation.js';
import { assertBookReviewOperation, bookReviewOperationPacket } from '../dist/agent/book-review-operation.js';
import { validateBookReviewWire } from '../dist/agent/book-review-wire.js';

const code = expected => error => error?.code === expected;
const rehashIssue = item => { const { hash: _old, ...body } = item; item.hash = closureIssueHash(body); return item; };
export function bind(scope) { return { scopeId: `issue-scope-${hash(scope)}`, scopeHash: hash(scope), scope }; }
export function issueInput() {
  const basisHash = hashText('冻结完整原稿'), text = '𠮷她承诺寄信。e\u0301月下终把信交给弟弟。';
  const grant = { id: 'current-window', basisHash, kind: 'prose', sourceId: 'chapter-3', textHash: hashText(text), start: 10, end: 10 + [...text].length, text };
  const evidence = { grantId: 'historical-window', sourceId: 'chapter-3', textHash: grant.textHash, kind: 'prose', start: 10, end: 12, quote: '𠮷她' };
  const issue = rehashIssue({ issueId: 'registered-issue', version: 1, previousHash: null, roundRevision: 1, origin: 'inferred-from-prose', mandatory: false,
    inventoryItemIds: [], title: '寄信', question: '她的寄信承诺是否履行？', disposition: 'open', rationale: '逐段阅读提出疑问。', evidence: [evidence], supersededBy: null });
  return bind({ version: 'book-issue-review-scope-v1', taskId: 'task', basisHash, runId: 'run', inputLedgerHash: hashText('完整输入账簿'), issue,
    grants: [grant], navigation: null, previousResult: null, navigationRound: 0 });
}
export function assess(input, overrides = {}) {
  const grant = input.scope.grants[0];
  return { version: 'book-issue-review-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, action: 'assess', disposition: 'open', rationale: '本次证据不足，保留议题。',
    evidence: [{ grantId: grant.id, start: grant.start, end: grant.start + 2, quote: [...grant.text].slice(0, 2).join('') }], ...overrides };
}
const search = (input, query) => ({ version: 'book-issue-review-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, action: 'search', query });
const read = (input, ranges) => ({ version: 'book-issue-review-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, action: 'read', ranges });
function navigated(input, { query = '𠮷她', empty = false } = {}) {
  const scope = structuredClone(input.scope), grant = scope.grants[0], queryHash = hashText('host query identity');
  const start = { basisHash: scope.basisHash, queryHash, sourceOrdinal: 0, offset: 0 };
  const body = { version: 'book-review-evidence-search-v1', taskId: scope.taskId, basisHash: scope.basisHash, manifestHash: hashText('fixed-manifest'), query, queryHash, start,
    matches: empty ? [] : [{ range: { candidateId: grant.sourceId, textHash: grant.textHash, start: 10, end: 12 }, chapter: 3, quote: query,
      context: { chapter: 3, canonRevision: 3, grant: structuredClone(grant) } }], next: { ...start, sourceOrdinal: 2, offset: 11 }, scannedSources: 3 };
  scope.navigation = { ...body, hash: hash(body) }; scope.previousResult = { id: 'result-search', hash: hashText('prior actual result') }; scope.navigationRound = 1;
  return bind(scope);
}
function rehashNavigation(input) { const { hash: _old, ...body } = input.scope.navigation; input.scope.navigation.hash = hash(body); return bind(input.scope); }

test('issue scope binds all source/ledger input and its trusted descriptor is exactly issue-review', () => {
  const input = issueInput(), packet = buildBookIssueReviewPacket(input);
  assert.equal(packet.stage, 'issue-review'); assert.equal(packet.text, JSON.stringify(input)); assert.equal(packet.scopeHash, hash(input.scope));
  assert.equal(bookIssueReviewOperation.toolName, 'submit_book_issue_review'); assertBookReviewOperation(bookIssueReviewOperation);
  assert.deepEqual(bookReviewOperationPacket(bookIssueReviewOperation, input), packet);
  assert.throws(() => assertBookReviewOperation({ ...bookIssueReviewOperation }));
  validateBookReviewWire({ protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: packet.text }] }) }, packet);
  assert.throws(() => validateBookReviewWire({ protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'assistant', content: packet.text }] }) }, packet));
  const changed = structuredClone(input); changed.scope.inputLedgerHash = hashText('later ledger');
  assert.throws(() => validateBookIssueReviewInput(changed), code('BOOK_ISSUE_REVIEW_SCOPE_CHANGED'));
  assert.throws(() => validateBookIssueReviewSubmission(assess(input), bind(changed.scope)), code('BOOK_ISSUE_REVIEW_SCOPE_CHANGED'));
});

test('Unicode exact references count astral and combining code points, never UTF-16 or normalized text', () => {
  const input = issueInput(), g = input.scope.grants[0], points = [...g.text], start = points.indexOf('e') + g.start;
  const good = assess(input, { disposition: 'resolved', evidence: [{ grantId: g.id, start, end: start + 2, quote: 'e\u0301' }] });
  assert.deepEqual(validateBookIssueReviewSubmission(good, input), good);
  for (const evidence of [
    [{ ...good.evidence[0], start: start + 1, end: start + 3 }],
    [{ ...good.evidence[0], quote: 'é', end: start + 1 }],
    [{ ...good.evidence[0], grantId: input.scope.issue.evidence[0].grantId }],
    [{ ...good.evidence[0], start: 0, end: 2 }],
    [good.evidence[0], good.evidence[0]],
  ]) assert.throws(() => validateBookIssueReviewSubmission({ ...good, evidence }, input));
  const cloned = validateBookIssueReviewSubmission(good, input); cloned.evidence[0].quote = 'changed'; assert.equal(good.evidence[0].quote, 'e\u0301');
});

test('mandatory and non-prose closure restrictions are the ledger rules, including deliberate openness', () => {
  const input = issueInput(); input.scope.issue.mandatory = true; rehashIssue(input.scope.issue); const mandatory = bind(input.scope);
  for (const disposition of ['deliberately-open', 'not-an-obligation'])
    assert.throws(() => validateBookIssueReviewSubmission(assess(mandatory, { disposition }), mandatory), code('CLOSURE_AUTHOR_REQUIREMENT'));
  for (const disposition of ['open', 'resolved', 'unavailable']) assert.doesNotThrow(() => validateBookIssueReviewSubmission(assess(mandatory, { disposition }), mandatory));
  const authorScope = issueInput().scope; authorScope.grants[0].kind = 'approved-design'; const authorOnly = bind(authorScope);
  for (const disposition of ['resolved', 'deliberately-open', 'not-an-obligation'])
    assert.throws(() => validateBookIssueReviewSubmission(assess(authorOnly, { disposition }), authorOnly), code('CLOSURE_PROSE_EVIDENCE_REQUIRED'));
  for (const disposition of ['open', 'unavailable']) assert.doesNotThrow(() => validateBookIssueReviewSubmission(assess(authorOnly, { disposition }), authorOnly));
});

test('model cannot mutate identity, provenance, mandatory flags, source classifications or supply a book verdict', () => {
  const input = issueInput(), base = assess(input);
  for (const field of ['issueId', 'question', 'origin', 'mandatory', 'inventoryItemIds', 'sourceAssessments', 'verdict', 'supersededBy', 'stage'])
    assert.throws(() => validateBookIssueReviewSubmission({ ...base, [field]: field }, input));
  assert.throws(() => validateBookIssueReviewSubmission({ ...base, disposition: 'superseded' }, input));
  assert.throws(() => validateBookIssueReviewSubmission({ ...base, evidence: [{ ...base.evidence[0], kind: 'prose' }] }, input));
  assert.throws(() => validateBookIssueReviewSubmission({ ...base, query: { query: '寄信' } }, input));
  const wrong = structuredClone(input); wrong.scope.issue.question += '模型重写';
  assert.throws(() => validateBookIssueReviewInput(bind(wrong.scope)), code('CLOSURE_LEDGER_CHANGED'));
});

test('a legal 50000-code-point legacy question is preserved or clearly rejected by complete payload capacity', () => {
  const input = issueInput(); input.scope.issue.question = 'q'.repeat(50000); rehashIssue(input.scope.issue); const valid = bind(input.scope);
  assert.equal(JSON.parse(buildBookIssueReviewPacket(valid).text).scope.issue.question.length, 50000);
  input.scope.issue.question = '中'.repeat(50000); rehashIssue(input.scope.issue); const oversized = bind(input.scope);
  assert.throws(() => buildBookIssueReviewPacket(oversized), code('BOOK_REVIEW_PAYLOAD_TOO_LARGE'));
  assert.equal(oversized.scope.issue.question.length, 50000);
  input.scope.issue.question = 'q'.repeat(50001); rehashIssue(input.scope.issue);
  assert.throws(() => validateBookIssueReviewInput(bind(input.scope)));
});

test('complete serialized output and actual code points are bounded even with few graphemes', () => {
  const input = issueInput();
  assert.throws(() => validateBookIssueReviewSubmission(assess(input, { rationale: 'e' + '\u0301'.repeat(2000) }), input));
  assert.throws(() => validateBookIssueReviewSubmission(search(input, { query: 'e' + '\u0301'.repeat(256) }), input));
  const scope = issueInput().scope; scope.grants[0].text = 'a'.repeat(8000); scope.grants[0].end = scope.grants[0].start + 8000;
  const large = bind(scope), g = large.scope.grants[0];
  const evidence = Array.from({ length: 9 }, (_, offset) => ({ grantId: g.id, start: g.start + offset, end: g.start + offset + 1900, quote: 'a'.repeat(1900) }));
  assert.throws(() => validateBookIssueReviewSubmission(assess(large, { evidence }), large), code('BOOK_REVIEW_PAYLOAD_TOO_LARGE'));
  assert.throws(() => validateBookIssueReviewSubmission(assess(input, { evidence: Array.from({ length: 33 }, () => assess(input).evidence[0]) }), input));
  assert.equal(BOOK_ISSUE_REVIEW_LIMITS.grants, 64);
});

test('the complete input wrapper counts toward capacity and cannot hide behind a passing scope', () => {
  const scope = issueInput().scope, first = scope.grants[0];
  first.text = 'a'.repeat(8000); first.end = first.start + 8000;
  scope.grants.push({ ...first, id: 'second-window', start: 0, end: 1000, text: 'b'.repeat(1000) });
  scope.issue.question = 'q'; rehashIssue(scope.issue);
  const fixedPoints = [...JSON.stringify(scope)].length - 1;
  const questionPoints = BOOK_ISSUE_REVIEW_LIMITS.inputCodePoints - 50 - fixedPoints;
  assert.ok(questionPoints > 0 && questionPoints <= 50000);
  scope.issue.question = 'q'.repeat(questionPoints); rehashIssue(scope.issue);
  assert.doesNotThrow(() => validateBookIssueReviewScope(scope));
  assert.throws(() => validateBookIssueReviewInput(bind(scope)), code('BOOK_REVIEW_PAYLOAD_TOO_LARGE'));
});

test('all nested JSON is strict: no dropped properties, accessors, cycles, holes, foreign prototypes or coercible enums', () => {
  const input = issueInput(), changes = [
    value => { value.scope.extra = undefined; }, value => { value.scope.grants[0].kind = ['prose']; },
    value => { value.scope.issue.origin = ['inferred-from-prose']; rehashIssue(value.scope.issue); },
    value => { value.scope.grants[0].text = '\ud800'; }, value => { value.scope.runId = 'run\0'; },
    value => { value.scope.grants[0].start = Number.NaN; }, value => { value.scope.grants[0].start = 1n; },
    value => { value.scope.grants[0].hidden = () => {}; }, value => { value.scope.grants[0][Symbol('hidden')] = 1; },
    value => { Object.defineProperty(value.scope, 'hidden', { value: 'secret' }); },
    value => { Object.defineProperty(value.scope, 'runId', { enumerable: true, get() { throw Error('getter must not run'); } }); },
    value => { value.scope.grants[0].text = new String('source'); }, value => { value.scope.grants.length = 2; },
    value => { value.scope.grants.extra = 'dropped'; }, value => { value.scope.grants[0].nested = value.scope; },
  ];
  for (const change of changes) { const changed = structuredClone(input); change(changed); assert.throws(() => validateBookIssueReviewInput(changed), code('BOOK_ISSUE_REVIEW_INVALID')); }
});

test('cross-chapter read requests bound eight nonoverlapping windows and do not invent source admission', () => {
  const input = issueInput(), range = { candidateId: 'chapter-999', textHash: hashText('host will resolve this source'), start: 0, end: 8000 };
  assert.deepEqual(validateBookIssueReviewSubmission(read(input, [range]), input), read(input, [range]));
  assert.throws(() => validateBookIssueReviewSubmission(read(input, [{ ...range, end: 8001 }]), input));
  assert.throws(() => validateBookIssueReviewSubmission(read(input, [range, { ...range, start: 7999, end: 8001 }]), input));
  assert.throws(() => validateBookIssueReviewSubmission(read(input, Array.from({ length: 9 }, (_, index) => ({ ...range, candidateId: `chapter-${index}` }))), input));
  assert.throws(() => validateBookIssueReviewSubmission(read(input, [{ ...range, text: 'pretend supplied' }]), input));
});

test('search continuation uses only the supplied next cursor and new terms omit it', () => {
  const input = navigated(issueInput()), next = input.scope.navigation.next;
  assert.doesNotThrow(() => validateBookIssueReviewSubmission(search(input, { query: '𠮷她', cursor: next }), input));
  assert.doesNotThrow(() => validateBookIssueReviewSubmission(search(input, { query: '弟弟' }), input));
  for (const query of [{ query: '弟弟', cursor: next }, { query: '𠮷她', cursor: { ...next, offset: 12 } },
    { query: '𠮷她', cursor: { ...next, queryHash: hashText('other query') } }, { query: '𠮷她', cursor: undefined }])
    assert.throws(() => validateBookIssueReviewSubmission(search(input, query), input));
  const done = structuredClone(input); done.scope.navigation.next = null; const final = rehashNavigation(done);
  assert.throws(() => validateBookIssueReviewSubmission(search(final, { query: '𠮷她', cursor: next }), final));
  const missing = navigated(issueInput(), { query: '不存在', empty: true });
  assert.doesNotThrow(() => validateBookIssueReviewSubmission(assess(missing, { disposition: 'unavailable' }), missing));
  assert.match(bookIssueReviewOperation.instructions, /字面无匹配.*不能证明/u);
});

test('navigation verifies full content, exact context and grant identity; self-hashing cannot grant authority', () => {
  const input = navigated(issueInput()); assert.doesNotThrow(() => validateBookIssueReviewInput(input));
  for (const change of [
    value => { value.scope.navigation.matches[0].quote = '虚构'; },
    value => { value.scope.navigation.matches[0].chapter = 4; },
    value => { value.scope.navigation.matches[0].range.start = 11; },
    value => { value.scope.navigation.matches[0].context.grant.text = '假'.repeat([...value.scope.grants[0].text].length); },
    value => { value.scope.navigation.taskId = 'other-task'; },
    value => { value.scope.navigation.matches[0].context.grant.kind = 'approved-design'; },
    value => { value.scope.navigation.next.offset = -1; },
    value => { value.scope.navigation.matches.push(structuredClone(value.scope.navigation.matches[0])); },
  ]) { const bad = structuredClone(input); change(bad); assert.throws(() => validateBookIssueReviewInput(rehashNavigation(bad))); }
  const unread = structuredClone(input); unread.scope.navigation.matches[0].context.grant.id = 'not-in-current-grants';
  assert.throws(() => validateBookIssueReviewInput(rehashNavigation(unread)));
});

test('a navigation round is atomic with previous result and round 32 still allows honest assessment', () => {
  const input = navigated(issueInput()); input.scope.navigationRound = 32; const last = bind(input.scope);
  assert.doesNotThrow(() => validateBookIssueReviewSubmission(assess(last), last));
  assert.throws(() => validateBookIssueReviewSubmission(search(last, { query: '弟弟' }), last), code('BOOK_ISSUE_REVIEW_NAVIGATION_LIMIT'));
  assert.throws(() => validateBookIssueReviewSubmission(read(last, [input.scope.navigation.matches[0].range]), last), code('BOOK_ISSUE_REVIEW_NAVIGATION_LIMIT'));
  for (const patch of [{ navigationRound: 33 }, { navigationRound: 0 }, { previousResult: null }, { navigation: null }])
    assert.throws(() => validateBookIssueReviewScope({ ...last.scope, ...patch }));
});

test('function schema keeps an object root, discriminated exact variants and domain enforcement', () => {
  const input = issueInput(), g = input.scope.grants[0]; assert.equal(bookIssueReviewSchema.type, 'object');
  const valid = [assess(input), search(input, { query: '弟弟' }), read(input, [{ candidateId: g.sourceId, textHash: g.textHash, start: g.start, end: g.end }])];
  for (const item of valid) { assert.equal(Value.Check(bookIssueReviewSchema, item), true); assert.deepEqual(validateBookIssueReviewSubmission(item, input), item); }
  for (const item of [{ ...assess(input), action: 'search' }, { ...search(input, { query: '弟弟' }), ranges: [] }, { ...assess(input), bookVerdict: 'complete' }]) {
    assert.equal(Value.Check(bookIssueReviewSchema, item), false); assert.throws(() => validateBookIssueReviewSubmission(item, input));
  }
});
