import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { MaterialApplicationPlanWorker } from '../dist/agent/material-application-plan-worker.js';
import { ModelInvocationObserver } from '../dist/agent/model-invocation-observer.js';
import { materialApplicationPlanOperation } from '../dist/agent/material-application-plan-provider.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { validateMaterialApplicationAdoption } from '../dist/creation/material-application-adoption.js';
import { MaterialApplicationPlanPersistence } from '../dist/creation/material-application-plan-persistence.js';
import { receiveWork, runControlledWriter } from './helpers/book-repair-work-fixture.mjs';
import { plannerResponder } from './helpers/material-update-http-fixture.mjs';
import { rewritePlan as rewriteArchive, sealedImpact as topologyArchive } from './helpers/material-recordings.mjs';

const root = resolve('.local/test-data');
const rewriteArchiveHash = '8e4a5169ccecd1167dd7f6f56f08d9676629cf74820f073f900c571222bcc382';
const checkpointHash = 'c9a80c6107937cd48c2475bcb237011ab59b3c31a34994dcd233dc7dcd42e44c';
// Optional local acceptance input, not a dependency of the ordinary suite.
const topologyArchiveHash = 'eff0cb99981deb3ae1e535d6c797b8c3b6fb79efd91157f647396ae6f6d07df7';
const code = expected => error => error?.code === expected;
const expectation = application => ({ fence: application.fence, restorationGeneration: application.restorationGeneration });

test('material structural adoption distinguishes output count, direct publication and retained legacy semantics', () => {
  // Pure shape validation; these values are not a paid checkpoint or execution authority.
  const parentRef = { revision: 1, hash: hash('parent'), inputHash: hash('input') };
  const candidateRef = { version: 'creation-updated-design-ref-v1', taskId: 'material-parent', hash: hash('candidate'), inputHash: hash('candidate-input') };
  const source = { version: 'material-application-source-v2', applicationHash: hash('application'), candidateRef, parentRef,
    scope: { kind: 'rewrite-from', chapter: 2 }, sourceBasis: { projectId: 'project', designHash: parentRef.hash, inputHash: parentRef.inputHash,
      canonHash: hash('canon'), manuscriptHash: hash('manuscript'), planHash: hash('old-plan') }, policyHash: hash('policy'),
    planRef: { id: 'plan', revision: 1, hash: hash('old-plan') }, canonRevision: 6, chapterCount: 6, restorationGeneration: 0, publicationId: null };
  const body = { version: 'material-application-adoption-v2', projectId: 'project', applicationId: 'application', parentTaskId: 'material-parent',
    applicationHash: source.applicationHash, evidenceHash: hash('evidence'), checkpointHash: hash('checkpoint'), workHash: hash('work'), draftHash: hash('draft'),
    candidateRef, parentRef, source, initialPlan: { id: 'plan', revision: 2, hash: hash('new-plan') }, writerJobId: 'writer', createdAt: 1,
    structure: { preparationId: 'preparation', manifestHash: hash('manifest'), outputCount: 2, finalChapterCount: 3, execution: 'writer' } };
  const signed = value => ({ ...value, hash: hash(value) });
  assert.doesNotThrow(() => validateMaterialApplicationAdoption(signed(body)));
  const zero = { ...body, writerJobId: null, structure: { ...body.structure, outputCount: 0, finalChapterCount: 1, execution: 'direct-publication' } };
  assert.doesNotThrow(() => validateMaterialApplicationAdoption(signed(zero)));
  for (const mutate of [v => { v.structure.finalChapterCount = 6; }, v => { v.writerJobId = null; },
    v => { v.structure.execution = 'direct-publication'; }, v => { v.version = 'material-application-adoption-v1'; },
    v => { delete v.structure; }]) {
    const value = structuredClone(body); mutate(value); assert.throws(() => validateMaterialApplicationAdoption(signed(value)));
  }
  assert.throws(() => validateMaterialApplicationAdoption(signed({ ...zero, writerJobId: 'dummy-writer' })));
  const { structure: _structure, ...legacy } = body; legacy.version = 'material-application-adoption-v1';
  assert.doesNotThrow(() => validateMaterialApplicationAdoption(signed(legacy)));
  assert.throws(() => validateMaterialApplicationAdoption(signed({ ...legacy, writerJobId: null })));
});

