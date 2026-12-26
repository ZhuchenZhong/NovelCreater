import test from 'node:test';
import assert from 'node:assert/strict';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { sourceAssessmentsFor, sourceAssessmentsHash } from './helpers/closure-assessment-fixture.mjs';
import { applyClosureLedgerRound, closureDispositionsHash, closureReviewNodeHash, createClosureLedger,
  evaluateClosureGate } from '../dist/book-closure/ledger.js';

const basisHash = hashNarrativeValue({ project: 'independent-closure-review', manuscript: 'fixed' });
const code = expected => error => error?.code === expected;
const grant = (kind, text) => ({ id: `grant-${kind}`, basisHash, kind, sourceId: `source-${kind}`,
  textHash: hashText(text), start: 0, end: [...text].length, text });
const evidence = source => ({ grantId: source.id, start: source.start, end: source.end, quote: source.text });

test('independent review: an Agent artistic choice from approved design can be recorded without pretending it occurred in prose', () => {
  const state = createClosureLedger(basisHash), source = grant('approved-design', '结尾保留信中未说出的告别，这是 Agent 的创作选择。');
  const authority = { basisHash, grants: [source], allocations: [{ localKey: 'ending-choice', issueId: 'ending-choice',
    origin: 'agent-artistic-choice', mandatory: false, inventoryItemIds: ['design-writer-guidance'], sourceGrantIds: [source.id] }] };
  const round = { roundId: 'design-choice', basisHash, expectedLedgerHash: state.hash, operations: [{
    kind: 'add', localKey: 'ending-choice', title: '未说出的告别', question: '是否保留这项设计选择？', disposition: 'open',
    rationale: '目前只登记设计意图，尚未评定正文实现。', evidence: [evidence(source)], supersededBy: null }] };
  const saved = applyClosureLedgerRound(state, round, authority).state;
  assert.equal(saved.issues[0].origin, 'agent-artistic-choice');
  assert.equal(saved.issues[0].evidence[0].kind, 'approved-design');
  const closed = structuredClone(round); closed.operations[0].disposition = 'deliberately-open';
  assert.throws(() => applyClosureLedgerRound(state, closed, authority), code('CLOSURE_PROSE_EVIDENCE_REQUIRED'));
});

function completeGraphWithContraryLeaf(leafVerdict) {
  const empty = createClosureLedger(basisHash), source = grant('prose', '他把信封完整归还，仍未问那句告别。');
  const authority = { basisHash, grants: [source], allocations: [{ localKey: 'letter', issueId: 'letter', origin: 'inferred-from-prose',
    mandatory: false, inventoryItemIds: ['letter-inventory'], sourceGrantIds: [source.id] }] };
  const round = { roundId: 'letter-round', basisHash, expectedLedgerHash: empty.hash, operations: [{ kind: 'add', localKey: 'letter',
    title: '信封归还', question: '信封是否归还？', disposition: 'resolved', rationale: '原文明确已经归还。', evidence: [evidence(source)], supersededBy: null }] };
  const state = applyClosureLedgerRound(empty, round, authority).state, dispositionsHash = closureDispositionsHash(state);
  const sourceAssessments = sourceAssessmentsFor(state, ['letter-inventory']), sourceHash = sourceAssessmentsHash(sourceAssessments);
  const requiredUnits = ['prose', 'inventory', 'reconcile'].map(kind => ({ id: kind, kind, hash: hashNarrativeValue({ unit: kind }) }));
  const nodes = requiredUnits.map(unit => ({ id: `node-${unit.id}`, kind: 'leaf', basisHash, inputLedgerHash: state.hash,
    receiptId: `receipt-${unit.id}`, unit, dependencies: [], verdict: unit.kind === 'prose' ? leafVerdict : 'complete',
    dispositionsHash: unit.kind === 'reconcile' ? dispositionsHash : null, findings: [], outputLedgerHash: null,
    sourceAssessmentsHash: unit.kind === 'reconcile' ? sourceHash : null }));
  nodes.push({ id: 'final', kind: 'final', basisHash, inputLedgerHash: state.hash, receiptId: 'receipt-final', unit: null,
    dependencies: nodes.map(node => ({ nodeId: node.id, hash: closureReviewNodeHash(node) })), verdict: 'complete', dispositionsHash,
    findings: [], outputLedgerHash: null, sourceAssessmentsHash: sourceHash });
  const graph = { basisHash, rootId: 'final', nodes }, gateAuthority = { basisHash, inventoryItemIds: ['letter-inventory'], requiredUnits,
    sourceAssessments,
    receipts: nodes.map(node => ({ id: node.receiptId, basisHash, kind: 'assessment', status: 'valid', nodeHash: closureReviewNodeHash(node) })) };
  return { state, graph, authority: gateAuthority };
}

