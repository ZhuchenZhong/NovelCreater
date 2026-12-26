import test from 'node:test';
import assert from 'node:assert/strict';
import { DomainError } from '../dist/core/domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { sourceAssessmentsFor, sourceAssessmentsHash } from './helpers/closure-assessment-fixture.mjs';
import { applyClosureLedgerRound, closureDispositionsHash, closureReviewNodeHash, createClosureLedger, createClosureLedgerReplay,
  CLOSURE_LEDGER_LIMITS, evaluateClosureGate, replayClosureLedger, validateClosureLedger, validateClosureReviewDag,
} from '../dist/book-closure/ledger.js';

const basisHash = hashNarrativeValue({ book: 'fixture', accepted: ['immutable-candidate-1'] });
const hash = hashNarrativeValue, copy = structuredClone;
const code = expected => error => error instanceof DomainError && error.code === expected;
function freeze(value) { if (value && typeof value === 'object') { Object.freeze(value); for (const child of Object.values(value)) freeze(child); } return value; }
function sources() {
  return [
    { id: 'prose', basisHash, kind: 'prose', sourceId: 'candidate-1', textHash: hash('whole-source'), start: 0, end: [...'𠮷归还信封，留下一个未回答的问题。'].length, text: '𠮷归还信封，留下一个未回答的问题。' },
    { id: 'author', basisHash, kind: 'author-explicit', sourceId: 'author-request-v1', textHash: hash('author-original'), start: 0, end: 5, text: '必须归还信封' },
    { id: 'design', basisHash, kind: 'approved-design', sourceId: 'architecture-v1', textHash: hash('design-original'), start: 0, end: 6, text: '保留未说的告别' },
  ].map(grant => ({ ...grant, end: [...grant.text].length }));
}
const reference = grant => ({ grantId: grant.id, start: grant.start, end: grant.end, quote: grant.text });
function addition(state, { roundId = `round-${state.revision + 1}`, issueId = `issue-${state.revision + 1}`, origin = 'inferred-from-prose', mandatory = false,
  disposition = 'open', inventoryItemIds = ['inventory-promise'], supersededBy = null } = {}) {
  const grants = sources(), originGrant = grants.find(item => item.kind === (origin === 'author-explicit' || origin === 'approved-design' ? origin : 'prose'));
  const authority = { basisHash, allocations: [{ localKey: 'discovery', issueId, origin, mandatory, inventoryItemIds, sourceGrantIds: [originGrant.id] }], grants };
  const round = { roundId, basisHash, expectedLedgerHash: state.hash, operations: [{ kind: 'add', localKey: 'discovery', title: '信封的去处', question: '是否已经归还信封？', disposition,
    rationale: '根据实际正文核对，不强迫回答所有开放问题。', evidence: [reference(originGrant), ...(originGrant.kind !== 'prose' && !['open', 'unavailable'].includes(disposition) ? [reference(grants[0])] : [])], supersededBy }] };
  return { round, authority };
}
function change(state, disposition, { issueId = 'issue-1', roundId = `round-${state.revision + 1}`, supersededBy = null } = {}) {
  const previous = state.issues.findLast(item => item.issueId === issueId), grants = sources();
  return { round: { roundId, basisHash, expectedLedgerHash: state.hash, operations: [{ kind: 'update', issueId, expectedVersion: previous.version,
    expectedHash: previous.hash, disposition, rationale: '重新查阅原文后明确更新这一项判断。', evidence: [reference(grants[0])], supersededBy }] },
  authority: { basisHash, allocations: [], grants } };
}
const apply = (state, input) => applyClosureLedgerRound(state, input.round, input.authority);
test('incremental ledger replay isolates its verified prefix and rejects invalid rounds without advancing', () => {
  const empty = createClosureLedger(basisHash);
  const base = apply(empty, addition(empty)).state;
  const seed = copy(base), advance = createClosureLedgerReplay(seed);
  seed.issues[0].question = '篡改原件';
  assert.throws(() => createClosureLedgerReplay(seed), code('CLOSURE_LEDGER_CHANGED'));
  const first = change(base, 'resolved'), valid = copy(first);
  const expected = apply(base, valid);
  const result = advance(first.round, first.authority);
  assert.deepEqual(result, expected);
  result.state.issues[0].inventoryItemIds.length = 0;
  result.receipt.changed[0].hash = hash('forged');
  first.round.operations[0].evidence[0].quote = '篡改引文';
  assert.deepEqual(advance(valid.round, valid.authority), apply(expected.state, valid));
  const second = change(expected.state, 'open'), invalid = copy(second);
  invalid.round.operations[0].evidence[0].quote = '篡改引文';
  assert.throws(() => advance(invalid.round, invalid.authority), code('CLOSURE_EVIDENCE_NOT_PROVIDED'));
  assert.throws(() => advance(first.round, first.authority), code('CLOSURE_ROUND_CONFLICT'));
  const next = advance(second.round, second.authority);
  assert.deepEqual(next, apply(expected.state, second)); validateClosureLedger(next.state);
});
test('whole adopted questions retain combining Unicode while complete round and question bounds still apply', () => {
  const state = createClosureLedger(basisHash), input = addition(state);
  input.round.operations[0].question = 'e\u0301'.repeat(1500);
  const saved = apply(state, input).state; assert.equal(saved.issues[0].question, input.round.operations[0].question);
  validateClosureLedger(saved);
  input.round.operations[0].question = 'q'.repeat(CLOSURE_LEDGER_LIMITS.maxQuestionCodePoints);
  assert.equal(apply(state, input).state.issues[0].question.length, 50000);
  input.round.operations[0].question += 'q'; assert.throws(() => apply(state, input), code('INVALID_CLOSURE_LEDGER'));
});
function readyState(options = {}) {
  const empty = createClosureLedger(basisHash), input = addition(empty, { disposition: 'resolved', ...options });
  return { empty, input, state: apply(empty, input).state };
}
function graphFor(state, { proseCount = 2, initialHash = createClosureLedger(basisHash).hash, verdict = 'complete', leafVerdict = 'complete' } = {}) {
  const sourceAssessments = sourceAssessmentsFor(state, ['inventory-promise']), sourceHash = sourceAssessmentsHash(sourceAssessments);
  const units = [...Array.from({ length: proseCount }, (_, index) => ({ id: `prose-${index + 1}`, kind: 'prose', hash: hash({ chapter: index + 1, exactText: 'complete' }) })),
    { id: 'inventory', kind: 'inventory', hash: hash(['inventory-promise']) }, { id: 'reconcile', kind: 'reconcile', hash: hash({ ledgerHash: state.hash }) }];
  const dispositionHash = closureDispositionsHash(state), nodes = units.map(unit => ({ id: `leaf-${unit.id}`, kind: 'leaf', basisHash,
    inputLedgerHash: unit.kind === 'reconcile' ? state.hash : initialHash, outputLedgerHash: null, findings: [], receiptId: `receipt-${unit.id}`, unit: copy(unit), dependencies: [],
    verdict: leafVerdict, dispositionsHash: unit.kind === 'reconcile' ? dispositionHash : null,
    sourceAssessmentsHash: unit.kind === 'reconcile' ? sourceHash : null }));
  let layer = [...nodes], level = 0;
  while (layer.length > 2) {
    const next = []; for (let start = 0; start < layer.length; start += 2) {
      const id = `reduce-${level}-${start}`, node = { id, kind: 'reduce', basisHash, inputLedgerHash: state.hash, outputLedgerHash: null, findings: [], receiptId: `receipt-${id}`, unit: null,
        dependencies: layer.slice(start, start + 2).map(child => ({ nodeId: child.id, hash: closureReviewNodeHash(child) })), verdict: 'complete', dispositionsHash: null, sourceAssessmentsHash: null };
      nodes.push(node); next.push(node);
    } layer = next; level++;
  }
  nodes.push({ id: 'final', kind: 'final', basisHash, inputLedgerHash: state.hash, outputLedgerHash: null, findings: [], receiptId: 'receipt-final', unit: null,
    dependencies: layer.map(child => ({ nodeId: child.id, hash: closureReviewNodeHash(child) })), verdict, dispositionsHash: dispositionHash, sourceAssessmentsHash: sourceHash });
  const graph = { basisHash, rootId: 'final', nodes };
  const authority = { basisHash, inventoryItemIds: ['inventory-promise'], sourceAssessments, requiredUnits: units, receipts: proofs(graph) };
  return { graph, authority, review: () => ({ basisHash, ledger: state, sourceAssessmentsHash: sourceAssessmentsHash(authority.sourceAssessments), requiredUnits: authority.requiredUnits, receipts: authority.receipts }) };
}
function proofs(graph) { return graph.nodes.map(node => ({ id: node.receiptId, basisHash: node.basisHash, kind: 'assessment', status: 'valid', nodeHash: closureReviewNodeHash(node) })); }
function resign(graph) {
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  // Test fixtures are in dependency order, except deliberately cyclic adversarial cases.
  for (const node of graph.nodes) for (const dependency of node.dependencies) if (byId.has(dependency.nodeId)) dependency.hash = closureReviewNodeHash(byId.get(dependency.nodeId));
  return proofs(graph);
}