test('historical planner mode rejects every mutation before acquiring host or accounting authority', () => {
  const unavailable = new Proxy({}, { get() { assert.fail('Historical mutations must fail before touching host or database authority.'); } });
  const historical = new MaterialApplicationPlanPersistence(unavailable, unavailable, 'archive');
  for (const [method, args] of [['claim', ['project', 'application']], ['heartbeat', [{}]], ['pauseLease', [{}, 'stop']],
    ['prepare', [{}]], ['beginRequest', [{}, {}]], ['recordDelivery', [{}, {}]], ['receiveRaw', [{}, {}]],
    ['observe', [{}, {}]], ['settle', [{}, {}]], ['close', [{}]], ['adopt', [{}, 'request', {}]]])
    assert.throws(() => historical[method](...args), code('MATERIAL_APPLICATION_PLAN_READ_ONLY'));
});

/** Reuse the recorded, actual Pi/HTTP evidence unchanged. Never
 * synthesize a review result, planning checkpoint, request or paid history. */
function recordedRewrite(t, beforePlanning = false) {
  const inputPath = beforePlanning ? resolve(topologyArchive) : rewriteArchive;
  const expectedHash = beforePlanning ? topologyArchiveHash : rewriteArchiveHash;
  const bytes = readFileSync(inputPath);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expectedHash);
  const archive = JSON.parse(bytes.toString('utf8'));
  assert.equal(archive.schema, beforePlanning ? 43 : 44); assert.equal(archive.rows.book_review_requests.length, 85);
  assert.equal(archive.rows.material_application_plan_work?.length ?? 0, beforePlanning ? 0 : 21);
  assert.equal(archive.rows.billing_requests.length, beforePlanning ? 90 : 111);
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'material-application-adoption-')), stores = [];
  let now = 2000000;
  const open = () => {
    const store = new NovelStore(join(directory, `project-${stores.length}.sqlite`), { now: () => ++now });
    stores.push(store); return store;
  };
  t.after(() => {
    for (const store of stores) store.close();
    const child = relative(root, directory); assert(child && !child.startsWith('..') && !isAbsolute(child));
    if (process.env.NOVEL_ADOPTION_KEEP) t.diagnostic(`Retained actual adoption databases: ${directory}`);
    else rmSync(directory, { recursive: true, force: true });
    assert.equal(createHash('sha256').update(readFileSync(inputPath)).digest('hex'), expectedHash);
  });
  const store = open(); store.restoreProjectBackup(bytes.toString('utf8'), { mode: 'import' });
  const projectId = archive.projectId, applicationId = archive.rows.material_applications[0].id;
  const checkpoint = store.getMaterialApplicationPlanProgress(projectId, applicationId).checkpoint;
  if (beforePlanning) assert.equal(checkpoint, null);
  else {
    assert.equal(checkpoint?.status, 'prepared'); assert.equal(checkpoint.hash, checkpointHash);
    assert.deepEqual(checkpoint.targets.map(target => target.chapters), [[2]]);
  }
  return { store, open, projectId, applicationId, checkpoint, directory };
}

function official(f) {
  return { creation: f.store.getProjectCreation(f.projectId), canon: f.store.getCanon(f.projectId),
    manuscript: f.store.listAccepted(f.projectId), plan: f.store.getActivePlan(f.projectId) };
}
function ledger(f) {
  const rows = []; let cursor;
  do {
    const page = f.store.listBillingRequests({ projectId: f.projectId, limit: 50, ...(cursor ? { cursor } : {}) });
    rows.push(...page.rows.map(row => f.store.getBillingRequest(row.id))); cursor = page.nextCursor;
  } while (cursor);
  return rows;
}
function traceWriterErrors(store) {
  const errors = [];
  for (const name of ['getBookRepairWritingContext', 'beginCanonReadScope', 'saveRevisionChapterPlan', 'startBookRepairWork',
    'prepareNextBookRepairWork', 'saveBookRepairWork', 'materializeBookRepairWork', 'commitCandidate']) {
    const original = store[name].bind(store);
    store[name] = (...args) => { try { return original(...args); } catch (error) {
      errors.push({ method: name, code: error?.code ?? null, message: error?.message ?? String(error) }); throw error;
    } };
  }
  return errors;
}

/** Amend only the responder's actually received plan documents. Removing a
 * scene also requires reading and explicitly replacing its incident links. */
