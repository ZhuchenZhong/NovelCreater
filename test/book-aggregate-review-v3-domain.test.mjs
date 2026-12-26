import assert from 'node:assert/strict';
import test from 'node:test';
import { Value } from 'typebox/value';
import { bookAggregateReviewV3Schema, bookAggregateFinalReviewV3Schema, bookAggregateDocumentReviewV3Schema,
  bookAggregateFinalReviewV5Schema, validateBookAggregateReviewV5Submission,
  buildBookAggregateReviewPacket, validateBookAggregateReviewInput, validateBookAggregateReviewSubmission,
  validateBookAggregateReviewV3Submission, collectBookAggregateConcerns, collectBookAggregateV3Concerns } from '../dist/book-closure/aggregate-review-domain.js';
import { compileBookRepairTargetCommitment } from '../dist/book-closure/repair-target-domain.js';
import { compileBookReviewDocument } from '../dist/book-closure/review-document-pages.js';
import { bookAggregateReviewOperation, bookAggregateSynthesisOperation, bookAggregateSynthesisV2Operation,
  bookAggregateSynthesisV3Operation, bookAggregateFinalV3Operation, bookAggregateDocumentV3Operation } from '../dist/agent/book-aggregate-review-operation.js';
import { bookReviewOperationPacket } from '../dist/agent/book-review-operation.js';
import { aggregateInput, aggregateSubmission, bind, currentIssue, hash, storedConcern, concernProposal } from './helpers/book-aggregate-review-domain-fixture.mjs';

const code = expected => error => error?.code === expected;
const V3 = 'book-aggregate-review-scope-v3', OUTPUT = 'book-aggregate-review-v2';
const basisFor = scope => ({ projectId: 'project', taskId: scope.taskId, runId: scope.runId, basisHash: scope.basisHash, ledgerHash: scope.inputLedgerHash });
const rawFor = id => ({ requestId: `request-${id}`, outputId: `output-${id}`, outputHash: hash(`raw-${id}`), toolCallId: `call-${id}`, argumentsHash: hash(`args-${id}`) });
function concernSources(count) {
  return Array.from({ length: count }, (_, index) => ({ kind: 'concern', scopeId: `scope-${index}`, resultId: `result-${index}`,
    requestId: `request-${index}`, index: 0, concern: storedConcern(), raw: rawFor(index) }));
}
function inputV3(purpose = 'book-reduce', sources = []) {
  const scope = aggregateInput(purpose).scope; scope.version = V3; scope.documentPage = null;
  scope.dependencies = scope.dependencies.map((item, index) => ({ ...item, unit: null, verdict: 'complete',
    assessment: { version: 'book-aggregate-projection-v1', resultId: `result-${index}`, resultHash: hash(`result-${index}`),
      requestId: `request-${index}`, summary: item.summary, verdict: 'complete' } }));
  scope.targets = compileBookRepairTargetCommitment(basisFor(scope), sources);
  return bind(scope);
}
function outputV2(input, extra = {}) {
  return aggregateSubmission(input, { version: OUTPUT, verdict: input.scope.targets.count ? 'needs-revision' : 'complete', concerns: [], ...extra });
}
function withPlan(input, concerns = []) {
  const scope = structuredClone(input.scope); scope.repairContext = { version: 'book-repair-context-v2', chapterCount: 3, maxAppendChapters: 2 };
  input = bind(scope);
  const output = outputV2(input, { verdict: 'needs-revision', concerns });
  output.repairPlan = { version: 'book-repair-plan-v2', action: { kind: 'revision', startChapter: 2 }, reason: '回到已有章修订。',
    instruction: '保留作者规定的归信结果，并按照完整问题集合安排后续逐项修订。', targets: structuredClone(input.scope.targets),
    newConcernIndices: concerns.map((_value, index) => index) };
  return { input, output };
}

