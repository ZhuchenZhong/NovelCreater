import test from 'node:test';
import assert from 'node:assert/strict';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { createClosureLedger, applyClosureLedgerRound, evaluateClosureGate, closureDispositionsHash,
  closureReviewNodeHash } from '../dist/book-closure/ledger.js';
import { closureInventoryAssessmentHash, closureInventoryAssessmentsHash, validateClosureInventoryAssessments,
  closureInventoryAssessmentV3Hash, validateClosureInventoryAssessmentV3 } from '../dist/book-closure/inventory-assessment.js';
import { compileBookSourceCandidateCommitment } from '../dist/book-closure/source-candidate-domain.js';
import { compileBookSourceRegistrationRoot, compileNextBookSourceRegistrationBatch, verifyBookSourceRegistration,
  BOOK_SOURCE_REGISTRATION_LIMITS } from '../dist/book-closure/source-registration-domain.js';
import { closureSourceReviewNodeHash, validateClosureSourceReviewCoverage } from '../dist/book-closure/source-review-coverage.js';
import { sourceAssessmentsFor } from './helpers/closure-assessment-fixture.mjs';

const basisHash = hash({ book: 'source-is-not-obligation', draft: 'fixed' });
const code = expected => error => error?.code === expected;
const copy = structuredClone;
const heads = state => new Map(state.issues.map(issue => [issue.issueId, issue]));
const validate = (authority, state = createClosureLedger(basisHash)) => validateClosureInventoryAssessments(authority, state.basisHash, heads(state));
function resign(authority) {
  for (const item of authority.assessments) { const { hash: _hash, ...content } = item; item.hash = closureInventoryAssessmentHash(content); }
  authority.receipts = authority.assessments.length ? [{ id: 'raw-assessment-receipt', basisHash: authority.basisHash,
    inventoryHash: authority.inventoryHash, kind: 'assessment', status: 'valid', submissionHash: hash({ raw: authority.assessments }),
    assessmentHashes: authority.assessments.map(item => item.hash), providedItems: authority.items.map(({ id: itemId, contentHash }) => ({ itemId, contentHash })) }] : [];
  return authority;
}
function issueState({ mandatory = false, origin = mandatory ? 'author-explicit' : 'inferred-from-prose', disposition = 'open' } = {}) {
  const state = createClosureLedger(basisHash), text = '不得用失忆抹去人物应承担的后果。';
  const grant = { id: 'source', basisHash, kind: origin === 'author-explicit' || origin === 'approved-design' ? origin : 'prose',
    sourceId: 'original-source', textHash: hash(text), start: 0, end: [...text].length, text };
  return applyClosureLedgerRound(state, { roundId: 'declare', basisHash, expectedLedgerHash: state.hash, operations: [{ kind: 'add', localKey: 'requirement',
    title: '人物后果', question: '是否使用失忆抹去人物后果？', disposition, rationale: '登记需要后续全文核查的要求，尚未宣称它已经兑现。',
    evidence: [{ grantId: grant.id, start: 0, end: grant.end, quote: text }], supersededBy: null }] },
  { basisHash, grants: [grant], allocations: [{ localKey: 'requirement', issueId: 'requirement', origin, mandatory,
    inventoryItemIds: ['requirement-source'], sourceGrantIds: [grant.id] }] }).state;
}
function gate(state, sourceAssessments) {
  const inventoryItemIds = sourceAssessments.items.map(item => item.id);
  const requiredUnits = ['prose', 'inventory', 'reconcile'].map(kind => ({ id: kind, kind, hash: hash({ kind, basisHash }) }));
  const dispositionsHash = closureDispositionsHash(state);
  const sourceAssessmentsHash = closureInventoryAssessmentsHash(sourceAssessments);
  const nodes = requiredUnits.map(unit => ({ id: unit.id, kind: 'leaf', basisHash, inputLedgerHash: state.hash,
    outputLedgerHash: null, findings: [], receiptId: `review-${unit.id}`, unit, dependencies: [], verdict: 'complete',
    dispositionsHash: unit.kind === 'reconcile' ? dispositionsHash : null, sourceAssessmentsHash: unit.kind === 'reconcile' ? sourceAssessmentsHash : null }));
  nodes.push({ id: 'final', kind: 'final', basisHash, inputLedgerHash: state.hash, outputLedgerHash: null, findings: [], receiptId: 'review-final', unit: null,
    dependencies: nodes.map(node => ({ nodeId: node.id, hash: closureReviewNodeHash(node) })), verdict: 'complete', dispositionsHash, sourceAssessmentsHash });
  return evaluateClosureGate(state, { basisHash, rootId: 'final', nodes }, { basisHash, inventoryItemIds, sourceAssessments, requiredUnits,
    receipts: nodes.map(node => ({ id: node.receiptId, basisHash, kind: 'assessment', status: 'valid', nodeHash: closureReviewNodeHash(node) })) });
}