function splitSceneResponder() {
  const respond = plannerResponder(), documents = new Map(), linkIds = new Set(); let linksComplete = false;
  return scope => {
    const input = scope.input, page = input.page;
    if (page) {
      const current = documents.get(page.id) ?? { points: [], value: null };
      assert.equal(page.start, current.points.length); current.points.push(...page.text);
      if (page.end === page.total) current.value = JSON.parse(current.points.join(''));
      documents.set(page.id, current);
    }
    const submission = respond(scope);
    if (submission.action !== 'operations' || input.request.basis.mode !== 'rewrite-from') return submission;
    const read = query => ({ version: submission.version, scopeHash: submission.scopeHash, action: 'read', notes: submission.notes, query });
    if (input.catalog?.query.category === 'plan-link') {
      for (const item of input.catalog.items) linkIds.add(item.id);
      if (input.catalog.nextOffset !== null) return read({ kind: 'catalog', category: 'plan-link', offset: input.catalog.nextOffset });
      linksComplete = true;
    }
    if (!linksComplete) return read({ kind: 'catalog', category: 'plan-link', offset: 0 });
    const unread = [...linkIds].find(id => !documents.get(id)?.value);
    if (unread) return read({ kind: 'document', id: unread, start: documents.get(unread)?.points.length ?? 0 });
    assert.equal(submission.patch.upsertNodes.length, 1);
    const { node: old, expectedHash } = submission.patch.upsertNodes[0];
    const first = { ...old, id: 'split-discovery', order: 0, title: '发现投递差异', intent: '医生完整回忆两次投递，发现日期矛盾。', intendedChange: '找出需要核对的日期。' };
    const second = { ...old, id: 'split-verification', order: 1, title: '核对投递簿', intent: '邮差根据医生指出的日期核对签收簿。', intendedChange: '确认第二封信曾被压下一夜。' };
    const incident = [...linkIds].map(id => documents.get(id).value).filter(link => link.from === old.id || link.to === old.id);
    assert(incident.length > 0, 'The recorded source exercises an explicit incident-edge replacement');
    return { ...submission, patch: {
      upsertNodes: [first, second].map(node => ({ node, expectedHash: null })), removeNodes: [{ id: old.id, expectedHash }],
      removeLinks: incident.map(link => ({ link, expectedHash: hash(link) })),
      addLinks: [...incident.map(link => ({ ...link, from: link.from === old.id ? second.id : link.from, to: link.to === old.id ? first.id : link.to })),
        { from: first.id, to: second.id, relation: 'causes' }],
    } };
  };
}

