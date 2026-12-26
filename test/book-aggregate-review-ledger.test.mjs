import assert from 'node:assert/strict';
import test from 'node:test';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { applyClosureLedgerRound, closureDispositionsHash, closureReviewNodeHash, createClosureLedger, evaluateClosureGate, validateClosureReviewDag } from '../dist/book-closure/ledger.js';
import { sourceAssessmentsFor, sourceAssessmentsHash } from './helpers/closure-assessment-fixture.mjs';
import { compileBookRepairTargetCommitment } from '../dist/book-closure/repair-target-domain.js';
import { aggregateFixture, aggregateSubmission, finishAggregate } from './helpers/book-aggregate-review-fixture.mjs';
import { findingsFor } from './helpers/book-review-synthesis-fixture.mjs';

/** Pure domain proof fixture, not a claim of model transport or quality. */
function fixture({ observation = 'assessed', unresolved = false } = {}) {
  const basisHash = hash('aggregate graph'); let ledger = createClosureLedger(basisHash);
  if (unresolved) ledger = applyClosureLedgerRound(ledger, { roundId: 'open-round', basisHash, expectedLedgerHash: ledger.hash,
    operations: [{ kind: 'add', localKey: 'promise', title: '未回应的信', question: '信中说了什么？', disposition: 'open',
      rationale: '原文仍未说明。', evidence: [{ grantId: 'grant', start: 0, end: 2, quote: '旧信' }], supersededBy: null }] },
  { basisHash, allocations: [{ localKey: 'promise', issueId: 'promise', origin: 'inferred-from-prose', mandatory: false,
    inventoryItemIds: ['source'], sourceGrantIds: ['grant'] }], grants: [{ id: 'grant', basisHash, kind: 'prose',
    sourceId: 'source', textHash: hash('旧信'), start: 0, end: 2, text: '旧信' }] }).state;
  const sourceAssessments = sourceAssessmentsFor(ledger, ['source']);
  const sourcesHash = sourceAssessmentsHash(sourceAssessments), dispositionHash = closureDispositionsHash(ledger);
  const units = ['prose', 'inventory', 'reconcile'].map(kind => ({ id: kind, kind, hash: hash(kind) }));
  const nodes = units.map(unit => ({ id: unit.id, kind: 'leaf', basisHash, inputLedgerHash: ledger.hash, outputLedgerHash: null,
    findings: [], receiptId: `receipt-${unit.id}`, unit, dependencies: [], verdict: unit.kind === 'reconcile' ? 'complete' : observation,
    dispositionsHash: unit.kind === 'reconcile' ? dispositionHash : null, sourceAssessmentsHash: unit.kind === 'reconcile' ? sourcesHash : null }));
  nodes.push({ id: 'reduce', kind: 'reduce', basisHash, inputLedgerHash: ledger.hash, outputLedgerHash: null, findings: [], receiptId: 'receipt-reduce', unit: null,
    dependencies: nodes.slice(0, 2).map(node => ({ nodeId: node.id, hash: closureReviewNodeHash(node) })), verdict: 'complete', dispositionsHash: null, sourceAssessmentsHash: null });
  nodes.push({ id: 'final', kind: 'final', basisHash, inputLedgerHash: ledger.hash, outputLedgerHash: null, findings: [], receiptId: 'receipt-final', unit: null,
    dependencies: [nodes[2], nodes[3]].map(node => ({ nodeId: node.id, hash: closureReviewNodeHash(node) })), verdict: 'complete', dispositionsHash: dispositionHash, sourceAssessmentsHash: sourcesHash });
  const graph = { basisHash, rootId: 'final', nodes }, authority = { basisHash, inventoryItemIds: ['source'], sourceAssessments, requiredUnits: units, receipts: [] };
  function resign() {
    const byId = new Map(graph.nodes.map(node => [node.id, node]));
    for (const node of graph.nodes) for (const dependency of node.dependencies) dependency.hash = closureReviewNodeHash(byId.get(dependency.nodeId));
    authority.receipts = graph.nodes.map(node => ({ id: node.receiptId, basisHash, kind: 'assessment', status: 'valid', nodeHash: closureReviewNodeHash(node) }));
  }
  resign(); return { graph, authority, ledger, resign, review: () => ({ basisHash, ledger, sourceAssessmentsHash: sourcesHash, requiredUnits: units, receipts: authority.receipts }) };
}
test('real observation vocabulary permits prose/source leaves and still requires a final judgement', () => {
  const f = fixture(); assert.equal(validateClosureReviewDag(f.graph, f.review()).verdict, 'complete');
  assert.equal(evaluateClosureGate(f.ledger, f.graph, f.authority).allowed, true);
  for (const id of ['reconcile', 'reduce', 'final']) {
    const x = fixture(); x.graph.nodes.find(node => node.id === id).verdict = 'assessed'; x.resign();
    assert.throws(() => validateClosureReviewDag(x.graph, x.review()), error => error.code === 'CLOSURE_OBSERVATION_NOT_VERDICT');
  }
});
test('old graph without optional concernHashes retains exactly the previous node hash shape', () => {
  const f = fixture({ observation: 'complete' });
  for (const node of f.graph.nodes) { assert.equal(Object.hasOwn(node, 'concernHashes'), false); assert.equal(closureReviewNodeHash(node), hash(node)); }
  assert.equal(evaluateClosureGate(f.ledger, f.graph, f.authority).allowed, true);
});
test('zero-ledger new global concern permits needs-revision and blocks final override', () => {
  const f = fixture(), reduce = f.graph.nodes.find(node => node.id === 'reduce');
  reduce.verdict = 'needs-revision'; reduce.concernHashes = [hash('real admitted global concern')]; f.resign();
  assert.equal(f.ledger.issues.length, 0); assert.doesNotThrow(() => validateClosureReviewDag(f.graph, f.review()));
  const gate = evaluateClosureGate(f.ledger, f.graph, f.authority); assert.equal(gate.allowed, false); assert.ok(gate.reasons.includes('CLOSURE_REVIEW_CONCERNS_UNRESOLVED'));
});
test('later reduction can retain an inherited concern without inventing a second submission concern', () => {
  const f = fixture(), previous = f.graph.nodes.find(node => node.id === 'reduce'), final = f.graph.nodes.at(-1);
  previous.verdict = 'needs-revision'; previous.concernHashes = [hash('one actual concern')];
  const next = { ...previous, id: 'next-reduce', receiptId: 'receipt-next', concernHashes: [], dependencies: [{ nodeId: previous.id, hash: closureReviewNodeHash(previous) }] };
  f.graph.nodes.splice(-1, 0, next); final.dependencies[1] = { nodeId: next.id, hash: closureReviewNodeHash(next) }; f.resign();
  assert.doesNotThrow(() => validateClosureReviewDag(f.graph, f.review()));
  assert.ok(evaluateClosureGate(f.ledger, f.graph, f.authority).reasons.includes('CLOSURE_REVIEW_CONCERNS_UNRESOLVED'));
});
test('concerns are bounded, unique and unavailable on old observation leaves; empty needs-revision remains invalid', () => {
  for (const change of [g => { g.nodes[0].concernHashes = [hash('impossible old leaf concern')]; },
    g => { g.nodes[3].concernHashes = [hash('same'), hash('same')]; }, g => { g.nodes[3].concernHashes = Array.from({ length: 17 }, (_, i) => hash(i)); },
    g => { g.nodes[3].verdict = 'needs-revision'; }]) {
    const f = fixture(); change(f.graph); f.resign(); assert.throws(() => validateClosureReviewDag(f.graph, f.review()));
  }
});

