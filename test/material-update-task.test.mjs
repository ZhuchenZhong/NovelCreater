import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { DomainError } from '../dist/core/validation.js';
import { BillingPersistence } from '../dist/billing/persistence.js';
import { ModelInvocationObserver } from '../dist/agent/model-invocation-observer.js';
import { PiMaterialUpdateProvider } from '../dist/agent/material-update-provider.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createApiBookReviewSession } from '../dist/agent/book-review-session.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { loadCreativeDesign } from '../dist/creation/persistence.js';
import { creationInputFromMaterialVersions } from '../dist/creation/intake.js';
import { compileCreationMaterialChangeSet } from '../dist/creation/material-change-domain.js';
import { compileCreationMaterialUpdateInput, validateCreationMaterialUpdateInput } from '../dist/creation/material-update-domain.js';
import { MaterialUpdateWorkflow } from '../dist/creation/material-update-workflow.js';
import { MaterialUpdateTaskPersistence } from '../dist/creation/material-update-task-persistence.js';
import { reopenMaterialApplicationPlanningSource } from '../dist/creation/material-application-plan-source.js';
import { MATERIAL_UPDATE_TASK_SCHEMA } from '../dist/creation/material-update-task-schema.js';
import { createCreationMaterialUpdateBillingSnapshot } from '../dist/creation/material-update-billing.js';
import { prepareMaterialUpdateDelivery, inspectMaterialUpdateDelivery, validateStoredMaterialUpdateDelivery } from '../dist/creation/material-update-admission.js';
import { storedMaterialVersion, storedMaterialText } from '../dist/materials/persistence.js';
import { materialQueryResult } from '../dist/materials/query.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { fixturePlanScope, saveFixturePlan } from './helpers/actor-preparation.mjs';
import { accept as acceptPlanningChapter } from './helpers/planning-fixtures.mjs';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { decodeBackupBlockFile } from '../dist/backup/block-codec.js';
import { seal, leaf, rawFor, deliver } from './helpers/book-review-execution-fixture.mjs';
import { sourceSubmission, rawSource } from './helpers/book-source-review-fixture.mjs';
import { issuePageResponse } from './helpers/book-issue-review-page-response.mjs';
import { MATERIAL_UPDATE_PORTABLE_TABLES } from '../dist/creation/material-update-task-schema.js';
import { omitEmptyMaterialUpdateTables } from './helpers/backup-schema.mjs';

const root = resolve('.test-runs');
const code = expected => error => error.code === expected;
const expected = value => ({ fence: value.fence, restorationGeneration: value.restorationGeneration });
const usage = { status: 'known', inputTokens: 120, outputTokens: 30, cachedInputTokens: null, reasoningTokens: null };
const success = { status: 'succeeded', usage, errorCode: null };
const fail = value => { throw new DomainError(value, 'Independent fixture host rejected a changed proof.'); };
const portable = ['material_update_tasks', 'material_update_work', 'material_update_requests'];

/** Real C0 history and immutable material storage; the new task tables are
 * deliberately standalone until their production Store integration exists. */