test('opt-in recorded material suffix scene split reaches writer review and atomic publication', {
  timeout: 1800000,
  skip: !topologyArchive && 'Set NOVEL_MATERIAL_ARCHIVE_DIR or NOVEL_MATERIAL_TOPOLOGY_ARCHIVE to replay sealed-schema43.json.',
}, async t => {
  const started = Date.now(), f = recordedRewrite(t, true), pid = f.projectId, aid = f.applicationId;
  const before = official(f), historicalBills = ledger(f), historicalIds = historicalBills.map(row => row.id);
  const application = f.store.resumeMaterialApplication(pid, aid), respond = splitSceneResponder(), planned = [], errors = [];
  const metadata = { connectionId: application.header.parent.connectionId, modelId: 'fixture-model', protocol: 'openai-completions',
    billing: { source: 'custom-api', mode: 'api', displayName: 'Offline topology fixture', revision: 1 } };
  const usage = { status: 'known', inputTokens: 120, outputTokens: 30, cachedInputTokens: null, reasoningTokens: null };
  const planner = new MaterialApplicationPlanWorker(f.store, { metadata, leaseMs: 300000,
    createProvider(scope, hooks, validate) {
      const operation = materialApplicationPlanOperation(scope, validate);
      return { async assess(current, signal) {
        signal.throwIfAborted(); const observer = new ModelInvocationObserver(hooks), requestId = await observer.reserve();
        const packet = operation.packet(current);
        await hooks.recordDelivery(requestId, packet, { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: packet.text }] }) });
        const submission = respond(JSON.parse(packet.text).scope);
        await hooks.receiveRaw(requestId, { protocol: 'openai-completions', terminal: 'tool_calls', text: '',
          toolCalls: [{ id: `topology-${current.ordinal}`, name: operation.toolName, arguments: JSON.stringify(submission) }] });
        await observer.observe({ source: 'response-usage', usage });
        await observer.settle({ status: 'succeeded', usage, errorCode: null }); await observer.closeAccounting();
        await hooks.closeRequestOutput(requestId);
        try { operation.validateSubmission(submission, current); } catch (error) { errors.push({ stage: current.input.stage, code: error.code, message: error.message }); throw error; }
        planned.push({ requestId, action: submission.action, stage: current.input.stage });
        writeFileSync(join(f.directory, 'topology-progress.json'), JSON.stringify({ stage: 'planning', requests: planned.length, action: submission.action, elapsedMs: Date.now() - started }));
        return { requestId, submission };
      }, async drain() {} };
    } });
  const prepared = await planner.run(pid, aid, AbortSignal.timeout(1200000));
  const diagnostic = `${prepared.application.reason}: ${JSON.stringify(errors)}`;
  assert.equal(prepared.progress.checkpoint?.status, 'prepared', diagnostic);
  // An interrupted worker can persist its checkpoint before pausing. Surface
  // that pause here instead of reporting a later apply as an ownership error.
  assert.equal(prepared.application.status, 'running', diagnostic);
  assert.deepEqual(official(f), before); assert.deepEqual(historicalIds.map(id => f.store.getBillingRequest(id)), historicalBills);
  const checkpoint = prepared.progress.checkpoint, oldScene = before.plan.nodes.find(node => node.kind === 'scene' && node.parentId === 'chapter-2');
  const scenes = checkpoint.draft.plan.nodes.filter(node => node.kind === 'scene' && node.parentId === 'chapter-2').sort((a, b) => a.order - b.order);
  assert.equal(scenes.length, 2); assert(scenes.every(scene => scene.id !== oldScene.id));
  assert(!checkpoint.draft.plan.nodes.some(node => node.id === oldScene.id));
  assert(checkpoint.draft.plan.links.some(link => link.from === scenes[0].id && link.to === scenes[1].id && link.relation === 'causes'));
  const topology = plan => ({ nodes: plan.nodes.map(({ id, kind, parentId, order, chapter }) => ({ id, kind, parentId, order, ...(chapter === undefined ? {} : { chapter }) })), links: plan.links });
  const current = f.store.getMaterialApplication(pid, aid), applied = f.store.applyMaterialApplication(pid, aid, expectation(current));
  assert(applied.job); f.child = applied.job; f.project = f.store.getProject(pid); f.workMetadata = metadata;
  assert.deepEqual(f.store.getRunPlan(pid, f.child.id).nodes, checkpoint.draft.plan.nodes);
  assert.deepEqual(f.store.getRunPlan(pid, f.child.id).links, checkpoint.draft.plan.links);
  assert.deepEqual(official(f), before); assert.equal(f.child.targetChapters, 1);
  const writerErrors = traceWriterErrors(f.store), replanInputs = [], reviewKinds = [], work = [];
  const revisedText = '医生把两封信并排放在诊室的桌上。她完整记得两次投递，指出第二封信的日期不对。\n\n邮差取来签收簿，沿着医生指明的一行重新核对，终于承认第二封信被他压了一夜。';
  let changed = false;
  const writer = new ChapterWorker(f.store, lease => {
    f.lease = lease; const provider = new FixtureProvider(), replan = provider.replan.bind(provider), review = provider.review.bind(provider);
    provider.replan = async (input, signal) => {
      assert.deepEqual(input.replanning.current.scenes.map(scene => scene.id), scenes.map(scene => scene.id));
      assert.deepEqual(official(f), before); replanInputs.push(input); return replan(input, signal);
    };
    provider.review = async (input, candidate, kind, signal) => {
      assert.deepEqual(JSON.parse(input.narrative.text).scenes.map(scene => scene.sceneId), scenes.map(scene => scene.id));
      assert.equal(candidate.text, revisedText); assert.deepEqual(official(f), before); reviewKinds.push(kind);
      return review(input, candidate, kind, signal);
    };
    provider.repairWork = async input => {
      assert.deepEqual(official(f), before); assert.equal(input.scope.parent.adoptionHash, applied.adoption.hash);
      const overrides = input.scope.stage === 'apply' && !changed ? (changed = true, { status: 'changed', revisedText }) : {};
      const received = receiveWork(f, input, { overrides }); work.push({ stage: input.scope.stage, requestId: received.requestId });
      writeFileSync(join(f.directory, 'topology-progress.json'), JSON.stringify({ stage: input.scope.stage, requests: planned.length + work.length, elapsedMs: Date.now() - started }));
      return received;
    };
    return provider;
  });
  const completed = await writer.run(pid, f.child.id, { providerTimeoutMs: 180000 });
  assert.equal(completed.status, 'completed', `${completed.reason}: ${JSON.stringify(writerErrors)}`);
  assert.equal(replanInputs.length, 1); assert.deepEqual(reviewKinds.sort(), ['continuity', 'state']);
  assert(work.some(row => row.stage === 'apply')); assert(work.some(row => row.stage === 'verify'));
  const final = official(f), publication = f.store.getMaterialApplicationAdoption(pid, aid);
  assert.equal(f.store.getMaterialApplication(pid, aid).status, 'applied'); assert(publication.publication);
  assert.deepEqual(final.manuscript[0], before.manuscript[0]); assert.equal(final.manuscript.length, before.manuscript.length);
  assert.equal(final.manuscript[1].text, revisedText); assert.notEqual(final.manuscript[1].candidateId, before.manuscript[1].candidateId);
  assert.deepEqual(topology(final.plan), topology(checkpoint.draft.plan));
  assert.deepEqual(final.plan.nodes.find(node => node.id === 'scene-1'), before.plan.nodes.find(node => node.id === 'scene-1'));
  assert.deepEqual(f.store.getCandidate(pid, before.manuscript[1].candidateId).text, before.manuscript[1].text);
  assert.deepEqual(historicalIds.map(id => f.store.getBillingRequest(id)), historicalBills);
  const finalBills = ledger(f);
  assert.equal(finalBills.length, historicalBills.length + planned.length + work.length);
  assert.equal(f.store.getMaterialApplication(pid, aid).usage.totalRequests, finalBills.length);
  assert(finalBills.every(row => row.status === 'succeeded'));
  const result = { mode: 'offline-controlled-topology-acceptance', sourceHash: topologyArchiveHash, projectId: pid, applicationId: aid,
    writerJobId: f.child.id, removedSceneId: oldScene.id, addedSceneIds: scenes.map(scene => scene.id), checkpointHash: checkpoint.hash,
    originalRequests: historicalBills.length, newPlanningRequests: planned.length, newWorkRequests: work.length,
    replanCalls: replanInputs.length, reviewKinds, status: 'applied', unchangedChapterCount: final.manuscript.length,
    durationMs: Date.now() - started, limitations: 'Controlled offline model responses; no external account, literary quality, or chapter-count change validation.' };
  writeFileSync(join(f.directory, 'topology-result.json'), JSON.stringify(result, null, 2)); t.diagnostic(JSON.stringify(result));
});

