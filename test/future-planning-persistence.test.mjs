import test from 'node:test';
import { omitBookReviewTables } from './helpers/backup-schema.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { planningProtectionForPrefix } from '../dist/narrative/future-planning-protection.js';
import { fixture, prepare, save, archive, encode, accept, code } from './helpers/planning-fixtures.mjs';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { makeFuturePlanAmendmentRequest } from '../dist/narrative/future-planning-domain.js';

const emptyPatch = () => ({ upsertNodes: [], removeNodes: [], addLinks: [], removeLinks: [] });
function ready(t) { const f = fixture(t); save(f, prepare(f)); save(f, prepare(f, 'needs-replan')); return f; }
function amendment(f, { read = true, status = 'applied' } = {}) {
  const state = f.store.getPlanningAmendmentState(f.lease), source = f.store.getRunPlan(f.project.id, f.job.id);
  const request = makeFuturePlanAmendmentRequest(state, f.store.getRunCreativeDesign(f.project.id, f.job.id), source);
  const scope = f.store.beginCanonReadScope(f.lease, { operation: 'plan', chapter: request.coverage.basis.chapter,
    canonRevision: request.coverage.basis.canonRevision, planRevision: source.revision, policyHash: f.project.policyHash, seed: [],
    inputHash: hashNarrativeValue(request), planningFrontier: 'future-amend-v1', planningRequestHash: hashNarrativeValue(request),
    planningAmendment: { originReceiptId: request.originReceiptId, attempt: request.attempt } });
  if (read) {
    for (const part of ['nodes', 'links']) { let cursor; do { const page = f.store.readCanon(f.lease, scope.id, { view: 'plan-edit', part, callId: `${part}:${cursor ?? 'first'}`, limit: 16, ...(cursor ? { cursor } : {}) }); cursor = page.nextCursor; } while (cursor); }
  }
  const coverage = { ...structuredClone(state.originReceipt.decision), action: status === 'applied' ? 'keep' : 'needs-replan',
    stopReason: status === 'applied' ? 'coverage-ready' : 'needs-replan', observations: structuredClone(state.inheritedObservations),
    phases: request.coverage.requirements.phaseKeys.map(phaseKey => ({ phaseKey, coverage: 'partial', sceneIds: [`scene-${request.coverage.basis.chapter}`], reason: '保留当前场景。' })),
    pending: status === 'applied' ? [] : [{ key: request.coverage.requirements.phaseKeys[0], reason: '暂时无法调整。', reviewWhen: '再次分析后。' }] };
  const submission = { status, rationale: '持久机制夹具，局部调整未来安排。', patch: emptyPatch(), coverage, observationRetractions: [] };
  if (status === 'applied') { const node = structuredClone(source.nodes.find(node => node.id === 'scene-3')); node.intent = '让消息改变等待方式。'; submission.patch.upsertNodes.push({ node, expectedHash: hashNarrativeValue(source.nodes.find(item => item.id === node.id)) }); }
  return { scope, input: { request, submission }, source };
}
const commit = (f, a) => f.store.savePlanningAmendment(f.lease, a.scope.id, a.input);