export function createMaterialUpdateTaskFixture(t, options = {}) {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'material-update-task-')), path = join(dir, 'project.sqlite');
  const f = { dir, path, now: 10000, generation: 0, calls: [] };
  f.store = new NovelStore(path, { now: () => f.now });
  f.project = f.store.createProject({ title: '材料更新任务', genres: ['关系'], brief: '围绕渡口的两封信发展人物关系。' });
  const job = f.store.createJob(f.project.id, 1), originalLease = f.store.claimJob(f.project.id, job.id, 300000);
  for (let i = 0; i < 4; i++) {
    const before = f.store.getJobCreation(f.project.id, job.id).state;
    const state = f.store.beginCreationAttempt(originalLease, { revision: before.revision, hash: before.hash }).state;
    f.store.submitCreation(originalLease, { revision: state.revision, hash: state.hash }, creationSubmission(f.store.getCreationContext(f.project.id, job.id)));
  }
  f.parentJob = job;
  f.parent = f.store.getRunCreativeDesign(f.project.id, job.id);
  f.store.cancelJob(f.project.id, job.id);
  f.material = f.store.saveMaterial(f.project.id, { filename: '补充设定.md', title: '新增人物要求', sourceNote: '作者输入',
    format: 'md', encoding: 'utf-8', purpose: 'requirement', selected: true, hidden: false,
    rawBase64: Buffer.from(options.text ?? '渡口医生不能失忆。𠮷仍记得交错的两封信。').toString('base64') });
  f.db = new DatabaseSync(path); f.db.exec('PRAGMA foreign_keys=ON'); f.db.exec(MATERIAL_UPDATE_TASK_SCHEMA);
  f.billing = new BillingPersistence(f.db);
  t.after(() => {
    f.db.close(); f.store.close();
    const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
    rmSync(dir, { recursive: true, force: true });
  });
  f.tx = operation => {
    f.db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); f.db.exec('COMMIT'); return result; }
    catch (error) { f.db.exec('ROLLBACK'); throw error; }
  };
  const readParent = () => loadCreativeDesign(f.db, f.store.getProject(f.project.id), f.parent.ref);
  const currentBasis = () => ({ projectId: f.project.id, designHash: f.store.getRunCreativeDesign(f.project.id, job.id).ref.hash,
    inputHash: f.parent.ref.inputHash, canonHash: hash(f.store.getCanon(f.project.id)),
    manuscriptHash: hash(f.store.listAccepted(f.project.id)), planHash: f.store.getActivePlan(f.project.id) ? hash(f.store.getActivePlan(f.project.id)) : null });
  const ref = { materialId: f.material.materialId, version: f.material.version, hash: f.material.hash };
  const basis = currentBasis(), changeSet = compileCreationMaterialChangeSet(basis, f.parent.input.sources.map(item => item.source), [{ kind: 'add', source: ref }]);
  const reopenedInput = value => creationInputFromMaterialVersions(readParent().input.project,
    value.changeSet.sources.map(source => storedMaterialVersion(f.db, f.project.id, source)));
  f.input = compileCreationMaterialUpdateInput(f.parent, basis, changeSet,
    creationInputFromMaterialVersions(f.parent.input.project, [f.material]), '采用补充材料，保留已经通过的叙事方向。', { kind: 'future-only' });
  f.workflow = new MaterialUpdateWorkflow({ parent: readParent, segments(task, item) {
    assert.notEqual(item.kind, 'image', 'This fixture resolves complete real text windows.');
    return item.spans.flatMap(span => {
      const source = storedMaterialVersion(f.db, task.projectId, span.source);
      const windows = span.plannedReads ?? [{ start: span.start, end: span.end }];
      return windows.map(window => {
        const result = materialQueryResult([source], value => storedMaterialText(f.db, value), task.input.inputHash,
          { kind: 'text', source: span.source, offset: window.start, limit: window.end - window.start });
        assert.equal(result.kind, 'text'); assert.equal(result.start, window.start); assert.equal(result.end, window.end);
        const { kind: _kind, total: _total, nextOffset: _next, ...segment } = result;
        return segment;
      });
    });
  } });
  f.usage = () => {
    const rows = f.db.prepare("SELECT request_id FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.subject.kind')='creation-update' AND json_extract(snapshot,'$.subject.taskId')=?").all(f.project.id, f.task.id).map(row => f.billing.get(row.request_id));
    return { totalRequests: rows.length, pendingRequests: rows.filter(row => row.status === 'pending').length,
      unknownRequests: rows.filter(row => row.status !== 'pending' && row.usage.status === 'unknown').length,
      knownInputTokens: rows.reduce((n, row) => n + (row.usage.status === 'known' ? row.usage.inputTokens : 0), 0),
      knownOutputTokens: rows.reduce((n, row) => n + (row.usage.status === 'known' ? row.usage.outputTokens : 0), 0) };
  };
  f.host = {
    now: () => ++f.now, generation: () => f.generation, projectTitle: () => f.project.title,
    assertAvailable: pid => { assert.equal(pid, f.project.id); f.store.getProject(pid); },
    validateInput(value) { validateCreationMaterialUpdateInput(value, compileCreationMaterialUpdateInput(readParent(), value.changeSet.basis,
      value.changeSet, reopenedInput(value), value.intent, value.scope)); },
    inputCurrent: value => hash(currentBasis()) === hash(value.changeSet.basis),
    nextWork: (task, prior) => f.workflow.nextWork(task, prior),
    validateSubmission: (task, scope, value, prior) => f.workflow.validateSubmission(task, scope, value, prior),
    candidate: (task, prior) => f.workflow.candidate(task, prior),
    validateControl: (task, prior, value) => f.workflow.validateControl(task, prior, value),
    validateDelivery: inspectMaterialUpdateDelivery, validateStoredDelivery: validateStoredMaterialUpdateDelivery,
    reserveBilling: snapshot => f.billing.reserve(snapshot),
    observeBilling(id, observation, now) { const before = f.billing.get(id).observationCount; return f.billing.observe(id, observation, now).observationCount > before; },
    settleBilling: (id, outcome, now) => f.billing.settle(id, outcome, now),
    validateBilling(binding, outcome) {
      const bill = f.billing.get(binding.requestId);
      const snapshot = createCreationMaterialUpdateBillingSnapshot({ requestId: binding.requestId, projectId: binding.projectId,
        projectTitle: f.project.title, createdAt: bill.createdAt, metadata: binding.metadata,
        subject: { kind: 'creation-update', taskId: binding.taskId, scopeId: binding.scopeId, scopeHash: binding.scopeHash,
          bindingHash: hash(binding), stage: binding.phase, basisHash: binding.inputHash } });
      if (hash(bill.snapshot) !== hash(snapshot) || (outcome !== null && hash(bill.outcome) !== hash(outcome))) fail('MATERIAL_UPDATE_BILLING_MISMATCH');
    },
    budgetUsage: () => f.usage(),
    requestReserved: id => f.calls.push(['reserved', id]), outputRecorded: id => f.calls.push(['output', id]),
    observationRecorded: (id, inserted) => f.calls.push(['observation', id, inserted]),
    requestSettled: id => f.calls.push(['settled', id]), accountingClosed: id => f.calls.push(['closed', id]),
  };
  f.persistence = new MaterialUpdateTaskPersistence(f.db, f.host);
  f.metadata = { connectionId: 'fixture-api', modelId: 'fixture-model', protocol: 'openai-completions',
    billing: { source: 'custom-api', mode: 'api', displayName: 'Local fixture', revision: 1 } };
  f.task = f.tx(() => f.persistence.create(f.project.id, { requestId: 'material-update-request', input: f.input,
    connectionId: f.metadata.connectionId, budget: options.budget ?? { maxRequests: 12, unknownUsagePolicy: 'stop' } }));
  f.lease = f.tx(() => f.persistence.claim(f.project.id, f.task.id, 300000));
  f.prepare = () => f.tx(() => f.persistence.prepare(f.lease));
  f.submission = materialUpdateSubmission;
  f.dispatch = (scope, submission = f.submission(scope), settings = {}) => dispatchMaterialUpdate(f, scope, submission, settings);
  f.adopt = (call, lease = f.lease) => f.tx(() => f.persistence.adopt(lease, call.request.id, call.submission));
  f.pauseResume = () => {
    f.tx(() => f.persistence.pauseLease(f.lease, 'fixture-pause'));
    const paused = f.persistence.get(f.project.id, f.task.id);
    f.tx(() => f.persistence.resume(f.project.id, f.task.id, { expected: expected(paused) }));
    f.lease = f.tx(() => f.persistence.claim(f.project.id, f.task.id, 300000));
    return f.lease;
  };
  f.snapshot = () => Object.fromEntries(portable.map(table => [table, f.db.prepare(`SELECT * FROM ${table}`).all()]));
  // Copies only rows created through the real task API. This is the future host
  // archive seam, not a claim that the production project codec is integrated.
  f.restoreSnapshot = snapshot => {
    f.tx(() => {
      for (const table of [...portable].reverse()) f.db.prepare(`DELETE FROM ${table}`).run();
      for (const table of portable) for (const row of snapshot[table]) {
        const columns = Object.keys(row);
        f.db.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`).run(...columns.map(column => row[column]));
      }
    });
    f.generation += 1;
    f.tx(() => f.persistence.pause(f.project.id, f.task.id, 'material-update-restored'));
    f.tx(() => f.persistence.resume(f.project.id, f.task.id));
    f.lease = f.tx(() => f.persistence.claim(f.project.id, f.task.id, 300000));
  };
  f.changeCurrentBasis = () => {
    const writer = f.store.createJob(f.project.id, 1), lease = f.store.claimJob(f.project.id, writer.id, 300000);
    saveFixturePlan(f.store, lease, { expectedRevision: null, baseCanonRevision: 0, links: [], nodes: [
      { id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '核对来信' },
      { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '等待', intent: '愿意听完' },
      { id: 'chapter', kind: 'chapter', parentId: 'volume', order: 0, chapter: 1, title: '钥匙', intent: '归还钥匙', targetCharacters: 1000 },
      { id: 'scene', kind: 'scene', parentId: 'chapter', order: 0, title: '门口', intent: '停留', storyTime: 0, actors: [], viewpoint: null, intendedChange: '听完解释', requiredMemoryIds: [] },
    ] });
    return writer;
  };
  return f;
}

export function materialUpdateSubmission(scope, options = {}) {
  if (scope.phase === 'intake') {
    const input = scope.input;
    const sourceUses = input.scope.segments.map(segment => ({ scopeId: input.scopeId, source: segment.source,
      textHash: segment.textHash, start: segment.start, end: segment.start + 1, quote: [...segment.text][0], path: '/summary' }));
    const value = { version: 'material-update-intake-submission-v1', scopeId: input.scopeId, disposition: 'use',
      summary: '保留医生不得失忆的作者要求。', reason: '从实际完整材料窗口提取。',
      facts: [{ key: 'memory', text: '医生保留记忆。', authority: 'requirement' }], conflicts: [], sourceUses };
    value.sourceUses.push({ ...sourceUses[0], path: '/facts/0/text' });
    if (options.conflict) {
      value.conflicts.push({ key: 'memory-conflict', description: '作者需要明确是否允许记忆暂时模糊。', hard: true });
      value.sourceUses.push({ ...sourceUses[0], path: '/conflicts/0/description' });
    }
    return value;
  }
  const binding = scope.input.binding, value = creationSubmission({ creation: binding });
  const path = value.stage === 'direction' ? '/content/selectionReason' : value.stage === 'foundation' ? '/content/characters/0/role'
    : value.stage === 'architecture' ? '/content/book/throughline' : '/content/summary';
  value.sourceUses = binding.sources.guides.map(guide => ({ intake: guide.ref, path, rationale: '依据已采用的完整材料读取与作者决定。' }));
  return value;
}

/** Accounting goes through the same per-invocation observer as production.
 * Local controlled terminal payloads test task authority, not model quality. */
export async function dispatchMaterialUpdate(f, scope, submission, options = {}) {
  let admitted;
  const observer = new ModelInvocationObserver({
    async beforeRequest() { admitted = f.tx(() => f.persistence.beginRequest(options.lease ?? f.lease, { scopeId: scope.id, metadata: f.metadata })); return admitted.request.id; },
    async afterRequest(_id, outcome) { f.tx(() => f.persistence.settle(admitted.ticket, outcome)); },
    async observeBilling(_id, observation) { f.tx(() => f.persistence.observe(admitted.ticket, observation)); },
    async closeRequestAccounting() { f.tx(() => f.persistence.close(admitted.ticket)); },
  });
  await observer.reserve();
  const actual = { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: admitted.packet.text }] }) };
  f.tx(() => f.persistence.recordDelivery(admitted.ticket, prepareMaterialUpdateDelivery(admitted.request.binding, actual)));
  const call = { ...admitted, observer, submission, actual };
  call.raw = options.rawValue ?? { protocol: 'openai-completions', terminal: 'tool_calls', text: '',
    toolCalls: [{ id: `call-${admitted.request.id}`, name: scope.toolName, arguments: JSON.stringify(submission) }] };
  call.receive = () => f.tx(() => f.persistence.receiveRaw(call.ticket, call.raw));
  call.finish = async () => {
    await observer.observe({ source: 'response-usage', usage });
    await observer.settle(options.outcome ?? success);
    await observer.closeAccounting();
  };
  if (options.raw !== false) call.receive();
  if (options.settle !== false) await call.finish();
  return call;
}

test('material update adopts paid same-generation output after pause, resolves explicit conflict and reaches an unactivated candidate', async t => {
  const f = createMaterialUpdateTaskFixture(t), scope = f.prepare(), submission = f.submission(scope, { conflict: true });
  assert.equal(scope.phase, 'intake'); assert.equal(scope.input.scope.segments[0].text, storedMaterialText(f.db, f.material));
  const call = await f.dispatch(scope, submission), oldLease = f.lease;
  const billBefore = f.billing.get(call.request.id);
  f.pauseResume();
  assert.throws(() => f.adopt(call, oldLease), code('MATERIAL_UPDATE_LEASE_LOST'));
  assert.deepEqual(f.persistence.recoverableRequest(f.lease, scope.id).submission, submission);
  assert.throws(() => f.tx(() => f.persistence.beginRequest(f.lease, { scopeId: scope.id, metadata: f.metadata })), code('MATERIAL_UPDATE_ADOPTION_REQUIRED'));
  const result = f.adopt(call); assert.deepEqual(f.adopt(call), result);
  assert.deepEqual(f.billing.get(call.request.id), billBefore);
  assert.throws(() => f.prepare(), code('MATERIAL_CONFLICT_UNRESOLVED'));
  assert.equal(f.persistence.history(f.project.id, f.task.id).filter(work => work.result).length, 1);
  f.tx(() => f.persistence.pauseLease(f.lease, 'author-decision-required'));
  const paused = f.persistence.get(f.project.id, f.task.id);
  assert.equal(f.workflow.candidate(f.task, f.persistence.history(f.project.id, f.task.id)), null);
  // The authoritative compiler supplies the exact registered conflict identity.
  const { compileMaterialUpdateIntakeResult } = await import('../dist/creation/material-update-intake.js');
  const conflict = compileMaterialUpdateIntakeResult(scope.input, submission, f.input).hardConflicts[0];
  assert.ok(conflict.id);
  f.tx(() => f.persistence.resolveConflict(f.project.id, f.task.id, { requestId: 'author-memory-decision', expected: expected(paused),
    value: { conflictId: conflict.id, decision: '不得失忆，包括短暂失忆。', reason: '明确新材料的作者要求。' } }));
  f.tx(() => f.persistence.resume(f.project.id, f.task.id)); f.lease = f.tx(() => f.persistence.claim(f.project.id, f.task.id, 300000));
  const phases = [];
  for (let next; (next = f.prepare());) { phases.push(next.phase); const request = await f.dispatch(next); f.adopt(request); }
  assert.deepEqual(phases, ['direction', 'foundation', 'architecture', 'review']);
  const ready = f.persistence.get(f.project.id, f.task.id), progress = f.persistence.progress(f.project.id, f.task.id);
  assert.equal(ready.status, 'ready'); assert.equal(progress.completedWork, 6); assert.equal(progress.candidate.review.content.status, 'ready');
  assert.equal(progress.usage.totalRequests, 5); assert.equal(progress.usage.knownInputTokens, 600);
  assert.deepEqual(f.store.getRunCreativeDesign(f.project.id, f.parentJob.id), f.parent);
  assert.equal(f.store.listJobs(f.project.id).length, 1); assert.equal(f.store.listAccepted(f.project.id).length, 0);
  f.persistence.validateArchive(f.project.id); f.billing.validateArchive(f.project.id);
});

test('material update restore retains old-ticket late raw and billing without restoring adoption or permission to repurchase', async t => {
  for (const mode of ['request-retained', 'request-orphaned']) {
    const f = createMaterialUpdateTaskFixture(t), scope = f.prepare(), before = f.snapshot();
    const call = await f.dispatch(scope, f.submission(scope), { raw: false, settle: false });
    const snapshot = mode === 'request-retained' ? f.snapshot() : before;
    const oldLease = f.lease;
    assert.equal(f.usage().pendingRequests, 1);
    f.restoreSnapshot(snapshot);
    assert.equal(f.usage().totalRequests, 1); assert.equal(f.usage().pendingRequests, 1);
    assert.throws(() => f.tx(() => f.persistence.beginRequest(f.lease, { scopeId: scope.id, metadata: f.metadata })), code('MATERIAL_UPDATE_REQUEST_BUSY'));
    call.receive(); await call.finish();
    assert.deepEqual(f.persistence.receivedOutput(f.project.id, call.request.id).raw, call.raw);
    assert.equal(f.billing.get(call.request.id).status, 'succeeded');
    assert.throws(() => f.adopt(call, oldLease), code('MATERIAL_UPDATE_LEASE_LOST'));
    assert.throws(() => f.adopt(call), code(mode === 'request-retained' ? 'MATERIAL_UPDATE_LEASE_LOST' : 'MATERIAL_UPDATE_REQUEST_NOT_FOUND'));
    assert.equal(f.persistence.recoverableRequest(f.lease, scope.id), null);
    assert.throws(() => f.tx(() => f.persistence.beginRequest(f.lease, { scopeId: scope.id, metadata: f.metadata })), code('MATERIAL_UPDATE_PREVIOUS_REQUEST_UNRESOLVED'));
    assert.equal(f.usage().totalRequests, 1); assert.equal(f.usage().knownInputTokens, 120);
    assert.equal(f.persistence.history(f.project.id, f.task.id)[0].result, null);
    f.persistence.validateArchive(f.project.id); f.billing.validateArchive(f.project.id);
  }
});

test('material update preserves paid adoption on future input overflow and preserves rejected raw on current basis changes', async t => {
  const f = createMaterialUpdateTaskFixture(t), scope = f.prepare(), call = await f.dispatch(scope);
  const next = f.host.nextWork;
  f.host.nextWork = (task, prior) => prior.length ? { ...next(task, prior), input: { completeFuture: '中'.repeat(240001) } } : next(task, prior);
  const result = f.adopt(call);
  assert.throws(() => f.prepare(), code('MATERIAL_UPDATE_INPUT_LIMIT'));
  assert.deepEqual(f.persistence.history(f.project.id, f.task.id)[0].result, result);
  assert.equal(f.usage().totalRequests, 1); assert.equal(f.billing.get(call.request.id).status, 'succeeded');
  f.persistence.validateArchive(f.project.id);
  const stale = createMaterialUpdateTaskFixture(t), staleScope = stale.prepare(), staleCall = await stale.dispatch(staleScope);
  stale.changeCurrentBasis();
  assert.equal(stale.persistence.get(stale.project.id, stale.task.id).current, false);
  assert.throws(() => stale.adopt(staleCall), code('MATERIAL_UPDATE_SOURCE_CHANGED'));
  assert.deepEqual(stale.persistence.receivedOutput(stale.project.id, staleCall.request.id).raw, staleCall.raw);
  assert.equal(stale.billing.get(staleCall.request.id).status, 'succeeded');
  const invalid = createMaterialUpdateTaskFixture(t), invalidScope = invalid.prepare();
  const raw = { protocol: 'openai-completions', terminal: 'tool_calls', text: '\u0000\ud800', toolCalls: [{ id: '', name: '', arguments: '{"bad":"\u0000\ud800"}' }] };
  const invalidCall = await invalid.dispatch(invalidScope, invalid.submission(invalidScope), { rawValue: raw });
  assert.deepEqual(invalid.persistence.receivedOutput(invalid.project.id, invalidCall.request.id).raw, raw);
  assert.throws(() => invalid.adopt(invalidCall), code('MATERIAL_UPDATE_RAW_MISMATCH'));
  assert.equal(invalid.billing.get(invalidCall.request.id).status, 'succeeded');
  assert.equal(invalid.persistence.history(invalid.project.id, invalid.task.id)[0].result, null);
});

test('actual Pi HTTP calls drive fixed material intake and four design stages into a billed unactivated candidate', { timeout: 30000 }, async t => {
  const f = createMaterialUpdateTaskFixture(t), captures = [], errors = [], providers = [];
  const before = { creation: f.store.getProjectCreation(f.project.id), canon: f.store.getCanon(f.project.id),
    manuscript: f.store.listAccepted(f.project.id), plan: f.store.getActivePlan(f.project.id) };
  const server = createServer(async (request, response) => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const users = body.messages.filter(message => message.role === 'user'); assert.equal(users.length, 1);
      const text = typeof users[0].content === 'string' ? users[0].content : users[0].content.find(block => block.type === 'text').text;
      const { operation, scope } = JSON.parse(text); assert.equal(operation, 'material-update');
      assert.deepEqual(body.tools.map(tool => tool.function.name), [scope.toolName]);
      const submitted = f.submission(scope); captures.push({ scope, submitted, body });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = { id: `update-${captures.length}`, object: 'chat.completion.chunk', created: 1, model: f.metadata.modelId };
      const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
      emit({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `update-call-${captures.length}`,
        type: 'function', function: { name: scope.toolName, arguments: JSON.stringify(submitted) } }] }, finish_reason: null }] });
      emit({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 30 } });
      response.end('data: [DONE]\n\n');
    } catch (error) { errors.push(error); response.writeHead(500); response.end('fixture rejected request'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await Promise.allSettled(providers.map(provider => provider.drain())); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`, requests = new Map();
  for (let index = 0; index < 5; index++) {
    const scope = f.prepare(); assert.ok(scope);
    const hooks = {
      async beforeRequest() {
        const admitted = f.tx(() => f.persistence.beginRequest(f.lease, { scopeId: scope.id, metadata: f.metadata }));
        requests.set(admitted.request.id, admitted); return admitted.request.id;
      },
      async recordDelivery(id, packet, actual) {
        const admitted = requests.get(id); assert.deepEqual(packet, admitted.packet);
        f.tx(() => f.persistence.recordDelivery(admitted.ticket, prepareMaterialUpdateDelivery(admitted.request.binding, actual)));
      },
      async receiveRaw(id, raw) { f.tx(() => f.persistence.receiveRaw(requests.get(id).ticket, raw)); },
      async afterRequest(id, outcome) { f.tx(() => f.persistence.settle(requests.get(id).ticket, outcome)); },
      async observeBilling(id, observation) { f.tx(() => f.persistence.observe(requests.get(id).ticket, observation)); },
      async closeRequestAccounting(id) { f.tx(() => f.persistence.close(requests.get(id).ticket)); },
    };
    const provider = new PiMaterialUpdateProvider({ scope, hooks, maxModelTurns: 1,
      validateSubmission(boundScope, value) {
        const task = f.persistence.get(f.project.id, f.task.id), prior = f.persistence.history(f.project.id, f.task.id).filter(work => work.kind === 'control' || work.result);
        return f.workflow.validateSubmission(task, boundScope, value, prior);
      },
      connect: input => createApiConnection({ id: f.metadata.connectionId, protocol: f.metadata.protocol, modelId: f.metadata.modelId, baseUrl }, 'local-fixture-key', input),
    });
    providers.push(provider);
    const result = await provider.assess(scope, AbortSignal.timeout(15000)); await provider.drain();
    const request = f.persistence.request(f.project.id, result.requestId), raw = f.persistence.receivedOutput(f.project.id, result.requestId);
    assert.equal(request.outcome.status, 'succeeded'); assert.ok(request.delivery);
    assert.deepEqual(JSON.parse(raw.raw.toolCalls[0].arguments), result.submission);
    f.tx(() => f.persistence.adopt(f.lease, result.requestId, result.submission));
  }
  assert.equal(f.prepare(), null); assert.deepEqual(errors, []);
  assert.deepEqual(captures.map(item => item.scope.phase), ['intake', 'direction', 'foundation', 'architecture', 'review']);
  assert.equal(requests.size, 5); assert.equal(f.persistence.get(f.project.id, f.task.id).status, 'ready');
  assert.ok(f.persistence.candidate(f.project.id, f.task.id));
  assert.deepEqual(f.usage(), { totalRequests: 5, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 600, knownOutputTokens: 150 });
  for (const id of requests.keys()) {
    const bill = f.billing.get(id); assert.equal(bill.snapshot.version, 'billing-request-v9');
    assert.equal(bill.snapshot.subject.taskId, f.task.id); assert.equal(bill.cost.amount, null);
  }
  assert.deepEqual({ creation: f.store.getProjectCreation(f.project.id), canon: f.store.getCanon(f.project.id),
    manuscript: f.store.listAccepted(f.project.id), plan: f.store.getActivePlan(f.project.id) }, before);
  f.persistence.validateArchive(f.project.id);
  t.diagnostic('5 actual loopback Pi requests, independent V9 ledger, complete standalone task API adoption. Production Store/worker/archive/capacity have separate tests; real model quality remains unverified.');
});

/** Integrated archive cases use only the public Store and the production basis
 * compiler. The standalone fixture above intentionally keeps its old contract. */
function createMaterialUpdateArchiveFixture(t, options = {}) {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'material-update-archive-')), stores = [];
  const f = { dir, now: 30000, options: { scratchDirectory: dir } };
  f.open = () => { const store = new NovelStore(join(dir, `project-${stores.length}.sqlite`), { now: () => ++f.now }); stores.push(store); return store; };
  f.store = f.open();
  t.after(() => { for (const store of stores) store.close(); const child = relative(root, dir); assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(dir, { recursive: true, force: true }); });
  f.project = f.store.createProject({ title: '材料更新备份', genres: ['关系'], brief: '围绕渡口的两封信发展人物关系。' });
  const job = f.store.createJob(f.project.id, options.targetChapters ?? 1), lease = f.store.claimJob(f.project.id, job.id, 300000);
  for (let i = 0; i < 4; i++) {
    const before = f.store.getJobCreation(f.project.id, job.id).state;
    const state = f.store.beginCreationAttempt(lease, { revision: before.revision, hash: before.hash }).state;
    f.store.submitCreation(lease, { revision: state.revision, hash: state.hash }, creationSubmission(f.store.getCreationContext(f.project.id, job.id)));
  }
  f.originalJob = job;
  f.originalDesign = f.store.getRunCreativeDesign(f.project.id, job.id);
  options.beforeUpdate?.(f, { job, lease });
  f.store.cancelJob(f.project.id, job.id);
  f.material = f.store.saveMaterial(f.project.id, { filename: '追加要求.md', title: '医生记忆', sourceNote: '作者输入', format: 'md', encoding: 'utf-8',
    purpose: 'requirement', selected: true, hidden: false, rawBase64: Buffer.from('渡口医生不能失忆。𠮷仍记得交错的两封信。').toString('base64') });
  f.beforeTask = f.store.exportProjectBackup(f.project.id);
  const source = { materialId: f.material.materialId, version: f.material.version, hash: f.material.hash };
  f.input = f.store.prepareMaterialUpdateInput(f.project.id, { changes: [{ kind: 'add', source }], intent: '采用补充材料，保留已经通过的叙事方向。', scope: options.scope ?? { kind: 'future-only' } });
  f.metadata = { connectionId: 'fixture-api', modelId: 'fixture-model', protocol: 'openai-completions', billing: { source: 'custom-api', mode: 'api', displayName: 'Local fixture', revision: 1 } };
  f.task = f.store.createMaterialUpdateTask(f.project.id, { requestId: 'archive-update', input: f.input, connectionId: f.metadata.connectionId,
    budget: options.budget ?? { maxRequests: 12, unknownUsagePolicy: 'stop' } });
  f.lease = f.store.claimMaterialUpdateTask(f.project.id, f.task.id, 300000);
  f.prepare = () => f.store.prepareMaterialUpdateWork(f.lease);
  f.dispatch = (scope, settings = {}) => dispatchMaterialUpdate({ lease: f.lease, metadata: f.metadata, tx: fn => fn(), persistence: {
    beginRequest: (...args) => f.store.beginMaterialUpdateRequest(...args), recordDelivery: (...args) => f.store.recordMaterialUpdateDelivery(...args),
    receiveRaw: (...args) => f.store.recordReceivedMaterialUpdateOutput(...args), settle: (...args) => f.store.settleMaterialUpdateRequest(...args),
    observe: (...args) => f.store.observeMaterialUpdateRequest(...args), close: (...args) => f.store.closeMaterialUpdateRequest(...args),
  } }, scope, settings.submission ?? materialUpdateSubmission(scope), settings);
  f.resume = (store = f.store) => { store.resumeMaterialUpdateTask(f.project.id, f.task.id); return store.claimMaterialUpdateTask(f.project.id, f.task.id, 300000); };
  f.replace = archive => f.store.restoreProjectBackup(archive, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  return f;
}

const updateArchiveRows = archive => Object.fromEntries(['material_update_work', 'material_update_requests', 'material_update_received_outputs', 'billing_requests', 'billing_observations'].map(table => [table, archive.rows[table]]));

test('material connection recovery evidence reads task-owned history and the global connection revision without changing bills', async t => {
  const f = createMaterialUpdateArchiveFixture(t), pid = f.project.id, taskId = f.task.id;
  const read = () => f.store.getMaterialConnectionRecoveryEvidence(pid, taskId);
  assert.deepEqual(read(), { targetConnectionId: f.metadata.connectionId, latest: null, maxKnownRevision: null });
  const other = f.store.createProject({ title: '另一份连接历史', genres: ['现实'], brief: '用于核验跨项目账单版本。' });
  const job = f.store.createJob(other.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' });
  const lease = f.store.claimJob(other.id, job.id, 300000);
  const record = (connectionId, revision) => {
    const request = f.store.beginModelRequest(lease, { ...f.metadata, connectionId, billing: { ...f.metadata.billing, revision } });
    f.store.finishModelRequest(lease, request.id, success); return request;
  };
  record(f.metadata.connectionId, 17);
  assert.deepEqual(read(), { targetConnectionId: f.metadata.connectionId, latest: null, maxKnownRevision: 17 },
    'another project supplies only the global version ceiling, never this task\'s source identity');
  const scope = f.prepare(), call = await f.dispatch(scope);
  f.store.adoptMaterialUpdateResult(f.lease, call.request.id, call.submission);
  record('different-connection', 999);
  const before = hash(f.store.listBillingRequests().rows.map(row => f.store.getBillingRequest(row.id)));
  assert.deepEqual(read(), { targetConnectionId: f.metadata.connectionId, latest: { requestId: call.request.id,
    source: 'custom-api', mode: 'api', modelId: f.metadata.modelId, protocol: f.metadata.protocol, revision: 1 }, maxKnownRevision: 17 });
  assert.throws(() => f.store.getMaterialConnectionRecoveryEvidence(other.id, taskId), code('MATERIAL_UPDATE_NOT_FOUND'));
  assert.throws(() => f.store.getMaterialConnectionRecoveryEvidence(pid, 'missing-task'), code('MATERIAL_UPDATE_NOT_FOUND'));
  assert.equal(hash(f.store.listBillingRequests().rows.map(row => f.store.getBillingRequest(row.id))), before);
});

test('material intake HTTP exposes adopted hard conflicts before candidate readiness and preserves author decisions', async t => {
  const f = createMaterialUpdateArchiveFixture(t), connections = new ConnectionStore(':memory:');
  const app = await startWorkbench({ store: f.store, connections, port: 0 });
  try {
    const token = (await (await fetch(app.url + '/api/session')).json()).token, path = `/api/projects/${f.project.id}/material-updates/${f.task.id}`;
    const read = async (route = path + '/intake', value) => {
      const response = await fetch(app.url + route, { method: value ? 'POST' : 'GET', headers: { 'X-Novel-Session': token, 'Content-Type': 'application/json' }, ...(value ? { body: JSON.stringify(value) } : {}) });
      return { status: response.status, value: await response.json() };
    };
    assert.deepEqual((await read()).value, { intake: { results: [], conflicts: [] } });
    const scope = f.prepare(), call = await f.dispatch(scope, { submission: materialUpdateSubmission(scope, { conflict: true }) });
    f.store.adoptMaterialUpdateResult(f.lease, call.request.id, call.submission);
    f.store.pauseOwnedMaterialUpdateTask(f.lease, 'author-decision-required');
    const before = f.store.listBillingRequests({ creationUpdateTaskId: f.task.id }), intake = await read();
    assert.equal(intake.status, 200); assert.equal(intake.value.intake.results.length, 1);
    const conflict = intake.value.intake.conflicts[0]; assert(conflict); assert.equal(conflict.resolution, undefined);
    assert.equal(f.store.getMaterialUpdateCandidate(f.project.id, f.task.id), null);
    assert.deepEqual(intake.value.intake.results[0].submission, call.submission);
    assert(!JSON.stringify(intake.value).includes(call.ticket.token)); assert(!JSON.stringify(intake.value).includes('toolCalls'));
    const detail = await read(path), decision = { conflictId: conflict.id, decision: '不得失忆。', reason: '采用作者的明确要求。' };
    assert.equal((await read(path + '/conflict', { requestId: 'intake-http-decision', expected: detail.value.expectation, value: decision })).status, 200);
    const after = await read(); assert.deepEqual(after.value.intake.results, intake.value.intake.results);
    assert.deepEqual(after.value.intake.conflicts[0].resolution, { decision: decision.decision, reason: decision.reason });
    assert.deepEqual(f.store.listBillingRequests({ creationUpdateTaskId: f.task.id }), before);
    assert.equal((await fetch(app.url + path + '/intake')).status, 403);
    const other = f.store.createProject({ title: '别本书', genres: ['现实'], brief: '不能读取前书的来源。' });
    assert.equal((await read(`/api/projects/${other.id}/material-updates/${f.task.id}/intake`)).status, 404);
  } finally { await app.close(); connections.close(); }
});

test('material update current archive preserves the real five-stage candidate across JSON gzip and block without restoring owner authority', async t => {
  const f = createMaterialUpdateArchiveFixture(t), phases = [];
  for (let scope; (scope = f.prepare());) { phases.push(scope.phase); const call = await f.dispatch(scope); f.store.adoptMaterialUpdateResult(f.lease, call.request.id, call.submission); }
  assert.deepEqual(phases, ['intake', 'direction', 'foundation', 'architecture', 'review']);
  const text = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(text), candidate = f.store.getMaterialUpdateCandidate(f.project.id, f.task.id);
  assert.equal(archive.schema, 57); assert.equal(Object.keys(archive.rows).length, 128);
  assert.equal(archive.rows.material_update_request_authorities, undefined);
  assert.equal(archive.rows.material_update_tasks[0].lease_token, null); assert.equal(archive.rows.material_update_tasks[0].lease_until, null);
  assert.equal(f.store.getMaterialUpdateTask(f.project.id, f.task.id).status, 'ready');
  assert.equal(archive.rows.material_update_requests.length, 5); assert.equal(archive.rows.material_update_received_outputs.length, 5);
  const json = join(f.dir, 'ready.json'), gzip = join(f.dir, 'ready.jsonl.gz'), block = join(f.dir, 'ready.ncb'), spoolPath = join(f.dir, 'ready.spool');
  writeFileSync(json, text);
  const spool = createBackupSpool(spoolPath, { type: 'header', format: 'novelcreater-project-v2', schema: archive.schema, backupId: archive.backupId,
    createdAt: archive.createdAt, projectId: archive.projectId, archived: archive.archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) spool.write(table, row);
  spool.finish(); await encodeBackupFile(spoolPath, gzip); await f.store.exportProjectBackupFile(f.project.id, block, f.options);
  let header; await decodeBackupBlockFile(block, { onHeader: value => { header = value; } }); assert.equal(header.schema, 57); assert.equal(header.tables.length, 128);
  for (const file of [json, gzip, block]) {
    const target = f.open(); await target.inspectProjectBackupFile(file, f.options);
    const restored = await target.restoreProjectBackupFile(file, { mode: 'import' }, f.options);
    assert.deepEqual(restored.pausedMaterialUpdateTaskIds, [f.task.id]);
    const task = target.getMaterialUpdateTask(f.project.id, f.task.id); assert.equal(task.status, 'paused'); assert.equal(task.reason, 'backup-restored');
    assert.ok(task.restorationGeneration > Math.max(...archive.rows.material_update_requests.map(row => JSON.parse(row.binding).restorationGeneration)));
    assert.deepEqual(target.getMaterialUpdateCandidate(f.project.id, f.task.id), candidate);
    assert.deepEqual(updateArchiveRows(JSON.parse(target.exportProjectBackup(f.project.id))), updateArchiveRows(archive));
    const lease = f.resume(target); assert.equal(target.prepareMaterialUpdateWork(lease), null);
    assert.equal(target.getMaterialUpdateTask(f.project.id, f.task.id).status, 'ready');
    assert.equal(target.getMaterialUpdateProgress(f.project.id, f.task.id).usage.totalRequests, 5);
    assert.equal(target.listAccepted(f.project.id).length, 0);
    assert.throws(() => target.adoptMaterialUpdateResult(lease, archive.rows.material_update_requests[0].id,
      JSON.parse(archive.rows.material_update_work[0].result).submission), code('MATERIAL_UPDATE_LEASE_LOST'));
  }
  for (const mutate of [
    value => { value.rows.material_update_tasks[0].status = 'activated'; },
    value => { value.rows.material_update_requests[0].delivery = null; value.rows.material_update_requests[0].delivery_hash = null; },
    value => { const row = value.rows.material_update_received_outputs[0], raw = JSON.parse(row.payload); raw.toolCalls[0].arguments = '{}';
      row.payload = JSON.stringify(raw); row.payload_hash = hash(raw); row.code_points = [...row.payload].length; row.bytes = Buffer.byteLength(row.payload); },
    value => { value.rows.material_update_work[0].request_id = value.rows.material_update_requests[1].id; },
  ]) { const bad = structuredClone(archive); mutate(bad); assert.throws(() => f.store.inspectProjectBackup(seal(bad)), code('INVALID_BACKUP')); }
});

test('material update archive restore retains pending snapshots and late orphan accounting without repurchase or adoption', async t => {
  for (const mode of ['pending-snapshot', 'orphan-request']) {
    const f = createMaterialUpdateArchiveFixture(t), scope = f.prepare(), before = f.store.exportProjectBackup(f.project.id);
    const call = await f.dispatch(scope, { raw: false, settle: false }), pending = f.store.exportProjectBackup(f.project.id), oldLease = f.lease;
    f.store.pauseOwnedMaterialUpdateTask(f.lease, 'fixture-before-restore');
    if (mode === 'pending-snapshot') { call.receive(); await call.finish(); }
    f.replace(mode === 'pending-snapshot' ? pending : before);
    if (mode === 'orphan-request') { call.receive(); await call.finish(); }
    assert.equal(f.store.getBillingRequest(call.request.id).status, 'succeeded');
    assert.deepEqual(f.store.getReceivedMaterialUpdateOutput(f.project.id, call.request.id).raw, call.raw);
    const request = f.store.listMaterialUpdateRequests(f.project.id, f.task.id).items.find(row => row.id === call.request.id);
    assert.equal(request?.outcome ?? null, null);
    assert.equal(!!request, mode === 'pending-snapshot');
    f.lease = f.resume();
    assert.throws(() => f.store.adoptMaterialUpdateResult(oldLease, call.request.id, call.submission), code('MATERIAL_UPDATE_LEASE_LOST'));
    assert.throws(() => f.store.adoptMaterialUpdateResult(f.lease, call.request.id, call.submission), code(mode === 'pending-snapshot' ? 'MATERIAL_UPDATE_LEASE_LOST' : 'MATERIAL_UPDATE_REQUEST_NOT_FOUND'));
    assert.equal(f.store.getRecoverableMaterialUpdateRequest(f.lease, scope.id), null);
    assert.throws(() => f.store.beginMaterialUpdateRequest(f.lease, { scopeId: scope.id, metadata: f.metadata }), code('MATERIAL_UPDATE_PREVIOUS_REQUEST_UNRESOLVED'));
    assert.equal(f.store.getMaterialUpdateProgress(f.project.id, f.task.id).usage.totalRequests, 1);
    const current = f.store.exportProjectBackup(f.project.id); f.store.inspectProjectBackup(current);
    const target = f.open(); target.restoreProjectBackup(current, { mode: 'import' });
    assert.equal(target.getBillingRequest(call.request.id).status, 'succeeded');
    assert.deepEqual(target.getReceivedMaterialUpdateOutput(f.project.id, call.request.id).raw, call.raw);
    assert.equal(target.getMaterialUpdateHistory(f.project.id, f.task.id)[0].result, null);
  }
});

test('material update archive rejects isolated V9 downgrade and generation collision while genuine schema34 remains readable', async t => {
  const f = createMaterialUpdateArchiveFixture(t), before = f.store.exportProjectBackup(f.project.id);
  f.store.pauseOwnedMaterialUpdateTask(f.lease, 'export-before-request');
  const source = f.open(); source.restoreProjectBackup(before, { mode: 'import' });
  const sourceLease = f.resume(source), scope = source.prepareMaterialUpdateWork(sourceLease);
  const started = source.beginMaterialUpdateRequest(sourceLease, { scopeId: scope.id, metadata: f.metadata });
  assert.equal(started.request.binding.restorationGeneration, 1);
  source.pauseOwnedMaterialUpdateTask(sourceLease, 'export-pending-restored-task');
  const transferred = source.exportProjectBackup(f.project.id), target = f.open(); target.restoreProjectBackup(transferred, { mode: 'import' });
  assert.equal(target.getMaterialUpdateTask(f.project.id, f.task.id).restorationGeneration, 2);
  const nextLease = f.resume(target);
  assert.throws(() => target.beginMaterialUpdateRequest(nextLease, { scopeId: scope.id, metadata: f.metadata }), code('MATERIAL_UPDATE_PREVIOUS_REQUEST_UNRESOLVED'));
  f.lease = f.resume();
  const call = await f.dispatch(f.prepare(), { raw: false, settle: false });
  f.store.pauseOwnedMaterialUpdateTask(f.lease, 'isolate-ledger');
  f.replace(f.beforeTask);
  await call.observer.settle({ status: 'failed', usage, errorCode: 'TIMEOUT' }); await call.observer.closeAccounting();
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  for (const table of MATERIAL_UPDATE_PORTABLE_TABLES) assert.deepEqual(archive.rows[table], []);
  assert.equal(archive.rows.billing_requests.some(row => JSON.parse(row.snapshot).version === 'billing-request-v9'), true);
  f.store.inspectProjectBackup(seal(archive));
  const old = structuredClone(archive); old.schema = 40;
  for (const table of ['material_applications', 'material_application_steps', 'material_application_anchors', 'material_application_evidence']) { assert.deepEqual(old.rows[table], []); delete old.rows[table]; }
  omitEmptyMaterialUpdateTables(old);
  assert.throws(() => f.store.inspectProjectBackup(seal(old)), code('INVALID_BACKUP'));
  const provenance = JSON.parse(readFileSync(new URL('./helpers/book-issue-review-v1-golden-provenance.json', import.meta.url), 'utf8'));
  const entry = provenance.archives.find(value => value.state === 'partial'), golden = readFileSync(resolve(entry.file), 'utf8');
  assert.equal(createHash('sha256').update(golden).digest('hex'), entry.archiveFileSha256); assert.equal(JSON.parse(golden).schema, 34);
  const historical = f.open(); historical.inspectProjectBackup(golden); historical.restoreProjectBackup(golden, { mode: 'import' });
  const current = JSON.parse(historical.exportProjectBackup(provenance.projectId)); assert.equal(current.schema, 57);
  for (const table of MATERIAL_UPDATE_PORTABLE_TABLES) assert.deepEqual(current.rows[table], []);
  for (const table of ['book_review_work_scopes', 'book_review_work_results', 'book_review_received_outputs', 'billing_requests'])
    assert.deepEqual(current.rows[table], JSON.parse(golden).rows[table]);
});

function prepareApplicationManuscript(f, { job, lease }, chapterCount = 0) {
  const nodes = [
    { id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '核对来信。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '等待', intent: '愿意听完。' },
  ];
  for (let chapter = 1; chapter <= 4; chapter++) nodes.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter,
      title: `渡口${chapter}`, intent: '确认来信的去处。', targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0,
      title: '来信', intent: '把信交到对方手里。', storyTime: chapter > 2 ? 0 : chapter,
      actors: [], viewpoint: null, intendedChange: '愿意共同核对。', requiredMemoryIds: [] });
  f.sourcePlan = saveFixturePlan(f.store, lease, { expectedRevision: null, baseCanonRevision: 0, nodes,
    links: [{ from: 'scene-3', to: 'scene-1', relation: 'causes' }, { from: 'scene-4', to: 'scene-2', relation: 'causes' }] });
  f.accepted = [];
  for (let chapter = 1; chapter <= chapterCount; chapter++) {
    f.store.setPhase(lease, 'draft');
    f.accepted.push(acceptPlanningChapter({ store: f.store, project: f.project, job, lease },
      `第${chapter}章。她把信放进口袋，等医生说完，再确认门牌和钥匙。𠮷并没有忘记来信。`.repeat(5)));
  }
}

async function completeApplicationCandidate(f) {
  for (let scope; (scope = f.prepare());) {
    const call = await f.dispatch(scope);
    f.store.adoptMaterialUpdateResult(f.lease, call.request.id, call.submission);
  }
  const candidate = f.store.getMaterialUpdateCandidate(f.project.id, f.task.id);
  assert.ok(candidate); assert.equal(f.store.getMaterialUpdateTask(f.project.id, f.task.id).status, 'ready');
  return { version: 'creation-updated-design-ref-v1', taskId: f.task.id, hash: candidate.hash, inputHash: candidate.inputHash };
}

function applicationSnapshot(f) {
  return { rows: JSON.parse(f.store.exportProjectBackup(f.project.id)).rows,
    usage: f.store.getMaterialUpdateProgress(f.project.id, f.task.id).usage };
}

function readApplicationPlanningSource(path, projectId, applicationId) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    const value = reopenMaterialApplicationPlanningSource(db, projectId, applicationId);
    assert.equal(db.prepare('SELECT total_changes() n').get().n, 0);
    return value;
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
}

test('material update application source prepares an empty book with or without an existing real plan without activating it', async t => {
  for (const withPlan of [false, true]) {
    const f = createMaterialUpdateArchiveFixture(t, { beforeUpdate: withPlan ? prepareApplicationManuscript : undefined,
      budget: { maxRequests: 5, unknownUsagePolicy: 'stop' } });
    const ref = await completeApplicationCandidate(f), before = applicationSnapshot(f);
    const input = f.store.prepareMaterialUpdateApplication(f.project.id, ref);
    assert.equal(input.version, 'material-update-application-input-v1');
    assert.equal(input.planRequest.basis.mode, 'empty-book'); assert.equal(input.planRequest.basis.chapter, 1);
    assert.equal(input.planRequest.basis.prefixCanonRevision, 0); assert.equal(input.planRequest.basis.canonRevision, 0);
    assert.equal(input.reading, null); assert.deepEqual(input.protection, []);
    assert.deepEqual(input.sourcePlan, f.sourcePlan ?? null); assert.deepEqual(input.parentRef, f.originalDesign.ref);
    assert.equal(input.intent, f.input.intent); assert.deepEqual(input.changeSet, f.input.changeSet);
    assert.deepEqual(input.parentDesign, f.originalDesign);
    assert.deepEqual(input.creationRef, ref); assert.deepEqual(input.design.ref, ref); assert.deepEqual(input.inventory.designRef, ref);
    assert.equal(input.inventory.chapterCount, 0); assert.deepEqual(input.sourceBasis, f.input.changeSet.basis);
    assert.ok(input.inventory.items.some(item => item.source.domain === 'author-material'));
    const { hash: inputHash, ...body } = input; assert.equal(inputHash, hash(body));
    assert.deepEqual(f.store.prepareMaterialUpdateApplication(f.project.id, ref), input);
    assert.deepEqual(applicationSnapshot(f), before, 'preparation cannot purchase, adopt, activate or mutate source history');
    const app = f.store.createMaterialApplication(f.project.id, { requestId: 'unwritten-impact', candidateRef: ref });
    assert.equal(app.phase, 'planning'); assert.equal(app.step, null); assert.equal(app.historyComplete, true);
    assert.equal(app.impactEvidence.kind, 'no-manuscript'); assert.equal(app.impactEvidence.reason, 'empty-manuscript');
    assert.equal(app.impactEvidence.reading, null); assert.equal(app.impactEvidence.planRequestHash, input.planRequest.hash);
    const planningSource = readApplicationPlanningSource(join(f.dir, 'project-0.sqlite'), f.project.id, app.id);
    assert.deepEqual(planningSource, { application: input, evidence: app.impactEvidence, targets: null });
    assert.throws(() => readApplicationPlanningSource(join(f.dir, 'project-0.sqlite'), 'another-project', app.id),
      code('MATERIAL_APPLICATION_IMPACT_NOT_SEALED'));
    assert.deepEqual(f.store.getMaterialApplicationHistory(f.project.id, app.id), []);
    assert.deepEqual(app.usage, before.usage, 'an exhausted request cap cannot invent a purchase for an empty manuscript');
    const after = applicationSnapshot(f);
    for (const [table, rows] of Object.entries(before.rows)) if (!['material_applications', 'material_application_evidence'].includes(table))
      assert.deepEqual(after.rows[table], rows);
    assert.deepEqual(after.rows.book_review_tasks, []); assert.equal(after.rows.material_application_evidence.length, 1);
    const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), restored = f.open();
    restored.restoreProjectBackup(seal(archive), { mode: 'import' });
    assert.equal(restored.getMaterialApplication(f.project.id, app.id).status, 'paused');
    assert.deepEqual(readApplicationPlanningSource(join(f.dir, 'project-1.sqlite'), f.project.id, app.id), planningSource,
      'historical planning sources remain readable before restoring any current execution authority');
    const resumed = restored.resumeMaterialApplication(f.project.id, app.id);
    assert.equal(resumed.phase, 'planning'); assert.equal(resumed.step, null); assert.deepEqual(resumed.impactEvidence, app.impactEvidence);
    assert.deepEqual(resumed.usage, app.usage); assert.deepEqual(restored.getMaterialApplicationHistory(f.project.id, app.id), []);
    const missing = structuredClone(archive); missing.rows.material_application_evidence = [];
    assert.throws(() => f.store.inspectProjectBackup(seal(missing)), code('INVALID_BACKUP'));
    const old = structuredClone(archive); old.schema = 42; delete old.rows.material_application_evidence;
    assert.throws(() => f.store.inspectProjectBackup(seal(old)), code('INVALID_BACKUP'), 'deleting the empty-book checkpoint cannot downgrade its owner semantics');
    const writer = f.store.createJob(f.project.id, 1);
    assert.deepEqual(f.store.getRunCreativeDesign(f.project.id, writer.id), f.originalDesign,
      'an unactivated candidate cannot become the ordinary writer design');
    f.store.cancelJob(f.project.id, writer.id);
  }
});