test('recorded material plan adoption creates one isolated suffix writer with current authority and inherited budget', {
  timeout: 600000,
  skip: !rewriteArchive && 'Set NOVEL_MATERIAL_ARCHIVE_DIR to replay material-application-plan-rewrite-complete44.json.',
}, t => {
  const f = recordedRewrite(t), { store, projectId: pid, applicationId: aid } = f;
  const before = official(f), bills = ledger(f), jobs = store.listJobs(pid);
  assert.equal(before.manuscript.length, 2); assert.equal(bills.length, 111);
  assert.equal(store.getMaterialApplicationAdoption(pid, aid), null);
  const restored = store.getMaterialApplication(pid, aid), stale = expectation(restored);
  const application = store.resumeMaterialApplication(pid, aid), expected = expectation(application);
  assert.notDeepEqual(expected, stale);
  assert.throws(() => store.applyMaterialApplication(pid, aid, stale), code('MATERIAL_APPLICATION_OWNER_CHANGED'));
  assert.equal(store.getMaterialApplicationAdoption(pid, aid), null);
  assert.deepEqual(store.listJobs(pid), jobs); assert.deepEqual(official(f), before);

  const applied = store.applyMaterialApplication(pid, aid, expected), job = applied.job;
  assert.ok(applied.adoption); assert.ok(job); assert.equal(job.kind, 'revision');
  assert.equal(job.startChapter, 2); assert.equal(job.targetChapters, 1);
  assert.equal(job.completedChapters, 0); assert.equal(job.revision.status, 'staging');
  assert.equal(store.getJobConnectionId(pid, job.id), application.header.parent.connectionId);
  assert.deepEqual(store.getModelBudget(pid, job.id), application.header.parent.policy.budget);
  assert.deepEqual(store.getRunCreativeDesign(pid, job.id).ref, application.header.candidateRef);
  const runPlan = store.getRunPlan(pid, job.id);
  assert.deepEqual(runPlan.creationRef, application.header.candidateRef);
  assert.deepEqual(runPlan.nodes, f.checkpoint.draft.plan.nodes); assert.deepEqual(runPlan.links, f.checkpoint.draft.plan.links);
  const run = store.getRunSnapshot(pid, job.id);
  assert.equal(run.project.acceptedChapterCount, 1); assert.equal(run.canon.revision, before.manuscript[0].canonRevision);
  assert.deepEqual(run.accepted, before.manuscript.slice(0, 1));
  assert.equal(store.getRunAcceptedRevision(pid, job.id, before.manuscript[1].candidateId), undefined);
  assert.equal(run.revision.original.candidateId, before.manuscript[1].candidateId);
  assert.deepEqual(official(f), before, 'starting the writer cannot publish the candidate design, plan or prose');
  assert.deepEqual(store.getMaterialApplicationAdoption(pid, aid), { adoption: applied.adoption, publication: null });

  const retried = store.applyMaterialApplication(pid, aid, expected);
  assert.deepEqual(retried.adoption, applied.adoption); assert.equal(retried.job.id, job.id);
  assert.equal(store.listJobs(pid).length, jobs.length + 1); assert.deepEqual(ledger(f), bills);
  assert.equal(store.getMaterialApplication(pid, aid).usage.totalRequests, 111);
  const writing = store.getMaterialApplication(pid, aid);
  assert.equal(writing.phase, 'writing'); assert.equal(writing.status, 'running'); assert.equal(writing.publication, null);
  assert.throws(() => store.claimMaterialApplicationPlan(pid, aid), code('MATERIAL_APPLICATION_PLAN_ALREADY_ADOPTED'));
  assert.deepEqual(store.getMaterialApplicationHistory(pid, aid).map(step => [step.ordinal, step.kind]), [[0, 'review'], [1, 'write']]);
  const oldWriter = store.claimJob(pid, job.id), paused = store.pauseMaterialApplication(pid, aid, 'Controlled adoption pause.', expectation(writing));
  assert.equal(paused.status, 'paused'); assert.equal(store.getJob(pid, job.id).status, 'paused');
  assert.equal(store.getJob(pid, job.id).leaseToken, null);
  assert.throws(() => store.heartbeat(oldWriter), code('LEASE_LOST'));
  const resumed = store.resumeMaterialApplication(pid, aid, expectation(paused));
  assert.equal(resumed.phase, 'writing'); assert.equal(resumed.status, 'running'); assert.equal(store.getJob(pid, job.id).status, 'queued');
  assert.deepEqual(ledger(f), bills); assert.deepEqual(official(f), before);

  store.cancelMaterialApplication(pid, aid, expectation(resumed));
  assert.equal(store.getMaterialApplication(pid, aid).status, 'cancelled');
  assert.equal(store.getJob(pid, job.id).revision.status, 'discarded');
  assert.deepEqual(official(f), before, 'cancelling an uncompleted rewrite cannot switch any official content');
  assert.equal(store.getMaterialApplicationAdoption(pid, aid).publication, null);
  assert.deepEqual(ledger(f), bills);
});