test('author reference, title, unselected direction and historical record can be reviewed without fabricated prose obligations', () => {
  const state = createClosureLedger(basisHash), authority = sourceAssessmentsFor(state, ['reference-fragment', 'project-title', 'unselected-direction', 'old-withdrawn-record']);
  authority.assessments.at(-1).disposition = 'historical'; resign(authority);
  assert.deepEqual(validate(authority).itemIds, authority.items.map(item => item.id).sort());
  assert.equal(state.issues.length, 0); assert.equal(gate(state, authority).allowed, true);
  assert(authority.assessments.every(item => item.issueIds.length === 0 && !Object.hasOwn(item, 'evidence')));
});

test('current full inventory requires a real assessment of every exact item, not only an issue membership union', () => {
  const state = issueState(), authority = sourceAssessmentsFor(state, ['requirement-source', 'omitted-reference']);
  authority.assessments.pop(); resign(authority);
  assert.throws(() => validate(authority, state), code('CLOSURE_INVENTORY_INCOMPLETE'));
  const none = sourceAssessmentsFor(state, ['requirement-source']); none.assessments = []; none.receipts = [];
  assert.throws(() => validate(none, state), code('CLOSURE_INVENTORY_INCOMPLETE'));
});

test('only complete item delivery in the same admitted assessment receipt grants source review', () => {
  const authority = sourceAssessmentsFor(createClosureLedger(basisHash), ['material-header', 'material-fragment']);
  authority.receipts[0].providedItems = authority.receipts[0].providedItems.filter(item => item.itemId === 'material-header');
  assert.throws(() => validate(authority), code('CLOSURE_INVENTORY_SOURCE_NOT_PROVIDED'));
  const altered = sourceAssessmentsFor(createClosureLedger(basisHash), ['material-fragment']);
  altered.receipts[0].providedItems[0].contentHash = hash('partial-fragment-or-latest-version');
  assert.throws(() => validate(altered), code('CLOSURE_INVENTORY_CHANGED'));
});

test('retrieval rows, revoked or unavailable receipts cannot be promoted to semantic assessments', () => {
  for (const mutation of [receipt => { receipt.kind = 'read'; }, receipt => { receipt.status = 'revoked'; }, receipt => { receipt.status = 'unavailable'; }]) {
    const authority = sourceAssessmentsFor(createClosureLedger(basisHash), ['source']); mutation(authority.receipts[0]);
    assert.throws(() => validate(authority), code('CLOSURE_INVENTORY_ASSESSMENT_REQUIRED'));
  }
  const absent = sourceAssessmentsFor(createClosureLedger(basisHash), ['source']); absent.receipts = [];
  assert.throws(() => validate(absent), code('CLOSURE_INVENTORY_ASSESSMENT_REQUIRED'));
});

