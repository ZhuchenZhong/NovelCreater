import assert from 'node:assert/strict';
import test from 'node:test';
import { Value } from 'typebox/value';
import { bookAggregateDocumentReviewSchema, buildBookAggregateReviewPacket, collectBookAggregateConcerns,
  validateBookAggregateReviewInput, validateBookAggregateReviewSubmission } from '../dist/book-closure/aggregate-review-domain.js';
import { compileBookReviewDocument, validateBookReviewDocumentManifestStructure, validateBookReviewDocumentPageStructure,
  verifyBookReviewDocumentPages } from '../dist/book-closure/review-document-pages.js';
import { bookAggregateDocumentOperation, bookAggregateFinalOperation, bookAggregateFinalV2Operation,
  bookAggregateReviewOperation, bookAggregateSynthesisOperation, bookAggregateSynthesisV2Operation } from '../dist/agent/book-aggregate-review-operation.js';
import { bookReviewOperationPacket } from '../dist/agent/book-review-operation.js';
import { aggregateInput, aggregateSubmission, bind, currentIssue, hash, nextAggregate, storedConcern } from './helpers/book-aggregate-review-domain-fixture.mjs';

// Pure contract tests. The caller-supplied original, predecessor and result-set
// hashes here do not constitute actual request/raw/billing/adoption evidence.
const code = expected => error => error?.code === expected;
const ORIGINAL = '{\n  "observations": "' + '人物因果𠮷与旧信。'.repeat(2600) + '最终尾标记"\n}\n';
function compiled(extra = {}) {
  const { scope } = aggregateInput();
  return compileBookReviewDocument({ projectId: 'document-contract-project', taskId: scope.taskId, runId: scope.runId,
    basisHash: scope.basisHash, kind: 'leaf-assessment', sourceId: 'retained-original', sourceHash: hash('retained-result'), ...extra }, ORIGINAL);
}
function pageInput(index = 0, document = compiled()) {
  const scope = aggregateInput().scope;
  return bind({ ...scope, version: 'book-aggregate-review-scope-v2', sequence: null,
    dependencies: [], grants: [], issueHeads: [], sourceAssessments: [], page: null,
    dispositionsHash: null, sourceAssessmentsHash: null,
    documentPage: { manifest: document.manifest, page: document.pages[index],
      previous: index === 0 ? null : { resultHash: hash(`preceding-result-${index - 1}`), summary: '前页的有界观察摘要，原件其余文本仍由宿主保存。' } } });
}
function pageSubmission(input, extra = {}) {
  return aggregateSubmission(input, { verdict: 'complete', summary: '只评当前原件页；尚不能据此判断全书。', concerns: [], ...extra });
}
function projectionInput(extra = {}) {
  const { manifest } = compiled(extra), scope = aggregateInput().scope;
  const assessment = { version: 'book-review-document-projection-v1', manifest, resultSetHash: hash('all-page-results'),
    summary: '已采用各原件页结果的有界投影，不是完整评审原件。', verdict: 'complete' };
  const order = manifest.source.kind === 'leaf-assessment' ? { start: 0, end: 1 } : null;
  return bind({ ...scope, version: 'book-aggregate-review-scope-v2', documentPage: null,
    sequence: order ? { ...order, total: 1 } : null,
    dependencies: [{ nodeId: 'projected-document', nodeHash: hash('projected-node'), unit: null, order,
      summary: assessment.summary, verdict: assessment.verdict, findings: [], concerns: [], assessment }] });
}
function mutated(input, change) { const scope = structuredClone(input.scope); change(scope); return bind(scope); }

