import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { loadStructureRevisionPreparation, loadStructureRevisionWriter, StructureRevisionPersistence,
  withStructureRevisionReplay } from '../dist/narrative/structure-revision-persistence.js';
import { confirmUnboundActors } from './helpers/confirm-unbound-actors.mjs';
import { startAuthorPlanRead } from './helpers/plan-read-fixture.mjs';
import { omitEmptyStructureRevisionTables } from './helpers/backup-schema.mjs';

const root = resolve('.test-runs');
const code = expected => error => error?.code === expected;
const limits = { maxUnits: 20000, reservedUnits: 1000 };
const span = c => ({ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text });
function planNodes(count) {
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '钥匙', intent: '追查钥匙' },
    { id: 'vol', kind: 'volume', parentId: 'book', order: 0, title: '第一卷', intent: '核对持有人' }];
  for (let i = 1; i <= count; i++) nodes.push(
    { id: `chapter-${i}`, kind: 'chapter', parentId: 'vol', order: i, chapter: i, title: `第${i}章`, intent: '核对持有人', targetCharacters: 1000 },
    { id: `scene-${i}`, kind: 'scene', parentId: `chapter-${i}`, order: 0, title: '交接', intent: '确认交接', storyTime: i,
      actors: [{ id: '林舟', desire: '保管钥匙', identity: { kind: 'unbound', reason: 'unresolved' } }], viewpoint: '林舟', intendedChange: '持有人确定', requiredMemoryIds: [] });
  return nodes;
}
function setup(t, count = 3, options = {}) {
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'revision-store-'));
  const f = { directory, filename: join(directory, 'novel.sqlite'), now: 10000, children: [], store: null, otherStores: [] };
  f.open = (options = {}) => f.store = new NovelStore(f.filename, { now: () => f.now, ...options });
  f.open();
  t.after(async () => {
    for (const handle of f.children) { if (handle.child.exitCode === null && handle.child.signalCode === null) handle.child.kill('SIGKILL'); await handle.exited; }
    f.store?.close();
    for (const store of f.otherStores) store.close();
    const path = relative(root, resolve(directory));
    assert.ok(path && !path.startsWith('..') && !isAbsolute(path));
    rmSync(directory, { recursive: true, force: true });
  });
  f.project = f.store.createProject({ title: '钥匙', brief: '确定性修订事务夹具；不代表模型能力。', genres: ['悬疑'] });
  f.job = f.store.createJob(f.project.id, count, { inceptionMode: 'legacy' });
  f.lease = f.store.claimJob(f.project.id, f.job.id, 1000);
  const initial = { nodes: planNodes(count), links: [], expectedRevision: null, baseCanonRevision: 0 };
  f.store.savePlan(f.lease, initial, startAuthorPlanRead(f.store, f.lease, initial).id);
  if (options.historyLedger) {
    const request = f.store.beginModelRequest(f.lease, { connectionId: 'offline-structural-fixture', modelId: 'fixture', protocol: 'openai-completions' });
    f.store.finishModelRequest(f.lease, request.id, { status: 'succeeded', errorCode: null,
      usage: { status: 'known', inputTokens: 71, outputTokens: 29, cachedInputTokens: null, reasoningTokens: null } });
    f.store.closeModelRequestAccounting(f.lease, request.id);
  }
  for (let i = 1; i <= count; i++) accept(f, `旧稿第${i}章，林舟保管钥匙。`);
  f.original = f.store.listAccepted(f.project.id);
  f.originalCanon = f.store.getCanon(f.project.id);
  f.originalPlan = f.store.getActivePlan(f.project.id);
  return f;
}
function begin(f, chapter = 2, text = '修订稿，苏禾保管钥匙。') {
  f.job = f.store.createRevisionJob(f.project.id, { chapter, expectedCandidateId: f.store.getAcceptedChapter(f.project.id, chapter).candidateId,
    instruction: '将持有人改为苏禾，保持其他情节。', replacementText: text });
  f.lease = f.store.claimJob(f.project.id, f.job.id, 1000);
  return f.job;
}
function draft(f, text) {
  const snapshot = f.store.getRunSnapshot(f.project.id, f.job.id);
  if (snapshot.job.kind === 'revision') {
    const plan = f.store.getRunPlan(f.project.id, f.job.id), chapter = snapshot.job.startChapter + snapshot.job.completedChapters;
    const nodes = structuredClone(plan.nodes);
    const chapterNode = nodes.find(node => node.kind === 'chapter' && node.chapter === chapter);
    nodes.find(node => node.kind === 'scene' && node.parentId === chapterNode.id).intent = '重新核对苏禾保管钥匙';
    const replanned = { nodes, links: plan.links, expectedRevision: plan.revision, baseCanonRevision: snapshot.canon.revision };
    f.store.saveRevisionChapterPlan(f.lease, replanned, startAuthorPlanRead(f.store, f.lease, replanned, 'replan').id);
  }
  if (snapshot.job.kind !== 'revision') confirmUnboundActors(f.store, f.lease);
  const context = f.store.compileChapterContext(f.lease, { budget: limits });
  assert.equal(context.ready, true);
  return f.store.saveCandidate(f.lease, { text, contextId: context.id, baseCanonRevision: snapshot.canon.revision, policyHash: snapshot.project.policyHash });
}
function checks(f, candidate, extraEvidence = []) {
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, {
    projectId: f.project.id, candidateId: candidate.id, kind, status: 'pass', textHash: candidate.textHash,
    baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash, issues: [], summary: '确定性测试报告',
    ...(kind === 'state' ? { proposedDelta: { upsert: [{ id: 'key', layer: 'fact', subject: '钥匙', value: candidate.text,
      evidence: [span(candidate), ...extraEvidence] }], remove: [] } } : {}),
  });
}
function commit(f, candidate) { return f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: `accept:${candidate.id}` }); }
function accept(f, text) { const candidate = draft(f, text); checks(f, candidate); commit(f, candidate); return candidate; }