test('amendment atomically stores bounded local changes, new-scene coverage references and exact historical labels', async t => {
  const f = ready(t), a = amendment(f), old = a.source.nodes.find(node => node.id === 'scene-3');
  const schemaBeforeAmendment = archive(f).schema;
  const added = { ...structuredClone(old), id: 'local-new-scene', order: 1, title: '回信', intent: '把等待转成决定。' };
  a.input.submission.patch.upsertNodes.push({ node: added, expectedHash: null });
  a.input.submission.patch.addLinks.push({ from: 'scene-1', to: added.id, relation: 'setup-payoff' });
  a.input.submission.coverage.phases.forEach(item => { item.sceneIds = [added.id]; });
  const result = commit(f, a); assert.equal(result.receipt.version, 2); assert.equal(result.plan.revision, a.source.revision + 1);
  const addedId = `${a.input.request.nodeNamespace}${added.id}`; assert(result.plan.nodes.some(node => node.id === addedId));
  assert.equal(result.receipt.decision.phases[0].sceneIds[0], addedId);
  assert.deepEqual(result.receipt.amendment.patch, a.input.submission.patch);
  assert.equal(f.store.getPlanningCoverageState(f.lease).previousUsable, true);
  assert.equal(f.store.getCanonReadManifest(f.project.id, a.scope.id).scope.sealed, true);
  const detail = f.store.getPlanningAmendment(f.project.id, result.receipt.id);
  assert.equal(detail.current, true); assert.equal(detail.summary.changedNodes, 2); assert.equal(detail.summary.changedLinks, 1);
  assert.equal(detail.linkNodes.find(item => item.id === 'scene-1').before.title, '等待');
  assert.equal(detail.nodes.find(item => item.id === old.id).before.intent, old.intent);
  const reopened = f.open('source.sqlite'); assert.deepEqual(reopened.getPlanningAmendment(f.project.id, result.receipt.id), detail);
  const file = join(f.directory, 'amended.novelbackup'); await f.store.exportProjectBackupFile(f.project.id, file, f.options);
  const restored = f.open('restored.sqlite'); await restored.restoreProjectBackupFile(file, { mode: 'import' }, f.options);
  const restoredDetail = restored.getPlanningAmendment(f.project.id, result.receipt.id);
  assert.deepEqual(restoredDetail.receipt, detail.receipt); assert.deepEqual(restoredDetail.nodes, detail.nodes);
  assert.equal(archive(f).schema, schemaBeforeAmendment);
});

test('actual reads are required, and the legacy save API cannot adopt a v7 plan', t => {
  const f = ready(t), a = amendment(f, { read: false });
  assert.throws(() => commit(f, a), code('FUTURE_PLAN_NOT_READ'));
  assert.throws(() => f.store.savePlan(f.lease, { nodes: a.source.nodes, links: a.source.links, baseCanonRevision: 0, expectedRevision: a.source.revision }, a.scope.id));
  f.store.readCanon(f.lease, a.scope.id, { callId: 'actual', view: 'plan-edit', part: 'nodes', limit: 16 });
  assert.equal(commit(f, a).receipt.amendment.status, 'applied');
});

test('a future prerequisite read by accepted prose and its ancestors remain protected', t => {
  const f = fixture(t), p = prepare(f);
  p.input.plan.nodes.find(node => node.id === 'scene-3').storyTime = 0;
  p.input.plan.links.push({ from: 'scene-3', to: 'scene-1', relation: 'causes' }); save(f, p); const chapter = accept(f, '她已听说将来的那封信。');
  save(f, prepare(f, 'needs-replan'));
  const state = f.store.getPlanningAmendmentState(f.lease);
  for (const id of ['book', 'volume', 'chapter-3', 'scene-3']) assert(state.protection.some(item => item.nodeId === id));
  const a = amendment(f); assert.throws(() => commit(f, a), code('FUTURE_PLAN_PROTECTED'));
  a.input.submission.patch = emptyPatch(); a.input.submission.patch.removeLinks.push({ link: a.source.links[0], expectedHash: hashNarrativeValue(a.source.links[0]) });
  assert.throws(() => commit(f, a), code('FUTURE_PLAN_PROTECTED'));
  assert.equal(f.store.getProject(f.project.id).acceptedChapterCount, 1);
  assert.equal(f.store.getRunAcceptedRevision(f.project.id, f.job.id, chapter.candidateId).text, chapter.text);
});