test('V1 stays exact while every V2 scope must explicitly select a document page or null', () => {
  const legacy = aggregateInput(); assert.doesNotThrow(() => validateBookAggregateReviewInput(legacy));
  assert.throws(() => validateBookAggregateReviewInput(mutated(legacy, scope => { scope.documentPage = null; })));
  assert.throws(() => validateBookAggregateReviewInput(mutated(legacy, scope => { scope.version = 'book-aggregate-review-scope-v2'; })));
  assert.throws(() => validateBookAggregateReviewInput(mutated(legacy, scope => { scope.version = 'book-aggregate-review-scope-v3'; })));
  const ordinary = mutated(legacy, scope => { scope.version = 'book-aggregate-review-scope-v2'; scope.documentPage = null; });
  assert.doesNotThrow(() => validateBookAggregateReviewInput(ordinary));
  assert.deepEqual(validateBookAggregateReviewSubmission(aggregateSubmission(ordinary), ordinary), aggregateSubmission(ordinary));
  assert.throws(() => validateBookAggregateReviewInput(mutated(ordinary, scope => { scope.documentPage = undefined; })));
  const projection = projectionInput();
  assert.throws(() => validateBookAggregateReviewInput(mutated(projection, scope => {
    scope.version = 'book-aggregate-review-scope-v1'; delete scope.documentPage;
  })));
});

test('each document page packet retains exact Unicode text and requires the proper previous-result shape', () => {
  const document = compiled(); assert(document.pages.length > 2);
  for (let index = 0; index < document.pages.length; index++) {
    const input = pageInput(index, document), packet = buildBookAggregateReviewPacket(input);
    assert.equal(packet.stage, 'synthesis'); assert.equal(packet.text, JSON.stringify(input));
    assert.equal(JSON.parse(packet.text).scope.documentPage.page.text, document.pages[index].text);
    assert.deepEqual(validateBookAggregateReviewSubmission(pageSubmission(input), input), pageSubmission(input));
  }
  assert.throws(() => validateBookAggregateReviewInput(mutated(pageInput(), scope => {
    scope.documentPage.previous = { resultHash: hash('fake-before-first'), summary: '首个原件页不能有前序结果。' };
  })));
  for (const previous of [null, {}, { resultHash: 'bad', summary: '前页摘要' },
    { resultHash: hash('previous'), summary: '文'.repeat(4001) }, { resultHash: hash('previous'), summary: '前页摘要', extra: true }])
    assert.throws(() => validateBookAggregateReviewInput(mutated(pageInput(1), scope => { scope.documentPage.previous = previous; })));
});

test('document page scopes cannot acquire aggregate dependencies, ledger heads, raw-prose grants or repair authority', () => {
  const legacy = aggregateInput();
  const changes = [scope => { scope.dependencies = legacy.scope.dependencies; }, scope => { scope.grants = legacy.scope.grants; },
    scope => { scope.issueHeads = [{}]; }, scope => { scope.sourceAssessments = [{}]; },
    scope => { scope.sequence = { start: 0, end: 1, total: 1 }; }, scope => { scope.page = {}; },
    scope => { scope.dispositionsHash = hash('dispositions'); }, scope => { scope.sourceAssessmentsHash = hash('sources'); },
    scope => { scope.purpose = 'book-final'; }, scope => { scope.purpose = 'book-reconcile'; }, scope => { scope.repairContext = {}; }];
  for (const change of changes) assert.throws(() => validateBookAggregateReviewInput(mutated(pageInput(), change)));
});

test('document page structure rejects damaged hashes, foreign scope identity and impossible page boundaries', () => {
  for (const extra of [{ taskId: 'foreign-task' }, { runId: 'foreign-run' }, { basisHash: hash('foreign-basis') }])
    assert.throws(() => validateBookAggregateReviewInput(pageInput(0, compiled(extra))));
  for (const change of [scope => { scope.documentPage.page.hash = hash('forged'); },
    scope => { scope.documentPage.page.source.sourceId = 'foreign-original'; },
    scope => { scope.documentPage.page.documentId = hash('foreign-document'); },
    scope => { scope.documentPage.page.index = scope.documentPage.manifest.pageCount; },
    scope => { scope.documentPage.page.start = 1; }, scope => { scope.documentPage.page.end = Number.MAX_SAFE_INTEGER + 1; },
    scope => { scope.documentPage.page.index = -0; }, scope => { scope.documentPage.manifest.pageCount = -0; }])
    assert.throws(() => validateBookAggregateReviewInput(mutated(pageInput(), change)));
  const single = compileBookReviewDocument(compiled().manifest.source, '单页原件');
  const singleInput = pageInput(0, single);
  assert.doesNotThrow(() => validateBookAggregateReviewInput(singleInput));
  assert.throws(() => validateBookAggregateReviewInput(mutated(singleInput, scope => { scope.documentPage.manifest.pagesHash = hash('changed-root'); })));
  const impossible = structuredClone(single.manifest); impossible.totalBytes = 0;
  assert.throws(() => validateBookReviewDocumentManifestStructure(impossible));
});