test('private suffix uses genuine prefix state, survives reopen, and atomically publishes all versions and state', t => {
  const f = setup(t); begin(f);
  const start = f.store.getRunSnapshot(f.project.id, f.job.id);
  assert.equal(start.project.canonRevision, f.original[0].canonRevision);
  assert.equal(start.project.acceptedChapterCount, 1);
  assert.deepEqual(start.accepted, f.original.slice(0, 1));
  assert.equal(start.revision.original.candidateId, f.original[1].candidateId);
  assert.equal(start.revision.replacementText, '修订稿，苏禾保管钥匙。');
  assert.equal(f.store.getRunAcceptedRevision(f.project.id, f.job.id, f.original[1].candidateId), undefined);
  assert.equal(f.store.getRunAcceptedRevision(f.project.id, f.job.id, f.original[2].candidateId), undefined);
  const revised = accept(f, start.revision.replacementText);
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
  assert.deepEqual(f.store.getCanon(f.project.id), f.originalCanon);
  assert.deepEqual(f.store.getActivePlan(f.project.id), f.originalPlan);
  assert.equal(f.store.listChapterVersions(f.project.id, 2).length, 1);
  assert.equal(f.store.getJobAcceptedChapter(f.project.id, f.job.id, 2).candidateId, revised.id);
  assert.equal(f.store.getRunAcceptedRevision(f.project.id, f.job.id, revised.id).text, revised.text);
  f.store.pauseOwnedJob(f.lease); f.store.close(); f.open();
  f.store.resumeJob(f.project.id, f.job.id); f.lease = f.store.claimJob(f.project.id, f.job.id, 1000);
  const last = accept(f, '重审后的第三章，苏禾使用钥匙。');
  const current = f.store.listAccepted(f.project.id);
  assert.deepEqual(current.map(row => row.candidateId), [f.original[0].candidateId, revised.id, last.id]);
  assert.equal(f.store.getJob(f.project.id, f.job.id).revision.status, 'published');
  assert.equal(f.store.getProject(f.project.id).canonRevision, 5);
  assert.equal(f.store.getCanon(f.project.id).entries[0].value, last.text);
  assert.equal(f.store.getActivePlan(f.project.id).revision, f.originalPlan.revision + 2);
  assert.deepEqual(f.store.listChapterVersions(f.project.id, 2).map(row => row.candidateId), [revised.id, f.original[1].candidateId]);
  assert.equal(f.store.getAcceptedRevision(f.project.id, f.original[1].candidateId), undefined, 'history never becomes live evidence');
  assert.equal(commit(f, last).replayed, true, 'post-publication lost acknowledgement is harmless');
});

test('cancelling a staged suffix preserves formal state; next append never reuses its snapshot number', t => {
  const f = setup(t); begin(f);
  const staged = accept(f, '待取消的新稿。');
  const stagedRevision = f.store.getJob(f.project.id, f.job.id).revision.workingCanonRevision;
  f.store.cancelJob(f.project.id, f.job.id);
  assert.equal(f.store.getJob(f.project.id, f.job.id).revision.status, 'discarded');
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
  assert.deepEqual(f.store.getCanon(f.project.id), f.originalCanon);
  assert.deepEqual(f.store.getActivePlan(f.project.id), f.originalPlan);
  assert.equal(f.store.listChapterVersions(f.project.id, 2).length, 1);
  assert.equal(commit(f, staged).replayed, true);
  assert.throws(() => f.store.saveCandidate(f.lease, { text: '迟到结果', baseCanonRevision: stagedRevision, policyHash: f.project.policyHash }), code('LEASE_LOST'));
  f.job = f.store.createJob(f.project.id, 1, { planningMode: 'legacy' }); f.lease = f.store.claimJob(f.project.id, f.job.id, 1000);
  const p = f.store.getProject(f.project.id), next = f.store.saveCandidate(f.lease, { text: '正常续写第四章。', baseCanonRevision: p.canonRevision, policyHash: p.policyHash });
  checks(f, next); commit(f, next);
  assert.ok(f.store.getProject(f.project.id).canonRevision > stagedRevision);
});

test('old published target and future chapters cannot provide evidence for a revised candidate', t => {
  const f = setup(t); begin(f);
  const c = draft(f, '新稿改变了持有人。');
  for (const source of [f.original[1], f.original[2]]) {
    checks(f, c, [{ revisionId: source.candidateId, start: 0, end: [...source.text].length, quote: source.text }]);
    assert.throws(() => commit(f, c), code('QUALITY_BLOCKED'));
    assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
  }
  checks(f, c, [{ revisionId: f.original[0].candidateId, start: 0, end: [...f.original[0].text].length, quote: f.original[0].text }]);
  assert.equal(commit(f, c).replayed, false);
});

test('revision publication rechecks policy and old workers are fenced without losing a safe pause path', t => {
  const f = setup(t, 1); begin(f, 1);
  const c = draft(f, '等待接受的新稿。'); checks(f, c);
  const oldLease = f.lease; f.now += 1001;
  f.lease = f.store.claimJob(f.project.id, f.job.id, 1000);
  assert.throws(() => f.store.commitCandidate(oldLease, { candidateId: c.id, operationId: 'old-owner' }), code('LEASE_LOST'));
  f.store.updatePolicy(f.project.id, { ...f.project.policy, version: 'changed' });
  assert.throws(() => commit(f, c), code('REVISION_CONFLICT'));
  assert.equal(f.store.pauseOwnedJob(f.lease).status, 'paused');
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
});