test('immutable rounds preserve omissions, exact version chains, stable host IDs and deterministic replay', () => {
  const empty = createClosureLedger(basisHash), first = addition(empty), one = apply(freeze(empty), freeze(first)).state;
  const second = addition(one, { issueId: 'issue-2', inventoryItemIds: [], disposition: 'deliberately-open' }), two = apply(freeze(one), freeze(second)).state;
  const third = change(two, 'resolved'), final = apply(freeze(two), freeze(third)).state;
  assert.equal(empty.issues.length, 0); assert.equal(one.issues[0].disposition, 'open');
  assert.deepEqual(final.issues.map(item => [item.issueId, item.version]), [['issue-1', 1], ['issue-2', 1], ['issue-1', 2]]);
  assert.equal(final.issues[2].previousHash, final.issues[0].hash); assert.equal(final.issues[1].disposition, 'deliberately-open');
  assert.deepEqual(replayClosureLedger(basisHash, [first, second, third]), final); validateClosureLedger(final);
  const retry = apply(final, first); assert.equal(retry.replayed, true); assert.deepEqual(retry.state, final); assert.deepEqual(retry.receipt, final.rounds[0]);
  retry.state.issues[0].title = '独立返回值'; assert.equal(final.issues[0].title, '信封的去处');
});