test('receipt assessment hashes and source identities reject changed judgment, mixed bases and different inventories', () => {
  const initial = sourceAssessmentsFor(createClosureLedger(basisHash), ['source']);
  const tampered = copy(initial); tampered.assessments[0].rationale = 'Silently changed conclusion';
  assert.throws(() => validate(tampered), code('CLOSURE_INVENTORY_ASSESSMENT_CHANGED'));
  const changed = copy(initial); changed.assessments[0].rationale = 'Rehashed but not admitted by this raw receipt';
  const { hash: _hash, ...content } = changed.assessments[0]; changed.assessments[0].hash = closureInventoryAssessmentHash(content);
  assert.throws(() => validate(changed), code('CLOSURE_INVENTORY_ASSESSMENT_CHANGED'));
  for (const target of ['assessment', 'receipt']) for (const field of ['basisHash', 'inventoryHash']) {
    const authority = copy(initial); (target === 'assessment' ? authority.assessments[0] : authority.receipts[0])[field] = hash('other-source');
    assert.throws(() => validate(authority), code('CLOSURE_BASIS_CHANGED'));
  }
});

test('a frozen explicit requirement cannot be skipped, treated as context/history, or linked to an optional issue', () => {
  const state = issueState({ mandatory: true }), initial = sourceAssessmentsFor(state, ['requirement-source']);
  assert.doesNotThrow(() => validate(initial, state));
  for (const disposition of ['context-only', 'historical']) {
    const authority = copy(initial); authority.assessments[0].disposition = disposition; authority.assessments[0].issueIds = []; resign(authority);
    assert.throws(() => validate(authority, state), code('CLOSURE_AUTHOR_REQUIREMENT'));
  }
  const optional = issueState(); assert.throws(() => validate(initial, optional), code('CLOSURE_AUTHOR_REQUIREMENT'));
  assert.throws(() => validate(initial), code('CLOSURE_AUTHOR_REQUIREMENT'));
  const unallocated = sourceAssessmentsFor(createClosureLedger(basisHash), ['requirement-source']); unallocated.items[0].requiresIssue = true;
  assert.throws(() => validate(unallocated), code('CLOSURE_AUTHOR_REQUIREMENT'));
});

test('required obligation identity, origin and source membership are host-frozen together', () => {
  const state = issueState({ mandatory: true }), initial = sourceAssessmentsFor(state, ['requirement-source']);
  const changedOrigin = copy(initial); changedOrigin.requiredIssues[0].origin = 'approved-design';
  assert.throws(() => validate(changedOrigin, state), code('CLOSURE_AUTHOR_REQUIREMENT'));
  const wrongSource = copy(initial); wrongSource.items[0].id = 'different-author-material';
  assert.throws(() => validate(wrongSource, state), code('CLOSURE_AUTHOR_REQUIREMENT'));
  const orphan = copy(initial); orphan.items[0].requiredIssueIds = []; orphan.items[0].requiresIssue = false;
  assert.throws(() => validate(orphan, state), code('CLOSURE_AUTHOR_REQUIREMENT'));
});

test('a non-narrative hard constraint stays unavailable until a suitable review proof exists', () => {
  const state = issueState({ mandatory: true, disposition: 'unavailable' }), authority = sourceAssessmentsFor(state, ['requirement-source']);
  authority.requiredIssues[0].reviewMode = 'unsupported';
  assert.doesNotThrow(() => validate(authority, state));
  const result = gate(state, authority); assert.equal(result.allowed, false);
  assert(result.reasons.includes('CLOSURE_ISSUES_UNAVAILABLE'));
  assert.equal(state.issues[0].evidence[0].kind, 'author-explicit');
  const text = '人物清醒地离开了房间。', grant = { id: 'prose', basisHash, kind: 'prose', sourceId: 'candidate', textHash: hash(text), start: 0, end: [...text].length, text };
  const previous = state.issues[0];
  const falselyResolved = applyClosureLedgerRound(state, { roundId: 'unrelated-quote', basisHash, expectedLedgerHash: state.hash, operations: [{
    kind: 'update', issueId: previous.issueId, expectedVersion: previous.version, expectedHash: previous.hash, disposition: 'resolved',
    rationale: 'A local quote does not prove the negative constraint across the whole book.',
    evidence: [{ grantId: grant.id, start: 0, end: grant.end, quote: text }], supersededBy: null }] }, { basisHash, grants: [grant], allocations: [] }).state;
  assert.throws(() => validate(authority, falselyResolved), code('CLOSURE_REVIEW_PROOF_UNSUPPORTED'));
  assert(gate(falselyResolved, authority).reasons.includes('CLOSURE_REVIEW_PROOF_UNSUPPORTED'));
});

