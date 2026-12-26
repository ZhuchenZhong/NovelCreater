import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { createApiMaterialApplicationPlanSession } from '../dist/agent/material-application-plan-session.js';
import { MaterialApplicationPlanWorker } from '../dist/agent/material-application-plan-worker.js';
import { ModelInvocationObserver } from '../dist/agent/model-invocation-observer.js';
import { prepareMaterialUpdateDelivery } from '../dist/creation/material-update-admission.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { assertMaterialPlanBatchArchiveGate } from './helpers/backup-schema.mjs';
import { validateMaterialApplicationHeader } from '../dist/creation/material-application-persistence.js';
import { prepareMaterialApplicationPlanDelivery } from '../dist/agent/material-application-plan-wire.js';

const root = resolve('.local/test-data');
const fixtureArchive = process.env.NOVEL_MATERIAL_PLAN_ARCHIVE;
const usage = { status: 'known', inputTokens: 120, outputTokens: 30, cachedInputTokens: null, reasoningTokens: null };
const metadata = { connectionId: 'fixture-api', modelId: 'fixture-model', protocol: 'openai-completions',
  billing: { source: 'custom-api', mode: 'api', displayName: 'Local fixture', revision: 1 } };
const code = expected => error => error?.code === expected;
const noReservation = { frameBytes: 0, logicalBytes: 0, rows: 0, tableRows: {}, stagePages: 0, maxRecordBytes: 0 };

function updateSubmission(scope) {
  if (scope.phase !== 'intake') {
    const value = creationSubmission({ creation: scope.input.binding });
    const path = value.stage === 'direction' ? '/content/selectionReason' : value.stage === 'foundation' ? '/content/characters/0/role'
      : value.stage === 'architecture' ? '/content/book/throughline' : '/content/summary';
    value.sourceUses = scope.input.binding.sources.guides.map(guide => ({ intake: guide.ref, path, rationale: '保留作者提供的原始要求。' }));
    return value;
  }
  const input = scope.input, sourceUses = input.scope.segments.map(segment => ({ scopeId: input.scopeId, source: segment.source,
    textHash: segment.textHash, start: segment.start, end: segment.start + 1, quote: [...segment.text][0], path: '/summary' }));
  return { version: 'material-update-intake-submission-v1', scopeId: input.scopeId, disposition: 'use', summary: '医生保留记忆。',
    reason: '完整材料原文的明确约束。', facts: [], conflicts: [], sourceUses };
}

/** Creates the cheap no-manuscript branch through the public APIs. Its five
 * candidate calls use controlled observer events; the planner below uses Pi HTTP. */
async function emptyApplication(store, beforeApplication) {
  const project = store.createProject({ title: '材料规划实链', genres: ['关系'], brief: '医生和邮差核对渡口两封信。' });
  const job = store.createJob(project.id, 1), lease = store.claimJob(project.id, job.id, 300000);
  for (let i = 0; i < 4; i++) {
    const prior = store.getJobCreation(project.id, job.id).state;
    const state = store.beginCreationAttempt(lease, { revision: prior.revision, hash: prior.hash }).state;
    store.submitCreation(lease, { revision: state.revision, hash: state.hash }, creationSubmission(store.getCreationContext(project.id, job.id)));
  }
  store.cancelJob(project.id, job.id);
  const material = store.saveMaterial(project.id, { filename: '作者要求.md', title: '医生记忆', sourceNote: '作者输入', format: 'md', encoding: 'utf-8',
    purpose: 'requirement', selected: true, hidden: false, rawBase64: Buffer.from('医生不能失忆。').toString('base64') });
  const input = store.prepareMaterialUpdateInput(project.id, { changes: [{ kind: 'add', source: {
    materialId: material.materialId, version: material.version, hash: material.hash } }], intent: '保留医生的记忆。', scope: { kind: 'future-only' } });
  const task = store.createMaterialUpdateTask(project.id, { requestId: 'plan-fixture', input, connectionId: metadata.connectionId,
    budget: { maxRequests: 100, unknownUsagePolicy: 'stop' } });
  const owner = store.claimMaterialUpdateTask(project.id, task.id, 300000);
  for (let scope; (scope = store.prepareMaterialUpdateWork(owner));) {
    let admitted;
    const observer = new ModelInvocationObserver({
      async beforeRequest() { admitted = store.beginMaterialUpdateRequest(owner, { scopeId: scope.id, metadata }); return admitted.request.id; },
      async afterRequest(_id, outcome) { store.settleMaterialUpdateRequest(admitted.ticket, outcome); },
      async observeBilling(_id, observation) { store.observeMaterialUpdateRequest(admitted.ticket, observation); },
      async closeRequestAccounting() { store.closeMaterialUpdateRequest(admitted.ticket); },
    });
    await observer.reserve();
    store.recordMaterialUpdateDelivery(admitted.ticket, prepareMaterialUpdateDelivery(admitted.request.binding,
      { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: admitted.packet.text }] }) }));
    const submission = updateSubmission(scope);
    store.recordReceivedMaterialUpdateOutput(admitted.ticket, { protocol: 'openai-completions', terminal: 'tool_calls', text: '',
      toolCalls: [{ id: `update-${scope.ordinal}`, name: scope.toolName, arguments: JSON.stringify(submission) }] });
    await observer.observe({ source: 'response-usage', usage });
    await observer.settle({ status: 'succeeded', usage, errorCode: null }); await observer.closeAccounting();
    store.adoptMaterialUpdateResult(owner, admitted.request.id, submission);
  }
  const candidate = store.getMaterialUpdateCandidate(project.id, task.id);
  beforeApplication?.(project.id);
  return store.createMaterialApplication(project.id, { requestId: 'planning-fixture', candidateRef: {
    version: 'creation-updated-design-ref-v1', taskId: task.id, hash: candidate.hash, inputHash: candidate.inputHash } });
}