test('retries cannot change content or host allocation; ledger and per-issue CAS are independent', () => {
  const { input, state } = readyState();
  const altered = copy(input); altered.round.operations[0].rationale = '另一个请求'; assert.throws(() => apply(state, altered), code('CLOSURE_ROUND_CONFLICT'));
  const reallocated = copy(input); reallocated.authority.allocations[0].issueId = 'new-id'; assert.throws(() => apply(state, reallocated), code('CLOSURE_ROUND_CONFLICT'));
  const stale = change(state, 'open'); stale.round.expectedLedgerHash = '0'.repeat(64); assert.throws(() => apply(state, stale), code('CLOSURE_LEDGER_CHANGED'));
  const wrongVersion = change(state, 'open'); wrongVersion.round.operations[0].expectedVersion = 2; assert.throws(() => apply(state, wrongVersion), code('CLOSURE_ISSUE_CHANGED'));
  const wrongHash = change(state, 'open'); wrongHash.round.operations[0].expectedHash = '0'.repeat(64); assert.throws(() => apply(state, wrongHash), code('CLOSURE_ISSUE_CHANGED'));
});

test('authority assigns identity and provenance; model-added authority fields are rejected', () => {
  const empty = createClosureLedger(basisHash), input = addition(empty, { origin: 'author-explicit', mandatory: true });
  const spoof = copy(input); spoof.round.operations[0].mandatory = false; assert.throws(() => apply(empty, spoof), code('INVALID_CLOSURE_LEDGER'));
  const selfGrant = copy(input); selfGrant.round.grants = input.authority.grants; assert.throws(() => apply(empty, selfGrant), code('INVALID_CLOSURE_LEDGER'));
  const missingId = copy(input); missingId.authority.allocations = []; assert.throws(() => apply(empty, missingId), code('CLOSURE_ISSUE_ID_NOT_ALLOCATED'));
  const falseOrigin = copy(input); falseOrigin.round.operations[0].evidence = [reference(input.authority.grants[0])]; assert.throws(() => apply(empty, falseOrigin), code('CLOSURE_ORIGIN_NOT_PROVIDED'));
});

test('exact host-provided source windows verify Unicode code points, not model-supplied quotes or hashes', () => {
  const empty = createClosureLedger(basisHash), input = addition(empty);
  input.round.operations[0].evidence = [{ grantId: 'prose', start: 0, end: 1, quote: '𠮷' }];
  const result = apply(empty, input).state; assert.equal(result.issues[0].evidence[0].quote, '𠮷'); assert.equal(result.issues[0].evidence[0].textHash, sources()[0].textHash);
  for (const ref of [{ grantId: 'invented', start: 0, end: 1, quote: '𠮷' }, { grantId: 'prose', start: 0, end: 1, quote: '吉' },
    { grantId: 'prose', start: 100, end: 101, quote: '𠮷' }]) {
    const invalid = copy(input); invalid.round.operations[0].evidence = [ref]; assert.throws(() => apply(empty, invalid), code('CLOSURE_EVIDENCE_NOT_PROVIDED'));
  }
});

