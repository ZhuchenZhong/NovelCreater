import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { validateBillingSnapshot, validateBillingSnapshotV4, validateBillingSnapshotV5, validateBillingSnapshotV6 } from '../dist/billing/domain.js';
import { BILLING_SCHEMA, BillingPersistence } from '../dist/billing/persistence.js';
import { BOOK_REVIEW_SCHEMA } from '../dist/book-closure/task-schema.js';
import { MATERIAL_APPLICATION_SCHEMA } from '../dist/creation/material-application-schema.js';
import { BookReviewExecutionPersistence, validateBookReviewExecutionBinding } from '../dist/book-closure/execution-persistence.js';
import { compileBookRepairTargetUniverse, compileBookRepairTargetDocument } from '../dist/book-closure/repair-target-domain.js';
import { buildBookRepairPlanningPacket } from '../dist/book-closure/repair-planning-domain.js';
import { storedConcern } from './helpers/book-aggregate-review-domain-fixture.mjs';

// These tests cover immutable request/bill contracts in an isolated real ledger.
// Empty task/application tables support the independent ownership lookup.
// There are deliberately no task/scope/adoption rows: billing alone must not be
// presented as a model delivery, adopted work plan, or production Store flow.
const usage = { status: 'known', inputTokens: 13, outputTokens: 7, cachedInputTokens: 0, reasoningTokens: 0 };
const code = value => error => error?.code === value;
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  db.exec(BILLING_SCHEMA + BOOK_REVIEW_SCHEMA + MATERIAL_APPLICATION_SCHEMA); t.after(() => db.close());
  return { db, ledger: new BillingPersistence(db), execution: new BookReviewExecutionPersistence(db, {}) };
}
function binding(id = 'planning-request', protocol = 'openai-completions') {
  const basis = { projectId: 'planning-project', taskId: 'planning-task', runId: 'planning-run',
    basisHash: hash('book-basis'), ledgerHash: hash('ledger') };
  const raw = { requestId: 'producer-request', outputId: 'producer-request', outputHash: hash('raw-output'),
    toolCallId: 'producer-tool', argumentsHash: hash('original-arguments') };
  const source = { kind: 'concern', scopeId: 'producer-scope', resultId: 'producer-result', requestId: raw.requestId,
    index: 0, concern: storedConcern(), raw };
  const universe = compileBookRepairTargetUniverse(basis, [source]), document = compileBookRepairTargetDocument(basis, source);
  const scope = { version: 'book-repair-planning-scope-v1', purpose: 'book-repair-plan', taskId: basis.taskId,
    runId: basis.runId, basisHash: basis.basisHash, finalResultId: 'final-result', finalResultHash: hash('final-result'),
    chapterCount: 3, action: { kind: 'revision', startChapter: 1 }, targetSet: universe.commitment,
    targetIndex: 0, targetIdentity: universe.targets[0].identity, document: { manifest: document.manifest, page: document.pages[0] }, previous: null };
  const scopeHash = hash(scope), input = { scopeId: `repair-planning-scope-${scopeHash}`, scopeHash, scope };
  const packet = buildBookRepairPlanningPacket(input), policy = { version: 'book-review-execution-v1', budget: { maxRequests: 20, unknownUsagePolicy: 'allow-with-request-cap' } };
  const metadata = { connectionId: 'test-connection', modelId: 'test-model', protocol,
    billing: protocol === 'openai-completions' ? { source: 'openrouter', mode: 'api', displayName: '规划账本夹具', revision: 1 }
      : { source: protocol === 'copilot-sdk' ? 'copilot' : 'chatgpt', mode: 'subscription', displayName: '订阅夹具', revision: null } };
  return { version: 'book-review-request-v4', projectId: basis.projectId, taskId: basis.taskId, basisHash: basis.basisHash,
    requestId: id, runId: basis.runId, scopeId: input.scopeId, scopeHash, stage: 'synthesis', input, packet,
    inputHash: hashText(packet.text), policy, policyHash: hash(policy), metadata, ownerFence: 1, restorationGeneration: 0, claimSequence: 1 };
}
function snapshot(b) {
  return { version: 'billing-request-v6', id: b.requestId, projectId: b.projectId, projectTitle: '修订工作规划夹具',
    subject: { kind: 'book-review', taskId: b.taskId, attemptId: b.requestId, stage: 'synthesis', scopePurpose: 'book-repair-plan',
      basisHash: b.basisHash, runId: b.runId, scopeId: b.scopeId, scopeHash: b.scopeHash, bindingHash: hash(b), policyHash: b.policyHash },
    ...b.metadata, createdAt: 1000 };
}

