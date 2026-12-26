import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import sharp from 'sharp';
import { NovelStore } from '../dist/core/store.js';
import { imageBytesHash } from '../dist/images/domain.js';
import { creationContext } from '../dist/creation/persistence.js';
import { prepareGeneratedImage, prepareImageReviewDelivery } from '../dist/images/admission.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { ImageConnectionStore } from '../dist/app/image-connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { confirmUnboundActors } from './helpers/confirm-unbound-actors.mjs';
import { startAuthorPlanRead } from './helpers/plan-read-fixture.mjs';

const policy = { maxBriefRequests: 3, maxGenerationRequests: 1, maxReviewRequests: 1, autoAdopt: false };
const success = { status: 'succeeded', usage: { status: 'unknown' }, errorCode: null };
const metadata = stage => ({ connectionId: 'fixture', modelId: 'fixture', protocol: stage === 'generate' ? 'openai-images' : 'openai-completions',
  billing: { source: 'custom-api', mode: 'api', displayName: '图片目标机制夹具', revision: 1 } });
function fixture(t, { disk = false } = {}) {
  const root = resolve('.test-runs');
  if (disk) mkdirSync(root, { recursive: true });
  const directory = disk ? mkdtempSync(join(root, 'image-target-')) : null;
  const f = { now: 10_000, directory }, store = f.store = new NovelStore(directory ? join(directory, 'novel.sqlite') : ':memory:', { now: () => f.now });
  f.project = store.createProject({ title: '雨窗', brief: '仅验证图片目标与版本机制。', genres: ['悬疑'] });
  f.makeTask = target => store.createImageTask(f.project.id, { target, intent: '画面宁静', references: [], policy });
  t.after(() => { store.close(); if (directory) { const child = relative(root, directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); } });
  return f;
}
function nodes(count) {
  const result = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '雨窗', intent: '寻找钥匙' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '第一卷', intent: '确认去向' }];
  for (let chapter = 1; chapter <= count; chapter++) result.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: `第${chapter}章`, intent: '查证', targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '窗边', intent: '查看钥匙', storyTime: chapter,
      actors: [{ id: '林舟', desire: '保管钥匙', identity: { kind: 'unbound', reason: 'unresolved' } }], viewpoint: '林舟', intendedChange: '确认去向', requiredMemoryIds: [] });
  return result;
}
function start(f, count = 2) {
  f.job = f.store.createJob(f.project.id, count, { inceptionMode: 'legacy' });
  f.lease = f.store.claimJob(f.project.id, f.job.id);
  const draft = { nodes: nodes(count), links: [], expectedRevision: null, baseCanonRevision: 0 };
  f.store.savePlan(f.lease, draft, startAuthorPlanRead(f.store, f.lease, draft).id);
}
function draft(f, text = '林舟把旧铜钥匙放在窗台。') {
  const snapshot = f.store.getRunSnapshot(f.project.id, f.job.id, { acceptedLimit: 0 });
  if (snapshot.job.kind === 'revision') {
    const old = f.store.getRunPlan(f.project.id, f.job.id), chapter = snapshot.job.startChapter + snapshot.job.completedChapters;
    const planned = { nodes: structuredClone(old.nodes), links: old.links, expectedRevision: old.revision, baseCanonRevision: snapshot.canon.revision };
    planned.nodes.find(n => n.id === `scene-${chapter}`).intent = '重新查看窗台';
    f.store.saveRevisionChapterPlan(f.lease, planned, startAuthorPlanRead(f.store, f.lease, planned, 'replan').id);
  } else confirmUnboundActors(f.store, f.lease);
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } });
  assert.equal(context.ready, true);
  const candidate = f.store.saveCandidate(f.lease, { text, contextId: context.id, baseCanonRevision: snapshot.canon.revision, policyHash: snapshot.project.policyHash });
  return { candidate, context };
}
function accept(f, value = draft(f)) {
  const candidate = value.candidate;
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: candidate.id, kind, status: 'pass',
    issues: [], summary: '离线机制夹具。', textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash,
    ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: candidate.id }); return value;
}
function revision(f, original) {
  f.job = f.store.createRevisionJob(f.project.id, { chapter: original.chapter, expectedCandidateId: original.id, instruction: '让钥匙仍留在窗台。' });
  f.lease = f.store.claimJob(f.project.id, f.job.id);
}
const select = (f, candidate) => f.store.getImageTarget(f.project.id, { kind: 'chapter', candidateId: candidate.id });

