import assert from 'node:assert/strict';
import test from 'node:test';
import { intentStoreFixture, intentMetadata, intentOutcome, intentSubmission } from './helpers/book-intent-store-fixture.mjs';
import { submissionBinding } from '../dist/agent/submission-capture.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { canonicalSubmissionJson } from '../dist/submissions/domain.js';

test('intent adoption requires the exact successful received tool response, not an in-memory decision', async t => {
  const f = await intentStoreFixture(t), original = intentSubmission(f.context);
  assert.throws(() => f.store.submitBookIntent(f.lease, f.context.intent.scopeId, original), { code: 'BOOK_INTENT_RAW_REQUIRED' });
  const request = f.begin(); f.receive(request, original);
  assert.throws(() => f.store.submitBookIntent(f.lease, f.context.intent.scopeId, { ...original, reason: '伪造经过正规化的选择理由。' }), { code: 'BOOK_INTENT_RAW_REQUIRED' });
  assert.equal(f.store.getJob(f.project.id, f.child.id).phase, 'intent');
  assert.equal(f.store.submitBookIntent(f.lease, f.context.intent.scopeId, original).status, 'completed');
  assert.equal(f.store.getBookIntentResult(f.project.id, f.child.id).requestId, request.id);
  assert.equal(f.refresh().status, 'running');
});

test('failed model requests preserve their reply and cost but cannot authorize a followup', async t => {
  const f = await intentStoreFixture(t), submission = intentSubmission(f.context), request = f.begin();
  f.store.recordReceivedModelSubmission(f.lease, request.id, [{ toolCallId: 'failed-call', toolName: 'submit_book_intent', payload: submission }]);
  f.store.finishModelRequest(f.lease, request.id, { ...intentOutcome, status: 'failed', errorCode: 'PROVIDER_ERROR' });
  f.store.closeModelRequestOutput(f.lease, request.id); f.store.closeModelRequestAccounting(f.lease, request.id);
  assert.throws(() => f.store.submitBookIntent(f.lease, f.context.intent.scopeId, submission), { code: 'BOOK_INTENT_RAW_REQUIRED' });
  assert.equal(f.refresh().usage.totalRequests, 1); assert.equal(f.store.getReceivedModelSubmission(f.project.id, request.id).calls.length, 1);
  assert.equal(f.finish().status, 'completed'); assert.equal(f.refresh().usage.totalRequests, 2);
});

test('a delayed old-owner reply is retained after resume but the replacement owner must make its own request', async t => {
  const f = await intentStoreFixture(t), oldLease = f.lease, oldContext = f.context, request = f.begin(), submission = intentSubmission(f.context);
  f.store.pauseOwnedJob(oldLease, '测试中断'); f.store.resumeJob(f.project.id, f.child.id);
  f.lease = f.store.claimJob(f.project.id, f.child.id); f.context = f.store.prepareBookIntent(f.lease);
  assert.equal(f.context.intent.scopeId, oldContext.intent.scopeId, 'unchanged manuscript may reuse a source scope, never a worker owner');
  f.store.recordReceivedModelSubmission(oldLease, request.id, [{ toolCallId: 'late-call', toolName: 'submit_book_intent', payload: submission }]);
  f.store.finishModelRequest(oldLease, request.id, intentOutcome); f.store.closeModelRequestOutput(oldLease, request.id); f.store.closeModelRequestAccounting(oldLease, request.id);
  assert.throws(() => f.store.submitBookIntent(oldLease, oldContext.intent.scopeId, submission), { code: 'LEASE_LOST' });
  assert.throws(() => f.store.submitBookIntent(f.lease, f.context.intent.scopeId, submission), { code: 'BOOK_INTENT_RAW_REQUIRED' });
  assert.equal(f.store.getBookIntentResult(f.project.id, f.child.id), null);
  assert.equal(f.finish().status, 'completed'); assert.equal(f.refresh().usage.totalRequests, 2);
});