test('an unavailable attempt retains its origin and consumes a durable cap across restarts and repeated needs assessments', t => {
  const f = ready(t), first = amendment(f, { status: 'unavailable' }), origin = first.input.request.originReceiptId;
  commit(f, first); save(f, prepare(f, 'needs-replan'));
  const reopened = f.open('source.sqlite'); assert.equal(reopened.getPlanningAmendmentState(f.lease).originReceipt.id, origin);
  const second = amendment(f, { status: 'unavailable' }); assert.equal(second.input.request.attempt, 2); commit(f, second);
  save(f, prepare(f, 'needs-replan'));
  assert.equal(f.store.getPlanningAmendmentState(f.lease).attemptsUsed, 2);
  assert.throws(() => amendment(f), code('FUTURE_PLAN_ATTEMPT_LIMIT'));
  const page = f.store.listPlanningAmendments(f.project.id, { limit: 1 }); assert.equal(page.items.length, 1); assert(page.nextCursor);
  assert.equal(f.store.listPlanningAmendments(f.project.id, { before: page.nextCursor, limit: 1 }).items[0].attempt, 1);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('a newer attempt makes an older unsealed v7 scope unable to publish', t => {
  const f = ready(t), first = amendment(f), second = amendment(f);
  assert.throws(() => commit(f, first), code('PLANNING_AMENDMENT_ATTEMPT_LIMIT'));
  assert.equal(commit(f, second).receipt.amendment.attempt, 2);
});

test('capacity rejection rolls back result plan, receipt and scope sealing', t => {
  const f = ready(t), a = amendment(f), before = archive(f), constrained = f.open('source.sqlite', { capacityLimits: { totalRows: 1 } });
  assert.throws(() => constrained.savePlanningAmendment(f.lease, a.scope.id, a.input), code('PROJECT_CAPACITY_EXCEEDED'));
  const after = archive(f); for (const table of ['narrative_plans', 'planning_coverage_receipts', 'canon_plan_reads']) assert.deepEqual(after.rows[table], before.rows[table]);
  assert.equal(f.store.getCanonReadManifest(f.project.id, a.scope.id).scope.sealed, false); commit(f, a);
});

test('explicit future chapter removal and renumbering preserves contiguous executable chapters', t => {
  const f = ready(t), a = amendment(f); a.input.submission.patch = emptyPatch();
  for (const id of ['chapter-2', 'scene-2']) a.input.submission.patch.removeNodes.push({ id, expectedHash: hashNarrativeValue(a.source.nodes.find(node => node.id === id)) });
  const old = a.source.nodes.find(node => node.id === 'chapter-3'); a.input.submission.patch.upsertNodes.push({ node: { ...old, chapter: 2, order: 2 }, expectedHash: hashNarrativeValue(old) });
  const saved = commit(f, a); assert.deepEqual(saved.plan.nodes.filter(node => node.kind === 'chapter').map(node => node.chapter), [1, 2]);
  assert.deepEqual(f.store.getPlanningAmendment(f.project.id, saved.receipt.id).summary.affectedChapters, [2, 3]);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('needs-replan cannot erase an inherited observation, and a retraction needs fresh exact source evidence', t => {
  const f = fixture(t); save(f, prepare(f)); const accepted = accept(f, '她终于离开渡口。');
  const observed = prepare(f, 'keep'), evidence = { revisionId: accepted.candidateId, textHash: accepted.textHash, start: 0, end: 2, quote: '她终' };
  f.store.readCanonSource(f.lease, observed.scope.id, { callId: 'observed', revisionId: accepted.candidateId, start: 0, limit: 2 });
  observed.input.decision.observations = [{ kind: 'phase-entered', key: 'waiting', statement: '等待已经开始。', evidence: [evidence] }]; save(f, observed);
  save(f, prepare(f, 'needs-replan'));
  const state = f.store.getPlanningAmendmentState(f.lease); assert.deepEqual(state.inheritedObservations, observed.input.decision.observations);
  assert.deepEqual(state.challengedObservationKeys, ['phase-entered:waiting']);
  commit(f, amendment(f, { status: 'unavailable' }));
  assert.deepEqual(f.store.getPlanningAmendmentState(f.lease).challengedObservationKeys, ['phase-entered:waiting']);
  const a = amendment(f); a.input.submission.patch = emptyPatch(); a.input.submission.coverage.observations = [];
  a.input.submission.observationRetractions = [{ kind: 'phase-entered', key: 'waiting', expectedHash: hashNarrativeValue(state.inheritedObservations[0]), reason: '这句只能证明离开，原观察应撤回。', evidence: [evidence] }];
  assert.throws(() => commit(f, a), code('INVALID_PLANNING_EVIDENCE'));
  f.store.readCanonSource(f.lease, a.scope.id, { callId: 're-read', revisionId: accepted.candidateId, start: 0, limit: 2 });
  const saved = commit(f, a); assert.equal(saved.plan.revision, a.source.revision); assert.deepEqual(saved.receipt.decision.observations, []);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
  save(f, prepare(f, 'needs-replan')); assert.deepEqual(f.store.getPlanningAmendmentState(f.lease).inheritedObservations, []);
});

test('archive replay rejects re-signed patch/protection/attempt tampering, receipt deletion and version downgrade', t => {
  const f = ready(t); commit(f, amendment(f)); const original = archive(f);
  for (const mutate of [r => { r.amendment.protectionHash = '0'.repeat(64); }, r => { r.amendment.patch.upsertNodes[0].node.intent = '伪造计划结果'; }, r => { r.amendment.attempt = 2; }]) {
    const forged = structuredClone(original), row = forged.rows.planning_coverage_receipts.at(-1), receipt = JSON.parse(row.payload); mutate(receipt); row.payload = JSON.stringify(receipt);
    assert.throws(() => f.store.inspectProjectBackup(encode(forged)), code('INVALID_BACKUP'));
  }
  const stripped = structuredClone(original); stripped.rows.planning_coverage_receipts.pop(); assert.throws(() => f.store.inspectProjectBackup(encode(stripped)), code('INVALID_BACKUP'));
  const downgraded = structuredClone(original); downgraded.schema = 21; omitBookReviewTables(downgraded); assert.throws(() => f.store.inspectProjectBackup(encode(downgraded)), code('INVALID_BACKUP'));
  const old = ready(t), legacy = archive(old); legacy.schema = 21; omitBookReviewTables(legacy); old.store.inspectProjectBackup(encode(legacy));
});

test('restoration generation and current candidate prevent delayed future-plan adoption', t => {
  const f = ready(t), delayed = amendment(f), backup = f.store.exportProjectBackup(f.project.id);
  f.store.pauseJob(f.project.id, f.job.id); const preview = f.store.inspectProjectBackup(backup);
  f.store.restoreProjectBackup(backup, { mode: 'replace', expectedProjectFingerprint: preview.target.fingerprint });
  const recovery = f.store.getJobRecovery(f.project.id, f.job.id); f.store.configureRestoredJob(f.project.id, f.job.id, { expectedFence: recovery.expectedFence, connectionId: 'fixture', mcpBindings: [] });
  f.store.resumeJob(f.project.id, f.job.id); f.lease = f.store.claimJob(f.project.id, f.job.id);
  const current = amendment(f); current.input.request = delayed.input.request;
  assert.throws(() => commit(f, current));
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } });
  f.store.saveCandidate(f.lease, { text: '她仍在等船。', baseCanonRevision: 0, policyHash: f.project.policyHash, contextId: context.id });
  assert.throws(() => f.store.getPlanningAmendmentState(f.lease), code('PLANNING_AMENDMENT_UNAVAILABLE'));
});


test('only the selected official ancestry protects future dependencies; old branch contexts remain available', () => {
  // A minimal immutable history fixture isolates the ancestry selector. Existing
  // chapter-revision commands intentionally cannot edit topology themselves.
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE candidates(id TEXT PRIMARY KEY,payload TEXT);
    CREATE TABLE chapter_versions(candidate_id TEXT,project_id TEXT,canon_revision INTEGER);
    CREATE TABLE narrative_contexts(id TEXT PRIMARY KEY,project_id TEXT,payload TEXT);
    CREATE TABLE candidate_contexts(candidate_id TEXT,context_id TEXT);`);
  const context = (id, reads) => ({ id, projectId: 'project', ready: true, planId: 'plan', chapter: 1,
    manifest: { sceneManifests: [{ planReads: reads.map(id => ({ id })) }] } });
  try {
    for (const [id, revision, reads] of [['old', 1, ['book', 'chapter-3', 'scene-3']], ['current', 2, ['book', 'chapter-1', 'scene-1']]]) {
      db.prepare('INSERT INTO candidates VALUES (?,?)').run(id, JSON.stringify({ id, projectId: 'project', baseCanonRevision: 0 }));
      db.prepare('INSERT INTO chapter_versions VALUES (?,?,?)').run(id, 'project', revision);
      db.prepare('INSERT INTO narrative_contexts VALUES (?,?,?)').run(`context-${id}`, 'project', JSON.stringify(context(`context-${id}`, reads)));
      db.prepare('INSERT INTO candidate_contexts VALUES (?,?)').run(id, `context-${id}`);
    }
    assert.deepEqual(planningProtectionForPrefix(db, 'project', 1, { id: 'plan' }).map(item => item.nodeId), ['book', 'chapter-3', 'scene-3']);
    const current = planningProtectionForPrefix(db, 'project', 2, { id: 'plan' });
    assert.deepEqual(current.map(item => item.nodeId), ['book', 'chapter-1', 'scene-1']);
    assert(current.every(item => item.reasons.every(reason => reason.candidateId === 'current')));
    assert.equal(db.prepare('SELECT count(*) n FROM narrative_contexts').get().n, 2);
  } finally { db.close(); }
});

test('an older version marker upgrades to the current schema without changing receipt structure or history', t => {
  const f = ready(t), before = archive(f), db = new DatabaseSync(join(f.directory, 'source.sqlite'));
  const currentVersion = db.prepare('PRAGMA user_version').get().user_version;
  const shape = db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
  db.exec('PRAGMA user_version=25'); db.close();
  const reopened = f.open('source.sqlite'), probe = new DatabaseSync(join(f.directory, 'source.sqlite'));
  try {
    assert.equal(probe.prepare('PRAGMA user_version').get().user_version, currentVersion);
    assert.deepEqual(probe.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all(), shape);
  } finally { probe.close(); }
  assert.deepEqual(JSON.parse(reopened.exportProjectBackup(f.project.id)).rows.planning_coverage_receipts, before.rows.planning_coverage_receipts);
});


test('adaptive and amendment scopes reject a ready chapter context before consuming authority or attempts', t => {
  const f = ready(t), context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } });
  assert.equal(context.ready, true);
  const coverage = prepare(f, 'keep').input.request, state = f.store.getPlanningAmendmentState(f.lease), plan = f.store.getRunPlan(f.project.id, f.job.id);
  const future = makeFuturePlanAmendmentRequest(state, f.store.getRunCreativeDesign(f.project.id, f.job.id), plan);
  const before = f.store.listCanonReadScopes(f.project.id, f.job.id).length;
  for (const [frontier, request] of [['future-tail-v1', coverage], ['future-amend-v1', future]]) {
    assert.throws(() => f.store.beginCanonReadScope(f.lease, { operation: 'plan', chapter: 1, canonRevision: 0,
      planRevision: plan.revision, policyHash: f.project.policyHash, seed: [], contextId: context.id,
      inputHash: hashNarrativeValue(request), planningFrontier: frontier, planningRequestHash: hashNarrativeValue(request),
      ...(frontier === 'future-amend-v1' ? { planningAmendment: { originReceiptId: request.originReceiptId, attempt: request.attempt } } : {}) }), code('CANON_PLAN_NOT_ALLOWED'));
  }
  assert.equal(f.store.listCanonReadScopes(f.project.id, f.job.id).length, before);
  assert.equal(f.store.getPlanningAmendmentState(f.lease).attemptsUsed, 0);
});


test('v7 audit deduplicates ordinary and amendment plan reads and reports exact per-read node and edge counts', t => {
  const f = fixture(t), initial = prepare(f);
  initial.input.plan.links.push({ from: 'scene-1', to: 'scene-3', relation: 'setup-payoff' }); save(f, initial);
  save(f, prepare(f, 'needs-replan')); const a = amendment(f, { read: false });
  const queries = [
    { callId: 'ordinary', view: 'plan', nodeIds: ['scene-1'] },
    { callId: 'duplicate-scene', view: 'plan-edit', part: 'nodes', nodeIds: ['scene-1'] },
    { callId: 'another-node', view: 'plan-edit', part: 'nodes', nodeIds: ['chapter-3'] },
    { callId: 'edge', view: 'plan-edit', part: 'links', nodeIds: ['scene-1'] },
    { callId: 'duplicate-edge', view: 'plan-edit', part: 'links', nodeIds: ['scene-1'] },
  ];
  const pages = queries.map(query => f.store.readCanon(f.lease, a.scope.id, query));
  const manifest = f.store.getCanonReadManifest(f.project.id, a.scope.id);
  assert.deepEqual(manifest.planNodes.map(node => node.id).sort(), ['book', 'chapter-1', 'chapter-3', 'scene-1', 'volume']);
  assert.deepEqual(manifest.planLinks, a.source.links);
  const summary = f.store.listCanonReadScopes(f.project.id, f.job.id).find(item => item.id === a.scope.id);
  assert.equal(summary.providedPlanNodeCount, 5); assert.equal(summary.providedPlanLinkCount, 1); assert.equal(summary.readCount, 5);
  for (const page of pages) {
    const detail = manifest.reads.find(item => item.id === page.readId);
    assert.equal(detail.planRevision, a.source.revision); assert.equal(detail.returnedPlanNodes, page.plan?.nodes.length ?? page.futurePlan.nodes.length);
    assert.equal(detail.returnedPlanLinks, page.futurePlan ? page.futurePlan.links.length : undefined);
    assert.equal(detail.planFragment, undefined); assert.equal(detail.resultHash, page.resultHash);
  }
  assert.deepEqual(manifest.reads.map(item => item.returnedPlanNodes), [4, 1, 1, 0, 0]);
  assert.deepEqual(manifest.reads.map(item => item.returnedPlanLinks), [undefined, 0, 0, 1, 1]);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('v7 audit counts a large node only after complete fragments and exposes exact fragment metadata', t => {
  const f = fixture(t), initial = prepare(f);
  initial.input.plan.nodes.find(node => node.id === 'scene-3').intent = '雨𠮷'.repeat(3600); save(f, initial);
  save(f, prepare(f, 'needs-replan')); const a = amendment(f, { read: false });
  const count = () => f.store.listCanonReadScopes(f.project.id, f.job.id).find(item => item.id === a.scope.id).providedPlanNodeCount;
  const skipped = f.store.readCanon(f.lease, a.scope.id, { callId: 'oversize', view: 'plan-edit', part: 'nodes', nodeIds: ['scene-3'] });
  assert.equal(skipped.futurePlan.nodes.length, 0); assert.equal(skipped.skipped.length, 1); assert.equal(count(), 0);
  const read = (callId, start) => f.store.readCanon(f.lease, a.scope.id, { callId, view: 'plan-edit', part: 'node-source', nodeId: 'scene-3', start, limit: 4000 });
  const first = read('fragment-0', 0), duplicate = read('fragment-0-again', 0);
  assert.equal(first.futurePlan.fragment.end, 4000); assert.equal(first.truncated, true); assert.equal(count(), 0);
  assert.deepEqual(f.store.getCanonReadManifest(f.project.id, a.scope.id).planNodes, []);
  const last = read('fragment-4000', first.futurePlan.fragment.end);
  assert.equal(last.futurePlan.fragment.end, last.futurePlan.fragment.total); assert.equal(last.truncated, false); assert.equal(count(), 1);
  const repeated = read('fragment-complete-repeat', first.futurePlan.fragment.end); assert.equal(count(), 1);
  const manifest = f.store.getCanonReadManifest(f.project.id, a.scope.id);
  assert.deepEqual(manifest.planNodes, [a.source.nodes.find(node => node.id === 'scene-3')]); assert.deepEqual(manifest.planLinks, []);
  for (const page of [first, duplicate, last, repeated]) {
    const fragment = page.futurePlan.fragment, detail = manifest.reads.find(item => item.id === page.readId);
    assert.deepEqual(detail.planFragment, { nodeId: fragment.nodeId, start: fragment.start, end: fragment.end, total: fragment.total });
    assert.equal(detail.returnedPlanNodes, 0); assert.equal(detail.returnedPlanLinks, 0); assert.equal(detail.planRevision, a.source.revision);
    assert.equal(detail.incomplete, fragment.end < fragment.total); assert.equal(detail.resultHash, page.resultHash);
  }
  const summary = f.store.listCanonReadScopes(f.project.id, f.job.id).find(item => item.id === a.scope.id);
  assert.equal(summary.providedPlanLinkCount, 0); assert.equal(summary.readCount, 5);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});