test('host target resolver requires approved cover design and returns exact design and title hashes', t => {
  const f = fixture(t);
  assert.throws(() => f.store.getImageTarget(f.project.id, { kind: 'cover' }), { code: 'IMAGE_COVER_DESIGN_REQUIRED' });
  const job = f.store.createJob(f.project.id, 1), lease = f.store.claimJob(f.project.id, job.id);
  for (let i = 0; i < 4; i++) {
    let state = f.store.getJobCreation(f.project.id, job.id).state;
    assert.throws(() => f.store.getImageTarget(f.project.id, { kind: 'cover' }), { code: 'IMAGE_COVER_DESIGN_REQUIRED' });
    state = f.store.beginCreationAttempt(lease, { revision: state.revision, hash: state.hash }).state;
    f.store.submitCreation(lease, { revision: state.revision, hash: state.hash }, creationSubmission(creationContext(state, f.project)));
  }
  const resolved = f.store.getImageTarget(f.project.id, { kind: 'cover' });
  assert.deepEqual(resolved, { target: { kind: 'cover', projectId: f.project.id, title: f.project.title, titleHash: imageBytesHash(f.project.title),
    creationRef: f.store.getRunCreativeDesign(f.project.id, job.id).ref }, binding: null });
  assert.deepEqual(f.makeTask(resolved.target).target, resolved.target);
});

test('chapter selector resolves exact accepted text and narrative context without guessing newest chapter', t => {
  const f = fixture(t); start(f); const first = accept(f), second = accept(f, draft(f, '林舟走到门边，窗台还在身后。'));
  const result = select(f, first.candidate);
  assert.deepEqual(result, { target: { kind: 'chapter', projectId: f.project.id, visibility: 'official', chapter: 1,
    candidateId: first.candidate.id, textHash: first.candidate.textHash, contextId: first.context.id, contextHash: first.context.manifest.textHash, revisionJobId: null }, binding: null });
  assert.equal(select(f, second.candidate).target.chapter, 2);
  result.target.textHash = '0'.repeat(64); assert.equal(select(f, first.candidate).target.textHash, first.candidate.textHash);
  const other = f.store.createProject({ title: '另一本', brief: '范围夹具', genres: ['悬疑'] });
  assert.throws(() => f.store.getImageTarget(other.id, { kind: 'chapter', candidateId: first.candidate.id }), { code: 'IMAGE_SOURCE_SCOPE' });
  assert.throws(() => f.store.getImageTarget('missing-project', { kind: 'chapter', candidateId: first.candidate.id }), { code: 'PROJECT_NOT_FOUND' });
});

test('private target requires reviewed staged candidate and changes to official only after suffix publication', t => {
  const f = fixture(t); start(f); const first = accept(f); accept(f);
  revision(f, first.candidate); const revised = draft(f, '林舟把钥匙留在雨窗边。');
  assert.throws(() => select(f, revised.candidate), { code: 'IMAGE_CHAPTER_NOT_CURRENT' });
  accept(f, revised);
  const staged = select(f, revised.candidate);
  assert.equal(staged.target.visibility, 'private'); assert.equal(staged.target.revisionJobId, f.job.id);
  assert.equal(staged.target.contextId, revised.context.id); assert.equal(staged.target.contextHash, revised.context.manifest.textHash);
  assert.equal(select(f, first.candidate).target.visibility, 'official');
  accept(f, draft(f, '林舟回头，钥匙仍在窗台。'));
  const published = select(f, revised.candidate);
  assert.equal(published.target.visibility, 'official'); assert.equal(published.target.revisionJobId, null);
  assert.throws(() => select(f, first.candidate), { code: 'IMAGE_CHAPTER_NOT_CURRENT' });
});

test('cancelled private suffix cannot become an image target and malformed selectors never imply a target', t => {
  const f = fixture(t); start(f); const first = accept(f); accept(f); revision(f, first.candidate); const staged = accept(f);
  f.store.cancelJob(f.project.id, f.job.id);
  assert.throws(() => select(f, staged.candidate), { code: 'IMAGE_CHAPTER_NOT_CURRENT' });
  for (const selector of [null, {}, { kind: 'cover', candidateId: first.candidate.id }, { kind: 'chapter' }, { kind: 'chapter', candidateId: first.candidate.id, chapter: 2 },
    { kind: 'chapter', candidateId: ' ' }, { kind: 'latest' }]) assert.throws(() => f.store.getImageTarget(f.project.id, selector), { code: 'INVALID_IMAGE_TASK' });
});