test('V5 structural repair is explicitly versioned while fixed revision/append and historical scopes keep their contracts', () => {
  const old = withPlan(inputV3('book-final', concernSources(1)));
  const scope = { ...old.input.scope, version: 'book-aggregate-review-scope-v5', issueDocumentPage: null };
  const input = bind(scope), output = { ...old.output, version: 'book-aggregate-review-v3', scopeId: input.scopeId, scopeHash: input.scopeHash };
  assert.deepEqual(validateBookAggregateReviewV5Submission(output, input), output);
  assert(Value.Check(bookAggregateFinalReviewV5Schema, output));
  output.repairPlan = { ...output.repairPlan, version: 'book-repair-plan-v3', action: { kind: 'structure', startChapter: 2 } };
  assert.deepEqual(validateBookAggregateReviewSubmission(output, input), output);
  assert(Value.Check(bookAggregateFinalReviewV5Schema, output));
  assert.equal(bookReviewOperationPacket(bookAggregateReviewOperation('book-final', scope), input).text, JSON.stringify(input));
  for (const mutate of [s => { s.repairPlan.action.startChapter = 4; }, s => { s.repairPlan.version = 'book-repair-plan-v2'; },
    s => { s.repairPlan.action = { kind: 'append', chapters: 1 }; }, s => { s.repairPlan.targets.hash = hash('subset'); },
    s => { s.version = 'book-aggregate-review-v2'; }]) {
    const bad = structuredClone(output); mutate(bad); assert.throws(() => validateBookAggregateReviewSubmission(bad, input));
  }
  assert.throws(() => validateBookAggregateReviewV3Submission(output, input));
  for (const version of ['book-aggregate-review-scope-v3', 'book-aggregate-review-scope-v4']) {
    const legacyScope = { ...old.input.scope, version, ...(version.endsWith('v4') ? { issueDocumentPage: null } : {}) }, legacy = bind(legacyScope);
    const fixed = { ...old.output, scopeId: legacy.scopeId, scopeHash: legacy.scopeHash };
    assert.deepEqual(validateBookAggregateReviewSubmission(fixed, legacy), fixed);
    assert.throws(() => validateBookAggregateReviewSubmission({ ...output, scopeId: legacy.scopeId, scopeHash: legacy.scopeHash }, legacy));
    assert.throws(() => validateBookAggregateReviewSubmission({ ...output, version: 'book-aggregate-review-v2', scopeId: legacy.scopeId, scopeHash: legacy.scopeHash }, legacy));
  }
});

for (const purpose of ['book-reduce', 'book-reconcile', 'book-final']) test(`V3 ${purpose} validates the exact bounded packet and fresh Unicode evidence`, () => {
  const input = inputV3(purpose), output = outputV2(input, { verdict: 'needs-revision', concerns: [concernProposal()] });
  const packet = buildBookAggregateReviewPacket(input);
  assert.equal(packet.text, JSON.stringify(input)); assert.equal(packet.stage, purpose === 'book-final' ? 'final-review' : 'synthesis');
  assert.deepEqual(validateBookAggregateReviewV3Submission(output, input), output);
  assert.deepEqual(validateBookAggregateReviewSubmission(output, input), output);
  assert(Value.Check(bookAggregateReviewV3Schema, output));
  const fresh = collectBookAggregateV3Concerns(input, output);
  assert.equal(fresh.length, 1); assert.equal(fresh[0].evidence[0].quote, '𠮷她');
  assert.equal(fresh[0].evidence[0].sourceId, input.scope.grants[0].sourceId);
  fresh[0].detail = 'changed copy'; assert.notEqual(fresh[0].detail, output.concerns[0].detail);
  assert.throws(() => collectBookAggregateConcerns(input, output), code('BOOK_AGGREGATE_REVIEW_SCOPE_CHANGED'));
});

test('legacy scopes and outputs stay paired, and cannot acquire V3 semantics through the other output version', () => {
  for (const version of ['book-aggregate-review-scope-v1', 'book-aggregate-review-scope-v2']) {
    const scope = aggregateInput().scope; scope.version = version;
    if (version.endsWith('v2')) scope.documentPage = null;
    const input = bind(scope), output = aggregateSubmission(input);
    assert.deepEqual(validateBookAggregateReviewSubmission(output, input), output);
    assert.equal(collectBookAggregateConcerns(input, output).length, 1);
    assert.throws(() => validateBookAggregateReviewSubmission({ ...output, version: OUTPUT }, input));
    scope.targets = inputV3().scope.targets;
    assert.throws(() => validateBookAggregateReviewInput(bind(scope)));
  }
  const input = inputV3(); assert.throws(() => validateBookAggregateReviewSubmission(aggregateSubmission(input), input));
});

