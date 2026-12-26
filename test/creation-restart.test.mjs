import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NovelStore } from '../dist/core/store.js';
import { DomainError } from '../dist/core/domain.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { writingTransport } from './helpers/writing-session-transport.mjs';

const code = expected => error => error.code === expected;
const expected = state => ({ revision: state.revision, hash: state.hash });
const ref = material => ({ materialId: material.materialId, version: material.version, hash: material.hash });

function fixture(t, { material = false, parent = false, budget = { maxRequests: 40, unknownUsagePolicy: 'stop' } } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'novel-creation-restart-')), filename = join(directory, 'novels.sqlite');
  const store = new NovelStore(filename), project = store.createProject({ title: '重新授权开书', genres: ['关系'], brief: '旧要求：在渡口归还一封信。' });
  const sourceInput = { filename: '要求.txt', title: '原始要求', sourceNote: '本地机制夹具', format: 'txt', encoding: 'utf-8',
    purpose: 'requirement', selected: true, hidden: false, rawBase64: Buffer.from('旧原件：不得替收件人拆信。').toString('base64') };
  const source = material ? store.saveMaterial(project.id, sourceInput) : null;
  const completion = parent ? store.createBookCompletion(project.id, { requestId: randomUUID(), connectionId: 'writing-api', budget,
    maxRepairRounds: 3, maxNoProgressRounds: 2, goal: { kind: 'write-to-book', initialChapters: 1, maxWritingBatches: 5, maxBatchChapters: 3 } }) : null;
  const job = completion ? store.getJob(project.id, completion.step.childId) : store.createJob(project.id, 1, { budget });
  const f = { store, project, job, completion, filename, source, sourceInput, lease: store.claimJob(project.id, job.id, 300000),
    state: () => store.getJobCreation(project.id, job.id).state };
  t.after(() => {
    store.close(); const part = relative(tmpdir(), directory); assert.ok(part && !part.startsWith('..') && !isAbsolute(part));
    rmSync(directory, { recursive: true, force: true });
  });
  return f;
}

function submit(f, status = 'ready') {
  const state = f.store.beginCreationAttempt(f.lease, expected(f.state())).state;
  return f.store.submitCreation(f.lease, expected(state), creationSubmission(f.store.getCreationContext(f.project.id, f.job.id), status));
}

function exhaust(f, kind) {
  if (kind === 'review') {
    for (let cycle = 0; cycle < 3; cycle++) { submit(f); submit(f); submit(f); submit(f, 'revise'); }
  } else {
    if (kind === 'design') submit(f); // Retain a successful earlier stage as well as the failures.
    for (let attempt = 0; attempt < 4; attempt++) {
      if (kind === 'intake') f.store.beginMaterialIntake(f.lease, expected(f.state()));
      else f.store.beginCreationAttempt(f.lease, expected(f.state()));
      if (attempt === 2) {
        f.oldExpected = expected(f.state());
        f.oldContext = kind === 'intake' ? f.store.getMaterialIntakeContext(f.lease) : f.store.getCreationContext(f.project.id, f.job.id);
      }
    }
  }
  assert.equal(f.state().status, 'blocked');
  f.store.blockJob(f.lease, `creation-${f.state().blockReason}`);
}

function request(f, change = {}) {
  const view = f.store.getCreationRestart(f.project.id, f.job.id);
  const { id: _id, ...project } = view.input.project;
  return { requestId: randomUUID(), expected: view.expected, project, sources: view.selectedSources, ...change };
}

function originalHistory(f, revision) {
  const db = new DatabaseSync(f.filename, { readOnly: true });
  try {
    return { input: db.prepare('SELECT input FROM creation_projects WHERE project_id=?').get(f.project.id).input,
      versions: db.prepare('SELECT * FROM creation_versions WHERE project_id=? AND revision<=? ORDER BY revision').all(f.project.id, revision) };
  } finally { db.close(); }
}

function parentRequest(f, change = {}) {
  const view = f.store.getBookCompletionCreationRestart(f.project.id, f.completion.id);
  assert.ok(view); const { id: _id, ...project } = view.restart.input.project;
  return { expected: view.expected, restart: { requestId: randomUUID(), expected: view.restart.expected,
    project, sources: view.restart.selectedSources, ...change } };
}