test('recorded material rewrite applies real page work, resumes before verification and publishes before a second update', {
  timeout: 1800000,
  skip: !rewriteArchive && 'Set NOVEL_MATERIAL_ARCHIVE_DIR to replay material-application-plan-rewrite-complete44.json.',
}, async t => {
  const f = recordedRewrite(t), pid = f.projectId, aid = f.applicationId;
  const before = official(f), initialBills = ledger(f);
  const application = f.store.resumeMaterialApplication(pid, aid);
  const applied = f.store.applyMaterialApplication(pid, aid, expectation(application)); assert(applied.job);
  f.child = applied.job; f.project = f.store.getProject(pid);
  const errors = traceWriterErrors(f.store);
  f.workMetadata = { connectionId: application.header.parent.connectionId, modelId: 'fixture-model', protocol: 'openai-completions' };
  const rewrittenText = '医生把两封信并排放在诊室的桌上。她没有失去任何记忆，逐一说出两次投递的日期。邮差核对了签收簿，承认第二封信被他压了一夜。她请他留下，重新讲清那一晚的经过。';
  const stop = new AbortController(); let changed = false, unverified = null;
  const first = await runControlledWriter(f, {
    workerOptions: { signal: stop.signal, timeoutMs: 180000 },
    overrides(input) {
      assert.equal(input.scope.parent.version, 'material-application-repair-v1');
      assert.equal(input.scope.parent.adoptionHash, applied.adoption.hash);
      assert.equal(input.scope.parent.checkpointHash, checkpointHash);
      if (input.scope.stage === 'apply' && !changed) { changed = true; return { status: 'changed', revisedText: rewrittenText }; }
      return {};
    },
    before(input) {
      writeFileSync(join(f.directory, 'progress.json'), JSON.stringify({ stage: input.scope.stage, targetIndex: input.scope.assignment.targetIndex,
        pageIndex: input.scope.document.page.index, time: Date.now() }));
      assert.deepEqual(official(f), before, 'page work and candidate checks must not publish an incomplete suffix');
      if (input.scope.stage !== 'verify') return;
      unverified = input;
      assert.equal(f.store.getCandidate(pid, input.scope.currentCandidateId).text, rewrittenText);
      assert.throws(() => f.store.commitCandidate(f.lease, { candidateId: input.scope.currentCandidateId,
        operationId: 'cannot-publish-before-all-verification' }), code('BOOK_REPAIR_WORK_INCOMPLETE'));
      stop.abort(new Error('Controlled stop before verification purchase.')); throw stop.signal.reason;
    },
  });
  assert.equal(first.result.status, 'paused', `${first.result.reason}: ${JSON.stringify(errors)}`); assert(changed); assert(unverified);
  assert(first.sent.length > 0); assert(first.sent.every(call => call.input.scope.stage === 'apply'));
  assert.deepEqual(official(f), before); assert.equal(f.store.getMaterialApplicationAdoption(pid, aid).publication, null);
  const paidBeforeRestore = ledger(f), oldLease = f.lease;
  assert.equal(paidBeforeRestore.length, initialBills.length + first.sent.length);
  assert.equal(f.store.getMaterialApplication(pid, aid).usage.totalRequests, paidBeforeRestore.length);

  const pendingArchive = f.store.exportProjectBackup(pid);
  writeFileSync(join(f.directory, 'pending-verification45.json'), pendingArchive, { flag: 'wx' });
  const restored = f.open(); restored.restoreProjectBackup(pendingArchive, { mode: 'import' }); f.store = restored;
  const restoredErrors = traceWriterErrors(f.store);
  assert.deepEqual(official(f), before); assert.deepEqual(ledger(f), paidBeforeRestore);
  const restoredApplication = f.store.getMaterialApplication(pid, aid);
  assert.equal(restoredApplication.status, 'paused'); assert.equal(restoredApplication.phase, 'writing');
  assert.throws(() => f.store.heartbeat(oldLease), code('LEASE_LOST'));
  assert.equal(f.store.getJobRecovery(pid, applied.job.id).needsConfiguration, true);
  assert.throws(() => f.store.configureRestoredJob(pid, applied.job.id, { expectedFence: f.store.getJob(pid, applied.job.id).fence,
    connectionId: 'different-restored-connection', mcpBindings: [] }), code('MATERIAL_APPLICATION_CONNECTION_FIXED'));
  f.store.configureRestoredJob(pid, applied.job.id, { expectedFence: f.store.getJob(pid, applied.job.id).fence,
    connectionId: application.header.parent.connectionId, mcpBindings: [] });
  f.store.resumeMaterialApplication(pid, aid, expectation(restoredApplication));
  f.child = f.store.getJob(pid, applied.job.id); f.project = f.store.getProject(pid);
  let verificationPages = 0;
  const completed = await runControlledWriter(f, { workerOptions: { timeoutMs: 180000 }, before(input) {
    writeFileSync(join(f.directory, 'progress.json'), JSON.stringify({ stage: input.scope.stage, targetIndex: input.scope.assignment.targetIndex,
      pageIndex: input.scope.document.page.index, time: Date.now() }));
    assert.equal(input.scope.stage, 'verify', 'closed paid apply work must resume without purchase or regeneration');
    assert.equal(input.scope.currentCandidateId, unverified.scope.currentCandidateId);
    assert.equal(input.scope.scratch.text, rewrittenText);
    assert.deepEqual(official(f), before); verificationPages++;
  } });
  assert.equal(completed.result.status, 'completed', `${completed.result.reason}: ${JSON.stringify(restoredErrors)}`);
  assert(verificationPages > 0); assert.equal(completed.sent.length, verificationPages);
  const publication = f.store.getMaterialApplicationAdoption(pid, aid);
  assert.deepEqual(publication.adoption, applied.adoption); assert(publication.publication);
  const final = f.store.getMaterialApplication(pid, aid);
  assert.equal(final.status, 'applied'); assert.equal(final.phase, 'applied');
  assert.deepEqual(final.publication, publication.publication);
  const accepted = f.store.listAccepted(pid);
  assert.deepEqual(accepted[0], before.manuscript[0]); assert.equal(accepted.length, before.manuscript.length);
  assert.equal(accepted[1].text, rewrittenText); assert.notEqual(accepted[1].candidateId, before.manuscript[1].candidateId);
  assert.equal(f.store.getJob(pid, applied.job.id).revision.status, 'published');
  assert.deepEqual(f.store.getActivePlan(pid).creationRef, applied.adoption.candidateRef);
  assert.equal(f.store.getRunCreativeDesign(pid, applied.job.id).ref.hash, applied.adoption.candidateRef.hash);
  const finalBills = ledger(f);
  assert.equal(finalBills.length, initialBills.length + first.sent.length + completed.sent.length);
  assert.equal(final.usage.totalRequests, finalBills.length); assert.equal(final.usage.pendingRequests, 0);
  assert.equal(f.store.getModelUsage(pid, applied.job.id).totalRequests, first.sent.length + completed.sent.length);
  assert(finalBills.every(bill => bill.status !== 'pending'));

  const publishedArchive = f.store.exportProjectBackup(pid);
  writeFileSync(join(f.directory, 'published45.json'), publishedArchive, { flag: 'wx' });
  if (process.env.NOVEL_ADOPTION_ARCHIVE_OUTPUT) writeFileSync(resolve(process.env.NOVEL_ADOPTION_ARCHIVE_OUTPUT), publishedArchive, { flag: 'wx' });
  const publishedRestore = f.open(); publishedRestore.restoreProjectBackup(publishedArchive, { mode: 'import' });
  const imported = publishedRestore.getMaterialApplication(pid, aid);
  assert.equal(imported.status, 'applied'); assert.equal(imported.phase, 'applied'); assert.deepEqual(imported.publication, publication.publication);
  assert.deepEqual(publishedRestore.listAccepted(pid), accepted);

  const material = f.store.saveMaterial(pid, { filename: '第二次作者要求.md', title: '后续投递', sourceNote: '作者输入', format: 'md', encoding: 'utf-8',
    purpose: 'requirement', selected: true, hidden: false, rawBase64: Buffer.from('此后的投递都由医生与邮差共同核对日期。').toString('base64') });
  const input = f.store.prepareMaterialUpdateInput(pid, { changes: [{ kind: 'add', source: {
    materialId: material.materialId, version: material.version, hash: material.hash } }], intent: '将共同核对日期延伸到后续情节。', scope: { kind: 'future-only' } });
  assert.deepEqual(input.parent, applied.adoption.candidateRef);
  const second = f.store.createMaterialUpdateTask(pid, { requestId: 'actual-second-update-after-publication', input,
    connectionId: application.header.parent.connectionId, budget: { maxRequests: 20, unknownUsagePolicy: 'stop' } });
  assert.notEqual(second.id, application.parentTaskId);
  assert.equal(f.store.getMaterialUpdateTask(pid, application.parentTaskId).status, 'ready');
  assert.deepEqual(ledger(f), finalBills, 'starting the next material task cannot fabricate model usage');
  t.diagnostic(JSON.stringify({ phase: 'published', projectId: pid, applicationId: aid, writerJobId: applied.job.id,
    applyCalls: first.sent.length, verifyCalls: completed.sent.length, originalCalls: initialBills.length,
    totalCalls: finalBills.length, archive: join(f.directory, 'published45.json'),
    archiveHash: createHash('sha256').update(publishedArchive).digest('hex'), secondTaskId: second.id }));
});