test('V3 accepts only bounded document/aggregate projections and forbids transporting ancestor arrays', () => {
  for (const mutate of [d => { d.assessment = aggregateInput().scope.dependencies[0].assessment; },
    d => { d.assessment = aggregateSubmission(aggregateInput()); }, d => { d.findings = [{ issueId: 'old', version: 1, hash: hash('old'), ledgerHash: hash('ledger') }]; },
    d => { d.concerns = [storedConcern()]; }, d => { delete d.assessment.requestId; }, d => { d.assessment.resultHash = 'fake'; },
    d => { d.assessment.summary = 'a different summary'; }, d => { d.assessment.verdict = 'unavailable'; },
    d => { d.summary = d.assessment.summary = '文'.repeat(4001); }, d => { d.unit = { id: 'u', kind: 'prose', hash: hash('u') }; }]) {
    const input = inputV3(); mutate(input.scope.dependencies[0]); assert.throws(() => validateBookAggregateReviewInput(bind(input.scope)));
  }
  for (const mutate of [scope => scope.dependencies.reverse(), scope => { scope.dependencies[1].order.start = 0; },
    scope => { scope.dependencies[1].order.end = 3; }, scope => { scope.dependencies[1].nodeId = scope.dependencies[0].nodeId; }]) {
    const input = inputV3(); mutate(input.scope); assert.throws(() => validateBookAggregateReviewInput(bind(input.scope)));
  }
  const input = inputV3(), source = { ...basisFor(input.scope), kind: 'leaf-assessment', sourceId: 'leaf-original', sourceHash: hash('leaf-original') };
  delete source.ledgerHash;
  const document = compileBookReviewDocument(source, '原件中的真实字符𠮷😀。');
  input.scope.dependencies[0].assessment = { version: 'book-review-document-projection-v1', manifest: document.manifest,
    resultSetHash: hash('host-replayed-complete-page-chain'), summary: input.scope.dependencies[0].summary, verdict: 'complete' };
  assert.doesNotThrow(() => validateBookAggregateReviewInput(bind(input.scope)));
  input.scope.dependencies[0].order.end = 2;
  assert.throws(() => validateBookAggregateReviewInput(bind(input.scope)));
});

test('V3 commitments bind the fixed ledger and basis and do not expand inherited concern text', () => {
  const input = inputV3('book-final', concernSources(129));
  assert.equal(input.scope.targets.count, 129); assert.equal(input.scope.targets.concernCount, 129);
  assert(input.scope.dependencies.every(item => item.concerns.length === 0 && item.findings.length === 0));
  assert.doesNotThrow(() => validateBookAggregateReviewInput(input));
  assert.equal(collectBookAggregateV3Concerns(input, outputV2(input)).length, 0);
  for (const field of ['taskId', 'runId', 'basisHash', 'ledgerHash']) {
    const scope = structuredClone(input.scope); scope.targets.basis[field] = field.endsWith('Hash') ? hash('changed') : 'changed';
    assert.throws(() => validateBookAggregateReviewInput(bind(scope)), code('BOOK_REPAIR_TARGETS_CHANGED'));
  }
  for (const mutate of [s => { delete s.targets; }, s => { s.targets.count++; }, s => { s.targets.extra = undefined; },
    s => { Object.defineProperty(s.targets, 'hidden', { value: true }); }, s => { s.targets.count = Number.MAX_SAFE_INTEGER + 1; }]) {
    const scope = structuredClone(input.scope); mutate(scope); assert.throws(() => validateBookAggregateReviewInput(bind(scope)));
  }
});

test('nonempty complete targets cannot be erased by empty findings/concerns or a clean dependency summary', () => {
  for (const purpose of ['book-reduce', 'book-reconcile', 'book-final']) {
    const input = inputV3(purpose, concernSources(70)), output = outputV2(input);
    for (const verdict of ['needs-writing', 'needs-revision']) assert.equal(validateBookAggregateReviewSubmission({ ...output, verdict }, input).verdict, verdict);
    assert.throws(() => validateBookAggregateReviewSubmission({ ...output, verdict: 'complete' }, input), code('BOOK_AGGREGATE_COMPLETION_BLOCKED'));
  }
  const empty = inputV3(); assert.doesNotThrow(() => validateBookAggregateReviewSubmission(outputV2(empty), empty));
  assert.throws(() => validateBookAggregateReviewSubmission(outputV2(empty, { verdict: 'needs-revision' }), empty), code('BOOK_AGGREGATE_FINDINGS_REQUIRED'));
  for (const mutate of [s => { s.hostChecks.sourceCoverageValid = false; }, s => { s.hostChecks.reasons = ['SOURCE_UNAVAILABLE']; },
    s => { s.dependencies[0].verdict = s.dependencies[0].assessment.verdict = 'unavailable'; }]) {
    const input = inputV3(); mutate(input.scope); const bound = bind(input.scope);
    assert.throws(() => validateBookAggregateReviewSubmission(outputV2(bound), bound), code('BOOK_AGGREGATE_COMPLETION_BLOCKED'));
  }
});