test('historical classification does not erase an already discovered reader expectation', () => {
  const state = issueState(), authority = sourceAssessmentsFor(state, ['requirement-source']);
  authority.assessments[0].disposition = 'historical'; authority.assessments[0].issueIds = []; resign(authority);
  assert.doesNotThrow(() => validate(authority, state));
  const result = gate(state, authority); assert.equal(result.allowed, false); assert(result.reasons.includes('CLOSURE_ISSUES_OPEN'));
});

test('linked issues must exist and actually include this source identity', () => {
  const state = issueState(), authority = sourceAssessmentsFor(state, ['unrelated-reference']);
  authority.assessments[0].disposition = 'issues-linked'; authority.assessments[0].issueIds = ['requirement']; resign(authority);
  assert.throws(() => validate(authority, state), code('CLOSURE_INVENTORY_ISSUE_CHANGED'));
  authority.assessments[0].issueIds = ['missing']; resign(authority);
  assert.throws(() => validate(authority, state), code('CLOSURE_INVENTORY_ISSUE_CHANGED'));
});

test('an unavailable source assessment cannot disappear behind a final complete verdict', () => {
  const state = createClosureLedger(basisHash), authority = sourceAssessmentsFor(state, ['image-needing-actual-visual-review']);
  authority.assessments[0].disposition = 'unavailable'; resign(authority);
  const result = gate(state, authority); assert.equal(result.allowed, false); assert(result.reasons.includes('CLOSURE_INVENTORY_UNAVAILABLE'));
});

test('duplicates, model-added policy fields and receipt reuse cannot enlarge source review authority', () => {
  const initial = sourceAssessmentsFor(createClosureLedger(basisHash), ['source']);
  const duplicate = copy(initial); duplicate.assessments.push(copy(duplicate.assessments[0]));
  assert.throws(() => validate(duplicate), code('CLOSURE_INVENTORY_ASSESSMENT_CHANGED'));
  const spoofed = copy(initial); spoofed.assessments[0].requiresIssue = false;
  assert.throws(() => validate(spoofed), code('INVALID_CLOSURE_INVENTORY_ASSESSMENT'));
  const reused = copy(initial); reused.receipts.push({ ...copy(reused.receipts[0]), id: 'another-receipt' });
  assert.throws(() => validate(reused), code('CLOSURE_INVENTORY_ASSESSMENT_CHANGED'));
});