test('author hard requirements cannot silently become optional, open-ended, non-obligations or replacements', () => {
  const { state } = readyState({ origin: 'author-explicit', mandatory: true, disposition: 'open' });
  for (const disposition of ['deliberately-open', 'not-an-obligation', 'superseded'])
    assert.throws(() => apply(state, change(state, disposition, { supersededBy: disposition === 'superseded' ? 'some-other-issue' : null })), code('CLOSURE_AUTHOR_REQUIREMENT'));
  const success = apply(state, change(state, 'resolved')).state; assert.equal(success.issues.at(-1).mandatory, true); assert.equal(success.issues.at(-1).origin, 'author-explicit');
  const unavailable = apply(state, change(state, 'unavailable')).state; const x = graphFor(unavailable);
  assert.ok(evaluateClosureGate(unavailable, x.graph, x.authority).reasons.includes('CLOSURE_ISSUES_UNAVAILABLE'));
});

test('ordinary intentional openness and non-obligations can finish only with supplied prose evidence', () => {
  for (const disposition of ['deliberately-open', 'not-an-obligation']) {
    const { state } = readyState({ disposition, origin: 'agent-artistic-choice' }), x = graphFor(state);
    assert.equal(evaluateClosureGate(state, x.graph, x.authority).allowed, true);
  }
  const { empty, input } = readyState({ origin: 'approved-design', disposition: 'open' });
  input.round.operations[0].disposition = 'deliberately-open'; assert.throws(() => apply(empty, input), code('CLOSURE_PROSE_EVIDENCE_REQUIRED'));
});

test('artistic choices may originate in approved design without being mistaken for prose realization', () => {
  const empty = createClosureLedger(basisHash), input = addition(empty, { origin: 'agent-artistic-choice', disposition: 'open' });
  input.authority.allocations[0].sourceGrantIds = ['design']; input.round.operations[0].evidence = [reference(sources()[2])];
  const state = apply(empty, input).state; assert.equal(state.issues[0].origin, 'agent-artistic-choice'); assert.equal(state.issues[0].evidence[0].kind, 'approved-design');
  input.round.operations[0].disposition = 'deliberately-open'; assert.throws(() => apply(empty, input), code('CLOSURE_PROSE_EVIDENCE_REQUIRED'));
});

test('a new discovery does not erase old issues and later blocks may revisit earlier issues', () => {
  const { state: first } = readyState(), newIssue = addition(first, { issueId: 'later-discovery', inventoryItemIds: [], disposition: 'open' });
  const second = apply(first, newIssue).state, revisit = change(second, 'open'), third = apply(second, revisit).state;
  const x = graphFor(third), denied = evaluateClosureGate(third, x.graph, x.authority);
  assert.equal(denied.allowed, false); assert.equal(denied.counts.open, 2); assert.ok(denied.reasons.includes('CLOSURE_ISSUES_OPEN'));
  const noMention = { round: { roundId: 'silence', basisHash, expectedLedgerHash: third.hash, operations: [] }, authority: { basisHash, allocations: [], grants: [] } };
  const fourth = apply(third, noMention).state; assert.deepEqual(fourth.issues, third.issues);
});

test('supersession requires an extant acyclic replacement and an open replacement still blocks closure', () => {
  const { state: one } = readyState({ disposition: 'open' });
  assert.throws(() => apply(one, change(one, 'superseded', { supersededBy: 'missing' })), code('CLOSURE_SUPERSESSION_MISSING'));
  const two = apply(one, addition(one, { issueId: 'replacement', inventoryItemIds: [] })).state;
  const three = apply(two, change(two, 'superseded', { supersededBy: 'replacement' })).state;
  assert.throws(() => apply(three, change(three, 'superseded', { issueId: 'replacement', supersededBy: 'issue-1' })), code('CLOSURE_SUPERSESSION_CYCLE'));
  let x = graphFor(three); assert.equal(evaluateClosureGate(three, x.graph, x.authority).allowed, false);
  const four = apply(three, change(three, 'resolved', { issueId: 'replacement' })).state; x = graphFor(four); assert.equal(evaluateClosureGate(four, x.graph, x.authority).allowed, true);
});

test('basis changes reject rounds, grants and completion instead of borrowing prior-book evidence', () => {
  const { empty, input, state } = readyState(), other = hash({ different: true });
  const bad = copy(input); bad.round.basisHash = other; assert.throws(() => apply(empty, bad), code('CLOSURE_BASIS_CHANGED'));
  const grant = copy(input); grant.authority.grants[0].basisHash = other; assert.throws(() => apply(empty, grant), code('CLOSURE_BASIS_CHANGED'));
  const x = graphFor(state); x.authority.basisHash = other; assert.throws(() => evaluateClosureGate(state, x.graph, x.authority), code('CLOSURE_BASIS_CHANGED'));
});