test('material update application source freezes the whole manuscript but protects only the selected official prefix', async t => {
  for (const scope of [{ kind: 'future-only' }, { kind: 'rewrite-from', chapter: 2 }]) {
    const f = createMaterialUpdateArchiveFixture(t, { targetChapters: 3, scope,
      beforeUpdate: (state, writer) => prepareApplicationManuscript(state, writer, 2) });
    const ref = await completeApplicationCandidate(f), before = applicationSnapshot(f);
    const input = f.store.prepareMaterialUpdateApplication(f.project.id, ref), future = scope.kind === 'future-only';
    assert.deepEqual(input.scope, scope); assert.equal(input.planRequest.basis.mode, scope.kind);
    assert.equal(input.intent, f.input.intent); assert.deepEqual(input.changeSet, f.input.changeSet);
    assert.deepEqual(input.parentDesign, f.originalDesign);
    assert.equal(input.planRequest.basis.chapter, future ? 3 : 2);
    assert.equal(input.planRequest.basis.prefixCanonRevision, f.accepted[future ? 1 : 0].canonRevision);
    assert.equal(input.planRequest.basis.canonRevision, f.accepted[1].canonRevision);
    assert.equal(input.planRequest.basis.acceptedChapterCount, 2);
    assert.equal(input.reading.chapterCount, 2); assert.equal(input.inventory.chapterCount, 2);
    assert.deepEqual(input.reading.chapters.map(chapter => chapter.candidateId), f.accepted.map(chapter => chapter.candidateId));
    assert.deepEqual(input.sourcePlan, f.sourcePlan);
    assert.deepEqual(input.planRequest.sourcePlan, { id: f.sourcePlan.id, revision: f.sourcePlan.revision, hash: hash(f.sourcePlan) });
    const protectedNodes = new Map(input.protection.map(item => [item.nodeId, item.reasons]));
    assert.ok(protectedNodes.has('scene-3'), 'chapter one really consumed this future prerequisite');
    assert.equal(protectedNodes.has('scene-4'), future, 'rewritten chapter two cannot protect its discarded dependency');
    for (const reasons of protectedNodes.values()) for (const reason of reasons) {
      assert.ok(reason.chapter < input.planRequest.basis.chapter);
      assert.equal(reason.candidateId, f.accepted[reason.chapter - 1].candidateId);
      assert.equal(f.store.getNarrativeContext(f.project.id, reason.contextId).chapter, reason.chapter);
    }
    assert.deepEqual(applicationSnapshot(f), before);
  }
});