function registrationFixture(size = 129, { quote = '旧信必须有可追溯的去向。', evidenceCount = 1 } = {}) {
  const sourceId = 'registration-source', sourceHash = hash('whole immutable original');
  const manifestBody = { version: 'closure-source-review-manifest-v2', inventoryHash: hash('registration logical inventory'),
    physicalInventoryHash: hash('registration physical inventory'), items: [{ itemId: sourceId, contentHash: sourceHash,
      parts: [{ partId: 'registration-source-part', contentHash: sourceHash, role: 'complete-source' }], children: [], requiresPixels: false }] };
  const manifest = { ...manifestBody, hash: hash(manifestBody) }, ledger = createClosureLedger(basisHash);
  const basis = { projectId: 'registration-project', taskId: 'registration-task', runId: 'registration-run', basisHash,
    inventoryHash: manifest.inventoryHash, physicalInventoryHash: manifest.physicalInventoryHash, manifestHash: manifest.hash, sourceId, sourceHash };
  const classification = { scopeId: 'classified-scope', scopeHash: hash('classified scope'), resultId: 'classified-result',
    resultHash: hash('exact classified submission'), requestId: 'classified-request', inputLedgerHash: ledger.hash };
  const grants = Array.from({ length: evidenceCount }, (_, index) => ({ id: `host-narrowed-grant-${index}`, basisHash,
    kind: 'author-explicit', sourceId, textHash: sourceHash, start: index * [...quote].length, end: (index + 1) * [...quote].length, text: quote }));
  const entries = Array.from({ length: size }, (_, index) => {
    const body = { title: `必须回应的议题 ${index}`, question: `第 ${index} 个后果是否在小说中得到回应？`, rationale: '必须登记后继续核查。', criterion: 'narrative',
      evidence: grants.map(grant => ({ grantId: `original-provider-grant-${grant.id}`, sourceId, textHash: sourceHash, kind: grant.kind,
        start: grant.start, end: grant.end, quote: grant.text })) };
    const candidate = { ...body, hash: hash(body) }, key = String(index).padStart(5, '0');
    return { record: { producer: { scopeId: `producer-scope-${key}`, scopeHash: hash(['scope', index]), resultId: `producer-result-${key}`,
      resultHash: hash(['result', index]), requestId: `producer-request-${key}`, candidateIndex: 0, candidateHash: candidate.hash }, candidate },
    allocation: { localKey: candidate.hash, issueId: `source-issue-${hash({ taskId: basis.taskId, candidateHash: candidate.hash })}`,
      origin: 'author-explicit', mandatory: true, inventoryItemIds: [sourceId], sourceGrantIds: grants.map(grant => grant.id) }, grants: copy(grants) };
  });
  return { basis, classification, ledger, entries, manifest };
}
function registerAll(f) {
  const candidateSet = compileBookSourceCandidateCommitment(f.basis, f.entries.map(entry => entry.record));
  const root = compileBookSourceRegistrationRoot(candidateSet, f.classification, f.entries), batches = [], compiled = [];
  let ledger = f.ledger, previous = null;
  while (true) {
    const next = compileNextBookSourceRegistrationBatch(root, f.entries, ledger, previous); if (!next) break;
    compiled.push(next); previous = { scopeId: next.input.scopeId, scopeHash: next.input.scopeHash, batch: next.input.scope.batch, receipt: next.result.receipt };
    batches.push(previous); ledger = next.result.state;
  }
  return { root, batches, compiled, ledger, completion: verifyBookSourceRegistration(root, batches, heads(ledger)) };
}
function v3Authority(f, registration) {
  const node = (id, kind, dependencies, part) => {
    const body = { id, kind, basisHash, inventoryHash: f.basis.inventoryHash, physicalInventoryHash: f.basis.physicalInventoryHash,
      itemId: f.basis.sourceId, contentHash: f.basis.sourceHash, dependencies, part, receiptId: `proof-${id}` };
    return { ...body, hash: closureSourceReviewNodeHash(body) };
  };
  const leaf = node('source-leaf', 'leaf', [], { partId: f.manifest.items[0].parts[0].partId, contentHash: f.basis.sourceHash });
  const rootNode = node('source-root', 'source', [{ nodeId: leaf.id, hash: leaf.hash }], null);
  const graph = { version: 'closure-source-review-graph-v2', basisHash, manifestHash: f.manifest.hash,
    roots: [{ itemId: f.basis.sourceId, nodeId: rootNode.id, hash: rootNode.hash }], nodes: [leaf, rootNode] };
  const proofs = graph.nodes.map(node => ({ id: node.receiptId, basisHash, inventoryHash: f.basis.inventoryHash,
    physicalInventoryHash: f.basis.physicalInventoryHash, kind: 'assessment', status: 'valid', nodeHash: node.hash,
    submissionHash: f.classification.resultHash, assessmentId: node.kind === 'source' ? f.classification.resultId : 'leaf-result',
    assessmentHash: f.classification.resultHash }));
  const body = { version: 'closure-inventory-assessment-v3', id: 'compact-classification', basisHash, inventoryHash: f.basis.inventoryHash,
    itemId: f.basis.sourceId, contentHash: f.basis.sourceHash, disposition: registration.root.issueCount ? 'issues-linked' : 'context-only',
    registration: registration.completion, rationale: '所有候选已按其真实来源分批登记。' };
  const assessment = { ...body, hash: closureInventoryAssessmentV3Hash(body) };
  const reviewed = validateClosureSourceReviewCoverage(f.manifest, basisHash, graph, proofs);
  return { version: 'closure-inventory-assessment-authority-v3', basisHash, inventoryHash: f.basis.inventoryHash,
    physicalInventoryHash: f.basis.physicalInventoryHash, items: [{ id: f.basis.sourceId, contentHash: f.basis.sourceHash, requiresIssue: registration.root.issueCount > 0 }],
    assessments: [assessment], registrations: [{ root: registration.root, batches: registration.batches }], sourceReview: { manifest: f.manifest, graph, proofs },
    receipts: [{ version: 'closure-inventory-assessment-receipt-v2', id: 'classification-receipt-v3', basisHash,
      inventoryHash: f.basis.inventoryHash, physicalInventoryHash: f.basis.physicalInventoryHash, kind: 'assessment', status: 'valid',
      submissionHash: f.classification.resultHash, assessmentHashes: [assessment.hash],
      sourceReviews: reviewed.items.map(({ pixelsReviewed, ...value }) => value) }] };
}