test('restoration makes explicit removed candidates unavailable and restores metadata tasks without stale execution owners', async t => {
  const f = fixture(t, { disk: true }); start(f); const first = accept(f), target = select(f, first.candidate).target, saved = f.makeTask(target);
  f.store.pauseOwnedJob(f.lease);
  const archive = join(f.directory, 'before-second.novelbackup'), options = { scratchDirectory: f.directory };
  await f.store.exportProjectBackupFile(f.project.id, archive, options);
  f.store.resumeJob(f.project.id, f.job.id); f.lease = f.store.claimJob(f.project.id, f.job.id);
  const second = accept(f); f.makeTask(select(f, second.candidate).target);
  await f.store.restoreProjectBackupFile(archive, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint }, options);
  assert.deepEqual(select(f, first.candidate).target, target);
  assert.throws(() => select(f, second.candidate), { code: 'IMAGE_SOURCE_SCOPE' });
  const page = f.store.listImageTaskSummaries(f.project.id);
  assert.equal(page.tasks.length, 1); assert.equal(page.tasks[0].id, saved.id); assert.equal(page.tasks[0].status, 'paused');
  assert.equal(page.nextCursor, null); assert.equal('context' in page.tasks[0], false);
});

test('task summaries page tied timestamps stably and omit source context and execution authority', t => {
  const f = fixture(t); start(f, 1); const accepted = accept(f), target = select(f, accepted.candidate).target;
  const tasks = [f.makeTask(target), f.makeTask(target), f.makeTask(target)];
  const lease = f.store.claimImageTask(f.project.id, tasks[0].id);
  f.store.pauseImageTask(f.project.id, tasks[1].id, 'user-paused'); f.store.cancelImageTask(f.project.id, tasks[2].id);
  const first = f.store.listImageTaskSummaries(f.project.id, { limit: 2 });
  const newTask = f.makeTask(target); // Same-time insertion must not duplicate rows before an already-read cursor.
  const rest = f.store.listImageTaskSummaries(f.project.id, { limit: 2, before: first.nextCursor });
  const rows = [...first.tasks, ...rest.tasks];
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  for (const task of tasks) assert(rows.some(row => row.id === task.id));
  assert(rows.every(row => row.phase === 'brief'));
  assert(!JSON.stringify(rows).includes(lease.token)); assert(!JSON.stringify(rows).includes(accepted.candidate.text));
  assert.deepEqual(Object.keys(rows[0]).sort(), ['id','projectId','target','targetKey','status','phase','reason','createdAt','updatedAt'].sort());
  const full = f.store.listImageTaskSummaries(f.project.id).tasks;
  assert.deepEqual(full.map(task => task.id), [...tasks, newTask].map(task => task.id).sort().reverse());
  assert.equal(f.store.listImageTasks(f.project.id)[0].context.version, 'image-task-context-v1');
  const other = f.store.createProject({ title: '空项目', brief: '范围测试', genres: ['悬疑'] });
  assert.deepEqual(f.store.listImageTaskSummaries(other.id), { tasks: [], nextCursor: null });
});

test('summary browser has a default twenty-row bound and rejects malformed or unbounded queries', t => {
  const f = fixture(t); start(f, 1); const accepted = accept(f), target = select(f, accepted.candidate).target;
  for (let i = 0; i < 21; i++) f.makeTask(target);
  const page = f.store.listImageTaskSummaries(f.project.id); assert.equal(page.tasks.length, 20); assert(page.nextCursor);
  assert.equal(f.store.listImageTaskSummaries(f.project.id, { before: page.nextCursor }).tasks.length, 1);
  for (const query of [null, { limit: 0 }, { limit: 101 }, { limit: '2' }, { limit: 1.5 }, { context: true }, { before: { createdAt: -1, id: 'x' } },
    { before: { createdAt: 10000, id: '' } }, { before: { createdAt: 10000, id: 'x', token: 'no' } }])
    assert.throws(() => f.store.listImageTaskSummaries(f.project.id, query), { code: 'INVALID_IMAGE_TASK' });
});