test('material update application source rejects changed official plans, cancelled candidates and an unwritten rewrite range', async t => {
  for (const scenario of ['changed-plan', 'cancelled', 'rewrite-range']) {
    const f = createMaterialUpdateArchiveFixture(t, { targetChapters: 3,
      scope: scenario === 'rewrite-range' ? { kind: 'rewrite-from', chapter: 3 } : { kind: 'future-only' },
      beforeUpdate: (state, writer) => prepareApplicationManuscript(state, writer, 2) });
    const ref = await completeApplicationCandidate(f);
    if (scenario === 'changed-plan') {
      const writer = f.store.createJob(f.project.id, 1), lease = f.store.claimJob(f.project.id, writer.id, 300000);
      const current = f.store.getProject(f.project.id), nodes = structuredClone(f.sourcePlan.nodes);
      const readScope = fixturePlanScope(f.store, lease);
      const page = f.store.readCanon(lease, readScope.id, { callId: 'application-old-prerequisite', view: 'plan',
        nodeIds: ['scene-1'], limit: 16 });
      assert.ok(page.plan.nodes.some(node => node.id === 'scene-1'));
      // Append a real future intention using an actually read prerequisite;
      // ordinary append authority cannot edit an existing protected scene.
      nodes.push({ id: 'chapter-5', kind: 'chapter', parentId: 'volume', order: 5, chapter: 5,
        title: '第五封信', intent: '核对新的来信。', targetCharacters: 1000 },
      { id: 'scene-5', kind: 'scene', parentId: 'chapter-5', order: 0, title: '寄回',
        intent: '依照先前确认的门牌寄回。', storyTime: 5, actors: [], viewpoint: null,
        intendedChange: '确认收件人。', requiredMemoryIds: [] });
      const changed = f.store.savePlan(lease, { expectedRevision: f.sourcePlan.revision, baseCanonRevision: current.canonRevision,
        nodes, links: [...f.sourcePlan.links, { from: 'scene-1', to: 'scene-5', relation: 'causes' }] }, readScope.id);
      assert.equal(changed.revision, f.sourcePlan.revision + 1);
      assert.equal(f.store.getCanonReadManifest(f.project.id, readScope.id).scope.sealed, true);
      f.store.cancelJob(f.project.id, writer.id);
      assert.equal(f.store.getMaterialUpdateTask(f.project.id, f.task.id).current, false);
    } else if (scenario === 'cancelled') f.store.cancelMaterialUpdateTask(f.project.id, f.task.id);
    const before = applicationSnapshot(f);
    assert.throws(() => f.store.prepareMaterialUpdateApplication(f.project.id, ref), code(scenario === 'changed-plan'
      ? 'MATERIAL_UPDATE_APPLICATION_CHANGED' : scenario === 'cancelled' ? 'MATERIAL_UPDATE_CANDIDATE_NOT_READY' : 'MATERIAL_UPDATE_REWRITE_RANGE'));
    assert.deepEqual(applicationSnapshot(f), before);
  }
});