function refreshGraph(fixture) {
  for (const node of fixture.graph.nodes) for (const dependency of node.dependencies)
    dependency.hash = closureReviewNodeHash(fixture.graph.nodes.find(value => value.id === dependency.nodeId));
  fixture.authority.receipts = fixture.graph.nodes.map(node => ({ id: node.receiptId, basisHash, kind: 'assessment', status: 'valid',
    nodeHash: closureReviewNodeHash(node) }));
}

test('independent review: final complete cannot silently swallow a local needs-writing or needs-revision assessment', () => {
  for (const verdict of ['needs-writing', 'needs-revision']) {
    const fixture = completeGraphWithContraryLeaf(verdict);
    const result = evaluateClosureGate(fixture.state, fixture.graph, fixture.authority);
    assert.equal(result.allowed, false, `An unhandled ${verdict} assessment must block closure even when inventory flags are resolved.`);
    assert(result.reasons.includes('CLOSURE_REVIEW_FINDINGS_REQUIRED'));
  }
});

test('independent review: a contrary assessment cannot point at an already resolved issue to erase its criticism', () => {
  const fixture = completeGraphWithContraryLeaf('needs-revision'), issue = fixture.state.issues[0];
  fixture.graph.nodes[0].findings = [{ issueId: issue.issueId, version: issue.version, hash: issue.hash, ledgerHash: fixture.state.hash }];
  refreshGraph(fixture);
  const result = evaluateClosureGate(fixture.state, fixture.graph, fixture.authority);
  assert.equal(result.allowed, false);
  assert(result.reasons.includes('CLOSURE_REVIEW_FINDING_CHANGED'));
});

test('independent review: a newly discovered issue can be linked to assessment output and explicitly settled by a later round', () => {
  const fixture = completeGraphWithContraryLeaf('needs-revision'), source = grant('prose', '他把信封完整归还，仍未问那句告别。');
  const initial = createClosureLedger(basisHash);
  const opened = applyClosureLedgerRound(initial, { roundId: 'discover-missing-aftermath', basisHash, expectedLedgerHash: initial.hash,
    operations: [{ kind: 'add', localKey: 'letter', title: '信封归还', question: '信封归还后的关系如何理解？', disposition: 'open',
      rationale: '初读认为人物关系变化还需核对。', evidence: [evidence(source)], supersededBy: null }] },
  { basisHash, grants: [source], allocations: [{ localKey: 'letter', issueId: 'letter', origin: 'inferred-from-prose', mandatory: false,
    inventoryItemIds: ['letter-inventory'], sourceGrantIds: [source.id] }] }).state;
  const finding = opened.issues[0];
  const settled = applyClosureLedgerRound(opened, { roundId: 'recheck-aftermath', basisHash, expectedLedgerHash: opened.hash,
    operations: [{ kind: 'update', issueId: finding.issueId, expectedVersion: finding.version, expectedHash: finding.hash,
      disposition: 'deliberately-open', rationale: '重读确认归还已经改变关系；未问告别是已准备的开放处。', evidence: [evidence(source)], supersededBy: null }] },
  { basisHash, allocations: [], grants: [source] }).state;
  fixture.state = settled;
  for (const node of fixture.graph.nodes) {
    node.inputLedgerHash = settled.hash;
    if (node.kind === 'final' || node.unit?.kind === 'reconcile') node.dispositionsHash = closureDispositionsHash(settled);
  }
  fixture.graph.nodes[0].inputLedgerHash = initial.hash;
  fixture.graph.nodes[0].outputLedgerHash = opened.hash;
  fixture.graph.nodes[0].findings = [{ issueId: finding.issueId, version: finding.version, hash: finding.hash, ledgerHash: opened.hash }];
  refreshGraph(fixture);
  assert.equal(evaluateClosureGate(fixture.state, fixture.graph, fixture.authority).allowed, true);
});