async function adopt(f, target) {
  const task = f.makeTask(target), lease = f.store.claimImageTask(f.project.id, task.id);
  const first = f.store.beginImageRequest(lease, { stage: 'brief', metadata: metadata('brief') }); f.store.settleImageRequest(first.ticket, success);
  const brief = f.store.saveImageBrief(lease, first.ticket.requestId, { version: 'image-brief-v1', purpose: '配图', composition: '窗台静物', prompt: '旧铜钥匙在雨窗边',
    required: task.context.requirements, excluded: [], sourceUses: task.context.sources.map(source => ({ id: source.id, hash: source.hash, rationale: '正文确切版本' })), references: [],
    scene: { candidateId: target.candidateId, textHash: target.textHash, start: 0, end: 2, quoteHash: imageBytesHash('林舟') }, output: { aspectRatio: '1:1', leaveTitleSpace: false } });
  f.store.closeImageRequest(first.ticket);
  const second = f.store.beginImageRequest(lease, { stage: 'generate', briefId: brief.id, metadata: metadata('generate') });
  const raw = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#335577' } }).png().toBuffer();
  const output = f.store.recordReceivedImage(second.ticket, await prepareGeneratedImage(f.project.id, second.ticket.requestId, raw, 'png'));
  f.store.settleImageRequest(second.ticket, success); f.store.closeImageRequest(second.ticket);
  const third = f.store.beginImageRequest(lease, { stage: 'review', briefId: brief.id, outputId: output.id, metadata: metadata('review') });
  const view = f.store.getImageReviewBytes(third.ticket); f.store.settleImageRequest(third.ticket, success);
  f.store.recordImageReviewDelivery(third.ticket, prepareImageReviewDelivery({ projectId: f.project.id, requestId: third.ticket.requestId, outputId: output.id, viewHash: view.hash }, view.data, view.data));
  const review = f.store.saveImageReview(lease, third.ticket.requestId, { version: 'image-review-v1', status: 'pass', summary: '离线像素交付机制测试。', issues: [] });
  f.store.closeImageRequest(third.ticket);
  return f.store.adoptImage(lease, { outputId: output.id, reviewId: review.id, expectedBindingRevision: 0, mode: 'manual' });
}

test('target resolution includes current adoption revision while keeping its exact earlier chapter provenance', async t => {
  const f = fixture(t); start(f); const first = accept(f); accept(f);
  const binding = await adopt(f, select(f, first.candidate).target);
  assert.deepEqual(select(f, first.candidate).binding, binding);
  revision(f, first.candidate); const revised = accept(f); accept(f);
  const result = select(f, revised.candidate);
  assert.equal(result.target.candidateId, revised.candidate.id); assert.deepEqual(result.binding, binding);
  assert.notEqual(result.binding.target.candidateId, result.target.candidateId, 'An old binding must not be relabelled as the new chapter version.');
});