/** This controlled model learns IDs/content only from actual request pages.
 * It never reads the Store, local archive or private planning catalog. */
function responder() {
  const documents = new Map(), catalogPages = new Map(), nodeIds = new Set();
  let nodeCatalogComplete = false;
  return scope => {
    const input = scope.input, pages = input.pages ?? (input.page ? [input.page] : []), page = pages[0];
    const v2 = input.version !== 'material-application-plan-input-v1';
    const submit = (action, more = {}) => ({ version: v2 ? 'material-application-plan-submission-v2' : 'material-application-plan-submission-v1', scopeHash: scope.hash,
      action, notes: '依据完整原文保留医生的记忆，尚未发布正式设计或正文。', ...more });
    const read = query => submit('read', { query });
    for (const page of pages) {
      const existing = documents.get(page.id) ?? { parts: [], total: page.total, value: null };
      assert.equal(page.start, existing.parts.length); existing.parts.push(...page.text);
      if (page.end === page.total) existing.value = JSON.parse(existing.parts.join(''));
      documents.set(page.id, existing);
    }
    if (input.stage === 'sources') return submit('acknowledge');
    if (page && page.end < page.total) return read({ kind: 'document', id: page.id, start: page.end });
    if (input.stage === 'edit') {
      if (input.request.basis.mode === 'empty-book') {
        if (input.progress.operations) return submit('prepare');
        const nodes = [
          { id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '共同核对来信。' },
          { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '等待', intent: '允许对方解释。' },
          { id: 'chapter', kind: 'chapter', parentId: 'volume', order: 0, chapter: 1, title: '医生记得', intent: '记忆完整地核对门牌。', targetCharacters: 1200 },
          { id: 'scene', kind: 'scene', parentId: 'chapter', order: 0, title: '门口', intent: '将信交回本人。', storyTime: 0,
            actors: [], viewpoint: null, intendedChange: '两人共同核对门牌。', requiredMemoryIds: [] },
        ];
        return submit('operations', { patch: { upsertNodes: nodes.map(node => ({ node, expectedHash: null })), removeNodes: [], addLinks: [], removeLinks: [] } });
      }
      if (input.catalog?.query.category === 'plan-node') {
        for (const item of input.catalog.items) nodeIds.add(item.id);
        if (input.catalog.nextOffset !== null) return read({ kind: 'catalog', category: 'plan-node', offset: input.catalog.nextOffset });
        nodeCatalogComplete = true;
      }
      if (!nodeCatalogComplete) return read({ kind: 'catalog', category: 'plan-node', offset: 0 });
      // The fixture has ten plan nodes. Reading them all proves exact originals,
      // including the scene's parent; no title/index acts as read authority.
      const unread = [...nodeIds].find(id => !documents.get(id)?.value);
      if (unread) return read({ kind: 'document', id: unread, start: documents.get(unread)?.parts.length ?? 0 });
      if (input.progress.operations) return submit('prepare');
      const nodes = [...nodeIds].map(id => documents.get(id).value), chapter = nodes.find(node => node.kind === 'chapter' && node.chapter === 2);
      const scene = nodes.find(node => node.kind === 'scene' && node.parentId === chapter.id); assert.ok(scene);
      return submit('operations', { patch: { upsertNodes: [{ node: { ...scene, intent: '医生保持完整记忆，与邮差重新核对两封信。' }, expectedHash: hash(scene) }],
        removeNodes: [], addLinks: [], removeLinks: [] } });
    }
    if (input.stage === 'coverage') return submit('cover', { item: { chapter: input.required.chapter,
      documentHash: input.required.hash, disposition: input.request.basis.mode === 'empty-book' ? 'add' : 'revise', rationale: '已完整核对本章前后节点与依赖。' } });
    if (input.stage === 'targets') {
      if (input.catalog?.query.category === 'draft-chapter') {
        for (const item of input.catalog.items) if (item.label === '草稿第2章') catalogPages.set(2, item);
        if (!catalogPages.has(2) && input.catalog.nextOffset !== null)
          return read({ kind: 'catalog', category: 'draft-chapter', offset: input.catalog.nextOffset });
      }
      const draft = catalogPages.get(2);
      if (!draft) return read({ kind: 'catalog', category: 'draft-chapter', offset: 0 });
      if (!documents.get(draft.id)?.value) return read({ kind: 'document', id: draft.id, start: documents.get(draft.id)?.parts.length ?? 0 });
      return submit('target', { item: { targetHash: input.required.hash, scopeEffect: 'rewrite-required', chapters: [2],
        ...(v2 ? { outputs: [], deletedSourceIds: [] } : {}),
        rationale: '第二章的新场景明确保留医生完整记忆；原审读问题仍待后续正文验证。' } });
    }
    assert.equal(input.stage, 'finish'); return submit('finish');
  };
}