test('host inventory completeness is checked outside the model-populated ledger', () => {
  const { state } = readyState(), x = graphFor(state); x.authority.inventoryItemIds.push('author-obligation-never-proposed');
  assert.ok(evaluateClosureGate(state, x.graph, x.authority).reasons.includes('CLOSURE_INVENTORY_INCOMPLETE'));
  x.authority.inventoryItemIds = []; assert.ok(evaluateClosureGate(state, x.graph, x.authority).reasons.includes('CLOSURE_INVENTORY_CHANGED'));
  const empty = createClosureLedger(basisHash), y = graphFor(empty);
  // A fully reviewed context-only source need not become a fabricated plot obligation.
  assert.equal(evaluateClosureGate(empty, y.graph, y.authority).allowed, true);
  y.authority.sourceAssessments.assessments = []; y.authority.sourceAssessments.receipts = [];
  assert.ok(evaluateClosureGate(empty, y.graph, y.authority).reasons.includes('CLOSURE_INVENTORY_INCOMPLETE'));
});

test('a 23,973-item host inventory is preserved across bounded rounds and fully checked by the gate', () => {
  const inventory = Array.from({ length: 23973 }, (_, index) => `historical-promise-${index + 1}`);
  assert.ok(CLOSURE_LEDGER_LIMITS.maxInventoryItems > inventory.length); assert.ok(CLOSURE_LEDGER_LIMITS.maxIssues > inventory.length);
  let state = createClosureLedger(basisHash);
  for (let start = 0; start < inventory.length; start += 1000) {
    state = apply(state, addition(state, { issueId: `issue-group-${start}`, disposition: 'resolved', inventoryItemIds: inventory.slice(start, start + 1000) })).state;
  }
  assert.equal(state.rounds.length, 24); assert.equal(new Set(state.issues.flatMap(issue => issue.inventoryItemIds)).size, 23973);
  assert.deepEqual(new Set(state.issues.flatMap(issue => issue.inventoryItemIds)), new Set(inventory));
  const x = graphFor(state); x.authority.inventoryItemIds = inventory;
  x.authority.sourceAssessments = sourceAssessmentsFor(state, inventory);
  for (const node of x.graph.nodes) if (node.kind === 'final' || node.unit?.kind === 'reconcile') node.sourceAssessmentsHash = sourceAssessmentsHash(x.authority.sourceAssessments);
  x.authority.requiredUnits.find(unit => unit.kind === 'inventory').hash = hash(inventory);
  x.graph.nodes.find(node => node.unit?.kind === 'inventory').unit.hash = hash(inventory); x.authority.receipts = resign(x.graph);
  assert.equal(evaluateClosureGate(state, x.graph, x.authority).allowed, true);
  x.authority.inventoryItemIds = [...inventory, 'omitted-earliest-promise'];
  assert.ok(evaluateClosureGate(state, x.graph, x.authority).reasons.includes('CLOSURE_INVENTORY_INCOMPLETE'));
  x.authority.inventoryItemIds = Array.from({ length: CLOSURE_LEDGER_LIMITS.maxInventoryItems + 1 }, (_, index) => `item-${index}`);
  assert.throws(() => evaluateClosureGate(state, x.graph, x.authority), error => error instanceof DomainError);
});

test('multi-level reduction covers the complete host universe without placing prose or all issues in a node', () => {
  const { state } = readyState(), x = graphFor(state, { proseCount: 35 });
  freeze(x.graph); freeze(x.authority);
  const reviewed = validateClosureReviewDag(x.graph, x.review()); assert.equal(reviewed.coveredUnitIds.length, 37); assert.ok(reviewed.depth > 3);
  assert.ok(x.graph.nodes.every(node => node.dependencies.length <= 2)); assert.equal(evaluateClosureGate(state, x.graph, x.authority).allowed, true);
});

test('a last-N-chunks review is not full-book coverage; every layer requires a valid assessment receipt', () => {
  const { state } = readyState(), x = graphFor(state);
  x.authority.requiredUnits.push({ id: 'unread-opening', kind: 'prose', hash: hash('opening') });
  assert.throws(() => validateClosureReviewDag(x.graph, x.review()), code('CLOSURE_COVERAGE_INCOMPLETE'));
  for (const mutation of [proof => { proof.kind = 'read'; }, proof => { proof.status = 'unavailable'; }, proof => { proof.status = 'revoked'; }, proof => { proof.nodeHash = '0'.repeat(64); }]) {
    const y = graphFor(state); mutation(y.authority.receipts[0]); assert.ok(evaluateClosureGate(state, y.graph, y.authority).reasons.includes('CLOSURE_REVIEW_RECEIPT_REQUIRED'));
  }
  const y = graphFor(state); y.authority.receipts = y.authority.receipts.filter(proof => proof.id !== 'receipt-reduce-0-0');
  assert.throws(() => validateClosureReviewDag(y.graph, y.review()), code('CLOSURE_REVIEW_RECEIPT_REQUIRED'));
});