function parentRouting(f) {
  const db = new DatabaseSync(f.filename, { readOnly: true });
  try { return Object.fromEntries(['book_completion_steps', 'book_completion_anchors'].map(table =>
    [table, db.prepare(`SELECT * FROM ${table} WHERE task_id=? ORDER BY ordinal`).all(f.completion.id)])); }
  finally { db.close(); }
}

for (const kind of ['intake', 'design', 'review']) test(`explicit restart after ${kind} exhaustion preserves the old round and starts the same paused job`, t => {
  const f = fixture(t, { material: kind === 'intake' }); exhaust(f, kind);
  const old = f.state(), history = originalHistory(f, old.revision), budget = f.store.getModelBudget(f.project.id, f.job.id);
  assert.equal(f.store.getCreationRestart(f.project.id, f.job.id).allowed, true);
  assert.throws(() => f.store.resumeJob(f.project.id, f.job.id), code('CREATION_RESTART_REQUIRED'));
  assert.throws(() => f.store.prepareJobResume(f.project.id, f.job.id), code('CREATION_RESTART_REQUIRED'));
  const body = request(f, { project: { title: '重新授权开书', genres: ['关系'], brief: '新要求：允许收件人亲自拆信。' } });
  let oldSource;
  if (f.source) {
    oldSource = f.store.getMaterialVersion(f.project.id, ref(f.source));
    const next = f.store.saveMaterial(f.project.id, { ...f.sourceInput, materialId: f.source.materialId, expected: ref(f.source),
      rawBase64: Buffer.from('新原件：收件人可以亲自拆信。').toString('base64') });
    body.sources = [ref(next)];
  }
  const result = f.store.restartCreation(f.project.id, f.job.id, body), current = f.state();
  assert.equal(result.replayed, false); assert.equal(result.job.id, f.job.id); assert.equal(result.job.status, 'paused');
  assert.equal(current.version, 'creation-state-v3'); assert.equal(current.revision, old.revision + 1);
  assert.equal(current.round.number, 2); assert.equal(current.round.startRevision, current.revision);
  assert.equal(current.status, 'pending'); assert.equal(current.stage, 'direction'); assert.equal(current.cycle, 1);
  assert.deepEqual(current.attempts, []); assert.deepEqual(current.materials, []); assert.equal(current.review, undefined);
  assert.deepEqual(current.input.project, { id: f.project.id, ...body.project }); assert.notEqual(current.inputHash, old.inputHash);
  assert.deepEqual(f.store.getModelBudget(f.project.id, f.job.id), budget);
  assert.deepEqual(originalHistory(f, old.revision), history); assert.equal(f.store.listJobs(f.project.id).length, 1);
  assert.equal(f.store.listAccepted(f.project.id).length, 0); assert.equal(f.store.getActivePlan(f.project.id), null);
  const rounds = f.store.listCreationRounds(f.project.id, { limit: 1 });
  assert.equal(rounds.items.length, 1); assert.equal(rounds.items[0].number, 2); assert.notEqual(rounds.nextBefore, null);
  const previous = f.store.listCreationRounds(f.project.id, { before: rounds.nextBefore, limit: 1 });
  assert.equal(previous.items.length, 1); assert.equal(previous.items[0].number, 1); assert.equal(previous.nextBefore, null);
  assert.deepEqual(f.store.getCreationRound(f.project.id, old.revision).state, old);
  if (f.source) {
    assert.deepEqual(f.store.getMaterialVersion(f.project.id, ref(f.source)), oldSource);
    assert.deepEqual(current.input.sources.map(source => source.source), body.sources);
    assert.deepEqual(current.intake.completed, []); assert.deepEqual(current.intake.attempts, []);
  }
  f.store.resumeJob(f.project.id, f.job.id); const lease = f.store.claimJob(f.project.id, f.job.id, 300000);
  if (kind === 'intake') {
    assert.throws(() => f.store.readCreationMaterial(lease, f.oldContext.materialScope.id, 'old-round', { kind: 'list' }));
    f.store.beginMaterialIntake(lease, expected(current));
    assert.notEqual(f.store.getMaterialIntakeContext(lease).materialScope.id, f.oldContext.materialScope.id);
  } else if (kind === 'design') {
    assert.throws(() => f.store.submitCreation(f.lease, f.oldExpected, creationSubmission(f.oldContext)), code('LEASE_LOST'));
    assert.throws(() => f.store.submitCreation(lease, f.oldExpected, creationSubmission(f.oldContext)), code('CREATION_CONFLICT'));
  }
});