async function applicationLeafCall(f, application, options = {}) {
  const store = options.store ?? f.store, childId = application.step.childId;
  const lease = options.lease ?? store.claimBookReviewTask(f.project.id, childId, 300000);
  const unitId = store.getBookReviewExecutionProgress(f.project.id, childId).nextUnitId;
  assert.ok(unitId);
  const read = store.retrieveBookReviewUnit(lease, { callId: `application-${lease.fence}-${unitId}`, unitId });
  let started;
  const observer = new ModelInvocationObserver({
    async beforeRequest() { started = store.beginBookReviewRequest(lease, { readId: read.receipt.id, metadata: f.metadata }); return started.request.id; },
    async afterRequest(_id, outcome) { store.settleBookReviewRequest(started.ticket, outcome); },
    async observeBilling(_id, observation) { store.observeBookReviewRequest(started.ticket, observation); },
    async closeRequestAccounting() { store.closeBookReviewRequest(started.ticket); },
  });
  await observer.reserve(); deliver({ store }, started);
  const assessment = leaf(started.request), raw = rawFor(assessment);
  const receive = () => store.recordReceivedBookReviewOutput(started.ticket, raw);
  const settle = async () => { await observer.observe({ source: 'response-usage', usage }); await observer.settle(success); await observer.closeAccounting(); };
  if (options.raw !== false) receive();
  if (options.settle !== false) await settle();
  if (options.adopt !== false) store.saveBookReviewAssessment(lease, started.request.id, assessment);
  return { ...started, lease, assessment, raw, receive, settle };
}