test('HTTP target and summary routes enforce local guard, exact scope and bounded metadata', async t => {
  const f = fixture(t); start(f); const accepted = accept(f), pending = draft(f);
  const vault = { async protect(value) { return `fixture:${value}`; }, async unprotect(value) { return value.slice(8); } };
  const connections = new ConnectionStore(':memory:', { vault }), images = new ImageConnectionStore(':memory:', { vault });
  const app = await startWorkbench({ store: f.store, connections, imageConnections: images, port: 0 });
  try {
    const session = await (await fetch(`${app.url}/api/session`)).json(), prefix = `/api/projects/${f.project.id}`;
    const request = (path, input, headers = {}) => fetch(`${app.url}${path}`, { method: input ? 'POST' : 'GET', headers: { 'x-novel-session': session.token,
      ...(input ? { 'content-type': 'application/json' } : {}), ...headers }, ...(input ? { body: JSON.stringify(input) } : {}) });
    assert.equal((await fetch(`${app.url}${prefix}/image-target`, { method: 'POST', body: '{}' })).status, 403);
    assert.equal((await request(`${prefix}/image-target`, { kind: 'chapter', candidateId: accepted.candidate.id }, { origin: 'https://outside.invalid' })).status, 403);
    const target = await request(`${prefix}/image-target`, { kind: 'chapter', candidateId: accepted.candidate.id }); assert.equal(target.status, 200);
    assert.deepEqual(await target.json(), select(f, accepted.candidate));
    const pendingResponse = await request(`${prefix}/image-target`, { kind: 'chapter', candidateId: pending.candidate.id });
    assert.equal(pendingResponse.status, 400); assert.equal((await pendingResponse.json()).error.code, 'IMAGE_CHAPTER_NOT_CURRENT');
    const cover = await request(`${prefix}/image-target`, { kind: 'cover' }); assert.equal((await cover.json()).error.code, 'IMAGE_COVER_DESIGN_REQUIRED');
    const foreign = f.store.createProject({ title: '空项目', brief: '范围测试', genres: ['悬疑'] });
    assert.equal((await request(`/api/projects/${foreign.id}/image-target`, { kind: 'chapter', candidateId: accepted.candidate.id })).status, 400);
    const ids = [f.makeTask(select(f, accepted.candidate).target), f.makeTask(select(f, accepted.candidate).target)].map(task => task.id).sort().reverse();
    const page = await (await request(`${prefix}/image-tasks?view=summary&limit=1`)).json();
    assert.deepEqual(page.tasks.map(task => task.id), [ids[0]]); assert.equal(page.tasks[0].active, false); assert.equal(page.tasks[0].phase, 'brief');
    assert.equal('context' in page.tasks[0], false); assert.equal('policy' in page.tasks[0], false);
    const next = await (await request(`${prefix}/image-tasks?view=summary&limit=1&beforeAt=${page.nextCursor.createdAt}&beforeId=${page.nextCursor.id}`)).json();
    assert.deepEqual(next.tasks.map(task => task.id), [ids[1]]); assert.equal(next.nextCursor, null);
    assert.equal((await (await request(`${prefix}/image-tasks`)).json()).tasks[0].context.version, 'image-task-context-v1');
    for (const query of ['view=summary&limit=0', 'view=summary&limit=101', 'view=summary&beforeAt=1', 'view=summary&limit=1&limit=2', 'view=summary&view=summary', 'view=all', 'limit=1', 'view=summary&secret=x'])
      assert.equal((await request(`${prefix}/image-tasks?${query}`)).status, 400);
    assert.equal(f.store.listBillingRequests().summary.totalRequests, 0);
  } finally { await app.close(); images.close(); connections.close(); }
});

test('HTTP start revalidates an earlier UI target before task creation, billing or credential reads', async t => {
  const f = fixture(t); start(f); const original = accept(f); accept(f);
  const selected = select(f, original.candidate).target;
  let credentialReads = 0;
  const vault = { async protect(value) { return `fixture:${value}`; }, async unprotect(value) { credentialReads++; return value.slice(8); } };
  const connections = new ConnectionStore(':memory:', { vault }), images = new ImageConnectionStore(':memory:', { vault });
  const director = await connections.upsert({ displayName: '离线视觉夹具', apiKey: 'synthetic-target-fixture',
    profile: { protocol: 'openai-completions', baseUrl: 'https://text.example.invalid/v1', modelId: 'vision-fixture', imageInput: true } });
  const painter = await images.upsertCustom({ displayName: '离线绘图夹具', apiKey: 'synthetic-target-fixture', baseUrl: 'https://images.example.invalid/v1', modelId: 'paint-fixture',
    capabilities: { operations: ['generate'], parameters: { size: { type: 'enum', values: ['1024x1024'] } }, supportsStreaming: false } });
  const app = await startWorkbench({ store: f.store, connections, imageConnections: images, port: 0 });
  try {
    const session = await (await fetch(`${app.url}/api/session`)).json();
    revision(f, original.candidate); const revised = accept(f), privateSelection = select(f, revised.candidate).target; accept(f);
    assert.notEqual(select(f, revised.candidate).target.candidateId, selected.candidateId);
    for (const target of [selected, privateSelection, { ...select(f, revised.candidate).target, contextHash: '0'.repeat(64) }]) {
      const response = await fetch(`${app.url}/api/projects/${f.project.id}/image-tasks`, { method: 'POST',
        headers: { 'x-novel-session': session.token, 'content-type': 'application/json' },
        body: JSON.stringify({ target, intent: '选完图之后章节被替换', references: [], policy,
          directorConnectionId: director.id, imageConnectionId: painter.id, parameters: { size: '1024x1024' } }) });
      assert.equal(response.status, 400); assert.equal((await response.json()).error.code, 'IMAGE_TARGET_CHANGED');
    }
    assert.deepEqual(f.store.listImageTasks(f.project.id), []); assert.equal(f.store.listBillingRequests().summary.totalRequests, 0); assert.equal(credentialReads, 0);
    // Explicit historical maintenance remains possible through the trusted store.
    assert.equal(f.makeTask(selected).target.candidateId, original.candidate.id);
  } finally { await app.close(); images.close(); connections.close(); }
});