test('same-input restart is explicit, idempotent and fenced against conflicting or stale authorization', t => {
  const f = fixture(t); exhaust(f, 'design');
  const old = f.state(), body = request(f), first = f.store.restartCreation(f.project.id, f.job.id, body);
  assert.equal(f.state().inputHash, old.inputHash, 'An explicit retry may keep exactly the same author input');
  assert.notEqual(f.state().hash, old.hash); assert.equal(f.state().round.number, 2);
  const state = f.state(), history = originalHistory(f, state.revision), job = f.store.getJob(f.project.id, f.job.id);
  const replay = f.store.restartCreation(f.project.id, f.job.id, structuredClone(body));
  assert.equal(first.replayed, false); assert.equal(replay.replayed, true);
  assert.deepEqual(f.state(), state); assert.deepEqual(f.store.getJob(f.project.id, f.job.id), job);
  assert.deepEqual(originalHistory(f, state.revision), history);
  assert.throws(() => f.store.restartCreation(f.project.id, f.job.id, { ...body, project: { ...body.project, brief: '同一请求 ID 偷换要求。' } }), code('CREATION_RESTART_CONFLICT'));
  assert.throws(() => f.store.restartCreation(f.project.id, f.job.id, { ...body, requestId: randomUUID() }), code('CREATION_RESTART_CONFLICT'));
  assert.throws(() => f.store.restartCreation(f.project.id, f.job.id, { ...request(f), requestId: 'not-a-uuid' }), code('INVALID_CREATION_RESTART'));
  assert.deepEqual(f.state(), state); assert.deepEqual(originalHistory(f, state.revision), history);
  f.store.resumeJob(f.project.id, f.job.id); f.lease = f.store.claimJob(f.project.id, f.job.id, 300000); submit(f);
  assert.equal(f.state().stage, 'foundation'); assert.equal(f.state().attempts[0].count, 1);
  assert.equal(f.store.getCreationRestart(f.project.id, f.job.id).allowed, false);
});

test('cancelled exhausted creation keeps its original job budget and cannot be taken over by another job', t => {
  const f = fixture(t, { budget: { maxRequests: 13, maxTotalTokens: 1700, unknownUsagePolicy: 'stop' } });
  exhaust(f, 'design'); const old = f.state(), budget = f.store.getModelBudget(f.project.id, f.job.id);
  f.store.cancelJob(f.project.id, f.job.id);
  assert.throws(() => f.store.resumeJob(f.project.id, f.job.id));
  assert.equal(f.store.getCreationRestart(f.project.id, f.job.id).allowed, true);
  const body = request(f);
  const other = f.store.createJob(f.project.id, 1, { budget: { maxRequests: 1000, unknownUsagePolicy: 'allow-with-request-cap' } });
  assert.equal(f.store.getCreationRestart(f.project.id, other.id).allowed, false, 'A fresh budget cannot take ownership of the exhausted round');
  assert.throws(() => f.store.restartCreation(f.project.id, other.id, { ...body, expected: f.store.getCreationRestart(f.project.id, other.id).expected }), code('CREATION_RESTART_UNAVAILABLE'));
  for (const status of ['queued', 'paused']) {
    if (status === 'paused') f.store.pauseJob(f.project.id, other.id);
    assert.equal(f.store.getJob(f.project.id, other.id).status, status);
    assert.equal(f.store.getCreationRestart(f.project.id, f.job.id).allowed, false);
    assert.throws(() => f.store.restartCreation(f.project.id, f.job.id, body), code('CREATION_RESTART_UNAVAILABLE'));
    assert.deepEqual(f.state(), old);
  }
  f.store.cancelJob(f.project.id, other.id);
  const restarted = f.store.restartCreation(f.project.id, f.job.id, body);
  assert.equal(restarted.job.id, f.job.id); assert.equal(restarted.job.status, 'paused');
  assert.equal(restarted.replayed, false); assert.equal(f.state().round.number, 2);
  assert.deepEqual(f.store.getModelBudget(f.project.id, f.job.id), budget);
  assert.equal(f.store.getJob(f.project.id, other.id).status, 'cancelled');
});