test('restoring a historical text creates new checked versions and does not roll back global revision IDs', t => {
  const f = setup(t, 1); begin(f, 1);
  const revised = accept(f, '苏禾持有钥匙。');
  const firstHead = f.store.getProject(f.project.id).canonRevision;
  begin(f, 1, f.original[0].text);
  const restored = accept(f, f.original[0].text);
  assert.equal(f.store.getAcceptedChapter(f.project.id, 1).text, f.original[0].text);
  assert.notEqual(restored.id, f.original[0].candidateId);
  assert.ok(f.store.getProject(f.project.id).canonRevision > firstHead);
  assert.deepEqual(f.store.listChapterVersions(f.project.id, 1).map(row => row.candidateId), [restored.id, revised.id, f.original[0].candidateId]);
});

test('schema 4 migration preserves accepted history, exact sources and new revision creation', t => {
  const f = setup(t, 2); f.store.close();
  const db = new DatabaseSync(f.filename);
  db.exec('DROP TABLE material_image_deliveries; ALTER TABLE material_reads DROP COLUMN request_anchor; DROP TABLE revision_staged; DROP TABLE revision_originals; DROP TABLE revision_jobs; DROP TABLE chapter_versions; PRAGMA user_version=4'); db.close();
  f.open();
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
  assert.deepEqual(f.store.listChapterVersions(f.project.id, 1), [f.original[0]]);
  assert.equal(begin(f).kind, 'revision');
  const check = new DatabaseSync(f.filename, { readOnly: true });
  assert.equal(check.prepare('PRAGMA user_version').get().user_version, 50);
  const pinned = check.prepare('SELECT delta,report_ids FROM chapter_versions WHERE candidate_id=?').get(f.original[0].candidateId);
  assert.equal(JSON.parse(pinned.delta).upsert[0].evidence[0].revisionId, f.original[0].candidateId);
  assert.equal(JSON.parse(pinned.report_ids).length, 2);
  assert.equal(check.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); check.close();
});

