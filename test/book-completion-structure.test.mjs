import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { BACKUP_BLOCK_FORMAT, createBackupBlockWriter } from '../dist/backup/block-codec.js';
import { createStructureCompletionFixture, runStructurePlanning } from './helpers/book-completion-structure-fixture.mjs';
import { writingTransport } from './helpers/writing-session-transport.mjs';
import { workSubmission } from './helpers/book-repair-work-fixture.mjs';
import { seal, code } from './helpers/book-review-execution-fixture.mjs';

test('paid structural deletion recovers its final planning output without rebuying, publishes without a writer and never completes an empty book', { timeout: 120000 }, async t => {
  const f = await createStructureCompletionFixture(t), stop = new AbortController();
  const interrupted = await runStructurePlanning(f, { signal: stop.signal, afterPaid(_input, submission) {
    if (submission.version === 'book-repair-planning-v2' && submission.action === 'finish') stop.abort();
  } });
  assert.equal(interrupted.task.reason, 'review-interrupted');
  const billed = f.billing().totalRequests, paid = f.actual.at(-1);
  assert.equal(paid.submission.action, 'finish');
  assert.equal(f.store.getBillingRequest(paid.requestId).status, 'succeeded');
  const before = f.store.getBookRepairPlanningProgress(f.project.id, f.run.id);
  assert.equal(before.ready, false); assert.equal(before.pendingScopeId, paid.input.scopeId);
  const resumed = await runStructurePlanning(f);
  assert.equal(resumed.task.reason, 'book-needs-revision');
  assert.equal(f.billing().totalRequests, billed); assert.equal(f.actual.at(-1).requestId, paid.requestId);
  const ready = f.store.getBookRepairPlanningProgress(f.project.id, f.run.id);
  assert.equal(ready.ready, true); assert.equal(ready.pendingScopeId, null);
  const published = f.advance();
  assert.equal(published.step.kind, 'publication'); assert.equal(published.step.payload.repair.version, 'book-completion-repair-v3');
  assert.equal(published.step.payload.repair.structure.outputCount, 0);
  assert.equal(f.store.listAccepted(f.project.id).length, 0);
  assert.equal(f.store.listJobs(f.project.id).filter(job => job.kind === 'revision').length, 0);
  assert.equal(f.billing().totalRequests, billed, 'Local publication does not make a model request');
  const empty = f.advance();
  assert.equal(empty.status, 'paused'); assert.equal(empty.reason, 'book-structure-needs-writing');
  assert.equal(empty.step.kind, 'publication', 'No empty-manuscript review can grant completion');
  assert.equal(f.billing().totalRequests, billed);
});

test('zero-output suffix publication preserves its prefix and requires a fresh whole-book review', { timeout: 120000 }, async t => {
  const f = await createStructureCompletionFixture(t, { chapters: 2, startChapter: 2 });
  const reviewed = await runStructurePlanning(f); assert.equal(reviewed.task.reason, 'book-needs-revision');
  const originalBasis = f.store.getBookReviewTask(f.project.id, f.reviewId).basis.basisHash;
  const count = f.billing().totalRequests;
  assert.equal(f.advance().step.kind, 'publication');
  assert.deepEqual(f.store.listAccepted(f.project.id), f.initial.slice(0, 1));
  assert.equal(f.billing().totalRequests, count);
  const next = f.advance(); assert.equal(next.step.kind, 'review');
  assert.notEqual(next.step.childId, f.reviewId);
  const newReview = f.store.getBookReviewTask(f.project.id, next.step.childId);
  assert.equal(newReview.basis.sourceCount, 1); assert.notEqual(newReview.basis.basisHash, originalBasis);
  const completedReview = await runStructurePlanning(f, { taskId: newReview.id });
  assert.equal(completedReview.task.reason, 'book-review-passed');
  assert.equal(f.advance().status, 'completed');
  assert.deepEqual(f.store.listAccepted(f.project.id), f.initial.slice(0, 1));
  assert(f.billing().totalRequests > count);
});

test('unavailable structural planning remains terminal across ordinary parent resume without another paid request', { timeout: 60000 }, async t => {
  const f = await createStructureCompletionFixture(t, { mode: 'unavailable' });
  const reviewed = await runStructurePlanning(f); assert.equal(reviewed.task.reason, 'book-repair-planning-unavailable');
  const progress = f.store.getBookRepairPlanningProgress(f.project.id, f.run.id);
  assert.equal(progress.ready, false); assert.equal(progress.unavailableTargets, 1); assert(progress.resultSetHash);
  const count = f.billing().totalRequests;
  assert.equal(f.advance().reason, 'book-repair-planning-unavailable');
  f.store.resumeBookCompletion(f.project.id, f.completion.id);
  assert.equal(f.advance().reason, 'book-repair-planning-unavailable');
  assert.equal(f.billing().totalRequests, count);
  assert.deepEqual(f.store.listAccepted(f.project.id), f.initial);
});