test('existing findings are exact local unresolved heads, never ancestor projection references or a full-set substitute', () => {
  const input = inputV3('book-reconcile'), issue = currentIssue(input);
  input.scope.issueHeads = [issue]; input.scope.page.issueTotal = 1;
  assert.throws(() => validateBookAggregateReviewInput(bind(input.scope)), code('BOOK_REPAIR_TARGETS_CHANGED'));
  input.scope.targets = compileBookRepairTargetCommitment(basisFor(input.scope), [{ kind: 'issue', issue, ledgerHash: input.scope.inputLedgerHash, raw: rawFor('issue') }]);
  const bound = bind(input.scope), ref = { issueId: issue.issueId, version: issue.version, hash: issue.hash };
  assert.doesNotThrow(() => validateBookAggregateReviewSubmission(outputV2(bound, { existingFindings: [ref] }), bound));
  for (const changed of [{ ...ref, hash: hash('old') }, { ...ref, version: 2 }, { ...ref, issueId: 'not-on-this-page' }])
    assert.throws(() => validateBookAggregateReviewSubmission(outputV2(bound, { existingFindings: [changed] }), bound), code('BOOK_AGGREGATE_FINDING_CHANGED'));
});

test('V3 fresh concerns validate exact grants and remain fresh even when an ancestor producer has identical content', () => {
  const input = inputV3('book-final', concernSources(2)), proposal = { title: '整体问题', detail: '来自实际既有评审的整体问题。', repair: 'revise', evidence: [] };
  const output = outputV2(input, { concerns: [proposal] });
  assert.equal(collectBookAggregateV3Concerns(input, output).length, 1);
  assert.throws(() => collectBookAggregateV3Concerns(input, { ...output, concerns: [proposal, proposal] }), code('BOOK_AGGREGATE_DUPLICATE_CONCERN'));
  for (const change of [p => { p.evidence[0].quote = '吉她'; }, p => { p.evidence[0].grantId = 'unread'; },
    p => { p.evidence[0].start = 0; p.evidence[0].end = 2; }]) {
    const proposed = concernProposal(); change(proposed);
    assert.throws(() => validateBookAggregateReviewSubmission(outputV2(input, { concerns: [proposed] }), input), code('BOOK_AGGREGATE_REVIEW_EVIDENCE'));
  }
});

test('V2 repair plan copies the whole commitment and covers every new index without legacy arrays', () => {
  const { input, output } = withPlan(inputV3('book-final', concernSources(129)), [concernProposal()]);
  assert(Value.Check(bookAggregateFinalReviewV3Schema, output)); assert(!Value.Check(bookAggregateReviewV3Schema, output));
  assert.deepEqual(validateBookAggregateReviewSubmission(output, input), output);
  for (const mutate of [p => { p.targets.hash = hash('other-set'); }, p => { p.targets = inputV3().scope.targets; },
    p => { p.newConcernIndices = []; }, p => { p.newConcernIndices = [1]; }, p => { p.newConcernIndices = [0, 0]; },
    p => { p.issues = []; }, p => { p.concernHashes = []; }, p => { p.version = 'book-repair-plan-v1'; },
    p => { p.action.expectedCandidateId = 'model-candidate'; }, p => { p.action.startChapter = 4; },
    p => { p.action = { kind: 'append', chapters: 3 }; }]) {
    const changed = structuredClone(output); mutate(changed.repairPlan);
    assert.throws(() => validateBookAggregateReviewSubmission(changed, input));
  }
  const append = structuredClone(output); append.repairPlan.action = { kind: 'append', chapters: 2 };
  assert.doesNotThrow(() => validateBookAggregateReviewSubmission(append, input));
  const oldContext = structuredClone(input.scope); oldContext.repairContext = { version: 'book-repair-context-v1', chapterCount: 3, maxAppendChapters: 2, issues: [] };
  assert.throws(() => validateBookAggregateReviewInput(bind(oldContext)));
  const without = structuredClone(input.scope); delete without.repairContext; const bound = bind(without);
  assert.throws(() => validateBookAggregateReviewSubmission({ ...output, scopeId: bound.scopeId, scopeHash: bound.scopeHash }, bound), code('BOOK_REPAIR_CONTEXT_REQUIRED'));
});