test('a pending restarted round cannot escape its original job budget by cancellation and a new job', t => {
  const f = fixture(t, { budget: { maxRequests: 11, maxTotalTokens: 1400, unknownUsagePolicy: 'stop' } });
  exhaust(f, 'design'); const budget = f.store.getModelBudget(f.project.id, f.job.id);
  f.store.restartCreation(f.project.id, f.job.id, request(f));
  const second = f.state(); assert.equal(second.round.number, 2); assert.equal(second.status, 'pending');
  f.store.cancelJob(f.project.id, f.job.id);
  const jobs = f.store.listJobs(f.project.id), history = originalHistory(f, second.revision);
  assert.throws(() => f.store.createJob(f.project.id, 1, { budget: { maxRequests: 1000, unknownUsagePolicy: 'allow-with-request-cap' } }), code('CREATION_RESTART_OWNER'));
  assert.deepEqual(f.store.listJobs(f.project.id), jobs, 'Failed takeover must not leave a fresh job or budget owner');
  assert.deepEqual(originalHistory(f, second.revision), history); assert.deepEqual(f.state(), second);
  assert.throws(() => f.store.resumeJob(f.project.id, f.job.id));
  assert.equal(f.store.getCreationRestart(f.project.id, f.job.id).allowed, true);
  const third = f.store.restartCreation(f.project.id, f.job.id, request(f));
  assert.equal(third.job.id, f.job.id); assert.equal(third.job.status, 'paused'); assert.equal(third.replayed, false);
  assert.equal(f.state().round.number, 3); assert.equal(f.state().revision, second.revision + 1);
  assert.deepEqual(f.store.getModelBudget(f.project.id, f.job.id), budget);
  assert.deepEqual(f.store.getCreationRound(f.project.id, second.revision).state, second);
  assert.equal(f.store.listJobs(f.project.id).length, 1);
});

test('real API failed design receipts and billing survive restart and still consume the same job request cap', async t => {
  const f = fixture(t, { budget: { maxRequests: 7, unknownUsagePolicy: 'stop' } });
  f.store.pauseJob(f.project.id, f.job.id);
  const actualSubmit = f.store.submitCreation.bind(f.store);
  f.store.submitCreation = () => { throw new DomainError('FIXTURE_ADOPTION_FAILURE', 'Complete wire result deliberately not adopted.'); };
  const remote = await writingTransport(t, 'api', f.store, payload => {
    assert.equal(payload.operation, 'design'); return { name: 'submit_design', args: creationSubmission(payload.context) };
  });
  for (let attempt = 0; attempt < 4; attempt++) {
    f.store.resumeJob(f.project.id, f.job.id);
    assert.equal((await remote.session.worker.run(f.project.id, f.job.id)).status, 'blocked');
    await remote.session.drain();
  }
  remote.verify(); f.store.submitCreation = actualSubmit;
  assert.equal(f.state().blockReason, 'attempt-limit'); assert.equal(remote.requests.length, 6);
  const requests = f.store.listModelRequests(f.project.id, f.job.id), usage = f.store.getModelUsage(f.project.id, f.job.id);
  const bills = requests.map(item => f.store.getBillingRequest(item.id));
  const receipts = f.store.listReceivedModelSubmissions(f.project.id, { jobId: f.job.id }).items.map(item => f.store.getReceivedModelSubmission(f.project.id, item.id));
  assert.equal(receipts.length, 3); assert.ok(receipts.every(item => item.operation === 'design' && item.calls[0].toolName === 'submit_design'));
  assert.ok(requests.every(item => item.status === 'settled' && item.outcome.status === 'succeeded'));
  assert.equal(usage.totalRequests, 6); assert.equal(usage.knownInputTokens, 600); assert.equal(usage.knownOutputTokens, 180);
  f.store.restartCreation(f.project.id, f.job.id, request(f));
  assert.deepEqual(f.store.getModelUsage(f.project.id, f.job.id), usage);
  assert.deepEqual(f.store.listModelRequests(f.project.id, f.job.id), requests);
  assert.deepEqual(requests.map(item => f.store.getBillingRequest(item.id)), bills);
  assert.deepEqual(receipts.map(item => f.store.getReceivedModelSubmission(f.project.id, item.id)), receipts);
  f.store.resumeJob(f.project.id, f.job.id);
  const stopped = await remote.session.worker.run(f.project.id, f.job.id); await remote.session.drain(); remote.verify();
  assert.equal(stopped.status, 'blocked'); assert.equal(stopped.reason, 'model-request-limit');
  assert.equal(remote.requests.length, 7, 'Only the one remaining request may reach the local transport');
  assert.equal(f.store.getModelUsage(f.project.id, f.job.id).totalRequests, 7);
  assert.equal(f.state().round.number, 2); assert.deepEqual(f.state().materials, []);
  assert.deepEqual(requests.map(item => f.store.getBillingRequest(item.id)), bills);
  assert.deepEqual(receipts.map(item => f.store.getReceivedModelSubmission(f.project.id, item.id)), receipts);
  assert.equal(f.store.listJobs(f.project.id).length, 1); assert.deepEqual(f.store.listAccepted(f.project.id), []);
});