test('historical leaf ledger inputs remain valid, while reconciliation and final must bind every current disposition', () => {
  const { empty, state: one } = readyState(), earlier = graphFor(one);
  const two = apply(one, addition(one, { issueId: 'new-finding', inventoryItemIds: [], disposition: 'deliberately-open' })).state;
  const later = graphFor(two); assert.equal(closureReviewNodeHash(earlier.graph.nodes[0]), closureReviewNodeHash(later.graph.nodes[0]));
  assert.equal(later.graph.nodes[0].inputLedgerHash, empty.hash); assert.equal(evaluateClosureGate(two, later.graph, later.authority).allowed, true);
  for (const nodeId of ['leaf-reconcile', 'final']) {
    const x = graphFor(two), node = x.graph.nodes.find(item => item.id === nodeId); node.inputLedgerHash = one.hash; x.authority.receipts = resign(x.graph);
    assert.ok(evaluateClosureGate(two, x.graph, x.authority).reasons.includes('CLOSURE_RECONCILIATION_STALE'));
  }
  const stale = graphFor(two); stale.graph.nodes.at(-1).dispositionsHash = closureDispositionsHash(one); stale.authority.receipts = resign(stale.graph);
  assert.ok(evaluateClosureGate(two, stale.graph, stale.authority).reasons.includes('CLOSURE_RECONCILIATION_STALE'));
  const invented = graphFor(two); invented.graph.nodes[0].inputLedgerHash = '0'.repeat(64); invented.authority.receipts = resign(invented.graph);
  assert.ok(evaluateClosureGate(two, invented.graph, invented.authority).reasons.includes('CLOSURE_LEDGER_CHANGED'));
});

test('changing an admitted source assessment invalidates both reconciliation and final even with the same ledger', () => {
  const { state } = readyState(), x = graphFor(state), source = x.authority.sourceAssessments.assessments[0];
  const oldCommitment = sourceAssessmentsHash(x.authority.sourceAssessments);
  source.disposition = 'context-only'; source.issueIds = []; source.rationale = 'Re-read the exact source and changed its interpretation.';
  const { hash: _hash, ...content } = source; source.hash = hash(content);
  const receipt = x.authority.sourceAssessments.receipts[0]; receipt.assessmentHashes = [source.hash]; receipt.submissionHash = hash({ revisedRawSubmission: source });
  const newCommitment = sourceAssessmentsHash(x.authority.sourceAssessments); assert.notEqual(newCommitment, oldCommitment);
  assert.ok(evaluateClosureGate(state, x.graph, x.authority).reasons.includes('CLOSURE_SOURCE_ASSESSMENTS_STALE'));
  for (const nodeId of ['leaf-reconcile', 'final']) {
    const target = x.graph.nodes.find(node => node.id === nodeId); target.sourceAssessmentsHash = newCommitment;
    x.authority.receipts = resign(x.graph);
    const result = evaluateClosureGate(state, x.graph, x.authority);
    if (nodeId === 'leaf-reconcile') assert.ok(result.reasons.includes('CLOSURE_SOURCE_ASSESSMENTS_STALE'));
    else assert.equal(result.allowed, true);
  }
});

test('known historical ledger hashes are recomputed commitments, not editable receipt assertions', () => {
  const { state: one } = readyState(), two = apply(one, addition(one, { issueId: 'new-discovery', inventoryItemIds: [], disposition: 'deliberately-open' })).state;
  const injected = copy(two), forgedHash = hash('invented historical ledger');
  injected.rounds[0].resultLedgerHash = forgedHash; injected.rounds[1].beforeLedgerHash = forgedHash;
  // Keep the final hash and issue content unchanged; a merely linked list would accept this injection.
  assert.throws(() => validateClosureLedger(injected), code('CLOSURE_LEDGER_CHANGED'));
  const x = graphFor(two, { initialHash: forgedHash }); assert.ok(evaluateClosureGate(two, x.graph, x.authority).reasons.includes('CLOSURE_LEDGER_CHANGED'));
  for (const field of ['requestHash', 'authorityHash']) {
    const corrupt = copy(two); corrupt.rounds[0][field] = hash('changed commitment');
    assert.throws(() => validateClosureLedger(corrupt), code('CLOSURE_LEDGER_CHANGED'));
  }
});