test('V3 document page operations preserve exact bytes, forbid authority additions and respect nonempty targets', () => {
  const scope = inputV3('book-reduce', concernSources(1)).scope;
  const basis = basisFor(scope), source = { projectId: basis.projectId, taskId: basis.taskId, runId: basis.runId, basisHash: basis.basisHash,
    kind: 'leaf-assessment', sourceId: 'leaf-original', sourceHash: hash('leaf-original') };
  const document = compileBookReviewDocument(source, '\n{"观察":"𠮷她😀"}\n');
  scope.sequence = null; scope.dependencies = []; scope.grants = [];
  scope.documentPage = { manifest: document.manifest, page: document.pages[0], previous: null };
  const input = bind(scope), output = outputV2(input);
  assert(Value.Check(bookAggregateDocumentReviewV3Schema, output));
  assert.equal(bookAggregateReviewOperation('book-reduce', scope), bookAggregateDocumentV3Operation);
  assert.equal(JSON.parse(bookReviewOperationPacket(bookAggregateDocumentV3Operation, input).text).scope.documentPage.page.text, document.pages[0].text);
  assert.doesNotThrow(() => validateBookAggregateReviewSubmission(output, input));
  assert.throws(() => validateBookAggregateReviewSubmission({ ...output, verdict: 'complete' }, input), code('BOOK_AGGREGATE_COMPLETION_BLOCKED'));
  assert.throws(() => validateBookAggregateReviewSubmission({ ...output, concerns: [concernProposal()] }, input), code('BOOK_AGGREGATE_REVIEW_EVIDENCE'));
  const fakePlan = withPlan(inputV3('book-final', concernSources(1))).output.repairPlan;
  assert.throws(() => validateBookAggregateReviewSubmission({ ...output, repairPlan: fakePlan }, input), code('BOOK_REPAIR_PLAN_NOT_ALLOWED'));
});

test('registered V3 capabilities cannot be substituted for legacy or final/page operations', () => {
  const input = inputV3(), final = inputV3('book-final');
  assert.equal(bookAggregateReviewOperation('book-reduce', input.scope), bookAggregateSynthesisV3Operation);
  assert.equal(bookAggregateReviewOperation('book-final', final.scope), bookAggregateFinalV3Operation);
  for (const operation of [bookAggregateSynthesisOperation, bookAggregateSynthesisV2Operation, bookAggregateDocumentV3Operation, bookAggregateFinalV3Operation])
    assert.throws(() => bookReviewOperationPacket(operation, input), code('BOOK_AGGREGATE_REVIEW_SCOPE_CHANGED'));
  assert.throws(() => bookReviewOperationPacket(bookAggregateSynthesisV3Operation, aggregateInput()), code('BOOK_AGGREGATE_REVIEW_SCOPE_CHANGED'));
});

test('V3 retains the original byte/codepoint ceilings and rejects hidden or malformed JSON values', () => {
  const input = inputV3();
  for (const change of [o => { o.summary = '\ud800'; }, o => { o.extra = undefined; },
    o => { Object.defineProperty(o, 'hidden', { value: true }); }, o => { o.concerns[Symbol('hidden')] = true; },
    o => { o.concerns = Array.from({ length: 17 }, (_, index) => ({ ...concernProposal(), title: String(index) })); }]) {
    const output = outputV2(input); change(output); assert.throws(() => validateBookAggregateReviewSubmission(output, input));
  }
  const output = outputV2(input, { verdict: 'needs-revision', concerns: Array.from({ length: 16 }, (_, index) => ({ ...concernProposal(), title: String(index), detail: '文'.repeat(4000) })) });
  assert.throws(() => validateBookAggregateReviewSubmission(output, input), code('BOOK_REVIEW_PAYLOAD_TOO_LARGE'));
});

// V4 addresses the independently observed single-head overflow after issue
// review; these fixtures validate structure only, never model delivery.
function issueDocumentV4() {
  const base = inputV3('book-reconcile'), full = currentIssue(base, 'resolved');
  full.question = '完整问题。'.repeat(10000); delete full.hash; full.hash = hash(full);
  const scope = { ...base.scope, version: 'book-aggregate-review-scope-v4', issueDocumentPage: null };
  const original = compileBookReviewDocument({ projectId: 'project', taskId: scope.taskId, runId: scope.runId,
    basisHash: scope.basisHash, kind: 'issue', sourceId: full.issueId, sourceHash: full.hash }, JSON.stringify(full));
  const identity = Object.fromEntries(['issueId', 'version', 'hash', 'origin', 'mandatory', 'disposition'].map(key => [key, full[key]]));
  scope.grants = []; scope.page = null;
  scope.issueDocumentPage = { issue: identity, manifest: original.manifest, page: original.pages[0], previous: null };
  return { input: bind(scope), original, full, identity };
}