async function killAt(f, candidate, barrier, mode = 'commit') {
  const child = fork(resolve('test/helpers/store-process.mjs'), [mode, f.filename, JSON.stringify({
    projectId: f.project.id, jobId: f.job.id, candidateId: candidate.id, lease: f.lease,
    operationId: `accept:${candidate.id}`, now: f.now, barrier,
    ...(mode === 'structure-publish' ? { preparationId: candidate.id, manifestHash: candidate.manifestHash } : {}),
  })], { execArgv: [], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = '', errors = '';
  const exited = new Promise(resolveExit => child.once('close', (code, signal) => resolveExit({ code, signal })));
  f.children.push({ child, exited });
  child.stderr.on('data', chunk => errors += chunk);
  await new Promise((resolveBarrier, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out at ${barrier}: ${errors}`)), 8000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.stdout.on('data', chunk => {
      output += chunk;
      let newline;
      while ((newline = output.indexOf('\n')) >= 0) {
        const message = JSON.parse(output.slice(0, newline)); output = output.slice(newline + 1);
        if (message.type === 'ready') child.send({ type: 'go' });
        if (message.type === 'result') { clearTimeout(timer); reject(new Error(JSON.stringify(message))); }
        if (message.type === 'barrier') { clearTimeout(timer); resolveBarrier(); }
      }
    });
  });
  assert.equal(child.kill('SIGKILL'), true);
  const exit = await exited;
  assert.ok(exit.signal === 'SIGKILL' || exit.code !== 0);
}
for (const barrier of ['before-commit', 'after-commit']) test(`real process kill ${barrier} leaves all old or all revised pointers, state, plan and receipts`, async t => {
  const f = setup(t, 2); begin(f, 1);
  const first = accept(f, '重审第一章。'), last = draft(f, '重审第二章。'); checks(f, last);
  f.store.close(); f.store = null;
  await killAt(f, last, barrier); f.open();
  if (barrier === 'before-commit') {
    assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
    assert.deepEqual(f.store.getCanon(f.project.id), f.originalCanon);
    assert.deepEqual(f.store.getActivePlan(f.project.id), f.originalPlan);
    assert.equal(f.store.getJob(f.project.id, f.job.id).completedChapters, 1);
    assert.equal(f.store.listChapterVersions(f.project.id, 1).length, 1);
    assert.equal(commit(f, last).replayed, false);
  } else assert.equal(commit(f, last).replayed, true);
  assert.deepEqual(f.store.listAccepted(f.project.id).map(c => c.candidateId), [first.id, last.id]);
  assert.equal(f.store.getJob(f.project.id, f.job.id).status, 'completed');
  assert.equal(f.store.getCanon(f.project.id).entries[0].evidence[0].revisionId, last.id);
  assert.equal(f.store.getActivePlan(f.project.id).revision, f.originalPlan.revision + 2);
  assert.equal(f.store.listChapterVersions(f.project.id, 1).length, 2);
  const check = new DatabaseSync(f.filename, { readOnly: true });
  assert.equal(check.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); check.close();
});

function structureProposal(f, preparation, startChapter) {
  const plan = f.store.getActivePlan(f.project.id);
  const removed = new Set(plan.nodes.filter(node => node.kind === 'chapter' && node.chapter >= startChapter).map(node => node.id));
  for (const node of plan.nodes) if (node.kind === 'scene' && removed.has(node.parentId)) removed.add(node.id);
  return { version: 'structure-revision-proposal-v1', basisHash: preparation.basisHash, startChapter,
    patches: [{ upsertNodes: [], addLinks: [],
      removeNodes: plan.nodes.filter(node => removed.has(node.id)).map(node => ({ id: node.id, expectedHash: hash(node) })),
      removeLinks: plan.links.filter(link => removed.has(link.from) || removed.has(link.to)).map(link => ({ link, expectedHash: hash(link) })) }],
    outputs: [], deletedSourceIds: f.store.listAccepted(f.project.id).filter(row => row.chapter >= startChapter).map(row => row.candidateId) };
}
function readStructureSources(f, preparation) {
  let offset = 0;
  do {
    const page = f.store.listStructureRevisionDocuments(f.project.id, preparation.id, { offset, limit: 50 });
    for (const document of page.items) {
      let start = 0;
      do {
        const read = f.store.readStructureRevisionDocument(f.project.id, preparation.id, { documentId: document.id, offset: start, limit: 8000 });
        assert.equal(read.authority, 'host-editor-v1'); assert.equal(read.modelDelivery, false);
        start = read.nextOffset;
      } while (start !== null);
    }
    offset = page.nextOffset;
  } while (offset !== null);
}
function prepareZero(f, startChapter) {
  const preparation = f.store.createStructureRevision(f.project.id, { startChapter, instruction: '明确删除此处至末尾的正式稿和计划；保留原稿历史。' });
  const proposal = structureProposal(f, preparation, startChapter);
  readStructureSources(f, preparation);
  f.store.sealStructureRevision(f.project.id, preparation.id, proposal);
  return f.store.getStructureRevision(f.project.id, preparation.id);
}
function immutableRows(f) {
  const db = new DatabaseSync(f.filename, { readOnly: true });
  try { return Object.fromEntries(['jobs', 'candidates', 'snapshots', 'reports', 'chapter_versions', 'model_requests', 'billing_requests']
    .map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])); }
  finally { db.close(); }
}

test('host structural tail deletion publishes exact prefix without synthetic jobs, chapters, canon snapshots or model delivery', t => {
  const f = setup(t, 3), before = immutableRows(f);
  const pending = f.store.createStructureRevision(f.project.id, { startChapter: 2, instruction: '删除第二章起的末尾。' });
  const proposal = structureProposal(f, pending, 2);
  assert.throws(() => f.store.sealStructureRevision(f.project.id, pending.id, proposal), error => /NOT_READ|PATCH/.test(error?.code));
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
  readStructureSources(f, pending);
  f.store.sealStructureRevision(f.project.id, pending.id, proposal);
  const sealed = f.store.getStructureRevision(f.project.id, pending.id);
  f.store.close(); f.open();
  const result = f.store.publishStructureRevision(f.project.id, sealed.id, sealed.manifestHash);
  assert.equal(result.replayed, false); assert.equal(result.publication.chapterCount, 1);
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original.slice(0, 1));
  assert.equal(f.store.getProject(f.project.id).canonRevision, f.original[0].canonRevision);
  assert.equal(f.store.getCanon(f.project.id).entries[0].value, f.original[0].text);
  assert.equal(f.store.getActivePlan(f.project.id).nodes.filter(node => node.kind === 'chapter').length, 1);
  assert.deepEqual(f.store.getActivePlan(f.project.id).structureRevision, { preparationId: sealed.id, manifestHash: sealed.manifestHash });
  assert.deepEqual(f.store.listChapterVersions(f.project.id, 3), [f.original[2]]);
  assert.deepEqual(immutableRows(f), before);
  assert.deepEqual(f.store.publishStructureRevision(f.project.id, sealed.id, sealed.manifestHash), { ...result, replayed: true });
  begin(f, 1, '删除末尾后，继续修订保留的第一章。');
  const revised = accept(f, '删除末尾后，继续修订保留的第一章。');
  assert.ok(f.store.getProject(f.project.id).canonRevision > f.original.at(-1).canonRevision);
  assert.equal(f.store.getAcceptedChapter(f.project.id, 1).candidateId, revised.id);
  assert.equal(f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)).project.chapters, 1);
});

test('host structural full deletion returns to root content while preserving published history and portable provenance', async t => {
  const f = setup(t, 2), before = immutableRows(f), sealed = prepareZero(f, 1);
  f.store.publishStructureRevision(f.project.id, sealed.id, sealed.manifestHash);
  assert.deepEqual(f.store.listAccepted(f.project.id), []); assert.deepEqual(f.store.getCanon(f.project.id), { revision: 0, entries: [] });
  assert.equal(f.store.getProject(f.project.id).acceptedChapterCount, 0);
  assert.deepEqual(immutableRows(f), before);
  const serialized = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(serialized);
  assert.equal(archive.schema, 57); assert.equal(archive.rows.structure_revision_publications.length, 1);
  const v1Archive = structuredClone(archive); v1Archive.schema = 50; omitEmptyStructureRevisionTables(v1Archive);
  const { hash: _v1Hash, ...v1Body } = v1Archive;
  const restoredV1 = new NovelStore(join(f.directory, 'restored-v1-structure.sqlite')); f.otherStores.push(restoredV1);
  restoredV1.restoreProjectBackup(JSON.stringify({ ...v1Body, hash: hash(v1Body) }), { mode: 'import' });
  assert.deepEqual(restoredV1.listAccepted(f.project.id), []);
  assert.deepEqual(restoredV1.getActivePlan(f.project.id), f.store.getActivePlan(f.project.id));
  const restored = new NovelStore(join(f.directory, 'restored.sqlite')); f.otherStores.push(restored);
  restored.restoreProjectBackup(serialized, { mode: 'import' });
  assert.deepEqual(restored.listAccepted(f.project.id), []);
  assert.deepEqual(restored.listChapterVersions(f.project.id, 2), [f.original[1]]);
  assert.equal(restored.publishStructureRevision(f.project.id, sealed.id, sealed.manifestHash).replayed, true);
  const path = join(f.directory, 'structural.novelbackup'), options = { scratchDirectory: f.directory };
  await f.store.exportProjectBackupFile(f.project.id, path, options);
  const restoredFile = new NovelStore(join(f.directory, 'restored-file.sqlite')); f.otherStores.push(restoredFile);
  await restoredFile.restoreProjectBackupFile(path, { mode: 'import' }, options);
  assert.deepEqual(restoredFile.getActivePlan(f.project.id), f.store.getActivePlan(f.project.id));
  const downgraded = structuredClone(archive); downgraded.schema = 49;
  delete downgraded.rows.structure_revision_preparations; delete downgraded.rows.structure_revision_publications;
  omitEmptyStructureRevisionTables(downgraded);
  const { hash: _hash, ...body } = downgraded;
  assert.throws(() => restored.inspectProjectBackup(JSON.stringify({ ...body, hash: hash(body) })), code('INVALID_BACKUP'));
  const tampered = structuredClone(archive), preparedRow = tampered.rows.structure_revision_preparations[0];
  const forged = JSON.parse(preparedRow.payload); forged.reads[0].resultHash = '0'.repeat(64);
  preparedRow.payload = JSON.stringify(forged); preparedRow.hash = hash(forged);
  const { hash: _forgedHash, ...forgedBody } = tampered;
  assert.throws(() => restored.inspectProjectBackup(JSON.stringify({ ...forgedBody, hash: hash(forgedBody) })), code('INVALID_BACKUP'));
});

test('archive 49 without structural history remains restorable and capacity refusal leaves a sealed edit intact', t => {
  const f = setup(t, 2), old = JSON.parse(f.store.exportProjectBackup(f.project.id)); old.schema = 49;
  omitEmptyStructureRevisionTables(old);
  const { hash: _hash, ...body } = old;
  const restored = new NovelStore(join(f.directory, 'old-format.sqlite')); f.otherStores.push(restored);
  restored.restoreProjectBackup(JSON.stringify({ ...body, hash: hash(body) }), { mode: 'import' });
  assert.deepEqual(restored.listAccepted(f.project.id), f.original);
  const sealed = prepareZero(f, 2), rowLimit = f.store.getProjectCapacityUsage(f.project.id).usage.rows;
  f.store.close(); f.open({ capacityLimits: { totalRows: rowLimit } });
  assert.throws(() => f.store.publishStructureRevision(f.project.id, sealed.id, sealed.manifestHash), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
  assert.deepEqual(f.store.getActivePlan(f.project.id), f.originalPlan);
  assert.equal(f.store.getStructureRevision(f.project.id, sealed.id).status, 'sealed');
  f.store.close(); f.open();
  assert.equal(f.store.publishStructureRevision(f.project.id, sealed.id, sealed.manifestHash).replayed, false);
});

test('host structural preparation cannot publish over a changed policy or restored generation', t => {
  const f = setup(t, 2), sealed = prepareZero(f, 2), backup = f.store.exportProjectBackup(f.project.id);
  f.store.updatePolicy(f.project.id, { ...f.project.policy, version: 'changed-structure' });
  assert.throws(() => f.store.publishStructureRevision(f.project.id, sealed.id, sealed.manifestHash), error => /STRUCTURE_REVISION/.test(error?.code));
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
  const restored = new NovelStore(join(f.directory, 'restored-preparation.sqlite')); f.otherStores.push(restored);
  restored.restoreProjectBackup(backup, { mode: 'import' });
  assert.equal(restored.getStructureRevision(f.project.id, sealed.id).status, 'sealed');
  assert.throws(() => restored.publishStructureRevision(f.project.id, sealed.id, sealed.manifestHash), error => /STRUCTURE_REVISION/.test(error?.code));
  assert.deepEqual(restored.listAccepted(f.project.id), f.original);
  const newPreparation = prepareZero({ ...f, store: restored }, 2);
  assert.equal(newPreparation.generation, 1);
  const importedAgain = new NovelStore(join(f.directory, 'restored-again.sqlite')); f.otherStores.push(importedAgain);
  importedAgain.restoreProjectBackup(restored.exportProjectBackup(f.project.id), { mode: 'import' });
  assert.ok(importedAgain.getRestorationState(f.project.id).generation > newPreparation.generation);
  assert.throws(() => importedAgain.publishStructureRevision(f.project.id, newPreparation.id, newPreparation.manifestHash), code('STRUCTURE_REVISION_RESTORED'));
});

for (const barrier of ['before-commit', 'after-commit']) test(`structural zero-output real process kill ${barrier} is atomic and replayable`, async t => {
  const f = setup(t, 2), before = immutableRows(f), sealed = prepareZero(f, 2);
  f.store.close(); f.store = null;
  await killAt(f, sealed, barrier, 'structure-publish'); f.open();
  if (barrier === 'before-commit') {
    assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
    assert.deepEqual(f.store.getActivePlan(f.project.id), f.originalPlan);
    assert.equal(f.store.getStructureRevision(f.project.id, sealed.id).status, 'sealed');
  } else assert.deepEqual(f.store.listAccepted(f.project.id), f.original.slice(0, 1));
  assert.equal(f.store.publishStructureRevision(f.project.id, sealed.id, sealed.manifestHash).replayed, barrier === 'after-commit');
  assert.deepEqual(immutableRows(f), before);
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original.slice(0, 1));
});

function prepareWriter(f, startChapter, sourceGroups, deleted = []) {
  const preparation = f.store.createStructureRevision(f.project.id, { version: 'structure-revision-preparation-v2', startChapter,
    instruction: '按明确的原文范围拆分、合并或新增后缀；逐章重新规划和审稿，保持固定前缀。' });
  const proposal = structureProposal(f, preparation, startChapter), plan = f.store.getActivePlan(f.project.id);
  const outputNodes = [];
  proposal.outputs = sourceGroups.map((group, index) => {
    const chapter = startChapter + index, chapterId = `output-${chapter}`, sceneId = `output-scene-${chapter}`;
    outputNodes.push({ id: chapterId, kind: 'chapter', parentId: 'vol', order: chapter, chapter,
      title: `结构改稿第${chapter}章`, intent: '依据已读编辑来源重新叙述', targetCharacters: 1000 },
    { id: sceneId, kind: 'scene', parentId: chapterId, order: 0, title: '重组后的交接', intent: '核对持有人', storyTime: chapter,
      actors: [{ id: '林舟', desire: '保管钥匙', identity: { kind: 'unbound', reason: 'unresolved' } }],
      viewpoint: '林舟', intendedChange: '持有人确定', requiredMemoryIds: [] });
    return { chapter, nodeId: chapterId, seed: group.seed ?? 'draft', sources: group.sources.map(source => {
      const original = f.original[source.chapter - 1];
      return { revisionId: original.candidateId, textHash: original.textHash, start: source.start ?? 0,
        end: source.end ?? [...original.text].length };
    }) };
  });
  proposal.deletedSourceIds = deleted.map(chapter => f.original[chapter - 1].candidateId);
  proposal.patches[0].upsertNodes = outputNodes.map(node => ({ node, expectedHash: null }));
  assert.ok(plan.nodes.some(node => node.id === 'vol'));
  readStructureSources(f, preparation);
  const manifest = f.store.sealStructureRevision(f.project.id, preparation.id, proposal);
  const started = f.store.startStructureRevisionWriter(f.project.id, preparation.id, manifest.hash);
  assert.equal(started.replayed, false);
  assert.deepEqual(f.store.startStructureRevisionWriter(f.project.id, preparation.id, manifest.hash), { ...started, replayed: true });
  f.job = f.store.getJob(f.project.id, started.binding.jobId);
  f.lease = f.store.claimJob(f.project.id, f.job.id, 1000);
  assert.equal(f.job.targetChapters, sourceGroups.length);
  assert.equal(f.job.revision.structure.finalChapterCount, startChapter - 1 + sourceGroups.length);
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
  assert.deepEqual(f.store.getActivePlan(f.project.id), f.originalPlan);
  const run = f.store.getRunSnapshot(f.project.id, f.job.id);
  assert.equal(run.revision.version, 'structure-revision-run-v1');
  assert.equal(Object.hasOwn(run.revision, 'original'), false);
  assert.deepEqual(run.accepted, f.original.slice(0, startChapter - 1));
  for (const original of f.original.slice(startChapter - 1)) assert.equal(f.store.getRunAcceptedRevision(f.project.id, f.job.id, original.candidateId), undefined);
  return { preparation, manifest, started };
}

test('structure replay reuses only an unchanged synchronous transaction and isolates returned proof', t => {
  const f = setup(t, 2);
  prepareWriter(f, 2, [{ sources: [{ chapter: 2 }] }]);
  const db = new DatabaseSync(f.filename), prepare = db.prepare.bind(db);
  let sourceReplays = 0;
  // This statement belongs to sourceBasis, not the uncached live writer checks.
  // Count real reads so the test proves reuse rather than merely equal output.
  db.prepare = sql => {
    if (sql === 'SELECT payload FROM policy_versions WHERE project_id=? AND hash=?') sourceReplays++;
    return prepare(sql);
  };
  const load = () => loadStructureRevisionWriter(db, f.project.id, f.job.id);
  const original = String(prepare('SELECT payload FROM candidates WHERE id=?').get(f.original[1].candidateId).payload);
  const changeSource = value => prepare('UPDATE candidates SET payload=? WHERE id=?').run(value, f.original[1].candidateId);
  const corrupt = JSON.stringify({ ...JSON.parse(original), text: '正文被改动而原始哈希保持不变。' });
  try {
    db.exec('BEGIN');
    const expected = load(); assert(expected);
    sourceReplays = 0;
    withStructureRevisionReplay(db, () => {
      const first = load(), reads = sourceReplays;
      assert(reads > 0);
      first.manifest.outputs[0].nodeId = 'caller-mutated-output';
      first.manifest.outputs[0].sources[0].end = 0;
      first.preparation.basis.originals[0].textHash = '0'.repeat(64);
      assert.deepEqual(load(), expected, 'returned objects cannot mutate the cached manifest or source proof');
      assert.equal(sourceReplays, reads, 'unchanged replay performs its expensive source verification once');
      assert.throws(() => withStructureRevisionReplay(db, load), code('STRUCTURE_REVISION_REPLAY_SCOPE'));
      assert.deepEqual(load(), expected);
      assert.equal(sourceReplays, reads, 'a rejected nested scope leaves the original synchronous scope intact');

      prepare('UPDATE jobs SET reason=reason WHERE id=?').run(f.job.id);
      assert.deepEqual(load(), expected);
      assert(sourceReplays > reads, 'even an unrelated write invalidates source replay');
      changeSource(corrupt);
      assert.throws(load, code('STRUCTURE_REVISION_STORAGE_CHANGED'), 'same-scope source mutation must not reuse the old proof');
      changeSource(original);
      assert.deepEqual(load(), expected, 'failed replay is not retained after the source is repaired');
    });
    const afterScope = sourceReplays;
    withStructureRevisionReplay(db, () => assert.deepEqual(load(), expected));
    assert(sourceReplays > afterScope, 'a completed scope cannot preserve its proof into a later scope');

    const failure = new Error('rollback this replay');
    assert.throws(() => withStructureRevisionReplay(db, () => {
      assert.deepEqual(load(), expected); changeSource(corrupt); throw failure;
    }), error => error === failure);
    db.exec('ROLLBACK');
    db.exec('BEGIN');
    const afterRollback = sourceReplays;
    withStructureRevisionReplay(db, () => assert.deepEqual(load(), expected));
    assert(sourceReplays > afterRollback, 'rollback followed by a new scope reopens the actual sources');

    assert.throws(() => withStructureRevisionReplay(db, () => { load(); return Promise.resolve(); }), code('STRUCTURE_REVISION_REPLAY_ASYNC'));
    const afterAsync = sourceReplays;
    withStructureRevisionReplay(db, () => assert.deepEqual(load(), expected));
    assert(sourceReplays > afterAsync, 'rejected asynchronous scope also clears its proof');
    changeSource(corrupt);
    assert.throws(() => withStructureRevisionReplay(db, load), code('STRUCTURE_REVISION_STORAGE_CHANGED'));
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
});

test('structure replay resolver remains independent of a returned preparation mutated before resealing', t => {
  const f = setup(t, 2), sealed = prepareZero(f, 2), db = new DatabaseSync(f.filename);
  const unused = () => assert.fail('resealing must not publish content or create a writer');
  const persistence = new StructureRevisionPersistence(db, {
    now: () => f.now,
    generation: projectId => f.store.getRestorationState(projectId).generation,
    assertAvailable: projectId => assert.equal(db.prepare(
      "SELECT COUNT(*) AS count FROM jobs WHERE project_id=? AND status NOT IN ('completed','cancelled')"
    ).get(projectId).count, 0),
    project: projectId => f.store.getProject(projectId),
    activePlan: projectId => f.store.getActivePlan(projectId),
    publishPlan: unused, rebuildMemory: unused, createWriter: unused,
  });
  try {
    db.exec('BEGIN');
    withStructureRevisionReplay(db, () => {
      const preparation = loadStructureRevisionPreparation(db, f.project.id, sealed.id);
      const expected = structuredClone(preparation.manifest);
      const changes = db.prepare('SELECT total_changes() AS count').get().count;
      preparation.basis.originals[1].textHash = '0'.repeat(64);
      assert.equal(db.prepare('SELECT total_changes() AS count').get().count, changes,
        'caller mutation does not invalidate the scope through a database write');
      assert.deepEqual(persistence.seal(f.project.id, sealed.id, expected.proposal), expected,
        'cached authority resolves actual original text independently of the returned preparation');
      assert.equal(JSON.parse(db.prepare('SELECT payload FROM candidates WHERE id=?')
        .get(f.original[1].candidateId).payload).textHash, f.original[1].textHash);
    });
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
});

function splitGroups(f) {
  const midpoint = Math.floor([...f.original[1].text].length / 2);
  return [{ sources: [{ chapter: 2, end: midpoint }] }, { sources: [{ chapter: 2, start: midpoint }] },
    { seed: 'reuse', sources: [{ chapter: 3 }] }, { seed: 'reuse', sources: [{ chapter: 4 }] }];
}
function assertOldRowsRetained(f, before, { restored = false } = {}) {
  const after = immutableRows(f);
  for (const table of ['candidates', 'snapshots', 'reports', 'chapter_versions', 'model_requests', 'billing_requests']) {
    const retained = after[table].slice(0, before[table].length);
    if (restored && table === 'model_requests') {
      const history = ({ owner_token: _token, owner_fence: _fence, ...value }) => value;
      for (const [index, row] of retained.entries()) {
        assert.notEqual(row.owner_token, before[table][index].owner_token, 'restore revokes the old execution token');
        assert.equal(row.owner_fence, 0);
      }
      assert.deepEqual(retained.map(history), before[table].map(history), 'all request identities, metadata, usage, outcomes and times survive restore');
    } else assert.deepEqual(retained, before[table], `${table}: old rows remain byte-equivalent`);
  }
  assert.ok(before.model_requests.length > 0); assert.ok(before.billing_requests.length > 0);
}

test('structural writer 4→5 preserves the prefix, stages split/reuse outputs, survives reopen and publishes one new mapping', t => {
  const f = setup(t, 4, { historyLedger: true }), before = immutableRows(f);
  const { preparation, manifest } = prepareWriter(f, 2, splitGroups(f));
  const first = accept(f, '拆分后的第二章，只写前半段交接。');
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
  assert.equal(f.store.getProject(f.project.id).acceptedChapterCount, 4);
  assert.equal(f.store.getJobAcceptedChapter(f.project.id, f.job.id, 2).candidateId, first.id);
  assert.throws(() => f.store.cancelStructureRevision(f.project.id, preparation.id), code('STRUCTURE_REVISION_WRITER_EXISTS'));
  f.store.pauseOwnedJob(f.lease); f.store.close(); f.open();
  f.store.resumeJob(f.project.id, f.job.id); f.lease = f.store.claimJob(f.project.id, f.job.id, 1000);
  const rest = [accept(f, '拆分后的第三章，继续后半段。'), accept(f, '新第四章，重审原第三章。'), accept(f, '新第五章，重审原第四章。')];
  assert.deepEqual(f.store.listAccepted(f.project.id).map(row => row.candidateId), [f.original[0].candidateId, first.id, ...rest.map(row => row.id)]);
  assert.equal(f.store.getProject(f.project.id).acceptedChapterCount, 5);
  assert.equal(f.store.getStructureRevision(f.project.id, preparation.id).status, 'published');
  assert.equal(f.store.getJob(f.project.id, f.job.id).status, 'completed');
  assert.deepEqual(f.store.getAcceptedExportSnapshot(f.project.id).chapters.slice(1).map(row => row.title),
    [2, 3, 4, 5].map(chapter => `结构改稿第${chapter}章`), 'current output titles follow the new plan, not the old numeric chapter');
  assertOldRowsRetained(f, before);
  const backup = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(backup);
  assert.equal(archive.schema, 57); assert.equal(archive.rows.structure_revision_writers.length, 1);
  const publication = JSON.parse(archive.rows.structure_revision_publications[0].payload);
  assert.equal(publication.version, 'structure-revision-publication-v2'); assert.equal(publication.manifestHash, manifest.hash);
  assert.deepEqual(publication.outputs.map(row => row.chapter), [2, 3, 4, 5]);
  const imported = new NovelStore(join(f.directory, 'grown.sqlite')); f.otherStores.push(imported);
  imported.restoreProjectBackup(backup, { mode: 'import' });
  assert.deepEqual(imported.listAccepted(f.project.id), f.store.listAccepted(f.project.id));
  const tampered = structuredClone(archive); tampered.rows.structure_revision_writers[0].manifest_hash = '0'.repeat(64);
  const { hash: _hash, ...body } = tampered;
  assert.throws(() => imported.inspectProjectBackup(JSON.stringify({ ...body, hash: hash(body) })), code('INVALID_BACKUP'));
  const downgraded = structuredClone(archive); downgraded.schema = 50;
  assert.equal(downgraded.rows.structure_revision_writers.length, 1);
  delete downgraded.rows.structure_revision_writers;
  omitEmptyStructureRevisionTables(downgraded);
  assert.equal(JSON.parse(downgraded.rows.structure_revision_preparations[0].payload).version, 'structure-revision-preparation-v2');
  const { hash: _downHash, ...downBody } = downgraded;
  assert.throws(() => imported.inspectProjectBackup(JSON.stringify({ ...downBody, hash: hash(downBody) })), code('INVALID_BACKUP'));
});

test('structural writer 5→3 restores an adopted partial writer, merges source ranges and deletes an explicit original', t => {
  const f = setup(t, 5, { historyLedger: true }), before = immutableRows(f);
  const { preparation, manifest } = prepareWriter(f, 2,
    [{ sources: [{ chapter: 2 }, { chapter: 3 }] }, { seed: 'reuse', sources: [{ chapter: 4 }] }], [5]);
  const first = accept(f, '合并原第二和第三章后的新第二章。');
  f.store.pauseOwnedJob(f.lease);
  const archive = f.store.exportProjectBackup(f.project.id);
  const imported = new NovelStore(join(f.directory, 'partial-writer.sqlite'), { now: () => f.now }); f.otherStores.push(imported);
  imported.restoreProjectBackup(archive, { mode: 'import' });
  const restoredJob = imported.getJob(f.project.id, f.job.id);
  assert.equal(restoredJob.completedChapters, 1); assert.equal(restoredJob.status, 'paused');
  assert.ok(imported.getRestorationState(f.project.id).generation > preparation.generation);
  assert.equal(imported.startStructureRevisionWriter(f.project.id, preparation.id, manifest.hash).replayed, true, 'replay does not create or authorize another writer');
  imported.configureRestoredJob(f.project.id, f.job.id, { expectedFence: restoredJob.fence, connectionId: 'offline-structural-restored', mcpBindings: [] });
  imported.resumeJob(f.project.id, f.job.id);
  const restored = { ...f, store: imported, filename: join(f.directory, 'partial-writer.sqlite'), lease: imported.claimJob(f.project.id, f.job.id, 1000) };
  const last = accept(restored, '新第三章，重新审过的原第四章。');
  assert.deepEqual(imported.listAccepted(f.project.id).map(row => row.candidateId), [f.original[0].candidateId, first.id, last.id]);
  assert.equal(imported.getProject(f.project.id).acceptedChapterCount, 3);
  assert.equal(imported.getStructureRevision(f.project.id, preparation.id).status, 'published');
  assert.deepEqual(imported.listChapterVersions(f.project.id, 5), [f.original[4]]);
  assertOldRowsRetained(restored, before, { restored: true });
  assert.equal(imported.inspectProjectBackup(imported.exportProjectBackup(f.project.id)).project.chapters, 3);
});

test('structural writer inserts at N+1 without an original target and cancellation keeps the old official manuscript', t => {
  const f = setup(t, 4, { historyLedger: true }), before = immutableRows(f);
  const cancelled = prepareWriter(f, 2, splitGroups(f));
  accept(f, '暂存后取消的拆分稿。');
  f.store.cancelJob(f.project.id, f.job.id);
  assert.equal(f.store.getStructureRevision(f.project.id, cancelled.preparation.id).status, 'cancelled');
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
  assert.deepEqual(f.store.getActivePlan(f.project.id), f.originalPlan);
  const inserted = prepareWriter(f, 5, [{ sources: [] }]);
  const run = f.store.getRunSnapshot(f.project.id, f.job.id);
  assert.equal(run.revision.version, 'structure-revision-run-v1');
  assert.equal(run.project.acceptedChapterCount, 4);
  const added = accept(f, '新插入的第五章没有旧稿替身。');
  assert.deepEqual(f.store.listAccepted(f.project.id).map(row => row.candidateId), [...f.original.map(row => row.candidateId), added.id]);
  assert.equal(f.store.getStructureRevision(f.project.id, inserted.preparation.id).status, 'published');
  assertOldRowsRetained(f, before);
  const backup = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(backup.rows.structure_revision_writers.length, 2);
  assert.equal(backup.rows.structure_revision_publications.length, 1);
});
