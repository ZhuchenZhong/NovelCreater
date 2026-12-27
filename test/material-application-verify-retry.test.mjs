import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { NovelStore } from '../dist/core/store.js';
import { DomainError } from '../dist/core/domain.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { MaterialApplicationRunner } from '../dist/app/material-application-runner.js';
import { materialUpdateApi } from '../dist/app/material-update-api.js';
import { receiveWork } from './helpers/book-repair-work-fixture.mjs';
import { pendingVerification as source } from './helpers/material-recordings.mjs';

const sourceHash = '022d1268172389769211914237846c856fa4bad89e8cf353fc7084a795dbb967';
const unavailable = { status: 'unavailable', findings: ['本次核验无法确认，保留同一候选稿供作者明确选择重新核验。'] };
const owner = value => ({ fence: value.fence, restorationGeneration: value.restorationGeneration });

/** Reuses actual retained candidate/impact/planning/apply evidence, including
 * its original fixture-api identity. It is not a production credential test.
 * Only the remaining writer replies are controlled; all work receipt, billing,
 * adoption, parent ownership, runner and HTTP route operations are real. */
test('material verification retries keep the saved candidate, explicit ownership, closed evidence and original budget', {
  timeout: 1800000, skip: !source && 'Set NOVEL_MATERIAL_ARCHIVE_DIR to replay pending-verification45.json or enable NOVEL_MATERIAL_VERIFY_RETRY=1 for the original recording.',
}, async t => {
  const input = readFileSync(source); assert.equal(createHash('sha256').update(input).digest('hex'), sourceHash);
  const archive = JSON.parse(input); assert.equal(archive.rows.billing_requests.length, 117);
  const root = resolve('.local/test-data'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'material-verification-retry-'));
  const filename = join(directory, 'project.sqlite');
  const store = new NovelStore(filename); let runner, server;
  t.after(async () => {
    const failures = [];
    try { await runner?.close(); } catch (error) { failures.push(error); }
    try { if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
    catch (error) { failures.push(error); }
    try { store.close(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Retained retry fixture cleanup failed.');
  });
  store.restoreProjectBackup(input.toString('utf8'), { mode: 'import' });
  const pid = archive.projectId, initial = store.listMaterialApplications(pid)[0], aid = initial.id, tid = initial.parentTaskId;
  assert.equal(initial.step.kind, 'write'); const jid = initial.step.childId;
  const originalBudget = initial.header.parent.policy.budget, connectionId = initial.header.parent.connectionId;
  assert.equal(connectionId, 'fixture-api', 'Never rewrite the recorded connection identity.');
  const f = { store, project: store.getProject(pid), child: store.getJob(pid, jid),
    workMetadata: { connectionId, modelId: 'fixture-model', protocol: 'openai-completions' } };
  const candidate = store.getCandidate(pid, f.child.candidateId), originalOfficial = store.listAccepted(pid);
  const control = { unavailable: true, leaveLastOpen: true, runs: 0, sent: [], lastOpen: null };
  let writingActive = false, done = Promise.resolve();
  const writing = {
    assertProjectIdle() { if (writingActive) throw new DomainError('JOB_BUSY', 'The controlled writer is active.'); },
    isActive() { return writingActive; },
    reconnect(projectId, jobId, value) { return store.configureRestoredJob(projectId, jobId, value); },
    resume(projectId, jobId) {
      this.assertProjectIdle(); assert.equal(projectId, pid); assert.equal(jobId, jid);
      store.prepareJobResume(pid, jid); writingActive = true; control.runs++;
      const worker = new ChapterWorker(store, lease => {
        f.lease = lease; const provider = new FixtureProvider();
        provider.repairWork = async current => {
          assert.equal(current.scope.stage, 'verify'); assert.equal(current.scope.parent.version, 'material-application-repair-v1');
          assert.equal(current.scope.currentCandidateId, candidate.id); assert.equal(current.scope.scratch.textHash, candidate.textHash);
          const last = current.scope.assignment.targetIndex === current.scope.parent.documents.count - 1
            && current.scope.document.page.index === current.scope.document.manifest.pageCount - 1;
          const close = !(control.leaveLastOpen && last);
          const result = receiveWork(f, current, { overrides: control.unavailable ? unavailable : {}, close });
          control.sent.push({ input: current, ...result });
          writeFileSync(join(directory, 'progress.json'), JSON.stringify({ attempt: current.scope.retry?.attempt ?? 0,
            targetIndex: current.scope.assignment.targetIndex, pageIndex: current.scope.document.page.index,
            controlledCalls: control.sent.length, updatedAt: Date.now() }));
          if (!close) control.lastOpen = { lease, id: result.requestId };
          return result;
        }; return provider;
      });
      done = worker.run(pid, jid, { timeoutMs: 600000 }).finally(() => { writingActive = false; });
      void done.catch(() => {});
    },
    async wait() { return done; },
    async stopProjectRuns() { await done; },
  };
  const idleChild = { assertProjectIdle() {}, async stopProjectRuns() {}, isActive() { return false; } };
  const connection = { id: connectionId, displayName: 'Recorded local test connection', hasCredential: true, revision: 1, createdAt: 1, updatedAt: 1,
    profile: { id: connectionId, protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', modelId: 'fixture-model' } };
  runner = new MaterialApplicationRunner(store, { get(id) { assert.equal(id, connectionId); return structuredClone(connection); } }, idleChild, writing, idleChild);
  const api = materialUpdateApi({ store, runner, assertOtherWorkIdle() {},
    async body(request) { let text = ''; for await (const chunk of request) text += chunk; return JSON.parse(text); },
    shape(value, required, optional = []) {
      if (!value || typeof value !== 'object' || Array.isArray(value) || required.some(key => !Object.hasOwn(value, key))
        || Object.keys(value).some(key => ![...required, ...optional].includes(key))) throw new DomainError('INVALID_INPUT', 'Unexpected request fields.');
    },
    json(response, status, value) { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); },
  });
  server = createServer(async (request, response) => {
    // Archive replay blocks this test's event loop past the idle socket timeout.
    // Give each request a fresh connection without retrying any write.
    response.setHeader('Connection', 'close');
    try {
      const rest = new URL(request.url, 'http://127.0.0.1').pathname.slice(`/api/projects/${pid}/`.length);
      if (!await api(request, response, pid, rest)) { response.writeHead(404); response.end(); }
    } catch (error) { response.writeHead(409, { 'content-type': 'application/json' }); response.end(JSON.stringify({ code: error.code ?? 'INTERNAL', message: error.message })); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api/projects/${pid}/material-updates/${tid}`;
  const request = async (action = '', value) => {
    const response = await fetch(url + (action ? `/${action}` : ''), value === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
    }); return { status: response.status, value: await response.json() };
  };
  const current = async () => { const result = await request(); assert.equal(result.status, 200); return result.value; };
  const resume = async () => {
    const view = await current(), result = await request('resume', { expected: view.expectation }); assert.equal(result.status, 200, JSON.stringify(result.value));
    await runner.wait(tid); return current();
  };
  let view = await resume(); assert(control.sent.length > 0); assert.equal(view.application.status, 'paused');
  assert.equal(view.verificationRetry.available, false); assert.match(view.verificationRetry.reason, /尚未完全结束/u);
  const open = control.lastOpen; assert(open); store.closeModelRequestAccounting(open.lease, open.id);
  view = await current(); assert.equal(view.verificationRetry.available, false, 'Raw output closure remains necessary after accounting closure.');
  const deniedOpen = await request('retry-repair-verification', { expected: view.verificationRetry.expected }); assert.equal(deniedOpen.status, 409);
  store.closeBookRepairWorkOutput(open.lease, open.id); control.leaveLastOpen = false;
  view = await current(); assert.equal(view.verificationRetry.available, true); assert.equal(view.verificationRetry.attempt, 0);
  const unavailableArchive = store.exportProjectBackup(pid), unavailablePath = join(directory, 'unavailable45.json');
  writeFileSync(unavailablePath, unavailableArchive, { flag: 'wx' });
  const originalSent = control.sent.length, originalUsage = view.application.usage.totalRequests;
  const retainedDatabase = join(directory, 'unavailable.sqlite'), retained = new NovelStore(retainedDatabase);
  try {
    retained.restoreProjectBackup(unavailableArchive, { mode: 'import' });
    const blocked = retained.getMaterialApplicationVerificationRetry(pid, tid); assert.equal(blocked.available, false); assert.match(blocked.reason, /重新连接/u);
    assert.throws(() => retained.retryMaterialApplicationVerification(pid, tid, view.verificationRetry.expected), error => error.code === 'MATERIAL_UPDATE_RESTORED');
    retained.configureRestoredJob(pid, jid, { expectedFence: retained.getJob(pid, jid).fence, connectionId, mcpBindings: [] });
    assert.match(retained.getMaterialApplicationVerificationRetry(pid, tid).reason, /先继续更新/u);
    const reopened = retained.resumeMaterialApplication(pid, aid, owner(retained.getMaterialApplication(pid, aid)));
    retained.pauseMaterialApplication(pid, aid, 'Retained closed evidence for the explicit retry UI.', owner(reopened));
    assert.equal(retained.getMaterialApplicationVerificationRetry(pid, tid).available, true);
    assert.equal(retained.getMaterialApplication(pid, aid).usage.totalRequests, originalUsage);
  } finally { retained.close(); }
  writeFileSync(join(directory, 'fixture.json'), JSON.stringify({ projectId: pid, taskId: tid, applicationId: aid, jobId: jid,
    candidateId: candidate.id, connectionId, unavailablePath, database: retainedDatabase, connectionLimitation: 'Original fixture-api retained; no production credential binding.' }, null, 2));
  t.diagnostic(`Retained actual unavailable evidence: ${unavailablePath}; closed database: ${retainedDatabase}`);
  view = await resume(); assert.equal(control.sent.length, originalSent, 'Ordinary continuation must not repurchase a completed unavailable pass.');
  assert.equal(view.application.usage.totalRequests, originalUsage);
  const expected = view.verificationRetry.expected;
  for (const changed of [{ ...expected, textHash: '0'.repeat(64) }, { ...expected, previousResultSetHash: '1'.repeat(64) },
    { ...expected, task: { ...expected.task, fence: expected.task.fence + 1 } }, { ...expected, application: { ...expected.application, fence: expected.application.fence + 1 } }]) {
    const rejected = await request('retry-repair-verification', { expected: changed }); assert.equal(rejected.status, 409);
  }
  const extra = await request('retry-repair-verification', { expected, budget: { maxRequests: 999999 } }); assert.equal(extra.status, 409);
  assert.equal(control.sent.length, originalSent);
  const first = await request('retry-repair-verification', { expected }); assert.equal(first.status, 200, JSON.stringify(first.value));
  await runner.wait(tid); view = await current(); assert.equal(view.verificationRetry.attempt, 1); assert.equal(view.verificationRetry.available, true);
  const afterFirst = control.sent.length, runsAfterFirst = control.runs;
  const firstPass = store.getLatestBookRepairWork(pid, jid, view.verificationRetry.chapter, 'verify');
  const duplicate = await request('retry-repair-verification', { expected }); assert.equal(duplicate.status, 200);
  assert.equal(control.runs, runsAfterFirst, 'An old expected value cannot restart a later paused owner.');
  assert.equal(control.sent.length, afterFirst); assert.equal(store.getLatestBookRepairWork(pid, jid, view.verificationRetry.chapter, 'verify').id, firstPass.id);
  assert.deepEqual(store.getCandidate(pid, candidate.id), candidate); assert.deepEqual(store.listAccepted(pid), originalOfficial);
  assert.deepEqual(store.getModelBudget(pid, jid), originalBudget);

  // Authorize the second and last extra attempt locally, before dispatch. Old
  // requests remain pure reads even while the newer parent owner is running.
  const secondExpected = view.verificationRetry.expected, prepared = store.retryMaterialApplicationVerification(pid, tid, secondExpected);
  assert.equal(prepared.status, 'running');
  const secondPass = store.getLatestBookRepairWork(pid, jid, view.verificationRetry.chapter, 'verify');
  assert.equal(secondPass.attempt, 2); assert.equal(secondPass.start.version, 'book-repair-work-start-v2');
  const oldRunningReplay = await request('retry-repair-verification', { expected }); assert.equal(oldRunningReplay.status, 200);
  assert.equal(control.runs, runsAfterFirst, 'Historical successor lookup grants no authority to dispatch a newer running owner.');
  assert.equal(store.getLatestBookRepairWork(pid, jid, view.verificationRetry.chapter, 'verify').id, secondPass.id);
  control.unavailable = false;
  view = await resume(); assert.equal(view.application.status, 'applied'); assert.equal(view.verificationRetry, null);
  const final = store.getMaterialApplication(pid, aid); assert(final.publication); assert.equal(final.publication.writerJobId, jid);
  assert.equal(store.listAccepted(pid)[1].candidateId, candidate.id); assert.deepEqual(store.listAccepted(pid)[0], originalOfficial[0]);
  const retryCalls = control.sent.slice(originalSent);
  assert.equal(control.sent.length - afterFirst, afterFirst - originalSent, 'Each additional attempt rereads every required page.');
  for (const item of retryCalls) {
    assert.equal(item.input.scope.version, 'book-repair-work-scope-v2');
    const bill = store.getBillingRequest(item.requestId); assert.equal(bill.snapshot.version, 'billing-request-v8');
    assert.deepEqual(bill.snapshot.repair.retry, item.input.scope.retry);
  }
  for (const attempt of [1, 2]) {
    const firstPage = retryCalls.find(item => item.input.scope.retry.attempt === attempt).input.scope;
    assert.equal(firstPage.assignment.targetIndex, 0); assert.equal(firstPage.document.page.index, 0); assert.equal(firstPage.previousWorkResultId, null);
  }
  assert.equal(final.usage.totalRequests, originalUsage + retryCalls.length); assert.equal(final.usage.pendingRequests, 0);
  assert.deepEqual(final.header.parent.policy.budget, originalBudget);
  const after = JSON.parse(store.exportProjectBackup(pid)), before = JSON.parse(unavailableArchive);
  for (const table of ['billing_requests', 'book_repair_work_requests', 'book_repair_work_received_outputs', 'book_repair_work_results']) {
    for (const row of before.rows[table]) assert(after.rows[table].some(value => JSON.stringify(value) === JSON.stringify(row)), `${table} preserves prior evidence`);
  }
  assert.throws(() => store.retryMaterialApplicationVerification(pid, tid, { ...secondExpected, previousPassId: secondPass.id,
    previousPassHash: secondPass.hash, previousResultSetHash: store.getBookRepairWorkProgress(pid, secondPass.id).resultSetHash }));
  assert.equal(control.runs, runsAfterFirst + 1); assert.equal(store.getMaterialApplicationVerificationRetry(pid, tid), null);
  await runner.close();
  t.diagnostic(`Completed same-candidate explicit retries; ${control.sent.length} controlled verification calls, zero external model calls.`);
});