test('local criticism requires exact open findings and can be resolved by a later explicit issue update', () => {
  const { state: open } = readyState({ disposition: 'open' }), fixed = apply(open, change(open, 'resolved')).state;
  const issue = open.issues[0], finding = { issueId: issue.issueId, version: issue.version, hash: issue.hash, ledgerHash: open.hash };
  for (const verdict of ['needs-writing', 'needs-revision']) {
    const x = graphFor(fixed), leaf = x.graph.nodes[0]; leaf.verdict = verdict;
    x.authority.receipts = resign(x.graph); assert.ok(evaluateClosureGate(fixed, x.graph, x.authority).reasons.includes('CLOSURE_REVIEW_FINDINGS_REQUIRED'));
    leaf.inputLedgerHash = open.hash; leaf.findings = [finding]; x.authority.receipts = resign(x.graph);
    assert.equal(evaluateClosureGate(fixed, x.graph, x.authority).allowed, true, 'A preserved critical review is not a permanent blocker after explicit resolution.');
    const y = graphFor(open); y.graph.nodes[0].verdict = verdict; y.graph.nodes[0].inputLedgerHash = open.hash; y.graph.nodes[0].findings = [finding]; y.authority.receipts = resign(y.graph);
    assert.ok(evaluateClosureGate(open, y.graph, y.authority).reasons.includes('CLOSURE_REVIEW_FINDINGS_UNRESOLVED'));
  }
});

test('first-read discoveries bind the assessment output round; already-resolved or stale input issues cannot absorb criticism', () => {
  const { empty, state: discovered } = readyState({ disposition: 'open' }), fixed = apply(discovered, change(discovered, 'deliberately-open')).state;
  const issue = discovered.issues[0], finding = { issueId: issue.issueId, version: issue.version, hash: issue.hash, ledgerHash: discovered.hash };
  const x = graphFor(fixed), leaf = x.graph.nodes[0]; leaf.verdict = 'needs-revision'; leaf.inputLedgerHash = empty.hash;
  leaf.outputLedgerHash = discovered.hash; leaf.findings = [finding]; x.authority.receipts = resign(x.graph);
  assert.equal(evaluateClosureGate(fixed, x.graph, x.authority).allowed, true);
  leaf.outputLedgerHash = fixed.hash; x.authority.receipts = resign(x.graph);
  assert.ok(evaluateClosureGate(fixed, x.graph, x.authority).reasons.includes('CLOSURE_REVIEW_FINDING_CHANGED'));
  const y = graphFor(fixed), settled = fixed.issues.at(-1); y.graph.nodes[0].verdict = 'needs-writing'; y.graph.nodes[0].inputLedgerHash = fixed.hash;
  y.graph.nodes[0].findings = [{ issueId: settled.issueId, version: settled.version, hash: settled.hash, ledgerHash: fixed.hash }]; y.authority.receipts = resign(y.graph);
  assert.ok(evaluateClosureGate(fixed, y.graph, y.authority).reasons.includes('CLOSURE_REVIEW_FINDING_CHANGED'));
  const reopened = apply(fixed, change(fixed, 'open')).state, z = graphFor(reopened); z.graph.nodes[0].verdict = 'needs-revision'; z.graph.nodes[0].inputLedgerHash = reopened.hash;
  z.graph.nodes[0].findings = [{ ...finding, ledgerHash: reopened.hash }]; z.authority.receipts = resign(z.graph);
  assert.ok(evaluateClosureGate(reopened, z.graph, z.authority).reasons.includes('CLOSURE_REVIEW_FINDING_CHANGED'));
});

test('dependency hashes, cycles, missing references, duplicate leaves and disconnected nodes are rejected', () => {
  const { state } = readyState();
  const changed = graphFor(state); changed.graph.nodes.at(-1).dependencies[0].hash = '0'.repeat(64); changed.authority.receipts = proofs(changed.graph);
  assert.throws(() => validateClosureReviewDag(changed.graph, changed.review()), code('CLOSURE_REVIEW_DEPENDENCY_CHANGED'));
  const missing = graphFor(state); missing.graph.nodes.at(-1).dependencies[0].nodeId = 'not-found'; missing.authority.receipts = proofs(missing.graph);
  assert.throws(() => validateClosureReviewDag(missing.graph, missing.review()), code('CLOSURE_REVIEW_DEPENDENCY_CHANGED'));
  const cycle = graphFor(state), reducer = cycle.graph.nodes.find(node => node.kind === 'reduce'); reducer.dependencies = [{ nodeId: 'final', hash: hash('cycle') }]; cycle.authority.receipts = proofs(cycle.graph);
  assert.throws(() => validateClosureReviewDag(cycle.graph, cycle.review()), code('CLOSURE_REVIEW_CYCLE'));
  const disconnected = graphFor(state), extra = { ...copy(disconnected.graph.nodes[0]), id: 'unconnected', receiptId: 'receipt-extra', unit: { id: 'extra-unit', kind: 'prose', hash: hash('extra') } };
  disconnected.graph.nodes.push(extra); disconnected.authority.requiredUnits.push(extra.unit); disconnected.authority.receipts = proofs(disconnected.graph);
  assert.throws(() => validateClosureReviewDag(disconnected.graph, disconnected.review()), code('CLOSURE_REVIEW_DISCONNECTED'));
  const duplicate = graphFor(state), twice = { ...copy(duplicate.graph.nodes[0]), id: 'duplicate', receiptId: 'receipt-duplicate' };
  duplicate.graph.nodes.push(twice); duplicate.graph.nodes.find(node => node.id === 'final').dependencies.push({ nodeId: twice.id, hash: closureReviewNodeHash(twice) }); duplicate.authority.receipts = proofs(duplicate.graph);
  assert.throws(() => validateClosureReviewDag(duplicate.graph, duplicate.review()), code('CLOSURE_REVIEW_DUPLICATE_UNIT'));
});