async function applicationSourceCall(f, lease, input) {
  let started;
  const observer = new ModelInvocationObserver({
    async beforeRequest() { started = f.store.beginBookSourceReviewRequest(lease, { scopeId: input.scopeId, metadata: f.metadata }); return started.request.id; },
    async afterRequest(_id, outcome) { f.store.settleBookReviewRequest(started.ticket, outcome); },
    async observeBilling(_id, observation) { f.store.observeBookReviewRequest(started.ticket, observation); },
    async closeRequestAccounting() { f.store.closeBookReviewRequest(started.ticket); },
  });
  await observer.reserve(); deliver(f, started);
  const submission = sourceSubmission(input), raw = rawSource(submission);
  f.store.recordReceivedBookReviewOutput(started.ticket, raw);
  await observer.observe({ source: 'response-usage', usage }); await observer.settle(success); await observer.closeAccounting();
  const saved = f.store.saveBookSourceReview(lease, started.request.id, submission);
  return { ...started, submission, raw, saved };
}

test('material application owner pins the real impact child and shares the original five-stage budget across pause and cancel', async t => {
  const f = createMaterialUpdateArchiveFixture(t, { targetChapters: 3, budget: { maxRequests: 6, unknownUsagePolicy: 'stop' },
    beforeUpdate: (state, writer) => prepareApplicationManuscript(state, writer, 2) });
  const ref = await completeApplicationCandidate(f), original = { canon: f.store.getCanon(f.project.id), plan: f.store.getActivePlan(f.project.id),
    accepted: f.store.listAccepted(f.project.id), candidate: f.store.getMaterialUpdateCandidate(f.project.id, f.task.id) };
  const request = { requestId: 'application-owner', candidateRef: ref }, app = f.store.createMaterialApplication(f.project.id, request);
  assert.equal(app.status, 'running'); assert.equal(app.current, true); assert.equal(app.historyComplete, true); assert.equal(app.step.kind, 'review');
  assert.equal(app.usage.totalRequests, 5); assert.deepEqual(f.store.createMaterialApplication(f.project.id, request), app);
  assert.throws(() => f.store.createMaterialApplication(f.project.id, { ...request, candidateRef: { ...ref, hash: 'a'.repeat(64) } }), code('MATERIAL_APPLICATION_REQUEST_CONFLICT'));
  const child = f.store.getBookReviewTask(f.project.id, app.step.childId);
  assert.equal(f.store.getMaterialUpdateTaskIdForChild(f.project.id, 'review', child.id), f.task.id);
  assert.equal(f.store.getMaterialUpdateTaskIdForChild(f.project.id, 'write', f.originalJob.id), null);
  const connections = new ConnectionStore(':memory:'), workbench = await startWorkbench({ store: f.store, connections, port: 0 });
  try {
    const token = (await (await fetch(workbench.url + '/api/session')).json()).token;
    const detail = await (await fetch(`${workbench.url}/api/projects/${f.project.id}/book-reviews/${child.id}`, { headers: { 'X-Novel-Session': token } })).json();
    assert.equal(detail.materialUpdateTaskId, f.task.id);
  } finally { await workbench.close(); connections.close(); }
  assert.equal(child.basis.version, 'book-review-basis-v3'); assert.deepEqual(child.basis.designRef, ref);
  assert.equal(child.basis.materialImpact.applicationHash, app.source.applicationHash);
  assert.equal(child.basis.reading.chapterCount, 2); assert.equal(app.source.chapterCount, 2);
  assert.ok(Object.values(f.store.getProjectCapacityUsage(f.project.id).materialApplicationReserved).some(value => value > 0));
  assert.throws(() => f.store.configureBookReviewExecution(f.project.id, child.id, { connectionId: f.metadata.connectionId,
    budget: { maxRequests: 100, unknownUsagePolicy: 'stop' }, expectedFence: child.fence, restorationGeneration: child.restorationGeneration }), code('MATERIAL_APPLICATION_BUDGET_FIXED'));
  const call = await applicationLeafCall(f, app), bill = f.store.getBillingRequest(call.request.id);
  assert.deepEqual(f.store.getMaterialConnectionRecoveryEvidence(f.project.id, f.task.id), {
    targetConnectionId: app.header.parent.connectionId, latest: { requestId: call.request.id,
      source: f.metadata.billing.source, mode: f.metadata.billing.mode, modelId: f.metadata.modelId,
      protocol: f.metadata.protocol, revision: f.metadata.billing.revision }, maxKnownRevision: f.metadata.billing.revision,
  }, 'the latest retained impact-child bill belongs to the real material parent');
  assert.equal(bill.subject.materialApplication.taskId, f.task.id); assert.equal(bill.subject.materialApplication.applicationId, app.id);
  assert.deepEqual(bill.subject.materialApplication, call.request.binding.materialApplication);
  const paid = f.store.getMaterialApplication(f.project.id, app.id);
  assert.equal(paid.usage.totalRequests, 6); assert.equal(paid.usage.knownInputTokens, 720); assert.equal(paid.usage.knownOutputTokens, 180);
  assert.equal(f.store.getMaterialUpdateProgress(f.project.id, f.task.id).usage.totalRequests, 6,
    'the original material task also sees its retained application bill, once');
  assert.equal(f.store.listBillingRequests({ projectId: f.project.id, creationUpdateTaskId: f.task.id }).summary.totalRequests, 6);
  assert.equal(f.store.listBillingRequests({ projectId: f.project.id, bookReviewTaskId: child.id }).summary.totalRequests, 1);
  f.store.pauseMaterialApplication(f.project.id, app.id);
  assert.equal(f.store.getBookReviewTask(f.project.id, child.id).status, 'paused');
  assert.throws(() => f.store.claimBookReviewTask(f.project.id, child.id), code('MATERIAL_APPLICATION_NOT_RUNNING'));
  assert.throws(() => f.store.saveBookReviewAssessment(call.lease, call.request.id, call.assessment), code('BOOK_REVIEW_LEASE_LOST'));
  const resumed = f.store.resumeMaterialApplication(f.project.id, app.id);
  assert.equal(resumed.step.childId, child.id, 'resume uses the original paid review, not another child');
  assert.equal(resumed.status, 'running'); assert.equal(resumed.usage.totalRequests, 6);
  const resumedLease = f.store.claimBookReviewTask(f.project.id, child.id, 300000);
  await assert.rejects(applicationLeafCall(f, resumed, { lease: resumedLease }), code('MATERIAL_APPLICATION_REQUEST_LIMIT'));
  f.store.cancelMaterialUpdateTask(f.project.id, f.task.id);
  assert.equal(f.store.getMaterialApplication(f.project.id, app.id).status, 'cancelled');
  assert.equal(f.store.getBookReviewTask(f.project.id, child.id).status, 'cancelled');
  const cancelledReserve = f.store.getProjectCapacityUsage(f.project.id).materialApplicationReserved;
  assert.equal(cancelledReserve.logicalBytes, 0); assert.equal(cancelledReserve.rows, 0);
  assert.deepEqual(f.store.getBillingRequest(call.request.id), bill);
  assert.deepEqual({ canon: f.store.getCanon(f.project.id), plan: f.store.getActivePlan(f.project.id), accepted: f.store.listAccepted(f.project.id),
    candidate: f.store.getMaterialUpdateCandidate(f.project.id, f.task.id) }, original);
});