test('V3 registers 129 distinct issues and all 130 producers across bounded batches without an assessment issue-ID echo', () => {
  const f = registrationFixture(), duplicateContent = copy(f.entries[0]);
  duplicateContent.record.producer = { ...duplicateContent.record.producer, scopeId: 'producer-scope-99999', resultId: 'second-real-producer',
    resultHash: hash('second actual result'), requestId: 'second-real-request' }; f.entries.push(duplicateContent);
  const registered = registerAll(f);
  assert.equal(registered.root.mappingCount, 130); assert.equal(registered.root.issueCount, 129); assert.equal(registered.root.requiredIssueCount, 129);
  assert.equal(registered.batches.length, 2); assert.equal(registered.batches[0].batch.end, 128); assert.equal(registered.batches[1].batch.end, 130);
  assert.equal(registered.ledger.issues.length, 129); assert.equal(registered.batches[1].receipt.changed.length, 1);
  const authority = v3Authority(f, registered);
  assert(!Object.hasOwn(authority, 'requiredIssues')); assert(!Object.hasOwn(authority.items[0], 'requiredIssueIds'));
  assert(!Object.hasOwn(authority.assessments[0], 'issueIds')); validateClosureInventoryAssessmentV3(authority.assessments[0]);
  assert.deepEqual(validate(authority, registered.ledger).itemIds, [f.basis.sourceId]);
  const missing = copy(authority); missing.registrations[0].batches.pop();
  assert.throws(() => validate(missing, registered.ledger), code('BOOK_SOURCE_REGISTRATION_INCOMPLETE'));
  const swapped = copy(authority), final = swapped.registrations[0].batches.at(-1).batch;
  final.mappings.at(-1).producer.requestId = 'not-the-retained-producer';
  const { hash: _, ...body } = final; final.hash = hash(body);
  assert.throws(() => validate(swapped, registered.ledger), error => typeof error?.code === 'string');
  const wrongParent = copy(registered.batches[0]); wrongParent.receipt.resultLedgerHash = hash('another ledger');
  assert.throws(() => compileNextBookSourceRegistrationBatch(registered.root, f.entries, registered.compiled[0].result.state, wrongParent));
  const changedPolicy = copy(authority); changedPolicy.items[0].requiresIssue = false;
  assert.throws(() => validate(changedPolicy, registered.ledger), code('CLOSURE_AUTHOR_REQUIREMENT'));
});