function targetsFor(f, sources = f.ledger.issues.map(issue => ({ kind: 'issue', issue, ledgerHash: f.ledger.hash,
  raw: { requestId: `request-${issue.issueId}`, outputId: `raw-${issue.issueId}`, outputHash: hash('original response'),
    toolCallId: 'call', argumentsHash: hash('original arguments') } }))) {
  return compileBookRepairTargetCommitment({ projectId: 'project', taskId: 'review', runId: 'run',
    basisHash: f.ledger.basisHash, ledgerHash: f.ledger.hash }, sources);
}
test('host-bound V3 global targets explain empty local criticism without clearing the actual ledger or changing legacy hashes', () => {
  const f = fixture({ unresolved: true }), reduce = f.graph.nodes.find(node => node.id === 'reduce');
  reduce.verdict = 'needs-revision'; reduce.targets = targetsFor(f); f.resign();
  assert.equal(reduce.findings.length, 0); assert.equal(reduce.targets.issueCount, 1);
  assert.doesNotThrow(() => validateClosureReviewDag(f.graph, f.review()));
  const decision = evaluateClosureGate(f.ledger, f.graph, f.authority);
  assert.equal(decision.allowed, false); assert(decision.reasons.includes('CLOSURE_ISSUES_OPEN'));
  assert(!decision.reasons.includes('CLOSURE_REVIEW_FINDINGS_REQUIRED'));
  const original = fixture({ observation: 'complete' });
  for (const node of original.graph.nodes) { assert(!Object.hasOwn(node, 'targets')); assert.equal(closureReviewNodeHash(node), hash(node)); }
});
test('V3 targets cannot invent an empty universe, change epoch, attach to an observation or bypass the admitted node hash', () => {
  for (const mutate of [
    (f, node) => { node.targets = targetsFor(f, []); },
    (_f, node) => { node.targets.basis.ledgerHash = hash('other ledger'); },
    (f, node) => { f.graph.nodes[0].targets = node.targets; },
  ]) {
    const f = fixture({ unresolved: true }), node = f.graph.nodes.find(node => node.id === 'reduce');
    node.verdict = 'needs-revision'; node.targets = targetsFor(f); mutate(f, node); f.resign();
    assert.throws(() => validateClosureReviewDag(f.graph, f.review()), error => error.code === 'CLOSURE_REVIEW_TARGETS_CHANGED');
  }
  const f = fixture({ unresolved: true }), node = f.graph.nodes.find(node => node.id === 'reduce');
  node.targets = targetsFor(f); f.resign(); node.targets.hash = hash('changed target root');
  assert.throws(() => validateClosureReviewDag(f.graph, f.review()), error => error.code === 'CLOSURE_REVIEW_RECEIPT_REQUIRED');
});
test('V3 target counts cannot omit an actual inherited concern producer even if final says complete', () => {
  const f = fixture(), reduce = f.graph.nodes.find(node => node.id === 'reduce');
  reduce.concernHashes = [hash('actual concern')]; reduce.verdict = 'needs-revision';
  f.graph.nodes.at(-1).targets = targetsFor(f); f.resign();
  assert.throws(() => validateClosureReviewDag(f.graph, f.review()), error => error.code === 'CLOSURE_REVIEW_TARGETS_CHANGED');
});
test('actual V3 empty local branches retain global issues and the concern gate after real page requests', { timeout: 60000 }, t => {
  const f = aggregateFixture(t, { sourceText: '她把旧信放进口袋，沿着河岸寻找船夫。'.repeat(5), makeFindings: findingsFor });
  let added = false, emptyIndependentBranch = false, requests = 0;
  for (;;) {
    const input = f.prepareAggregate(); if (!input) break;
    assert.equal(input.scope.version, 'book-aggregate-review-scope-v5'); assert(input.scope.targets.issueCount > 0);
    const submission = aggregateSubmission(input);
    if (!added) {
      submission.concerns.push({ title: '离别仍缺少准备', detail: '这是一个真实采用并持续保留的整体问题。', repair: 'revise', evidence: [] });
      added = true;
    } else if (input.scope.documentPage && input.scope.targets.concernCount === 0) {
      assert.equal(submission.verdict, 'needs-revision'); assert.deepEqual(submission.existingFindings, []);
      emptyIndependentBranch = true;
    }
    finishAggregate(f, f.beginAggregate(input), submission); requests++;
  }
  assert(emptyIndependentBranch);
  const progress = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id);
  assert.equal(progress.gateAllowed, false); assert.equal(progress.finalVerdict, 'needs-revision');
  assert(progress.gateReasons.includes('CLOSURE_ISSUES_OPEN')); assert(progress.gateReasons.includes('CLOSURE_REVIEW_CONCERNS_UNRESOLVED'));
  assert(!progress.gateReasons.includes('CLOSURE_REVIEW_FINDINGS_REQUIRED')); assert(!progress.gateReasons.includes('CLOSURE_REVIEW_TARGETS_CHANGED'));
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
  t.diagnostic(JSON.stringify({ requests, emptyIndependentBranch, gateReasons: progress.gateReasons }));
});