test('unit type/hash, current basis, bounded fan-in and bounded depth cannot be bypassed by receipts', () => {
  const { state } = readyState(), wrong = graphFor(state); wrong.graph.nodes[0].unit.hash = hash('different manuscript'); wrong.authority.receipts = resign(wrong.graph);
  assert.throws(() => validateClosureReviewDag(wrong.graph, wrong.review()), code('CLOSURE_UNIT_CHANGED'));
  const basis = graphFor(state); basis.graph.nodes[0].basisHash = hash('other basis'); basis.authority.receipts = resign(basis.graph);
  assert.throws(() => validateClosureReviewDag(basis.graph, basis.review()), code('CLOSURE_BASIS_CHANGED'));
  const wide = graphFor(state, { proseCount: 20 }), leaves = wide.graph.nodes.filter(node => node.kind === 'leaf'), root = wide.graph.nodes.at(-1);
  root.dependencies = leaves.map(node => ({ nodeId: node.id, hash: closureReviewNodeHash(node) })); wide.graph.nodes = [...leaves, root]; wide.authority.receipts = proofs(wide.graph);
  assert.throws(() => validateClosureReviewDag(wide.graph, wide.review()), code('INVALID_CLOSURE_REVIEW'));
  const deep = graphFor(state); let child = deep.graph.nodes.at(-1).dependencies[0];
  for (let index = 0; index < 65; index++) {
    const node = { id: `deep-${index}`, kind: 'reduce', basisHash, inputLedgerHash: state.hash, outputLedgerHash: null, findings: [], receiptId: `deep-receipt-${index}`, unit: null, dependencies: [child], verdict: 'complete', dispositionsHash: null, sourceAssessmentsHash: null };
    deep.graph.nodes.splice(deep.graph.nodes.length - 1, 0, node); child = { nodeId: node.id, hash: closureReviewNodeHash(node) };
  }
  deep.graph.nodes.at(-1).dependencies[0] = child; deep.authority.receipts = proofs(deep.graph);
  assert.throws(() => validateClosureReviewDag(deep.graph, deep.review()), code('CLOSURE_REVIEW_DEPTH'));
});

test('synthesis verdicts and unavailable intermediate assessments do not produce completion', () => {
  const { state } = readyState();
  for (const verdict of ['needs-writing', 'needs-revision', 'unavailable']) {
    const x = graphFor(state, { verdict }), result = evaluateClosureGate(state, x.graph, x.authority);
    assert.equal(result.allowed, false); assert.ok(result.reasons.includes(`CLOSURE_${verdict.toUpperCase().replaceAll('-', '_')}`));
  }
  const x = graphFor(state, { leafVerdict: 'unavailable' }); assert.ok(evaluateClosureGate(state, x.graph, x.authority).reasons.includes('CLOSURE_REVIEW_UNAVAILABLE'));
});

test('malformed model proposals fail as domain errors and cannot delete, rename or weaken an issue', () => {
  const { state } = readyState();
  for (const mutate of [round => { round.operations = [null]; }, round => { round.operations[0].kind = 'delete'; },
    round => { round.operations[0].evidence = null; }, round => { round.operations[0].title = '替换原始问题'; },
    round => { round.operations[0].origin = 'agent-artistic-choice'; }, round => { round.operations[0].mandatory = false; }]) {
    const input = change(state, 'open'); mutate(input.round); assert.throws(() => apply(state, input), error => error instanceof DomainError);
  }
  const corrupt = copy(state); corrupt.issues[0].question = '篡改冻结问题'; assert.throws(() => validateClosureLedger(corrupt), code('CLOSURE_LEDGER_CHANGED'));
});