test('structural acceptance is explicitly weaker than host reconstruction from an authoritative original', () => {
  const document = compiled(), forged = structuredClone(document), page = forged.pages[1];
  page.text = '伪' + [...page.text].slice(1).join('');
  const { hash: _old, ...body } = page; page.hash = hash(body);
  assert.doesNotThrow(() => validateBookReviewDocumentPageStructure(forged.manifest, page));
  assert.doesNotThrow(() => validateBookAggregateReviewInput(pageInput(1, forged)));
  assert.throws(() => verifyBookReviewDocumentPages(document.manifest.source, ORIGINAL, forged.manifest, forged.pages), code('BOOK_REVIEW_DOCUMENT_INVALID'));
});

test('page results are local observations with no existing findings, quotations or repair plan', () => {
  const input = pageInput(), concern = { title: '本页动机观察相互冲突', detail: '当前原件页中的两项评审观察对人物是否主动归信判断不同，后续应结合原文复核。', repair: 'revise', evidence: [] };
  const output = pageSubmission(input, { verdict: 'needs-revision', concerns: [concern] });
  assert.deepEqual(validateBookAggregateReviewSubmission(output, input), output);
  assert.equal(Value.Check(bookAggregateDocumentReviewSchema, output), true);
  assert.equal(collectBookAggregateConcerns(input, output).length, 1);
  assert.throws(() => validateBookAggregateReviewSubmission(pageSubmission(input, { verdict: 'needs-revision' }), input), code('BOOK_AGGREGATE_FINDINGS_REQUIRED'));
  assert.throws(() => validateBookAggregateReviewSubmission({ ...output, verdict: 'complete' }, input), code('BOOK_AGGREGATE_COMPLETION_BLOCKED'));
  for (const replacement of [
    { existingFindings: [{ issueId: 'ungranted-issue', version: 1, hash: hash('issue') }] },
    { concerns: [{ ...concern, evidence: [{ grantId: 'ungranted-prose', start: 0, end: 1, quote: '原' }] }] },
    { repairPlan: {} },
    { concerns: Array.from({ length: 17 }, (_, index) => ({ ...concern, title: `问题${index}` })) },
    { summary: '长'.repeat(4001) },
  ]) {
    const invalid = { ...output, ...replacement };
    assert.throws(() => validateBookAggregateReviewSubmission(invalid, input));
    assert.equal(Value.Check(bookAggregateDocumentReviewSchema, invalid), false);
  }
});

test('ordinary V2 projection occupies exactly one original prose ordinal with a matching bounded judgement', () => {
  for (const input of [projectionInput(), projectionInput({ kind: 'source-assessment' })])
    assert.doesNotThrow(() => validateBookAggregateReviewInput(input));
  const input = projectionInput();
  const changes = [scope => { scope.dependencies[0].unit = aggregateInput().scope.dependencies[0].unit; },
    scope => { scope.dependencies[0].summary += '不一致'; }, scope => { scope.dependencies[0].verdict = 'unavailable'; },
    scope => { scope.dependencies[0].assessment.resultSetHash = 'not-a-digest'; },
    scope => { scope.dependencies[0].assessment.verdict = 'assessed'; scope.dependencies[0].verdict = 'assessed'; },
    scope => { scope.dependencies[0].assessment.summary = '长'.repeat(4001); scope.dependencies[0].summary = scope.dependencies[0].assessment.summary; },
    scope => { scope.dependencies[0].order.end = 2; scope.sequence.end = 2; scope.sequence.total = 2; },
    scope => { scope.dependencies[0].order = null; scope.sequence = null; }];
  for (const change of changes) assert.throws(() => validateBookAggregateReviewInput(mutated(input, change)));
  for (const extra of [{ taskId: 'foreign-task' }, { runId: 'foreign-run' }, { basisHash: hash('foreign-basis') }])
    assert.throws(() => validateBookAggregateReviewInput(projectionInput(extra)));
});