test('unavailable decision remains historical and retry gets a new scope without re-drafting the published batch', async t => {
  const f = await intentStoreFixture(t), originalScope = f.context.intent.scopeId, accepted = f.store.listChapterSummaries(f.project.id);
  assert.equal(f.finish('unavailable').status, 'blocked'); const first = f.store.getBookIntentResult(f.project.id, f.child.id);
  f.store.resumeJob(f.project.id, f.child.id); f.lease = f.store.claimJob(f.project.id, f.child.id); f.context = f.store.prepareBookIntent(f.lease);
  assert.notEqual(f.context.intent.scopeId, originalScope); assert.equal(f.context.intent.previous.id, first.id);
  assert.equal(f.finish().status, 'completed');
  assert.deepEqual(f.store.listChapterSummaries(f.project.id), accepted); assert.equal(f.refresh().usage.totalRequests, 2);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(archive.rows.book_intent_results.length, 2);
  const imported = f.open({ filename: ':memory:' }); imported.restoreProjectBackup(JSON.stringify(archive), { mode: 'import' });
  assert.equal(imported.getBookIntentResult(f.project.id, f.child.id).submission.action, 'begin-review');
});

test('intent phase cannot escape through chapter, planning, material or canonical tools', async t => {
  const f = await intentStoreFixture(t), before = f.store.listChapterSummaries(f.project.id);
  assert.throws(() => f.store.setPhase(f.lease, 'draft'), { code: 'INVALID_PHASE' });
  assert.throws(() => f.store.saveCandidate(f.lease, { text: '未经调度的额外章节。', baseCanonRevision: f.context.canon.revision, policyHash: f.context.project.policyHash }), { code: 'INVALID_PHASE' });
  assert.throws(() => f.store.compileChapterContext(f.lease), { code: 'INVALID_PHASE' });
  assert.throws(() => f.store.getPlanningCoverageState(f.lease), { code: 'INVALID_PHASE' });
  assert.deepEqual(f.store.listChapterSummaries(f.project.id), before);
  assert.equal(f.finish().status, 'completed');
});

test('intent admission rejects changed context, crossed phase and hidden billing operation before creating a request', async t => {
  const f = await intentStoreFixture(t), binding = submissionBinding('book-intent', [f.context]);
  assert.throws(() => f.store.beginModelRequest(f.lease, intentMetadata, { output: { ...binding, contextHash: 'f'.repeat(64) } }), { code: 'INVALID_REQUEST_PREPARATION' });
  assert.throws(() => f.store.beginModelRequest(f.lease, { ...intentMetadata, billing: { ...intentMetadata.billing, activity: { operation: 'draft' } } }, { output: binding }), { code: 'INVALID_REQUEST_PREPARATION' });
  assert.throws(() => f.store.beginModelRequest(f.lease, intentMetadata), { code: 'INVALID_REQUEST_PREPARATION' });
  assert.equal(f.store.listModelRequests(f.project.id, f.child.id).length, 0);
});

test('received but unadopted invalid model payload is portable; forged host scope and stripped design are not', async t => {
  const f = await intentStoreFixture(t), request = f.begin();
  f.receive(request, { ...intentSubmission(f.context), scopeId: 'wrong-model-scope' });
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const copy = f.open({ filename: ':memory:' }); copy.restoreProjectBackup(JSON.stringify(archive), { mode: 'import' });
  assert.equal(copy.getBookIntentResult(f.project.id, f.child.id), null);
  assert.equal(copy.getReceivedModelSubmission(f.project.id, request.id).calls[0].payload.scopeId, 'wrong-model-scope');
  for (const change of [binding => { binding.intentScopeId = 'missing-scope'; }, binding => { delete binding.creationRevision; delete binding.creationHash; }, binding => { delete binding.planRevision; }]) {
    const changed = structuredClone(archive), receipt = changed.rows.received_model_submissions.find(row => row.request_id === request.id), binding = JSON.parse(receipt.binding);
    change(binding); receipt.binding = canonicalSubmissionJson(binding);
    const { hash, ...body } = changed; changed.hash = hashNarrativeValue(body);
    const target = f.open({ filename: ':memory:' }); assert.throws(() => target.restoreProjectBackup(JSON.stringify(changed), { mode: 'import' }), { code: 'INVALID_BACKUP' });
  }
});

test('an archive cannot turn a published batch into a completed job without a real adopted intent', async t => {
  const f = await intentStoreFixture(t), archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const job = archive.rows.jobs.find(row => row.id === f.child.id); job.status = 'completed'; job.phase = 'done'; job.reason = null;
  const { hash, ...body } = archive; archive.hash = hashNarrativeValue(body);
  assert.throws(() => f.store.inspectProjectBackup(JSON.stringify(archive)), { code: 'INVALID_BACKUP' });
});