test('registration batches honor real UTF-8 round/scope/receipt/issue byte limits before the 128-entry count', () => {
  const f = registrationFixture(8, { quote: '界'.repeat(2000), evidenceCount: 8 }), registered = registerAll(f);
  assert(registered.batches.length > 1); assert(registered.batches[0].batch.mappings.length < 8);
  for (const next of registered.compiled) {
    assert(Buffer.byteLength(JSON.stringify(next.input.scope)) <= BOOK_SOURCE_REGISTRATION_LIMITS.scopeBytes);
    assert(Buffer.byteLength(JSON.stringify(next.round)) <= BOOK_SOURCE_REGISTRATION_LIMITS.roundBytes);
    assert(Buffer.byteLength(JSON.stringify(next.result.receipt)) <= BOOK_SOURCE_REGISTRATION_LIMITS.receiptBytes);
    assert(Buffer.byteLength(JSON.stringify(next.provenance)) <= BOOK_SOURCE_REGISTRATION_LIMITS.provenanceBytes);
  }
  assert(registered.ledger.issues.every(issue => Buffer.byteLength(JSON.stringify(issue)) <= BOOK_SOURCE_REGISTRATION_LIMITS.issueBytes));
  const tooLarge = registrationFixture(1);
  tooLarge.entries[0].allocation.inventoryItemIds.push(...Array.from({ length: 3000 }, (_, index) => `${index}-${'源'.repeat(50)}`));
  const set = compileBookSourceCandidateCommitment(tooLarge.basis, tooLarge.entries.map(entry => entry.record));
  const root = compileBookSourceRegistrationRoot(set, tooLarge.classification, tooLarge.entries);
  assert.throws(() => compileNextBookSourceRegistrationBatch(root, tooLarge.entries, tooLarge.ledger, null), code('BOOK_SOURCE_REGISTRATION_ITEM_CAPACITY'));
});

test('registration grants map exact narrowed ranges including nested quotes and never substitute changed text', () => {
  const f = registrationFixture(1, { quote: '旧信仍然锁在抽屉里面。' }), entry = f.entries[0];
  const first = entry.record.candidate.evidence[0], nested = { ...first, start: 2, end: 5, quote: [...first.quote].slice(2, 5).join('') };
  entry.record.candidate.evidence.push(nested);
  const { hash: _, ...body } = entry.record.candidate; entry.record.candidate.hash = hash(body);
  entry.record.producer.candidateHash = entry.record.candidate.hash; entry.allocation.localKey = entry.record.candidate.hash;
  entry.allocation.issueId = `source-issue-${hash({ taskId: f.basis.taskId, candidateHash: entry.record.candidate.hash })}`;
  entry.grants.push({ ...entry.grants[0], id: 'narrow-nested', start: nested.start, end: nested.end, text: nested.quote });
  entry.allocation.sourceGrantIds.push('narrow-nested');
  const registered = registerAll(f);
  assert.deepEqual(registered.compiled[0].round.operations[0].evidence.map(ref => ref.grantId), ['host-narrowed-grant-0', 'narrow-nested']);
  const changed = copy(f); changed.entries[0].grants[0].text = '替'.repeat([...first.quote].length);
  const set = compileBookSourceCandidateCommitment(changed.basis, changed.entries.map(value => value.record));
  assert.throws(() => compileBookSourceRegistrationRoot(set, changed.classification, changed.entries), code('CLOSURE_EVIDENCE_NOT_PROVIDED'));
});

test('zero-candidate V3 classification completes with no invented ledger round and retains explicit decision coverage', () => {
  const f = registrationFixture(0), registered = registerAll(f), authority = v3Authority(f, registered);
  assert.equal(registered.batches.length, 0); assert.equal(registered.ledger.revision, 0);
  assert.deepEqual(registered.completion, { rootHash: registered.root.hash, lastBatchHash: null, ledgerHash: f.ledger.hash });
  assert.deepEqual(validate(authority, registered.ledger).itemIds, [f.basis.sourceId]);
  const missing = copy(authority); missing.assessments = []; missing.receipts = [];
  assert.throws(() => validate(missing, registered.ledger), code('CLOSURE_INVENTORY_INCOMPLETE'));
});