test('application planner ownership handoff rejects stale owners and drains immediate interruption before preparing paid work', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const application = await emptyApplication(store), pid = application.projectId, aid = application.id;
  const owner = value => ({ fence: value.fence, restorationGeneration: value.restorationGeneration });
  let providers = 0, claimed = 0;
  const worker = new MaterialApplicationPlanWorker(store, { metadata, createProvider() { providers++; assert.fail('No provider should start after an ownership stop'); } });
  await assert.rejects(worker.run(pid, aid, new AbortController().signal, undefined, {
    expected: { ...owner(application), fence: application.fence + 1 }, onClaim() { claimed++; },
  }), code('MATERIAL_APPLICATION_PLAN_LEASE_LOST'));
  assert.deepEqual(owner(store.getMaterialApplication(pid, aid)), owner(application)); assert.equal(claimed, 0);
  const interrupted = new AbortController();
  const running = worker.run(pid, aid, interrupted.signal, undefined, { expected: owner(application), onClaim(current) {
    claimed++; assert.deepEqual(current, { ...owner(application), fence: application.fence + 1 });
    assert.deepEqual(current, owner(store.getMaterialApplication(pid, aid)));
    current.fence += 1000; interrupted.abort(); // The notification must not expose the mutable lease.
  } });
  assert.equal(claimed, 1, 'The parent receives the owner synchronously, before the first await');
  const stopped = await running;
  assert.equal(stopped.application.status, 'paused'); assert.equal(stopped.application.reason, 'material-application-plan-interrupted');
  assert.deepEqual(store.getMaterialApplicationPlanHistory(pid, aid), []);
  const resumed = store.resumeMaterialApplication(pid, aid, owner(stopped.application));
  const failed = await worker.run(pid, aid, new AbortController().signal, undefined, { expected: owner(resumed), onClaim() {
    throw Object.assign(new Error('Synthetic parent handoff failure'), { code: 'HANDOFF_FAILED' });
  } });
  assert.equal(failed.application.status, 'paused'); assert.equal(failed.application.reason, 'HANDOFF_FAILED');
  assert.deepEqual(store.getMaterialApplicationPlanHistory(pid, aid), []);
  assert.equal(providers, 0); assert.equal(store.listBillingRequests().summary.totalRequests, 5);
});