test('parent-owned real API design restart preserves paid history and the one remaining request in the original budget', async t => {
  const f = fixture(t, { parent: true, budget: { maxRequests: 7, unknownUsagePolicy: 'stop' } });
  const refresh = () => f.store.getBookCompletion(f.project.id, f.completion.id);
  f.store.pauseJob(f.project.id, f.job.id);
  const actualSubmit = f.store.submitCreation.bind(f.store);
  f.store.submitCreation = () => { throw new DomainError('FIXTURE_ADOPTION_FAILURE', 'Complete wire result deliberately not adopted.'); };
  const remote = await writingTransport(t, 'api', f.store, payload => {
    assert.equal(payload.operation, 'design'); return { name: 'submit_design', args: creationSubmission(payload.context) };
  });
  for (let attempt = 0; attempt < 4; attempt++) {
    f.store.resumeJob(f.project.id, f.job.id);
    assert.equal((await remote.session.worker.run(f.project.id, f.job.id)).status, 'blocked');
    await remote.session.drain();
  }
  remote.verify(); f.store.submitCreation = actualSubmit;
  f.store.pauseBookCompletion(f.project.id, f.completion.id);
  const parent = refresh(), routing = parentRouting(f), old = f.state(), history = originalHistory(f, old.revision);
  const requests = f.store.listModelRequests(f.project.id, f.job.id), bills = requests.map(item => f.store.getBillingRequest(item.id));
  const ledger = f.store.listBillingRequests({ bookCompletionTaskId: parent.id, projectId: f.project.id });
  const receipts = f.store.listReceivedModelSubmissions(f.project.id, { jobId: f.job.id }).items.map(item => f.store.getReceivedModelSubmission(f.project.id, item.id));
  assert.equal(old.blockReason, 'attempt-limit'); assert.equal(remote.requests.length, 6); assert.equal(receipts.length, 3);
  assert.ok(requests.every(item => item.status === 'settled' && item.outcome.status === 'succeeded'));
  assert.equal(parent.usage.totalRequests, 6); assert.equal(parent.usage.knownInputTokens, 600); assert.equal(parent.usage.knownOutputTokens, 180);
  assert.equal(ledger.summary.totalRequests, 6); assert.equal(ledger.summary.knownInputTokens, '600');
  assert.deepEqual(new Set(ledger.rows.map(item => item.id)), new Set(requests.map(item => item.id)));
  const result = f.store.restartBookCompletionCreation(f.project.id, parent.id, parentRequest(f, {
    project: { title: '父任务重新开书', genres: ['现实', '悬疑'], brief: '两位同名者共同核实信件来历，再决定交还给谁。' }
  }));
  assert.equal(result.replayed, false); assert.equal(result.task.id, parent.id); assert.equal(result.task.status, 'paused');
  assert.equal(result.task.fence, parent.fence + 1); assert.equal(result.task.generation, parent.generation);
  assert.equal(result.job.id, f.job.id); assert.equal(result.job.status, 'paused');
  assert.equal(result.creation.state.round.number, 2); assert.equal(result.creation.state.status, 'pending');
  assert.deepEqual(result.task.settings, parent.settings); assert.deepEqual(result.task.step, parent.step);
  assert.equal(result.task.writingBatches, 1); assert.equal(result.task.repairRounds, 0);
  assert.deepEqual(parentRouting(f), routing); assert.deepEqual(originalHistory(f, old.revision), history);
  assert.deepEqual(result.task.usage, parent.usage); assert.deepEqual(f.store.getModelBudget(f.project.id, f.job.id), parent.settings.budget);
  assert.deepEqual(f.store.listBillingRequests({ bookCompletionTaskId: parent.id, projectId: f.project.id }), ledger);
  assert.deepEqual(f.store.listModelRequests(f.project.id, f.job.id), requests);
  assert.deepEqual(requests.map(item => f.store.getBillingRequest(item.id)), bills);
  assert.deepEqual(receipts.map(item => f.store.getReceivedModelSubmission(f.project.id, item.id)), receipts);
  assert.equal(remote.requests.length, 6, 'Preparing the next design round must not dispatch a request');
  f.store.resumeBookCompletion(f.project.id, parent.id); f.store.resumeJob(f.project.id, f.job.id);
  const stopped = await remote.session.worker.run(f.project.id, f.job.id); await remote.session.drain(); remote.verify();
  assert.equal(stopped.status, 'blocked'); assert.equal(stopped.reason, 'model-request-limit');
  assert.equal(remote.requests.length, 7, 'The eighth request must be denied before reaching the transport');
  assert.equal(refresh().usage.totalRequests, 7); assert.equal(f.store.listBillingRequests({ bookCompletionTaskId: parent.id }).summary.totalRequests, 7);
  assert.deepEqual(parentRouting(f), routing); assert.deepEqual(requests.map(item => f.store.getBillingRequest(item.id)), bills);
  assert.deepEqual(receipts.map(item => f.store.getReceivedModelSubmission(f.project.id, item.id)), receipts);
  assert.equal(f.store.listJobs(f.project.id).length, 1); assert.equal(f.store.listBookCompletions(f.project.id).length, 1);
  assert.deepEqual(f.store.listAccepted(f.project.id), []);
});