test('a fully paid zero-output plan resumes and publishes at its original exact request cap', { timeout: 120000 }, async t => {
  const measured = await createStructureCompletionFixture(t);
  assert.equal((await runStructurePlanning(measured)).task.reason, 'book-needs-revision');
  const cap = measured.billing().totalRequests;
  const f = await createStructureCompletionFixture(t, { budget: { maxRequests: cap, unknownUsagePolicy: 'allow-with-request-cap' } });
  assert.equal((await runStructurePlanning(f)).task.reason, 'book-needs-revision');
  assert.equal(f.billing().totalRequests, cap);
  assert.equal(f.store.getBookCompletionLocalPublicationReady(f.project.id, f.completion.id), false);
  f.store.pauseBookCompletion(f.project.id, f.completion.id);
  assert.equal(f.store.getBookCompletionLocalPublicationReady(f.project.id, f.completion.id), true);
  assert.equal(f.billing().totalRequests, cap, 'The local-publication hint only reads existing paid evidence');
  const resumed = f.store.resumeBookCompletion(f.project.id, f.completion.id);
  assert.equal(resumed.status, 'running');
  assert.equal(f.advance().step.kind, 'publication');
  assert.equal(f.store.getBookCompletionLocalPublicationReady(f.project.id, f.completion.id), false);
  const final = f.advance(); assert.equal(final.status, 'paused'); assert.equal(final.reason, 'book-structure-needs-writing');
  assert.equal(f.billing().totalRequests, cap);
});