test(`application planner Pi loopback ${fixtureArchive ? 'sealed rewrite-from' : 'empty-book'}: paid recovery, private complete plan and restore authority`, { timeout: fixtureArchive ? 1800000 : 240000 }, async t => {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'material-application-plan-')), stores = [], sessions = [];
  let clock = 1000000;
  const open = () => { const store = new NovelStore(join(dir, `project-${stores.length}.sqlite`), { now: () => ++clock }); stores.push(store); return store; };
  const store = open();
  t.after(() => { for (const item of stores) item.close(); const child = relative(root, dir);
    assert(child && !child.startsWith('..') && !isAbsolute(child));
    if (fixtureArchive) t.diagnostic(`Retained actual probe databases: ${dir}`); else rmSync(dir, { recursive: true, force: true }); });
  let application, beforeApplication;
  if (fixtureArchive) {
    const original = readFileSync(resolve(fixtureArchive), 'utf8'), archive = JSON.parse(original);
    assert.equal(archive.schema, 43); assert.equal(archive.rows.book_review_requests.length, 85); assert.equal(archive.rows.billing_requests.length, 90);
    store.restoreProjectBackup(original, { mode: 'import' });
    application = store.resumeMaterialApplication(archive.projectId, archive.rows.material_applications[0].id);
  } else application = await emptyApplication(store, pid => { beforeApplication = store.exportProjectBackup(pid); });
  const pid = application.projectId, aid = application.id;
  if (!fixtureArchive) {
    assert.equal(application.header.plannerInputVersion, 'material-application-plan-input-v3');
    const same = store.createMaterialApplication(pid, { requestId: application.header.requestId, candidateRef: application.header.candidateRef });
    assert.deepEqual(same.header, application.header, 'idempotent creation preserves the exact recipe');
    for (const invalid of [{ ...application.header, version: 'material-application-header-v1' },
      { ...application.header, plannerInputVersion: 'unknown' }, { ...application.header, plannerInputVersion: undefined }])
      assert.throws(() => validateMaterialApplicationHeader(invalid));
  }
  assert.equal(application.phase, 'planning'); assert.equal(application.current, true);
  const official = () => ({ creation: store.getProjectCreation(pid), canon: store.getCanon(pid), manuscript: store.listAccepted(pid),
    plan: store.getActivePlan(pid), candidate: store.getMaterialUpdateCandidate(pid, application.parentTaskId),
    issues: application.impactEvidence.kind === 'reviewed' ? store.listBookReviewIssueHeads(pid, application.impactEvidence.runId) : null });
  const before = official(), initialUsage = application.usage;
  const actual = [], errors = [], respond = responder(), interrupted = new AbortController();
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')), users = body.messages.filter(message => message.role === 'user');
      assert.equal(users.length, 1);
      const text = typeof users[0].content === 'string' ? users[0].content : users[0].content.find(item => item.type === 'text').text;
      const { operation, scope } = JSON.parse(text); assert.equal(operation, 'material-application-plan');
      assert.deepEqual(body.tools.map(tool => tool.function.name), ['submit_material_application_plan']);
      const submission = respond(scope); actual.push({ scope, submission });
      if (process.env.NOVEL_PLAN_RESULT) writeFileSync(`${resolve(process.env.NOVEL_PLAN_RESULT)}.progress`, JSON.stringify({
        requests: actual.length, ordinal: scope.ordinal, stage: scope.input.stage, action: submission.action, databaseDirectory: dir,
        time: new Date().toISOString() }));
      t.diagnostic(`request ${actual.length}, scope ${scope.ordinal}: ${scope.input.stage}/${submission.action}`);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = { id: `plan-${actual.length}`, object: 'chat.completion.chunk', created: 1, model: metadata.modelId };
      const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
      emit({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `plan-call-${actual.length}`,
        type: 'function', function: { name: scope.toolName, arguments: JSON.stringify(submission) } }] }, finish_reason: null }] });
      emit({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 30 } });
      response.end('data: [DONE]\n\n');
    } catch (error) { errors.push(error); if (!response.headersSent) response.writeHead(500); response.end('fixture rejected request'); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await Promise.allSettled(sessions.map(session => session.drain())); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const profile = { id: metadata.connectionId, modelId: metadata.modelId, protocol: metadata.protocol, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
  let closedTicket, firstLease;
  const interruptedStore = new Proxy(store, { get(target, name) {
    if (name === 'claimMaterialApplicationPlan') return (...args) => { firstLease = target.claimMaterialApplicationPlan(...args); return firstLease; };
    if (name === 'closeMaterialApplicationPlanRequest') return ticket => { target.closeMaterialApplicationPlanRequest(ticket); closedTicket = ticket; interrupted.abort(); };
    const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value;
  } });
  const start = host => { const session = createApiMaterialApplicationPlanSession(host, profile, 'synthetic-local-key',
    { displayName: 'Planning loopback', connectionRevision: 1, timeoutMs: 15000, leaseMs: 300000 }); sessions.push(session); return session; };
  const first = start(interruptedStore), stopped = await first.worker.run(pid, aid, interrupted.signal); await first.drain();
  assert.deepEqual(errors, []); assert.equal(actual.length, 1); assert.ok(closedTicket);
  assert.equal(stopped.application.status, 'paused'); assert.equal(stopped.progress.completedWork, 0);
  const pending = store.getMaterialApplicationPlanHistory(pid, aid)[0], paid = store.getBillingRequest(closedTicket.requestId);
  const raw = store.getMaterialApplicationPlanReceivedOutput(pid, closedTicket.requestId);
  assert.equal(paid.status, 'succeeded'); assert.deepEqual(paid.usage, usage); assert.equal(paid.snapshot.version, 'billing-request-v10');
  assert.equal(paid.snapshot.subject.kind, 'material-application-plan'); assert.equal(paid.cost.amount, null);
  assert.equal(pending.result, null); assert.equal(raw.raw.toolCalls.length, 1);
  if (!fixtureArchive) {
    assert.equal(pending.scope.input.version, 'material-application-plan-input-v3');
    assert.ok(pending.scope.input.pages.length > 1, 'the interrupted paid scope contains a real batch');
    assert.equal(Object.hasOwn(pending.scope.input, 'page'), false);
  }
  assert.ok(store.getProjectCapacityUsage(pid).materialApplicationPlanReserved.frameBytes > 0, 'closed paid output retains its pending adoption allowance');
  assert.throws(() => store.adoptMaterialApplicationPlan(firstLease, pending.scope.id, closedTicket.requestId, actual[0].submission), code('MATERIAL_APPLICATION_PLAN_LEASE_LOST'));
  const snapshot = store.exportProjectBackup(pid), restored = open();
  if (!fixtureArchive) {
    assertMaterialPlanBatchArchiveGate(store, snapshot);
    const orphanStore = open(); orphanStore.restoreProjectBackup(snapshot, { mode: 'import' });
    orphanStore.restoreProjectBackup(beforeApplication, { mode: 'replace', expectedProjectFingerprint: orphanStore.getRestoration(pid).fingerprint });
    const orphan = JSON.parse(orphanStore.exportProjectBackup(pid));
    assert.equal(orphan.rows.material_applications.length, 0); assert.equal(orphan.rows.material_application_plan_work.length, 0);
    assert.equal(orphan.rows.material_application_plan_requests.length, 0);
    assert.equal(orphan.rows.material_application_plan_received_outputs.length, 1);
    assert.deepEqual(orphanStore.getBillingRequest(closedTicket.requestId), paid);
    assertMaterialPlanBatchArchiveGate(orphanStore, orphan);
    // A valid-looking legacy header cannot disguise the real v3 paid packet in an orphan raw record.
    const forged = structuredClone(orphan), binding = JSON.parse(forged.rows.material_application_plan_received_outputs[0].binding);
    delete binding.header.plannerInputVersion; forged.rows.material_application_plan_received_outputs[0].binding = JSON.stringify(binding);
    const { hash: _hash, ...body } = forged;
    assert.throws(() => orphanStore.inspectProjectBackup(JSON.stringify({ ...body, hash: hash(body) })), code('INVALID_BACKUP'));
  }
  if (fixtureArchive) writeFileSync(resolve('.local/material-application-plan-rewrite-paid-pending44.json'), snapshot);
  try { restored.restoreProjectBackup(snapshot, { mode: 'import' }); }
  catch (error) { writeFileSync(resolve(`.local/material-application-plan-${fixtureArchive ? 'rewrite' : 'empty'}-paid-pending44.json`), snapshot); throw error; }
  assert.deepEqual(restored.getProjectCapacityUsage(pid).materialApplicationPlanReserved, noReservation, 'local request reservations cannot travel in an archive');
  restored.resumeMaterialApplication(pid, aid);
  const newLease = restored.claimMaterialApplicationPlan(pid, aid, 300000);
  assert.deepEqual(restored.getBillingRequest(closedTicket.requestId), paid);
  assert.deepEqual(restored.getMaterialApplicationPlanReceivedOutput(pid, closedTicket.requestId), raw);
  assert.equal(restored.getMaterialApplicationPlanRecoverableResult(newLease, pending.scope.id), null);
  assert.throws(() => restored.adoptMaterialApplicationPlan(newLease, pending.scope.id, closedTicket.requestId, actual[0].submission), code('MATERIAL_APPLICATION_PLAN_LEASE_LOST'));
  assert.throws(() => restored.beginMaterialApplicationPlanRequest(newLease, pending.scope.id, metadata), code('MATERIAL_APPLICATION_PLAN_PREVIOUS_REQUEST_UNRESOLVED'));
  restored.pauseOwnedMaterialApplicationPlan(newLease, 'probe-complete');

  let catalogReads = 0, credentialReads = 0;
  const offline = createApiMaterialApplicationPlanSession(store, profile, async () => {
    credentialReads++; throw Object.assign(new Error('Synthetic unavailable secret'), { code: 'SECRET_UNAVAILABLE' });
  }, { displayName: 'Planning loopback', connectionRevision: 1, timeoutMs: 15000, leaseMs: 300000,
    async prepareRequest() {
      catalogReads++;
      assert.equal(store.getMaterialApplicationPlanHistory(pid, aid)[0].result?.requestId, closedTicket.requestId,
        'The original local result must be adopted before new-request eligibility is checked');
      throw Object.assign(new Error('Synthetic unavailable catalog'), { code: 'CAT_UNAVAILABLE' });
    } });
  sessions.push(offline);
  const paidRequest = store.getMaterialApplicationPlanRequest(pid, closedTicket.requestId);
  store.resumeMaterialApplication(pid, aid);
  const recovered = await offline.worker.run(pid, aid, AbortSignal.timeout(fixtureArchive ? 300000 : 30000)); await offline.drain();
  assert.equal(recovered.application.status, 'paused'); assert.equal(recovered.application.reason, 'CAT_UNAVAILABLE');
  assert.equal(recovered.progress.completedWork, 1); assert.equal(recovered.progress.usage.totalRequests, initialUsage.totalRequests + 1);
  assert.equal(catalogReads, 1); assert.equal(credentialReads, 0); assert.equal(actual.length, 1);
  assert.deepEqual(store.getMaterialApplicationPlanRequest(pid, closedTicket.requestId), paidRequest);
  assert.deepEqual(store.getMaterialApplicationPlanReceivedOutput(pid, closedTicket.requestId), raw);
  assert.deepEqual(store.getBillingRequest(closedTicket.requestId), paid); assert.deepEqual(official(), before);

  store.resumeMaterialApplication(pid, aid);
  const continued = start(store), result = await continued.worker.run(pid, aid, AbortSignal.timeout(fixtureArchive ? 1500000 : 180000)); await continued.drain();
  assert.deepEqual(errors, []); t.diagnostic(`final status=${result.application.status}, reason=${result.application.reason}`);
  assert.equal(result.progress.checkpoint?.status, 'prepared'); assert.equal(result.progress.pendingScopeId, null);
  assert.deepEqual(store.getProjectCapacityUsage(pid).materialApplicationPlanReserved, noReservation, 'adopted work releases its request allowance');
  const releasedLease = store.claimMaterialApplicationPlan(pid, aid, 300000);
  store.pauseOwnedMaterialApplicationPlan(releasedLease, 'verified-completed-planner-released-lease');
  // A complete checkpoint also needs neither catalog access nor a secret.
  // Reuse the same unavailable factory; its previous failed preparation count
  // must remain unchanged when there is no new scope to purchase.
  store.resumeMaterialApplication(pid, aid);
  const preparedOffline = await offline.worker.run(pid, aid, AbortSignal.timeout(fixtureArchive ? 300000 : 30000)); await offline.drain();
  assert.deepEqual(preparedOffline.progress.checkpoint, result.progress.checkpoint);
  assert.equal(catalogReads, 1); assert.equal(credentialReads, 0);
  assert.equal(preparedOffline.progress.usage.totalRequests, initialUsage.totalRequests + actual.length);
  assert.equal(result.progress.completedWork, actual.length); assert.equal(new Set(actual.map(item => item.scope.id)).size, actual.length, 'paid first scope is recovered without another request');
  assert.equal(result.progress.usage.totalRequests, initialUsage.totalRequests + actual.length);
  assert.equal(result.progress.usage.knownInputTokens, initialUsage.knownInputTokens + actual.length * 120);
  assert.equal(result.progress.usage.knownOutputTokens, initialUsage.knownOutputTokens + actual.length * 30);
  assert.equal(result.progress.usage.pendingRequests, 0); assert.equal(result.progress.usage.unknownRequests, 0);
  assert.deepEqual(official(), before, 'private proposal cannot activate design, revise canon, publish prose or replace the official plan');
  const history = store.getMaterialApplicationPlanHistory(pid, aid);
  for (const work of history) {
    const request = store.getMaterialApplicationPlanRequest(pid, work.result.requestId), bill = store.getBillingRequest(request.id);
    assert.ok(request.delivery); assert.equal(request.outcome.status, 'succeeded'); assert.deepEqual(bill.usage, usage);
    assert.equal(bill.snapshot.subject.scopeHash, work.scope.hash); assert.equal(bill.snapshot.subject.applicationId, aid);
    const retained = store.getMaterialApplicationPlanReceivedOutput(pid, request.id);
    assert.deepEqual(JSON.parse(retained.raw.toolCalls[0].arguments), work.result.submission);
  }
  const actions = new Set(actual.map(item => item.submission.action));
  for (const action of ['acknowledge', 'operations', 'prepare', 'cover', 'finish']) assert.ok(actions.has(action));
  if (fixtureArchive) {
    for (const action of ['read', 'target']) assert.ok(actions.has(action));
    assert.equal(result.progress.checkpoint.targets.length, 1); assert.equal(result.progress.checkpoint.targets[0].scopeEffect, 'rewrite-required');
    assert.deepEqual(result.progress.checkpoint.targets[0].chapters, [2]);
    assert.ok(result.progress.checkpoint.draft.plan.nodes.some(node => node.kind === 'scene' && node.intent.includes('保持完整记忆')));
  }
  // Replaying the completed archive must validate the actual work/result/bill
  // chain without granting any execution lease or replacing the official plan.
  store.pauseMaterialApplication(pid, aid);
  const finalArchive = store.exportProjectBackup(pid), finalRestored = open(); finalRestored.restoreProjectBackup(finalArchive, { mode: 'import' });
  if (process.env.NOVEL_PLAN_ARCHIVE_OUTPUT) writeFileSync(resolve(process.env.NOVEL_PLAN_ARCHIVE_OUTPUT), finalArchive, { flag: 'wx' });
  else if (fixtureArchive) writeFileSync(resolve('.local/material-application-plan-rewrite-complete44.json'), finalArchive);
  assert.deepEqual(finalRestored.getMaterialApplicationPlanProgress(pid, aid).checkpoint, result.progress.checkpoint);
  assert.equal(finalRestored.getMaterialApplication(pid, aid).status, 'paused'); assert.deepEqual(finalRestored.getActivePlan(pid), before.plan);
  const evidence = { mode: fixtureArchive ? 'sealed-rewrite-from' : 'empty-book', requests: actual.length, actions: [...actions],
    initialRequests: initialUsage.totalRequests, finalRequests: result.progress.usage.totalRequests,
    inputTokensAdded: actual.length * 120, outputTokensAdded: actual.length * 30, checkpointHash: result.progress.checkpoint.hash,
    paidPauseRecoveredWithoutRepurchase: true, offlineRecoveryBeforeCatalog: true, preparedCheckpointWithoutCatalog: true,
    recoveryCredentialReads: credentialReads, restoreRetainsPaidEvidenceWithoutOldAdoption: true, officialStateUnchanged: true };
  if (process.env.NOVEL_PLAN_RESULT) writeFileSync(resolve(process.env.NOVEL_PLAN_RESULT), JSON.stringify(evidence, null, 2));
  t.diagnostic(JSON.stringify(evidence));
});