test('material application restoration keeps the same candidate and child while older rollback retains cost without repurchase', async t => {
  const f = createMaterialUpdateArchiveFixture(t, { targetChapters: 3, budget: { maxRequests: 50, unknownUsagePolicy: 'stop' },
    beforeUpdate: (state, writer) => prepareApplicationManuscript(state, writer, 2) });
  const ref = await completeApplicationCandidate(f), beforeApplication = f.store.exportProjectBackup(f.project.id);
  const app = f.store.createMaterialApplication(f.project.id, { requestId: 'application-restore', candidateRef: ref });
  const call = await applicationLeafCall(f, app), bill = f.store.getBillingRequest(call.request.id);
  while (f.store.getBookReviewExecutionProgress(f.project.id, app.step.childId).nextUnitId)
    await applicationLeafCall(f, app, { lease: call.lease });
  const leafCount = f.store.getBookReviewExecutionProgress(f.project.id, app.step.childId).assessedUnits;
  const run = f.store.beginBookReviewSynthesis(call.lease);
  while (!f.store.importNextBookReviewLeaf(call.lease, run.id).done) {}
  const input = f.store.prepareNextBookSourceReview(call.lease, run.id);
  assert.equal(input.scope.purpose, 'source-part');
  const sourceCall = await applicationSourceCall(f, call.lease, input), sourceBill = f.store.getBillingRequest(sourceCall.request.id);
  assert.equal(sourceCall.request.binding.input.scopeHash, input.scopeHash);
  assert.deepEqual(sourceCall.request.binding.materialApplication, sourceBill.subject.materialApplication);
  assert.equal(sourceBill.subject.materialApplication.applicationHash, app.source.applicationHash);
  const totalRequests = 5 + leafCount + 1;
  assert.equal(f.store.getMaterialApplication(f.project.id, app.id).usage.totalRequests, totalRequests);
  f.store.pauseBookReviewLease(call.lease, 'controlled-worker-stop');
  assert.equal(f.store.getMaterialApplication(f.project.id, app.id).status, 'running');
  const workerResumed = f.store.resumeMaterialApplication(f.project.id, app.id);
  assert.equal(workerResumed.step.childId, app.step.childId);
  assert.equal(f.store.getBookReviewTask(f.project.id, app.step.childId).status, 'queued', 'parent resume also resumes a child stopped by its worker');
  f.store.pauseMaterialApplication(f.project.id, app.id);
  const snapshot = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(snapshot);
  f.store.inspectProjectBackup(snapshot);
  const target = f.open(); target.restoreProjectBackup(snapshot, { mode: 'import' });
  assert.equal(target.getMaterialUpdateTask(f.project.id, f.task.id).status, 'paused');
  assert.equal(target.getMaterialApplication(f.project.id, app.id).status, 'paused');
  const restored = target.resumeMaterialApplication(f.project.id, app.id);
  assert.equal(target.getMaterialUpdateTask(f.project.id, f.task.id).status, 'ready');
  assert.equal(restored.current, true); assert.equal(restored.step.childId, app.step.childId);
  assert.deepEqual(restored.header, app.header); assert.deepEqual(target.getBillingRequest(call.request.id), bill);
  assert.equal(restored.usage.totalRequests, totalRequests); assert.equal(target.getBookReviewExecutionProgress(f.project.id, restored.step.childId).assessedUnits, leafCount);
  assert.deepEqual(target.getBookSourceReviewProgress(f.project.id, run.id), f.store.getBookSourceReviewProgress(f.project.id, run.id));
  assert.deepEqual(target.getMaterialUpdateCandidate(f.project.id, f.task.id), f.store.getMaterialUpdateCandidate(f.project.id, f.task.id));
  assert.throws(() => target.saveBookReviewAssessment(call.lease, call.request.id, call.assessment), code('BOOK_REVIEW_LEASE_LOST'));
  for (const mutate of [
    value => { value.rows.material_application_anchors = []; },
    value => { value.rows.material_applications = []; value.rows.material_application_steps = []; },
    value => { const row = value.rows.material_applications[0], source = JSON.parse(row.source); source.policyHash = 'a'.repeat(64); row.source = JSON.stringify(source); },
    value => { const row = value.rows.billing_requests.find(item => item.request_id === call.request.id), snapshot = JSON.parse(row.snapshot);
      delete snapshot.subject.materialApplication; row.snapshot = JSON.stringify(snapshot); row.snapshot_hash = hash(snapshot); },
  ]) { const bad = structuredClone(archive); mutate(bad); assert.throws(() => f.store.inspectProjectBackup(seal(bad)), code('INVALID_BACKUP')); }
  f.replace(beforeApplication);
  const rollback = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.deepEqual(rollback.rows.material_applications, []); assert.deepEqual(rollback.rows.material_application_steps, []);
  assert.equal(rollback.rows.material_application_anchors.length, 1); assert.deepEqual(rollback.rows.book_review_tasks, []);
  assert.deepEqual(f.store.getBillingRequest(call.request.id), bill);
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, call.request.id).raw, call.raw);
  assert.equal(f.store.getMaterialUpdateProgress(f.project.id, f.task.id).usage.totalRequests, totalRequests);
  f.store.inspectProjectBackup(seal(rollback));
  f.lease = f.resume(); assert.equal(f.prepare(), null);
  assert.throws(() => f.store.createMaterialApplication(f.project.id, { requestId: 'do-not-buy-again', candidateRef: ref }), code('MATERIAL_APPLICATION_HISTORY_MISSING'));
  const downgraded = structuredClone(rollback); downgraded.schema = 41;
  for (const table of ['material_applications', 'material_application_steps', 'material_application_anchors', 'material_application_evidence']) delete downgraded.rows[table];
  assert.throws(() => f.store.inspectProjectBackup(seal(downgraded)), code('INVALID_BACKUP'), 'independent application billing/raw still forbids downgrade');
});