test('whole-book split uses prepared identities, paid seed recovery, explicit verification retry and a fresh final review', { timeout: 240000 }, async t => {
  const f = await createStructureCompletionFixture(t, { mode: 'split' });
  assert.equal((await runStructurePlanning(f)).task.reason, 'book-needs-revision');
  const planningBills = f.billing().totalRequests;
  const beforeWriter = f.store.exportProjectBackup(f.project.id);
  f.advance(); assert.equal(f.child.kind, 'revision'); assert.equal(f.child.targetChapters, 2);
  assert.equal(f.repair.version, 'book-completion-repair-v3');
  assert.equal(f.repair.structure.outputCount, 2); assert.equal(f.repair.planning.finalChapterCount, 2);
  const exact = f.actual.filter(item => item.submission.action === 'assign-target').flatMap(item => item.submission.outputs);
  assert(exact.some(item => item.chapter === 2 && item.nodeId !== 'split-second'));
  const initialBasis = f.repair.source.basisHash, fixture = new FixtureProvider(), drafts = [];
  const texts = ['她在渡板前把信递给弟弟，承认自己一直隐瞒了归期。', '船离开岸边。弟弟收好旧信，约她到岸后一起处理留下的账目。'];
  let draftContext;
  const remote = await writingTransport(t, 'api', f.store, async payload => {
    assert.deepEqual(f.store.listAccepted(f.project.id), f.initial, 'Private structural drafts cannot replace the old book piecemeal');
    if (payload.version === 'structure-source-page-v1') {
      const index = draftContext.revision.output.sources.findIndex(source => source.revisionId === payload.revisionId);
      const next = payload.nextStart !== null ? { revisionId: payload.revisionId, start: payload.nextStart }
        : draftContext.revision.output.sources[index + 1] && { revisionId: draftContext.revision.output.sources[index + 1].revisionId,
          start: draftContext.revision.output.sources[index + 1].start };
      if (next) return { name: 'read_structure_source', args: { ...next, limit: 4000 } };
      drafts.push(draftContext.chapter); return { name: 'submit_text', args: { text: texts[draftContext.chapter - 1] } };
    }
    assert.equal(payload.context.bookRepair.version, 'book-completion-repair-v3');
    if (payload.operation === 'replan') return { name: 'submit_replan', args: await fixture.replan(payload.context, new AbortController().signal) };
    if (payload.operation === 'draft') {
      draftContext = payload.context; const first = draftContext.revision.output.sources[0];
      return { name: 'read_structure_source', args: { revisionId: first.revisionId, start: first.start, limit: 4000 } };
    }
    assert.equal(payload.operation, 'review');
    return { name: 'submit_review', args: { status: 'pass', issues: [], summary: '受控结构发布机制验证。',
      ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) } };
  }, { connectionId: 'book-model', uniqueCallIds: true, repairWork(input) {
    assert.equal(input.scope.parent.version, 'book-completion-structure-work-v1');
    assert.equal(input.scope.parent.repair.completionTaskId, f.completion.id);
    assert.equal(input.scope.parent.repair.structure.targetDocumentVersion, 2);
    if (input.scope.assignment.targetIdentity.role === 'repair-target') {
      const document = JSON.parse(input.scope.document.page.text);
      assert.equal(document.version, 'book-structure-target-document-v2'); assert(document.target.value);
      assert.deepEqual(document.assignment, exact.find(item => item.chapter === input.scope.chapter));
      assert.equal(document.plan.checkpointHash, f.repair.planning.checkpointHash);
      assert.equal(document.plan.outputCount, 2); assert.equal(document.plan.deletedSourceCount, 0);
      assert.equal(document.plan.previous?.chapter ?? null, input.scope.chapter === 2 ? 1 : null);
      assert.equal(document.plan.next?.chapter ?? null, input.scope.chapter === 1 ? 2 : null);
      assert.equal(document.disposition, undefined);
    }
    return workSubmission(input, input.scope.chapter === 1 && input.scope.stage === 'verify' && !input.scope.retry
      ? { status: 'unavailable', findings: ['受控第一轮核验无法确认，须显式授权同候选重试。'] } : {});
  } });
  const stop = new AbortController(), adopt = f.store.adoptStructureDraftRepair.bind(f.store);
  f.store.adoptStructureDraftRepair = (...args) => { const result = adopt(...args); stop.abort(); return result; };
  const interrupted = await remote.session.worker.run(f.project.id, f.child.id, { signal: stop.signal });
  await remote.session.drain(); remote.verify(); f.store.adoptStructureDraftRepair = adopt;
  assert.equal(interrupted.status, 'paused'); assert.deepEqual(drafts, [1]);
  const seed = f.store.getLatestBookRepairWork(f.project.id, f.child.id, 1, 'apply');
  assert.equal(seed.start.version, 'book-repair-work-start-v3'); assert.equal(seed.start.initialScratch.text, texts[0]);
  const seedRequest = seed.start.structureDraft.requestId;
  assert.equal(f.store.getBillingRequest(seedRequest).status, 'succeeded');
  f.store.resumeJob(f.project.id, f.child.id);
  const unavailable = await remote.session.worker.run(f.project.id, f.child.id);
  await remote.session.drain(); remote.verify();
  assert.equal(unavailable.status, 'blocked'); assert.equal(unavailable.reason, 'book-repair-work-unavailable');
  assert.equal(f.advance().status, 'paused');
  const failedVerify = f.store.getLatestBookRepairWork(f.project.id, f.child.id, 1, 'verify');
  const failedProgress = f.store.getBookRepairWorkProgress(f.project.id, failedVerify.id);
  assert.equal(failedProgress.complete, true); assert.equal(failedProgress.status, 'unavailable');
  const initialRetry = f.store.getBookCompletionVerificationRetry(f.project.id, f.completion.id);
  assert(initialRetry?.available, 'A structural completion writer must expose the same explicit verification retry as a fixed-topology writer');
  const candidateId = unavailable.candidateId, beforeOrdinaryResume = f.billing().totalRequests;
  assert.equal(initialRetry.candidateId, candidateId); assert.deepEqual(drafts, [1]);
  f.store.resumeBookCompletion(f.project.id, f.completion.id);
  f.store.resumeJob(f.project.id, f.child.id);
  const ordinary = await remote.session.worker.run(f.project.id, f.child.id);
  await remote.session.drain(); remote.verify();
  assert.equal(ordinary.status, 'blocked'); assert.equal(ordinary.reason, 'book-repair-work-unavailable');
  assert.equal(ordinary.candidateId, candidateId);
  assert.equal(f.billing().totalRequests, beforeOrdinaryResume, 'Ordinary resume cannot silently buy another verification attempt');
  assert.equal(f.store.getLatestBookRepairWork(f.project.id, f.child.id, 1, 'verify').id, failedVerify.id);
  assert.equal(f.advance().status, 'paused');
  const retry = f.store.getBookCompletionVerificationRetry(f.project.id, f.completion.id); assert(retry?.available);
  const prepared = f.store.retryBookCompletionVerification(f.project.id, f.completion.id, retry.expected);
  assert.equal(prepared.status, 'running'); assert.equal(f.billing().totalRequests, beforeOrdinaryResume);
  const attempt = f.store.getLatestBookRepairWork(f.project.id, f.child.id, 1, 'verify');
  assert.equal(attempt.attempt, 1); assert.equal(attempt.start.currentCandidateId, candidateId);
  assert.equal(attempt.start.retry.previousPassId, failedVerify.id);
  assert.equal(f.store.getLatestBookRepairWork(f.project.id, f.child.id, 1, 'apply').start.structureDraft.requestId, seedRequest);
  assert.deepEqual(drafts, [1]);
  f.store.resumeJob(f.project.id, f.child.id);
  const written = await remote.session.worker.run(f.project.id, f.child.id);
  await remote.session.drain(); remote.verify();
  assert.equal(written.status, 'completed', written.reason); assert.equal(written.revision.status, 'published');
  assert.deepEqual(drafts, [1, 2], 'Resuming an adopted paid seed must not redraft the same output');
  assert.deepEqual(f.store.listAccepted(f.project.id).map(chapter => chapter.text), texts);
  assert.equal(f.store.getLatestBookRepairWork(f.project.id, f.child.id, 1, 'apply').start.structureDraft.requestId, seedRequest);
  const retriedInputs = remote.workPayloads.filter(input => input.scope.version === 'book-repair-work-scope-v2');
  assert(retriedInputs.length > 0);
  assert(retriedInputs.every(input => input.scope.currentCandidateId === candidateId && input.scope.retry.previousPassId === failedVerify.id));
  const next = f.advance(); assert.equal(next.step.kind, 'review');
  const review = f.store.getBookReviewTask(f.project.id, next.step.childId);
  assert.equal(review.basis.sourceCount, 2); assert.notEqual(review.basis.basisHash, initialBasis);
  assert.equal((await runStructurePlanning(f, { taskId: review.id })).task.reason, 'book-review-passed');
  assert.equal(f.advance().status, 'completed'); assert(f.billing().totalRequests > planningBills);
  const exported = JSON.parse(f.store.exportProjectBackup(f.project.id)), rows = exported.rows;
  assert.equal(exported.schema, 57);
  assert.throws(() => f.store.inspectProjectBackup(seal({ ...exported, schema: 56 })), code('INVALID_BACKUP'));
  const paidDrafts = rows.received_model_submissions.filter(row => row.job_id === f.child.id && JSON.parse(row.binding).operation === 'draft');
  assert.equal(paidDrafts.length, 2);
  assert.equal(rows.structure_revision_publications.length, 1);
  const retainedFailure = rows.book_repair_work_passes.find(row => row.id === failedVerify.id);
  assert.equal(retainedFailure.hash, failedVerify.hash); assert.deepEqual(JSON.parse(retainedFailure.payload), failedVerify.start);
  const retainedResults = rows.book_repair_work_results.filter(row => row.pass_id === failedVerify.id);
  assert(retainedResults.length > 0); assert(retainedResults.every(row => JSON.parse(row.payload).status === 'unavailable'));
  assert.equal(f.store.getBookRepairWorkProgress(f.project.id, failedVerify.id).resultSetHash, failedProgress.resultSetHash);
  assert.equal(f.billing().totalRequests, rows.billing_requests.length, 'Every planner, draft, work page and fresh review stays under the original parent');
  const targetScope = rows.book_repair_work_scopes.map(row => JSON.parse(row.payload))
    .find(scope => scope.assignment?.targetIdentity?.role === 'repair-target'
      && scope.parent?.repair?.structure?.targetDocumentVersion === 2);
  assert(targetScope, 'The archive must contain an actual V2 target page');
  const targetDocument = JSON.parse(targetScope.document.page.text);
  assert.equal(targetDocument.version, 'book-structure-target-document-v2');
  assert(targetDocument.target.value);

  // Reuse the actual paid split history to exercise both streaming codecs.
  // Valid checksums on downgraded files test the contract gate, not corruption.
  const scratchDirectory = join(f.directory, 'target-v2-backup-work'); mkdirSync(scratchDirectory);
  const header = schema => ({ type: 'header', format: 'novelcreater-project-v2', schema,
    backupId: exported.backupId, createdAt: exported.createdAt, projectId: exported.projectId,
    archived: exported.archived, tables: Object.keys(rows) });
  const writeRows = writer => {
    for (const [table, values] of Object.entries(rows)) for (const row of values) writer.write(table, row);
    writer.finish();
  };
  const writeGzip = async (name, schema) => {
    const spool = join(f.directory, `${name}.jsonl`), file = join(f.directory, `${name}.jsonl.gz`);
    writeRows(createBackupSpool(spool, header(schema))); await encodeBackupFile(spool, file); return file;
  };
  const gzip = await writeGzip('target-v2', 57), block = join(f.directory, 'target-v2.ncb');
  await f.store.exportProjectBackupFile(f.project.id, block, { scratchDirectory });
  for (const file of [gzip, block]) {
    const target = f.open();
    await target.restoreProjectBackupFile(file, { mode: 'import' }, { scratchDirectory });
    const restored = JSON.parse(target.exportProjectBackup(f.project.id)); assert.equal(restored.schema, 57);
    for (const table of ['book_completion_steps', 'book_completion_anchors', 'book_repair_work_passes',
      'book_repair_work_scopes', 'book_repair_work_received_outputs', 'received_model_submissions', 'structure_writing_scopes',
      'billing_requests', 'billing_observations'])
      assert.deepEqual(restored.rows[table], rows[table], table);
    assert.deepEqual(target.listAccepted(f.project.id).map(chapter => chapter.text), texts);
    assert.deepEqual(target.getJobRepairContext(f.project.id, f.child.id), f.store.getJobRepairContext(f.project.id, f.child.id));
    assert.equal(target.getBookRepairWorkProgress(f.project.id, failedVerify.id).resultSetHash, failedProgress.resultSetHash);
    const task = target.getBookCompletion(f.project.id, f.completion.id);
    assert.equal(task.status, 'paused'); assert.equal(task.reason, 'book-completion-restored');
  }
  const downgradedGzip = await writeGzip('target-v2-schema56', 56), downgradedBlock = join(f.directory, 'target-v2-schema56.ncb');
  writeRows(createBackupBlockWriter(downgradedBlock, { ...header(56), format: BACKUP_BLOCK_FORMAT }));
  for (const file of [downgradedGzip, downgradedBlock]) {
    const target = f.open();
    await assert.rejects(target.restoreProjectBackupFile(file, { mode: 'import' }, { scratchDirectory }), code('INVALID_BACKUP'));
    assert.deepEqual(target.listProjects(), []);
  }
  // Replacing with a genuine pre-writer snapshot removes execution authority,
  // while paid repair originals, cost and parent ownership must survive.
  const paidV2 = rows.book_repair_work_received_outputs.find(row => {
    const scope = JSON.parse(row.binding).input.scope;
    return scope.assignment?.targetIdentity?.role === 'repair-target'
      && scope.parent?.repair?.structure?.targetDocumentVersion === 2;
  });
  assert(paidV2, 'A paid V2 target response must be present before rollback');
  const rollback = f.open();
  rollback.restoreProjectBackup(seal(exported), { mode: 'import' });
  rollback.restoreProjectBackup(beforeWriter, { mode: 'replace',
    expectedProjectFingerprint: rollback.getRestoration(f.project.id).fingerprint });
  const orphanText = rollback.exportProjectBackup(f.project.id), orphan = JSON.parse(orphanText);
  assert(!orphan.rows.jobs.some(row => row.id === f.child.id));
  for (const table of ['book_repair_work_passes', 'book_repair_work_scopes', 'book_repair_work_requests', 'model_requests', 'structure_writing_scopes'])
    assert(!orphan.rows[table].some(row => row.job_id === f.child.id), table);
  assert.deepEqual(orphan.rows.book_repair_work_received_outputs.find(row => row.request_id === paidV2.request_id), paidV2);
  assert.deepEqual(orphan.rows.book_completion_anchors, rows.book_completion_anchors);
  assert.deepEqual(orphan.rows.billing_requests, rows.billing_requests);
  assert.throws(() => rollback.resumeBookCompletion(f.project.id, f.completion.id), code('BOOK_COMPLETION_HISTORY_MISSING'));
  assert.doesNotThrow(() => rollback.inspectProjectBackup(orphanText));
  assert.throws(() => rollback.inspectProjectBackup(seal({ ...orphan, schema: 56 })), code('INVALID_BACKUP'));
  const reimport = f.open(); reimport.restoreProjectBackup(orphanText, { mode: 'import' });
  const reexport = JSON.parse(reimport.exportProjectBackup(f.project.id));
  assert.deepEqual(reexport.rows.book_repair_work_received_outputs, orphan.rows.book_repair_work_received_outputs);
  assert.deepEqual(reexport.rows.billing_requests, orphan.rows.billing_requests);
  t.diagnostic(JSON.stringify({ planningRequests: planningBills, totalRequests: f.billing().totalRequests,
    paidDrafts: paidDrafts.length, explicitRetryPages: retriedInputs.length, ordinaryResumeExtraRequests: 0 }));
});