test('parent design restart is explicit, idempotent and rejects stale parent or child authority without partial writes', t => {
  const f = fixture(t, { parent: true }); exhaust(f, 'design');
  f.store.pauseBookCompletion(f.project.id, f.completion.id);
  const refresh = () => f.store.getBookCompletion(f.project.id, f.completion.id), parent = refresh(), old = f.state();
  const history = originalHistory(f, old.revision), routing = parentRouting(f), body = parentRequest(f);
  assert.equal(f.store.getBookCompletionCreationRestart(f.project.id, parent.id).restart.allowed, true);
  assert.throws(() => f.store.resumeBookCompletion(f.project.id, parent.id), code('CREATION_RESTART_REQUIRED'));
  assert.deepEqual(refresh(), parent, 'An exhausted ordinary continue must not advance the parent fence');
  assert.equal(f.store.getCreationRestart(f.project.id, f.job.id).allowed, false);
  assert.throws(() => f.store.restartCreation(f.project.id, f.job.id, body.restart), code('CREATION_RESTART_UNAVAILABLE'));
  for (const invalid of [
    { ...body, expected: { ...body.expected, fence: body.expected.fence + 1 } },
    { ...body, expected: { ...body.expected, stepHash: '0'.repeat(64) } },
    { ...body, restart: { ...body.restart, expected: { ...body.restart.expected, hash: '0'.repeat(64) } } }
  ]) {
    assert.throws(() => f.store.restartBookCompletionCreation(f.project.id, parent.id, invalid));
    assert.deepEqual(refresh(), parent); assert.deepEqual(f.state(), old);
    assert.deepEqual(originalHistory(f, old.revision), history); assert.deepEqual(parentRouting(f), routing);
  }
  const first = f.store.restartBookCompletionCreation(f.project.id, parent.id, body), state = f.state();
  const after = refresh(), job = f.store.getJob(f.project.id, f.job.id), newHistory = originalHistory(f, state.revision);
  assert.equal(first.replayed, false); assert.equal(first.task.status, 'paused');
  const replay = f.store.restartBookCompletionCreation(f.project.id, parent.id, structuredClone(body));
  assert.equal(replay.replayed, true); assert.deepEqual(refresh(), after); assert.deepEqual(f.state(), state);
  assert.deepEqual(f.store.getJob(f.project.id, f.job.id), job); assert.deepEqual(originalHistory(f, state.revision), newHistory);
  for (const invalid of [
    { ...body, restart: { ...body.restart, project: { ...body.restart.project, brief: '同一个请求编号不可替换作者要求。' } } },
    { ...body, restart: { ...body.restart, requestId: randomUUID() } },
    { ...body, expected: { ...body.expected, generation: body.expected.generation + 1 } }
  ]) {
    assert.throws(() => f.store.restartBookCompletionCreation(f.project.id, parent.id, invalid));
    assert.deepEqual(refresh(), after); assert.deepEqual(f.state(), state); assert.deepEqual(parentRouting(f), routing);
    assert.deepEqual(originalHistory(f, state.revision), newHistory);
  }
});