test('repair planning uses exact billing-v6 purpose and stage; old billing contracts do not widen', () => {
  for (const protocol of ['openai-completions', 'openai-responses', 'copilot-sdk']) {
    const bill = snapshot(binding('test-request', protocol));
    assert.doesNotThrow(() => validateBillingSnapshot(bill));
    assert.doesNotThrow(() => validateBillingSnapshotV6(bill));
    assert.throws(() => validateBillingSnapshotV4(bill)); assert.throws(() => validateBillingSnapshotV5(bill));
    for (const version of ['billing-request-v4', 'billing-request-v5']) assert.throws(() => validateBillingSnapshot({ ...bill, version }));
    for (const stage of ['leaf', 'issue-review', 'final-review']) assert.throws(() => validateBillingSnapshot({ ...bill, subject: { ...bill.subject, stage } }));
    for (const scopePurpose of ['source-classify', 'book-reduce', 'book-reconcile', 'book-final'])
      assert.throws(() => validateBillingSnapshot({ ...bill, subject: { ...bill.subject, scopePurpose } }));
    const missing = structuredClone(bill); delete missing.subject.scopePurpose; assert.throws(() => validateBillingSnapshot(missing));
  }
});

test('single-request validation binds planning input, wire packet, metadata and independent billing across all text routes', t => {
  const f = fixture(t);
  for (const protocol of ['openai-completions', 'openai-responses', 'copilot-sdk']) {
    const b = binding(`request-${protocol}`, protocol); f.ledger.reserve(snapshot(b));
    assert.doesNotThrow(() => validateBookReviewExecutionBinding(f.db, b.projectId, b.requestId, b));
    for (const mutate of [
      x => { x.version = 'book-review-request-v2'; },
      x => { x.version = 'book-review-request-v3'; },
      x => { x.stage = 'final-review'; },
      x => { x.packet.text += ' '; x.inputHash = hashText(x.packet.text); },
      x => { x.input.scope.targetIndex = 1; },
      x => { x.metadata.modelId = 'other-model'; },
      x => { x.ownerFence++; },
      x => { x.extra = 'not-part-of-contract'; },
    ]) {
      const changed = structuredClone(b); mutate(changed);
      assert.throws(() => validateBookReviewExecutionBinding(f.db, b.projectId, b.requestId, changed));
    }
    assert.throws(() => validateBookReviewExecutionBinding(f.db, 'other-project', b.requestId, b));
  }
});

test('even a self-consistent old aggregate bill cannot authorize a planning request', t => {
  const f = fixture(t), b = binding(), bill = snapshot(b);
  bill.version = 'billing-request-v5'; bill.subject.scopePurpose = 'book-reduce';
  f.ledger.reserve(bill); // Valid historical billing semantics, same binding hash.
  assert.throws(() => validateBookReviewExecutionBinding(f.db, b.projectId, b.requestId, b), code('BOOK_REVIEW_EXECUTION_INVALID'));
});

test('planning bills remain book-review rows with actual costs and participate in execution usage totals', t => {
  const f = fixture(t), b = binding(); f.ledger.reserve(snapshot(b));
  assert.deepEqual(f.execution.usage(b.projectId, b.taskId), { totalRequests: 1, pendingRequests: 1, unknownRequests: 1, knownInputTokens: 0, knownOutputTokens: 0 });
  f.ledger.observe(b.requestId, { source: 'response-usage', cost: { currency: 'USD', amount: '0.0012' }, usage }, 1001);
  f.ledger.settle(b.requestId, { status: 'succeeded', usage, errorCode: null }, 1002);
  const row = f.ledger.get(b.requestId), page = f.ledger.list({ bookReviewTaskId: b.taskId });
  assert.equal(row.subject.kind, 'book-review'); assert.equal(row.subject.scopePurpose, 'book-repair-plan');
  assert.equal(row.jobId, null); assert.equal(row.imageTaskId, null); assert.equal(row.phase, null);
  assert.equal(row.cost.status, 'actual'); assert.equal(row.cost.amount, '0.0012');
  assert.equal(page.rows.length, 1); assert.equal(page.summary.actualUSD, '0.0012');
  assert.deepEqual(f.execution.usage(b.projectId, b.taskId), { totalRequests: 1, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 13, knownOutputTokens: 7 });
  assert.equal(f.execution.usage(b.projectId, 'other-task').totalRequests, 0);
});

test('retained planning bills validate independently of task rows and preserve subscription token accounting', t => {
  const f = fixture(t), b = binding('retained-planning', 'copilot-sdk'); f.ledger.reserve(snapshot(b));
  f.ledger.settle(b.requestId, { status: 'cancelled', usage, errorCode: 'CANCELLED' }, 1001);
  assert.doesNotThrow(() => validateBookReviewExecutionBinding(f.db, b.projectId, b.requestId, b));
  const row = f.ledger.get(b.requestId); assert.equal(row.status, 'cancelled'); assert.equal(row.usage.inputTokens, 13);
  assert.equal(row.cost.status, 'unknown'); assert.equal(row.cost.amount, null);
  assert.throws(() => f.ledger.observe(b.requestId, { source: 'response-usage', cost: { currency: 'USD', amount: '0' } }, 1002), code('BILLING_SOURCE_MISMATCH'));
  assert.equal(f.ledger.list({ bookReviewTaskId: b.taskId }).summary.subscriptionRequests, 1);
});