test('projection and ordinary aggregate dependencies preserve inherited concerns and the existing total cap', () => {
  let input = projectionInput(); input.scope.dependencies[0].concerns = [storedConcern()]; input = bind(input.scope);
  const output = aggregateSubmission(input, { concerns: [] });
  assert.deepEqual(collectBookAggregateConcerns(input, output), input.scope.dependencies[0].concerns);
  assert.throws(() => validateBookAggregateReviewSubmission({ ...output, verdict: 'complete' }, input), code('BOOK_AGGREGATE_COMPLETION_BLOCKED'));
  const many = mutated(input, scope => { scope.dependencies[0].concerns = Array.from({ length: 65 }, (_, index) => storedConcern({
    title: `继承问题${index}`, detail: '必须保留的问题', repair: 'revise', evidence: [],
  })); });
  assert.throws(() => validateBookAggregateReviewInput(many));
  const first = aggregateInput(), ordinary = nextAggregate(first, aggregateSubmission(first));
  const v2 = mutated(ordinary, scope => { scope.version = 'book-aggregate-review-scope-v2'; scope.documentPage = null; });
  assert.doesNotThrow(() => validateBookAggregateReviewInput(v2));
  assert.deepEqual(collectBookAggregateConcerns(v2, aggregateSubmission(v2, { concerns: [] })), ordinary.scope.dependencies[0].concerns);
});

function reconciledFindingInput(purpose = 'book-reduce') {
  let reconcile = aggregateInput('book-reconcile');
  const head = currentIssue(reconcile), reference = { issueId: head.issueId, version: head.version, hash: head.hash };
  reconcile.scope.issueHeads = [head]; reconcile.scope.page.issueTotal = 1; reconcile = bind(reconcile.scope);
  const assessment = aggregateSubmission(reconcile, { concerns: [], existingFindings: [reference] });
  assert.deepEqual(validateBookAggregateReviewSubmission(assessment, reconcile), assessment);
  const scope = aggregateInput(purpose).scope;
  scope.dependencies.push({ nodeId: 'reconciled-finding-node', nodeHash: hash(assessment),
    unit: { id: 'reconciled-finding-unit', kind: 'reconcile', hash: hash(reconcile.scope) }, order: null,
    summary: assessment.summary, verdict: assessment.verdict, findings: [{ ...reference, ledgerHash: scope.inputLedgerHash }], concerns: [], assessment });
  return { input: bind({ ...scope, version: 'book-aggregate-review-scope-v2', documentPage: null }), reference, head };
}

test('V2 reuses exact adopted dependency findings without copying issue heads while V1 still requires heads', () => {
  for (const purpose of ['book-reduce', 'book-final']) {
    const { input, reference, head } = reconciledFindingInput(purpose);
    assert.equal(input.scope.issueHeads.length, 0);
    assert(!JSON.stringify(input).includes(head.question), 'the original question is not copied into the later aggregate');
    assert.doesNotThrow(() => validateBookAggregateReviewInput(input));
    const output = aggregateSubmission(input, { concerns: [], existingFindings: [reference] });
    assert.deepEqual(validateBookAggregateReviewSubmission(output, input), output);
    const legacy = mutated(input, scope => { scope.version = 'book-aggregate-review-scope-v1'; delete scope.documentPage; });
    assert.doesNotThrow(() => validateBookAggregateReviewInput(legacy));
    assert.throws(() => validateBookAggregateReviewSubmission(aggregateSubmission(legacy, { concerns: [], existingFindings: [reference] }), legacy), code('BOOK_AGGREGATE_FINDING_CHANGED'));
  }
});

