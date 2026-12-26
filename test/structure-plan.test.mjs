import assert from 'node:assert/strict';
import test from 'node:test';
import { NovelStore } from '../dist/core/store.js';
import { seedStructurePlanManuscript, structurePlanResponder, structurePlanTransport } from './helpers/structure-plan-transport.mjs';

const owner = value => ({ fence: value.fence, restorationGeneration: value.restorationGeneration });
const code = expected => error => error?.code === expected;

test('paid structural proposal corrections preserve history; child shares the fixed budget and rollback retains the no-repurchase anchor', { timeout: 240000 }, async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = await seedStructurePlanManuscript(store), pid = project.id;
  const beforeCreate = store.exportProjectBackup(pid);
  const base = structurePlanResponder(); let patch, firstOutput, correction = 0, sourceLength;
  const wire = await structurePlanTransport(t, 'api', scope => {
    if (scope.input.page?.kind === 'source') sourceLength = scope.input.page.total;
    const chosen = base(scope), submit = (action, fields) => ({ version: chosen.version, scopeHash: chosen.scopeHash, notes: '离线夹具验证可纠错提案与付费历史分离。', action, ...fields });
    if (chosen.action === 'operations') { patch = structuredClone(chosen.patch); return chosen; }
    if (chosen.action === 'map-output' && chosen.output.chapter === 1 && correction === 0) {
      firstOutput = structuredClone(chosen.output); correction++;
      const revised = structuredClone(patch); revised.upsertNodes[0].node.title = '更正后的第二章';
      return submit('operations', { index: 0, patch: revised });
    }
    if (firstOutput && correction === 1) { correction++; return submit('delete-source', { revisionId: firstOutput.sources[0].revisionId }); }
    if (correction === 2) { correction++; return submit('delete-source', { revisionId: firstOutput.sources[0].revisionId, deleted: false }); }
    if (correction === 3) { correction++; const output = structuredClone(firstOutput); output.sources[0].end = sourceLength; return submit('map-output', { output }); }
    if (correction === 4) { correction++; return submit('map-output', { output: firstOutput }); }
    if (chosen.action === 'finish' && correction === 5) { correction++; return submit('truncate-outputs', { count: 1 }); }
    return chosen;
  });
  const budget = { maxRequests: 60, maxTotalTokens: 20000, unknownUsagePolicy: 'stop' };
  const input = { requestId: 'correct-and-split', instruction: '拆分首章。允许修正提案，最终仍为两章。', connectionId: wire.connectionId, budget };
  let task = store.createStructurePlan(pid, input);
  assert.deepEqual(store.createStructurePlan(pid, { requestId: 'correct-and-split', instruction: task.input.instruction, connectionId: wire.connectionId, budget }), task);
  assert.throws(() => store.createStructurePlan(pid, { requestId: 'another', instruction: '另一个任务', connectionId: wire.connectionId, budget }), code('STRUCTURE_PLAN_EXISTS'));
  const initialLease = store.claimStructurePlan(pid, task.id, 300000, owner(task)), firstScope = store.prepareStructurePlan(initialLease);
  assert.throws(() => store.resumeStructurePlan(pid, task.id, owner(store.getStructurePlan(pid, task.id))), code('STRUCTURE_PLAN_BUSY'));
  assert.throws(() => store.validateStructurePlanSubmission(initialLease, firstScope.id, {
    version: 'structure-plan-submission-v1', scopeHash: firstScope.hash, notes: '', action: 'read', query: { kind: 'document', id: firstScope.input.catalog.items[0].id, start: 999999 },
  }), code('STRUCTURE_PLAN_INVALID'));
  store.pauseOwnedStructurePlan(initialLease, 'restart-fixture'); task = store.resumeStructurePlan(pid, task.id, owner(store.getStructurePlan(pid, task.id)));
  const validationErrors = [];
  const host = new Proxy(store, { get(target, key) {
    if (key === 'validateStructurePlanSubmission') return (...args) => { try { return target.validateStructurePlanSubmission(...args); } catch (error) { validationErrors.push(error.stack); throw error; } };
    const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
  } });
  const session = wire.start(host); t.after(() => session.drain());
  const result = await session.worker.run(pid, task.id, { signal: AbortSignal.timeout(180000), expected: owner(task) }); await session.drain();
  assert.deepEqual(wire.errors, []); assert.equal(result.task.status, 'ready', JSON.stringify({ reason: result.task.reason, validationErrors, actions: wire.actual.map(v => v.submission.action) })); assert.equal(correction, 6);
  const history = store.getStructurePlanHistory(pid, task.id), checkpoint = result.progress.checkpoint;
  assert.equal(history.length, wire.actual.length); assert.ok(history.some(w => w.result.submission.action === 'operations' && w.result.submission.index === 0));
  assert.ok(history.some(w => w.scope.input.page?.kind === 'proposal'));
  assert.equal(checkpoint.proposal.patches.length, 1); assert.equal(checkpoint.proposal.patches[0].upsertNodes[0].node.title, '更正后的第二章');
  assert.equal(checkpoint.manifest.outputs.length, 2); assert.deepEqual(checkpoint.proposal.deletedSourceIds, []);
  assert.deepEqual(checkpoint.manifest.outputs.map(o => o.sources[0].start), [0, 4000]);
  assert.ok(checkpoint.reads.every(read => !read.query.documentId.startsWith('proposal:')), 'proposal navigation never becomes original-source authority');
  const before = store.listAccepted(pid), beforeHandoff = store.exportProjectBackup(pid), billsBefore = store.listBillingRequests({ projectId: pid, structurePlanTaskId: task.id, limit: 50 });
  assert.equal(billsBefore.rows.length, history.length);
  const rawOnly = new NovelStore(':memory:'); t.after(() => rawOnly.close());
  rawOnly.restoreProjectBackup(beforeHandoff, { mode: 'import' });
  rawOnly.restoreProjectBackup(beforeCreate, { mode: 'replace', expectedProjectFingerprint: rawOnly.getRestoration(pid).fingerprint });
  assert.equal(rawOnly.getStructurePlanByRequestId(pid, input.requestId), null);
  assert.equal(rawOnly.getStructurePlanAdoption(pid, task.id), null);
  assert.equal(rawOnly.listBillingRequests({ projectId: pid, structurePlanTaskId: task.id, limit: 50 }).rows.length, history.length);
  assert.throws(() => rawOnly.createStructurePlan(pid, input), code('STRUCTURE_PLAN_HISTORY_MISSING'));
  assert.ok(rawOnly.getStructurePlanReceivedOutput(pid, history[0].result.requestId));
  assert.equal(rawOnly.inspectProjectBackup(rawOnly.exportProjectBackup(pid)).project.chapters, 1);
  const separate = rawOnly.createStructurePlan(pid, { ...input, requestId: 'explicitly-new-request' });
  assert.notEqual(separate.id, task.id); rawOnly.cancelStructurePlan(pid, separate.id, owner(separate));
  const adopted = store.applyStructurePlan(pid, task.id, owner(result.task));
  assert.equal(adopted.task.status, 'writing'); assert.ok(adopted.adoption.writerJobId); assert.deepEqual(store.listAccepted(pid), before);
  assert.equal(store.applyStructurePlan(pid, task.id, owner(adopted.task)).replayed, true);
  const writerId = adopted.adoption.writerJobId;
  assert.deepEqual(store.getModelBudget(pid, writerId), budget);
  assert.throws(() => store.setModelBudget(pid, writerId, { ...budget, maxRequests: 61 }), code('STRUCTURE_PLAN_BUDGET_FIXED'));
  const writerLease = store.claimJob(pid, writerId, 300000), metadata = structuredClone(store.getStructurePlanRequest(pid, history[0].result.requestId).binding.metadata);
  metadata.billing.activity = { operation: 'replan' };
  assert.throws(() => store.beginModelRequest(writerLease, { ...metadata, connectionId: 'other-connection' }), code('STRUCTURE_PLAN_CONNECTION_FIXED'));
  const request = store.beginModelRequest(writerLease, metadata);
  store.finishModelRequest(writerLease, request.id, { status: 'succeeded', errorCode: null,
    usage: { status: 'known', inputTokens: 20000, outputTokens: 1, cachedInputTokens: null, reasoningTokens: null } });
  store.closeModelRequestAccounting(writerLease, request.id);
  assert.throws(() => store.beginModelRequest(writerLease, metadata), code('STRUCTURE_PLAN_TOKEN_LIMIT'));
  const usage = store.getStructurePlanUsage(pid, task.id), bill = store.getBillingRequest(request.id);
  assert.equal(usage.totalRequests, history.length + 1); assert.equal(usage.knownInputTokens, history.length * 100 + 20000);
  assert.ok(store.listBillingRequests({ projectId: pid, structurePlanTaskId: task.id, limit: 50 }).rows.some(item => item.id === request.id));
  store.pauseStructurePlan(pid, task.id, 'before-rollback', owner(store.getStructurePlan(pid, task.id)));
  const adoptedBeforeCreate = new NovelStore(':memory:'); t.after(() => adoptedBeforeCreate.close());
  adoptedBeforeCreate.restoreProjectBackup(store.exportProjectBackup(pid), { mode: 'import' });
  adoptedBeforeCreate.restoreProjectBackup(beforeCreate, { mode: 'replace', expectedProjectFingerprint: adoptedBeforeCreate.getRestoration(pid).fingerprint });
  assert.equal(adoptedBeforeCreate.getStructurePlanByRequestId(pid, input.requestId), null);
  assert.deepEqual(adoptedBeforeCreate.getStructurePlanAdoption(pid, task.id), adopted.adoption);
  assert.deepEqual(adoptedBeforeCreate.getBillingRequest(request.id), bill);
  assert.throws(() => adoptedBeforeCreate.createStructurePlan(pid, input), code('STRUCTURE_PLAN_HISTORY_MISSING'));
  assert.ok(adoptedBeforeCreate.listBillingRequests({ projectId: pid, structurePlanTaskId: task.id, limit: 50 }).rows.some(item => item.id === request.id));
  assert.equal(adoptedBeforeCreate.inspectProjectBackup(adoptedBeforeCreate.exportProjectBackup(pid)).project.chapters, 1);
  store.restoreProjectBackup(beforeHandoff, { mode: 'replace', expectedProjectFingerprint: store.getRestoration(pid).fingerprint });
  const restored = store.getStructurePlan(pid, task.id);
  assert.equal(restored.status, 'paused'); assert.deepEqual(store.getStructurePlanAdoption(pid, task.id), adopted.adoption);
  assert.deepEqual(store.getStructurePlanUsage(pid, task.id), usage); assert.deepEqual(store.getBillingRequest(request.id), bill);
  assert.ok(store.listBillingRequests({ projectId: pid, structurePlanTaskId: task.id, limit: 50 }).rows.some(item => item.id === request.id));
  assert.throws(() => store.resumeStructurePlan(pid, task.id, owner(restored)), code('STRUCTURE_PLAN_HISTORY_MISSING'));
  assert.throws(() => store.applyStructurePlan(pid, task.id, owner(restored)), code('STRUCTURE_PLAN_HISTORY_MISSING'));
  assert.throws(() => store.claimStructurePlan(pid, task.id, 300000, owner(restored)), code('STRUCTURE_PLAN_HISTORY_MISSING'));
  assert.deepEqual(store.listAccepted(pid), before);
  assert.equal(store.inspectProjectBackup(store.exportProjectBackup(pid)).project.chapters, 1);
});