test('material application cancellation revokes review adoption while late original and observer accounting survive', async t => {
  const f = createMaterialUpdateArchiveFixture(t, { targetChapters: 3,
    beforeUpdate: (state, writer) => prepareApplicationManuscript(state, writer, 2) });
  const ref = await completeApplicationCandidate(f), app = f.store.createMaterialApplication(f.project.id, { requestId: 'application-late', candidateRef: ref });
  const call = await applicationLeafCall(f, app, { raw: false, settle: false, adopt: false });
  f.store.cancelMaterialUpdateTask(f.project.id, f.task.id);
  assert.equal(f.store.getMaterialApplication(f.project.id, app.id).status, 'cancelled');
  call.receive(); await call.settle();
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, call.request.id).raw, call.raw);
  assert.deepEqual(f.store.getBillingRequest(call.request.id).usage, usage);
  assert.equal(f.store.getMaterialApplication(f.project.id, app.id).usage.totalRequests, 6);
  assert.equal(f.store.getMaterialUpdateProgress(f.project.id, f.task.id).usage.totalRequests, 6);
  assert.throws(() => f.store.saveBookReviewAssessment(call.lease, call.request.id, call.assessment), code('BOOK_REVIEW_LEASE_LOST'));
  assert.equal(f.store.listBookReviewAssessments(f.project.id, app.step.childId).total, 0);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('material application actual Pi worker finishes source and issue evidence without activating or finalizing the book', { timeout: 900000 }, async t => {
  const f = createMaterialUpdateArchiveFixture(t, { targetChapters: 3, scope: { kind: 'rewrite-from', chapter: 2 },
    budget: { maxRequests: 250, unknownUsagePolicy: 'stop' },
    beforeUpdate: (state, writer) => prepareApplicationManuscript(state, writer, 2) });
  const ref = await completeApplicationCandidate(f), unchanged = () => ({ creation: f.store.getProjectCreation(f.project.id),
    canon: f.store.getCanon(f.project.id), manuscript: f.store.listAccepted(f.project.id), plan: f.store.getActivePlan(f.project.id),
    candidate: f.store.getMaterialUpdateCandidate(f.project.id, f.task.id) }), before = unchanged();
  const app = f.store.createMaterialApplication(f.project.id, { requestId: 'application-worker-evidence', candidateRef: ref });
  assert.equal(app.phase, 'impact-review'); assert.equal(app.impactEvidence, null);
  assert.throws(() => f.store.sealMaterialApplicationImpact(f.project.id, app.id), code('MATERIAL_APPLICATION_CHILD_BUSY'));
  const actual = [], errors = [], pages = [];
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const serialized = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(serialized);
      const users = body.messages.filter(message => message.role === 'user'); assert.equal(users.length, 1);
      const content = users[0].content, text = typeof content === 'string' ? content : content.find(part => part.type === 'text').text;
      const input = JSON.parse(text), version = input.scope?.version;
      let submitted, toolName;
      if (version === 'book-reader-scope-v1') {
        toolName = 'submit_book_reader';
        submitted = { version: 'book-reader-action-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, action: 'assess',
          assessment: { version: 'book-review-leaf-v1', unitId: input.scope.unitId, unitHash: input.scope.unitHash,
            view: 'reader-sequential', status: 'assessed',
            summary: '两封信与医生的关系仍按实际正文保留，后续逐项核对作者变更。', findings: [], sourceAssessments: [] } };
      } else if (!version) {
        toolName = 'submit_book_assessment';
        submitted = { version: 'book-review-leaf-v1', unitId: input.unitId, unitHash: input.unitHash, view: input.view,
          status: 'assessed', summary: '两封信与医生的关系仍按实际正文保留，后续逐项核对作者变更。', findings: [],
          sourceAssessments: input.view === 'reader-sequential' ? [] : input.payload.items.map(item => ({ itemId: item.id,
            itemHash: item.contentHash, disposition: input.sourceParts?.find(part => part.partId === item.id)?.role === 'header'
              ? 'unavailable' : 'context', reason: '只记录本单元来源，后续来源阶段再核对完整作者要求。' })) };
      } else {
        assert.ok(['book-source-review-scope-v2', 'book-issue-review-scope-v2'].includes(version), 'impact must not dispatch aggregate or repair planning');
        const context = input.scope.materialImpact;
        assert.equal(context.applicationId, app.id); assert.equal(context.applicationHash, app.source.applicationHash);
        assert.deepEqual(context.scope, { kind: 'rewrite-from', chapter: 2 }); assert.deepEqual(context.candidateRef, ref);
        assert.deepEqual(context.parentRef, f.originalDesign.ref); assert.deepEqual(context.sourceBasis, app.source.sourceBasis);
        assert.ok(JSON.stringify(body.messages.filter(message => message.role === 'system')).includes('不宣布整书完成'));
        if (version === 'book-source-review-scope-v2') {
          toolName = 'submit_book_synthesis'; submitted = sourceSubmission(input);
        } else {
          toolName = 'submit_book_issue_review';
          if (input.scope.phase === 'decision' && input.scope.navigationRound === 0) {
            // These exact candidate identities and offsets came from actual
            // reader packets above, not a manufactured navigation result.
            const range = actual.flatMap(item => item.input.scope?.version === 'book-reader-scope-v1'
              ? item.input.scope.current.ranges : item.input.view === 'reader-sequential' ? item.input.payload.ranges : [])
              .find(item => item.chapter === 2); assert.ok(range);
            submitted = { version: 'book-issue-review-v2', scopeId: input.scopeId, scopeHash: input.scopeHash, action: 'read',
              ranges: [{ candidateId: range.candidateId, textHash: range.textHash, start: range.start, end: Math.min(range.end, range.start + 80) }] };
          } else submitted = issuePageResponse(input, pages, { resolve: false });
          if (input.scope.phase !== 'decision') pages.push(input);
        }
      }
      assert.deepEqual(body.tools.map(tool => tool.function.name), [toolName]);
      actual.push({ serialized, input, submitted, toolName });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = { id: `impact-${actual.length}`, object: 'chat.completion.chunk', created: 1, model: f.metadata.modelId };
      const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
      emit({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `impact-call-${actual.length}`,
        type: 'function', function: { name: toolName, arguments: JSON.stringify(submitted) } }] }, finish_reason: null }] });
      emit({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 30 } });
      response.end('data: [DONE]\n\n');
    } catch (error) { errors.push(error); if (!response.headersSent) response.writeHead(500); response.end('fixture rejected request'); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const session = createApiBookReviewSession(f.store, { id: f.metadata.connectionId, modelId: f.metadata.modelId,
    protocol: f.metadata.protocol, baseUrl: `http://127.0.0.1:${server.address().port}/v1` }, 'synthetic-impact-key',
  { displayName: 'Material impact loopback', connectionRevision: 1, timeoutMs: 15000 });
  t.after(async () => { await session.drain(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const result = await session.worker.run(f.project.id, app.step.childId, AbortSignal.timeout(570000)); await session.drain();
  t.diagnostic(`Worker stopped at ${result.task.reason} after ${actual.length} actual requests: ${JSON.stringify(Object.groupBy(actual, item => item.input.scope?.purpose ?? item.input.scope?.phase ?? (item.input.scope?.version === 'book-reader-scope-v1' ? 'reader' : item.input.view)), (_key, value) => Array.isArray(value) ? value.length : value)}.`);
  assert.deepEqual(errors, []); assert.equal(result.task.reason, 'material-impact-evidence-ready'); assert.equal(result.task.status, 'paused');
  assert.equal(result.progress.assessedUnits, result.progress.totalUnits); assert.equal(result.progress.nextUnitId, null);
  assert.ok(actual.some(item => item.toolName === 'submit_book_reader'));
  const synthesis = f.store.getBookReviewSynthesis(f.project.id, app.step.childId); assert.ok(synthesis);
  const source = f.store.getBookSourceReviewProgress(f.project.id, synthesis.id), issue = f.store.getBookIssueReviewProgress(f.project.id, synthesis.id);
  assert.equal(source.classifiedSources, source.sourceCount); assert.equal(source.unavailableSources, 0); assert.equal(source.pendingScopeId, null);
  assert.ok(issue.issueCount > 0); assert.equal(issue.assessedIssues, issue.issueCount); assert.equal(issue.unavailableIssues, 0);
  assert.equal(issue.pendingScopeId, null); assert.equal(issue.activeIssueId, null);
  assert.ok(actual.some(item => item.input.scope?.candidatePage));
  assert.ok(actual.some(item => item.input.scope?.phase === 'original-page'));
  assert.ok(actual.some(item => item.input.scope?.phase === 'navigation-page'));
  assert.equal(actual.filter(item => item.submitted.action === 'assess' && item.submitted.disposition === 'open').length, issue.issueCount);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), requests = archive.rows.book_review_requests;
  assert.equal(requests.length, actual.length); assert.equal(archive.rows.book_review_received_outputs.length, actual.length);
  assert.equal(archive.rows.book_review_deliveries.length, actual.length);
  for (const request of requests) {
    const binding = JSON.parse(request.binding), captured = actual.find(item => binding.version === 'book-review-request-v1'
      ? item.input.unitId === binding.unitId : item.input.scopeId === binding.scopeId); assert.ok(captured);
    const bill = f.store.getBillingRequest(request.id), marker = bill.subject.materialApplication;
    assert.equal(marker.applicationId, app.id); assert.equal(marker.taskId, f.task.id); assert.equal(marker.applicationHash, app.source.applicationHash);
    assert.deepEqual(marker, binding.materialApplication); assert.equal(bill.status, 'succeeded'); assert.deepEqual(bill.usage, usage);
    assert.equal(bill.cost.amount, null); assert.equal(bill.snapshot.billing.source, 'custom-api');
    assert.deepEqual(binding.policy.budget, { maxRequests: 250, unknownUsagePolicy: 'stop' });
    const raw = f.store.getReceivedBookReviewOutput(f.project.id, request.id).raw;
    assert.equal(raw.toolCalls[0].name, captured.toolName); assert.equal(raw.toolCalls[0].arguments, JSON.stringify(captured.submitted));
    const delivery = JSON.parse(archive.rows.book_review_deliveries.find(row => row.request_id === request.id).payload);
    assert.equal(delivery.requestHash, createHash('sha256').update(captured.serialized).digest('hex'));
    assert.equal(delivery.packetHash, createHash('sha256').update(binding.packet.text).digest('hex'));
  }
  const combined = f.store.getMaterialApplication(f.project.id, app.id).usage;
  assert.deepEqual(combined, { totalRequests: actual.length + 5, pendingRequests: 0, unknownRequests: 0,
    knownInputTokens: (actual.length + 5) * 120, knownOutputTokens: (actual.length + 5) * 30 });
  assert.equal(result.progress.usage.totalRequests, actual.length);
  assert.equal(f.store.listBillingRequests({ projectId: f.project.id, creationUpdateTaskId: f.task.id }).summary.totalRequests, combined.totalRequests);
  assert.equal(f.store.getMaterialUpdateTask(f.project.id, f.task.id).status, 'ready'); assert.deepEqual(unchanged(), before);
  assert.ok(archive.rows.book_review_work_scopes.filter(row => row.purpose === 'source-register').length > 0);
  assert.equal(archive.rows.book_review_work_scopes.filter(row => ['book-reconcile', 'book-reduce', 'book-final', 'book-repair-plan'].includes(row.purpose)).length, 0);
  assert.equal(f.store.getBookAggregateReviewProgress(f.project.id, synthesis.id).finalResultId, null);
  const planning = f.store.getBookRepairPlanningProgress(f.project.id, synthesis.id);
  assert.equal(planning.required, false); assert.equal(planning.ready, false); assert.equal(planning.pendingScopeId, null);
  const checkpoint = f.store.sealMaterialApplicationImpact(f.project.id, app.id, expected(f.store.getMaterialApplication(f.project.id, app.id)));
  const planningSource = readApplicationPlanningSource(join(f.dir, 'project-0.sqlite'), f.project.id, app.id);
  assert.deepEqual(planningSource.application, f.store.prepareMaterialUpdateApplication(f.project.id, ref));
  assert.deepEqual(planningSource.evidence, checkpoint.impactEvidence);
  assert.deepEqual(planningSource.targets.commitment, checkpoint.impactEvidence.targetUniverse);
  assert.ok(planningSource.targets.targets.every(target => target.identity.kind === 'issue' && target.value.disposition === 'open'));
  assert.equal(checkpoint.phase, 'planning'); assert.equal(checkpoint.impactEvidence.kind, 'reviewed');
  const evidence = checkpoint.impactEvidence;
  assert.equal(evidence.childId, app.step.childId); assert.equal(evidence.runId, synthesis.id); assert.equal(evidence.applicationHash, app.source.applicationHash);
  assert.deepEqual(evidence.scope, { kind: 'rewrite-from', chapter: 2 }); assert.deepEqual(evidence.candidateRef, ref);
  assert.equal(evidence.targetUniverse.issueCount, issue.issueCount); assert.equal(evidence.targetUniverse.concernCount, 0);
  assert.equal(evidence.targetUniverse.basis.ledgerHash, evidence.ledgerHash);
  assert.deepEqual(checkpoint.usage, combined);
  assert.deepEqual(f.store.sealMaterialApplicationImpact(f.project.id, app.id, expected(checkpoint)), checkpoint, 'sealing identical paid history is idempotent');
  assert.throws(() => f.store.claimBookReviewTask(f.project.id, app.step.childId), code('MATERIAL_APPLICATION_IMPACT_SEALED'));
  assert.throws(() => f.store.resumeBookReviewTask(f.project.id, app.step.childId), code('MATERIAL_APPLICATION_IMPACT_SEALED'));
  assert.equal(actual.length, requests.length, 'sealing and failed child admission make no additional model call');
  assert.deepEqual(unchanged(), before);
  const sealedText = f.store.exportProjectBackup(f.project.id), sealed = JSON.parse(sealedText);
  assert.equal(sealed.schema, 57); assert.equal(sealed.rows.material_application_evidence.length, 1);
  const exactHistory = value => Object.fromEntries(['book_review_sources', 'book_review_inventory', 'book_review_units',
    'book_review_requests', 'book_review_received_outputs', 'book_review_deliveries', 'book_review_assessments', 'book_reader_scopes', 'book_reader_results',
    'book_review_work_scopes', 'book_review_work_results', 'book_review_ledger_rounds', 'book_review_issue_versions',
    'book_review_source_decisions', 'billing_requests', 'billing_observations'].map(table => [table, value.rows[table]]));
  assert.deepEqual(exactHistory(sealed), exactHistory(archive), 'the checkpoint never rewrites the paid review originals');
  const json = join(f.dir, 'impact.json'), gzip = join(f.dir, 'impact.jsonl.gz'), block = join(f.dir, 'impact.ncb'), spoolPath = join(f.dir, 'impact.spool');
  writeFileSync(json, sealedText);
  const spool = createBackupSpool(spoolPath, { type: 'header', format: 'novelcreater-project-v2', schema: sealed.schema,
    backupId: sealed.backupId, createdAt: sealed.createdAt, projectId: sealed.projectId, archived: sealed.archived, tables: Object.keys(sealed.rows) });
  for (const [table, rows] of Object.entries(sealed.rows)) for (const row of rows) spool.write(table, row);
  spool.finish(); await encodeBackupFile(spoolPath, gzip); await f.store.exportProjectBackupFile(f.project.id, block, f.options);
  for (const file of [json, gzip, block]) {
    const target = f.open(); await target.inspectProjectBackupFile(file, f.options);
    await target.restoreProjectBackupFile(file, { mode: 'import' }, f.options);
    const restored = target.getMaterialApplication(f.project.id, app.id);
    assert.equal(restored.status, 'paused'); assert.equal(restored.phase, 'planning'); assert.deepEqual(restored.impactEvidence, evidence);
    const resumed = target.resumeMaterialApplication(f.project.id, app.id);
    assert.equal(resumed.phase, 'planning'); assert.deepEqual(resumed.impactEvidence, evidence); assert.deepEqual(resumed.usage, combined);
    assert.equal(target.getBookReviewTask(f.project.id, app.step.childId).status, 'paused', 'planning resume cannot restart the sealed review');
    assert.throws(() => target.claimBookReviewTask(f.project.id, app.step.childId), code('MATERIAL_APPLICATION_IMPACT_SEALED'));
    assert.deepEqual(exactHistory(JSON.parse(target.exportProjectBackup(f.project.id))), exactHistory(sealed));
    assert.deepEqual(target.getMaterialUpdateCandidate(f.project.id, f.task.id), before.candidate);
  }
  for (const mutate of [
    value => { value.rows.material_application_evidence[0].hash = 'a'.repeat(64); },
    value => { const row = value.rows.material_application_evidence[0], payload = JSON.parse(row.payload); payload.scope.chapter = 1;
      const { hash: _hash, ...body } = payload; payload.hash = hash(body); row.payload = JSON.stringify(payload); row.hash = payload.hash; },
    value => { const row = value.rows.material_application_evidence[0], payload = JSON.parse(row.payload); payload.ledgerHash = 'a'.repeat(64);
      const { hash: _hash, ...body } = payload; payload.hash = hash(body); row.payload = JSON.stringify(payload); row.hash = payload.hash; },
    value => { const index = value.rows.book_review_events.findIndex(row => row.type === 'book-review.claimed'); assert.ok(index >= 0);
      value.rows.book_review_events.splice(index, 1); },
    value => { const row = value.rows.book_review_reads[0], payload = JSON.parse(row.payload);
      payload.payloadHash = 'a'.repeat(64); row.payload = JSON.stringify(payload); },
  ]) { const bad = structuredClone(sealed); mutate(bad); assert.throws(() => f.store.inspectProjectBackup(seal(bad)), code('INVALID_BACKUP')); }
  const old = structuredClone(sealed); old.schema = 42;
  // Deliberately retain the newer evidence under the older envelope. The valid
  // legacy-fixture helper must not discard a nonempty checkpoint for this attack.
  const { hash: _oldHash, ...oldBody } = old;
  assert.throws(() => f.store.inspectProjectBackup(JSON.stringify({ ...oldBody, hash: hash(oldBody) })), code('INVALID_BACKUP'));
  // A genuinely unsealed reviewed owner is a valid earlier checkpoint. Only
  // an empty-manuscript owner needs evidence atomically at its creation.
  const unsealed = f.open(); unsealed.restoreProjectBackup(seal(archive), { mode: 'import' });
  assert.equal(unsealed.getMaterialApplication(f.project.id, app.id).phase, 'impact-review');
  assert.equal(unsealed.getMaterialApplication(f.project.id, app.id).impactEvidence, null);
  assert.equal(actual.length, requests.length);
  t.diagnostic(`${actual.length} actual Pi loopback review requests; ${source.sourceCount} classified sources; ${issue.issueCount} open impacts; shared parent total ${combined.totalRequests}. Evidence-ready only, no plan execution, activation, writing or final book approval.`);
});