test('V4 delivers a complete long issue through bounded canonical JSON pages and pins the operation', () => {
  const { input, original, full } = issueDocumentV4();
  assert(Buffer.byteLength(JSON.stringify(full)) > 120000); assert(original.pages.length > 1);
  assert.equal(original.pages.map(page => page.text).join(''), JSON.stringify(full));
  for (const page of original.pages) {
    const scope = structuredClone(input.scope); scope.issueDocumentPage.page = page;
    scope.issueDocumentPage.previous = page.index ? { resultHash: hash('actual-prior-result'), summary: '前页有界摘要。' } : null;
    const current = bind(scope), output = outputV2(current);
    validateBookAggregateReviewInput(current); validateBookAggregateReviewSubmission(output, current);
    const packet = bookReviewOperationPacket(bookAggregateReviewOperation('book-reconcile', scope), current);
    assert.equal(packet.text, JSON.stringify(current));
    assert.throws(() => bookReviewOperationPacket(bookAggregateSynthesisV3Operation, current), code('BOOK_AGGREGATE_REVIEW_SCOPE_CHANGED'));
    assert.throws(() => validateBookAggregateReviewSubmission({ ...output, version: 'book-aggregate-review-v1' }, current));
  }
});

test('V4 compact reconciliation binds the complete document identity and keeps unavailable projections visible', () => {
  const { input, original, identity } = issueDocumentV4(), scope = structuredClone(input.scope);
  scope.issueDocumentPage = null;
  scope.page = { index: 0, total: 1, issueOffset: 0, issueTotal: 1, sourceOffset: 0, sourceTotal: 0 };
  scope.issueHeads = [{ ...identity, document: { version: 'book-review-document-projection-v1', manifest: original.manifest,
    resultSetHash: hash('host-replayed-all-real-results'), summary: '完整问题各页已评阅。', verdict: 'complete' } }];
  const current = bind(scope); validateBookAggregateReviewSubmission(outputV2(current), current);
  for (const mutate of [s => { s.issueHeads[0].hash = hash('another-issue'); },
    s => { s.issueHeads[0].document.manifest.source.runId = 'other-run'; },
    s => { s.issueHeads[0].question = 'cannot-reinsert-unbounded-head'; },
    s => { s.version = 'book-aggregate-review-scope-v3'; delete s.issueDocumentPage; }]) {
    const changed = structuredClone(scope); mutate(changed); assert.throws(() => validateBookAggregateReviewInput(bind(changed)));
  }
  scope.issueHeads[0].document.verdict = 'unavailable'; const unavailable = bind(scope);
  assert.throws(() => validateBookAggregateReviewSubmission(outputV2(unavailable), unavailable), code('BOOK_AGGREGATE_COMPLETION_BLOCKED'));
  validateBookAggregateReviewSubmission(outputV2(unavailable, { verdict: 'unavailable' }), unavailable);
});

test('V4 issue pages reject missing predecessors, mixed document roles and premature issue findings', () => {
  const { input, original } = issueDocumentV4();
  for (const mutate of [s => { s.issueDocumentPage.page = original.pages[1]; },
    s => { s.issueDocumentPage.previous = { resultHash: hash('unexpected'), summary: 'bad' }; },
    s => { s.issueDocumentPage.issue.hash = hash('another'); },
    s => { s.issueDocumentPage.manifest.source.kind = 'source-assessment'; },
    s => { s.purpose = 'book-reduce'; }, s => { s.documentPage = s.issueDocumentPage; }]) {
    const scope = structuredClone(input.scope); mutate(scope); assert.throws(() => validateBookAggregateReviewInput(bind(scope)));
  }
  assert.throws(() => validateBookAggregateReviewSubmission(outputV2(input, { existingFindings: [{ issueId: input.scope.issueDocumentPage.issue.issueId,
    version: 1, hash: input.scope.issueDocumentPage.issue.hash }] }), input), code('BOOK_AGGREGATE_FINDING_CHANGED'));
});