test('restored paid Agent zero-output checkpoint gains fresh parent authority and publishes without rewriting frozen history', { timeout: 180000 }, async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = await seedStructurePlanManuscript(store), pid = project.id;
  const wire = await structurePlanTransport(t, 'api', structurePlanResponder('delete'));
  const task = store.createStructurePlan(pid, { requestId: 'remove-only-chapter', instruction: '删去唯一已写章，保留空的书卷结构。',
    connectionId: wire.connectionId, budget: { maxRequests: 40, maxTotalTokens: 20000, unknownUsagePolicy: 'stop' } });
  const session = wire.start(store); t.after(() => session.drain());
  const result = await session.worker.run(pid, task.id, { signal: AbortSignal.timeout(120000), expected: owner(task) }); await session.drain();
  assert.deepEqual(wire.errors, []); assert.equal(result.task.status, 'ready', result.task.reason);
  const old = store.listAccepted(pid), prior = JSON.parse(store.exportProjectBackup(pid)), usage = store.getStructurePlanUsage(pid, task.id);
  const restored = new NovelStore(':memory:'); t.after(() => restored.close());
  restored.restoreProjectBackup(JSON.stringify(prior), { mode: 'import' });
  const paused = restored.getStructurePlan(pid, task.id); assert.equal(paused.status, 'paused');
  assert.ok(paused.restorationGeneration > task.restorationGeneration); assert.deepEqual(paused.input, task.input);
  assert.throws(() => restored.applyStructurePlan(pid, task.id, owner(paused)), code('STRUCTURE_PLAN_NOT_READY'));
  const resumed = restored.resumeStructurePlan(pid, task.id, owner(paused)); assert.equal(resumed.status, 'ready');
  const adopted = restored.applyStructurePlan(pid, task.id, owner(resumed));
  assert.equal(adopted.task.status, 'completed'); assert.equal(adopted.adoption.writerJobId, null); assert.ok(adopted.adoption.publicationId);
  assert.deepEqual(restored.listAccepted(pid), []); assert.deepEqual(restored.listChapterVersions(pid, 1), old);
  assert.deepEqual(restored.getStructurePlanUsage(pid, task.id), usage);
  assert.equal(restored.getStructurePlanProgress(pid, task.id).checkpoint.hash, result.progress.checkpoint.hash);
  const archive = JSON.parse(restored.exportProjectBackup(pid)); assert.equal(archive.rows.jobs.length, prior.rows.jobs.length);
  assert.equal(archive.rows.structure_revision_writers.length, 0); assert.equal(archive.rows.structure_plan_adoptions.length, 1);
  assert.equal(JSON.parse(archive.rows.structure_revision_preparations[0].payload).version, 'structure-revision-preparation-v3');
  assert.equal(restored.applyStructurePlan(pid, task.id, owner(adopted.task)).replayed, true);
  assert.equal(restored.inspectProjectBackup(JSON.stringify(archive)).project.chapters, 0);
});