test('dependency findings require exact identity and the current ledger, with current open heads still usable', () => {
  const { input, reference, head } = reconciledFindingInput();
  for (const changed of [{ ...reference, version: reference.version + 1 }, { ...reference, hash: hash('other-issue-version') },
    { ...reference, issueId: 'unassigned-issue' }])
    assert.throws(() => validateBookAggregateReviewSubmission(aggregateSubmission(input, { concerns: [], existingFindings: [changed] }), input), code('BOOK_AGGREGATE_FINDING_CHANGED'));
  const stale = mutated(input, scope => { scope.dependencies.at(-1).findings[0].ledgerHash = hash('old-ledger'); });
  assert.doesNotThrow(() => validateBookAggregateReviewInput(stale));
  assert.throws(() => validateBookAggregateReviewSubmission(aggregateSubmission(stale, { concerns: [], existingFindings: [reference] }), stale), code('BOOK_AGGREGATE_FINDING_CHANGED'));
  const currentHead = mutated(stale, scope => { scope.issueHeads = [head]; });
  assert.doesNotThrow(() => validateBookAggregateReviewSubmission(aggregateSubmission(currentHead, { concerns: [], existingFindings: [reference] }), currentHead));
});

test('omitting all current dependency findings never grants V2 completion or an unsupported repair verdict', () => {
  for (const purpose of ['book-reduce', 'book-final']) {
    const { input } = reconciledFindingInput(purpose);
    assert.throws(() => validateBookAggregateReviewSubmission(aggregateSubmission(input, { verdict: 'complete', concerns: [], existingFindings: [] }), input), code('BOOK_AGGREGATE_COMPLETION_BLOCKED'));
    assert.throws(() => validateBookAggregateReviewSubmission(aggregateSubmission(input, { verdict: 'needs-revision', concerns: [], existingFindings: [] }), input), code('BOOK_AGGREGATE_FINDINGS_REQUIRED'));
  }
});

test('trusted operation selection separates old, V2 ordinary and document-page instructions', () => {
  const page = pageInput(), ordinary = projectionInput();
  assert.equal(bookAggregateReviewOperation('book-reduce'), bookAggregateSynthesisOperation);
  assert.equal(bookAggregateReviewOperation('book-final'), bookAggregateFinalOperation);
  assert.equal(bookAggregateReviewOperation('book-reduce', page.scope), bookAggregateDocumentOperation);
  assert.equal(bookAggregateReviewOperation('book-reduce', ordinary.scope), bookAggregateSynthesisV2Operation);
  assert.equal(bookAggregateDocumentOperation.toolName, 'submit_book_synthesis');
  assert.match(bookAggregateDocumentOperation.instructions, /只处理本次documentPage.page/);
  assert.match(bookAggregateSynthesisV2Operation.instructions, /投影不是完整原件/);
  assert.match(bookAggregateSynthesisV2Operation.instructions, /任何这些有效依赖findings都会阻止complete/);
  assert(!bookAggregateSynthesisOperation.instructions.includes('dependencies[].findings'));
  assert.notEqual(bookAggregateSynthesisOperation.instructions, bookAggregateSynthesisV2Operation.instructions);
  const final = mutated(aggregateInput('book-final'), scope => { scope.version = 'book-aggregate-review-scope-v2'; scope.documentPage = null; });
  assert.equal(bookAggregateReviewOperation('book-final', final.scope), bookAggregateFinalV2Operation);
  assert.equal(bookReviewOperationPacket(bookAggregateDocumentOperation, page).text, JSON.stringify(page));
  assert.equal(bookReviewOperationPacket(bookAggregateSynthesisV2Operation, ordinary).text, JSON.stringify(ordinary));
  for (const [operation, input] of [[bookAggregateSynthesisOperation, page], [bookAggregateSynthesisOperation, ordinary],
    [bookAggregateDocumentOperation, ordinary], [bookAggregateDocumentOperation, aggregateInput()],
    [bookAggregateSynthesisV2Operation, page], [bookAggregateFinalV2Operation, aggregateInput('book-final')]])
    assert.throws(() => bookReviewOperationPacket(operation, input), code('BOOK_AGGREGATE_REVIEW_SCOPE_CHANGED'));
  assert.throws(() => bookAggregateReviewOperation('book-final', page.scope), code('BOOK_AGGREGATE_REVIEW_SCOPE_CHANGED'));
});