test('cancelled parent can explicitly reopen its pending design round but a new parent cannot replace the original budget owner', t => {
  const f = fixture(t, { parent: true, budget: { maxRequests: 11, maxTotalTokens: 1400, unknownUsagePolicy: 'stop' } });
  exhaust(f, 'design'); f.store.pauseBookCompletion(f.project.id, f.completion.id);
  const first = f.store.restartBookCompletionCreation(f.project.id, f.completion.id, parentRequest(f));
  const state = f.state(), routing = parentRouting(f), settings = first.task.settings;
  f.store.cancelBookCompletion(f.project.id, f.completion.id);
  const jobs = f.store.listJobs(f.project.id), parents = f.store.listBookCompletions(f.project.id), history = originalHistory(f, state.revision);
  assert.equal(parents[0].status, 'cancelled'); assert.equal(jobs[0].status, 'cancelled');
  assert.throws(() => f.store.resumeBookCompletion(f.project.id, f.completion.id), code('BOOK_COMPLETION_NOT_RESUMABLE'));
  assert.throws(() => f.store.createBookCompletion(f.project.id, { requestId: randomUUID(), connectionId: settings.connectionId,
    budget: { maxRequests: 1000, unknownUsagePolicy: 'allow-with-request-cap' }, maxRepairRounds: settings.maxRepairRounds,
    maxNoProgressRounds: settings.maxNoProgressRounds, goal: settings.goal }), code('CREATION_RESTART_OWNER'));
  assert.throws(() => f.store.createJob(f.project.id, 1, { budget: { maxRequests: 1000, unknownUsagePolicy: 'allow-with-request-cap' } }), code('CREATION_RESTART_OWNER'));
  assert.deepEqual(f.store.listJobs(f.project.id), jobs); assert.deepEqual(f.store.listBookCompletions(f.project.id), parents);
  assert.deepEqual(parentRouting(f), routing); assert.deepEqual(originalHistory(f, state.revision), history);
  assert.equal(f.store.getBookCompletionCreationRestart(f.project.id, f.completion.id).restart.allowed, true);
  const restarted = f.store.restartBookCompletionCreation(f.project.id, f.completion.id, parentRequest(f));
  assert.equal(restarted.task.id, f.completion.id); assert.equal(restarted.task.status, 'paused');
  assert.equal(restarted.job.id, f.job.id); assert.equal(restarted.job.status, 'paused');
  assert.equal(restarted.creation.state.round.number, 3); assert.equal(restarted.creation.state.revision, state.revision + 1);
  assert.deepEqual(restarted.task.settings, settings); assert.deepEqual(f.store.getModelBudget(f.project.id, f.job.id), settings.budget);
  assert.deepEqual(parentRouting(f), routing); assert.deepEqual(originalHistory(f, state.revision), history);
  assert.equal(f.store.listJobs(f.project.id).length, 1); assert.equal(f.store.listBookCompletions(f.project.id).length, 1);
});