test('material v3 batch waits for successful closed accounting; unknown usage adopts once and stops new purchase', { timeout: 120000 }, async t => {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'material-plan-batch-accounting-'));
  let clock = 2000000; const store = new NovelStore(join(dir, 'project.sqlite'), { now: () => ++clock });
  t.after(() => { store.close(); const child = relative(root, dir); assert.ok(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(dir, { recursive: true, force: true }); });
  const app = await emptyApplication(store), lease = store.claimMaterialApplicationPlan(app.projectId, app.id, 300000);
  const scope = store.prepareMaterialApplicationPlan(lease);
  assert.ok(scope.input.pages.length > 1);
  const submission = { version: 'material-application-plan-submission-v2', scopeHash: scope.hash, action: 'acknowledge', notes: '整批已读。' };
  const originalScope = JSON.stringify(scope);
  const start = async () => {
    let admitted;
    const observer = new ModelInvocationObserver({
      async beforeRequest() { admitted = store.beginMaterialApplicationPlanRequest(lease, scope.id, metadata); return admitted.request.id; },
      async afterRequest(_id, outcome) { store.settleMaterialApplicationPlanRequest(admitted.ticket, outcome); },
      async observeBilling(_id, observation) { store.observeMaterialApplicationPlanRequest(admitted.ticket, observation); },
      async closeRequestAccounting() { store.closeMaterialApplicationPlanRequest(admitted.ticket); },
    });
    await observer.reserve();
    store.recordMaterialApplicationPlanDelivery(admitted.ticket, prepareMaterialApplicationPlanDelivery(admitted.request.binding,
      { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: admitted.packet.text }] }) }));
    return { admitted, observer };
  };
  const first = await start();
  assert.throws(() => store.adoptMaterialApplicationPlan(lease, scope.id, first.admitted.request.id, submission), code('MATERIAL_APPLICATION_PLAN_REQUEST_UNSETTLED'));
  await first.observer.observe({ source: 'response-usage', usage });
  await first.observer.settle({ status: 'failed', usage, errorCode: 'PROVIDER_ERROR' }); await first.observer.closeAccounting();
  assert.throws(() => store.adoptMaterialApplicationPlan(lease, scope.id, first.admitted.request.id, submission), code('MATERIAL_APPLICATION_PLAN_REQUEST_UNSETTLED'));
  assert.equal(store.getMaterialApplicationPlanProgress(app.projectId, app.id).completedWork, 0);
  assert.equal(JSON.stringify(store.prepareMaterialApplicationPlan(lease)), originalScope);
  const second = await start();
  store.recordMaterialApplicationPlanReceivedOutput(second.admitted.ticket, { protocol: 'openai-completions', terminal: 'tool_calls', text: '',
    toolCalls: [{ id: 'batch-ack', name: scope.toolName, arguments: JSON.stringify(submission) }] });
  await second.observer.settle({ status: 'succeeded', usage: { status: 'unknown' }, errorCode: null });
  assert.throws(() => store.adoptMaterialApplicationPlan(lease, scope.id, second.admitted.request.id, submission), code('MATERIAL_APPLICATION_PLAN_ACCOUNTING_OPEN'));
  assert.equal(store.getMaterialApplicationPlanProgress(app.projectId, app.id).completedWork, 0);
  await second.observer.closeAccounting();
  const result = store.adoptMaterialApplicationPlan(lease, scope.id, second.admitted.request.id, submission);
  assert.deepEqual(store.adoptMaterialApplicationPlan(lease, scope.id, second.admitted.request.id, submission), result);
  const progress = store.getMaterialApplicationPlanProgress(app.projectId, app.id);
  assert.equal(progress.completedWork, 1); assert.equal(progress.usage.unknownRequests, 1);
  const next = store.prepareMaterialApplicationPlan(lease);
  for (const page of next.input.pages) {
    const previous = scope.input.pages.find(item => item.id === page.id);
    if (previous) assert.equal(page.start, previous.end, 'the whole successful batch advances every delivered page');
  }
  assert.throws(() => store.beginMaterialApplicationPlanRequest(lease, next.id, metadata), code('MODEL_BUDGET_EXCEEDED'));
  assert.equal(store.getMaterialApplicationPlanProgress(app.projectId, app.id).usage.totalRequests, progress.usage.totalRequests);
});
