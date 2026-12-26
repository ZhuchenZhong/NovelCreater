import test from 'node:test';
import { omitBookReviewTables } from './helpers/backup-schema.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { stable, digest, units } from '../dist/canon/search.js';
import { scopeHash } from '../dist/canon/persistence.js';
import { creationContext } from '../dist/creation/persistence.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { makeAdaptivePlanningRequest } from '../dist/narrative/planning-coverage-domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { planningAcceptedPrefix, withPlanningPrefixReplay } from '../dist/narrative/planning-coverage-persistence.js';

const code = expected => error => error?.code === expected;
function fixture(t) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'planning-coverage-')), stores = [];
  const f = { directory, now: 20000, options: { scratchDirectory: directory } };
  f.open = (name, options = {}) => { const store = new NovelStore(join(directory, name), { now: () => f.now, ...options }); stores.push(store); return store; };
  f.store = f.open('source.sqlite'); f.project = f.store.createProject({ title: '渡口', brief: '规划持久化机制夹具。', genres: ['关系'] });
  f.job = f.store.createJob(f.project.id, 20); f.lease = f.store.claimJob(f.project.id, f.job.id);
  for (let i = 0; i < 4; i++) {
    const state = f.store.getJobCreation(f.project.id, f.job.id).state;
    const admitted = f.store.beginCreationAttempt(f.lease, { revision: state.revision, hash: state.hash }).state;
    f.store.submitCreation(f.lease, { revision: admitted.revision, hash: admitted.hash }, creationSubmission(creationContext(admitted, f.project)));
  }
  t.after(() => { for (const store of stores) store.close(); const child = relative(root, directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  return f;
}
function prepare(f, action = 'extend', count = 3) {
  const state = f.store.getPlanningCoverageState(f.lease), plan = f.store.getRunPlan(f.project.id, f.job.id);
  const request = makeAdaptivePlanningRequest(state, f.store.getRunCreativeDesign(f.project.id, f.job.id), plan);
  const scope = f.store.beginCanonReadScope(f.lease, { operation: 'plan', chapter: state.basis.chapter, canonRevision: state.basis.canonRevision,
    planRevision: state.basis.planRevision, policyHash: f.project.policyHash, seed: [], inputHash: hashText(JSON.stringify(request)), planningFrontier: 'future-tail-v1', planningRequestHash: hashNarrativeValue(request) });
  const nodes = [...plan?.nodes ?? []], links = [...plan?.links ?? []];
  if (!plan && action === 'extend') nodes.push({ id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '等待与关系。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '等船', intent: '允许缓慢。' });
  let sceneId;
  if (action === 'extend') for (let i = 0; i < count; i++) {
    const chapter = request.append.fromChapter + i, id = `chapter-${chapter}`; sceneId ??= `scene-${chapter}`;
    nodes.push({ id, kind: 'chapter', parentId: 'volume', order: chapter, title: `章${chapter}`, intent: '让关系变化。', chapter, targetCharacters: 2500 },
      { id: `scene-${chapter}`, kind: 'scene', parentId: id, order: 0, title: '等待', intent: '观察。', storyTime: chapter, actors: [], viewpoint: null, intendedChange: '愿意听完。', requiredMemoryIds: [] });
  }
  else if (plan) {
    const page = f.store.readCanon(f.lease, scope.id, { callId: 'read-tail', view: 'plan', chapterFrom: state.basis.chapter, limit: 16 });
    sceneId = page.plan.nodes.find(node => node.kind === 'scene')?.id;
  }
  const decision = { action, stopReason: action === 'needs-replan' ? 'needs-replan' : 'coverage-ready', rationale: '夹具只验证持久合同。',
    phases: sceneId ? request.requirements.phaseKeys.map(phaseKey => ({ phaseKey, coverage: 'partial', sceneIds: [sceneId], reason: '已安排场景。' })) : [],
    setups: request.requirements.setupKeys.map(setupKey => ({ setupKey, disposition: 'pending', sceneIds: [], reason: '等待正文依据。' })), observations: [],
    pending: action === 'needs-replan' ? request.requirements.phaseKeys.map(key => ({ key, reason: '需要重新设计。', reviewWhen: '重新评估后。' })) : [],
    review: { afterAcceptedCodePoints: 10000, minRemainingPlannedCodePoints: 1000, conditions: [] } };
  return { scope, input: { request, decision, ...(action === 'extend' ? { plan: { nodes, links } } : {}) } };
}
const save = (f, prepared) => f.store.savePlanningCoverage(f.lease, prepared.scope.id, prepared.input);
const archive = f => JSON.parse(f.store.exportProjectBackup(f.project.id));
const encode = value => { const { hash: _hash, ...body } = value; return JSON.stringify({ ...body, hash: hashText(stable(body)) }); };
function accept(f, text) {
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } });
  const p = f.store.getProject(f.project.id), candidate = f.store.saveCandidate(f.lease, { text, baseCanonRevision: p.canonRevision, policyHash: p.policyHash, contextId: context.id });
  for (const kind of p.policy.requiredChecks) f.store.recordCheck(f.lease, { projectId: p.id, candidateId: candidate.id, kind, status: 'pass', issues: [],
    textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash, summary: '机制夹具，不代表文学通过。',
    ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  return f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: `commit:${candidate.id}` }).chapter;
}

test('prefix replay isolates counts, revisions, projects and connections and clears failed or async scopes', t => {
  const f = fixture(t), other = fixture(t); save(f, prepare(f)); save(other, prepare(other));
  const first = accept(f, '𠮷她登船。'), second = accept(f, '她抵达彼岸。'), foreign = accept(other, '另一册书中的雨停了。');
  f.store.restoreProjectBackup(other.store.exportProjectBackup(other.project.id), { mode: 'import' });
  const db = new DatabaseSync(join(f.directory, 'source.sqlite')), separate = new DatabaseSync(join(other.directory, 'source.sqlite'));
  const original = (connection, id) => String(connection.prepare('SELECT payload FROM candidates WHERE id=?').get(id).payload);
  const change = (connection, id, payload) => connection.prepare('UPDATE candidates SET payload=? WHERE id=?').run(payload, id);
  const corrupt = payload => JSON.stringify({ ...JSON.parse(payload), text: '与原哈希不符的正文。' });
  try {
    db.exec('BEGIN'); separate.exec('BEGIN');
    const one = planningAcceptedPrefix(db, f.project.id, 1), foreignPrefix = planningAcceptedPrefix(db, other.project.id, 1);
    const firstRaw = original(db, first.candidateId), secondRaw = original(db, second.candidateId);
    change(separate, foreign.candidateId, corrupt(original(separate, foreign.candidateId)));
    withPlanningPrefixReplay(db, f.project.id, () => {
      const copy = planningAcceptedPrefix(db, f.project.id, 1); copy.codePoints = -1;
      assert.deepEqual(planningAcceptedPrefix(db, f.project.id, 1), one, 'A caller cannot mutate the memo.');
      assert.equal(planningAcceptedPrefix(db, f.project.id, 2).chapterCount, 2);
      withPlanningPrefixReplay(db, other.project.id, () => {
        assert.deepEqual(planningAcceptedPrefix(db, other.project.id, 1), foreignPrefix);
        assert.throws(() => withPlanningPrefixReplay(separate, other.project.id, () => planningAcceptedPrefix(separate, other.project.id, 1)), code('CORRUPT_DATA'));
      });
      assert.deepEqual(planningAcceptedPrefix(db, f.project.id, 1), one, 'The outer project scope is restored.');
    });
    change(db, second.candidateId, corrupt(secondRaw));
    withPlanningPrefixReplay(db, f.project.id, () => {
      assert.deepEqual(planningAcceptedPrefix(db, f.project.id, 2, 1), one, 'A short count still skips future prose hash validation.');
      assert.throws(() => planningAcceptedPrefix(db, f.project.id, 2), code('CORRUPT_DATA'));
      assert.deepEqual(planningAcceptedPrefix(db, f.project.id, 1), one);
    });
    const failure = new Error('stop replay');
    assert.throws(() => withPlanningPrefixReplay(db, f.project.id, () => { planningAcceptedPrefix(db, f.project.id, 1); throw failure; }), error => error === failure);
    change(db, first.candidateId, corrupt(firstRaw));
    assert.throws(() => planningAcceptedPrefix(db, f.project.id, 1), code('CORRUPT_DATA'));
    assert.throws(() => withPlanningPrefixReplay(db, f.project.id, () => planningAcceptedPrefix(db, f.project.id, 1)), code('CORRUPT_DATA'));
    change(db, first.candidateId, firstRaw);
    assert.throws(() => withPlanningPrefixReplay(db, f.project.id, () => { planningAcceptedPrefix(db, f.project.id, 1); return Promise.resolve(); }), code('PLANNING_REPLAY_ASYNC'));
    change(db, first.candidateId, corrupt(firstRaw));
    assert.throws(() => planningAcceptedPrefix(db, f.project.id, 1), code('CORRUPT_DATA'));
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); if (separate.isTransaction) separate.exec('ROLLBACK'); db.close(); separate.close(); }
});

test('ordinary Store coverage calls reread changed prose after a successful call', t => {
  const f = fixture(t); save(f, prepare(f)); const accepted = accept(f, '她把信放在船头。');
  assert.equal(f.store.getPlanningCoverageState(f.lease).basis.accepted.chapterCount, 1);
  const db = new DatabaseSync(join(f.directory, 'source.sqlite'));
  try {
    const row = db.prepare('SELECT payload FROM candidates WHERE id=?').get(accepted.candidateId), candidate = JSON.parse(row.payload);
    db.prepare('UPDATE candidates SET payload=? WHERE id=?').run(JSON.stringify({ ...candidate, text: '篡改正文。' }), accepted.candidateId);
    assert.throws(() => f.store.getPlanningCoverageState(f.lease), code('CORRUPT_DATA'));
  } finally { db.close(); }
});

test('coverage saves plan and immutable receipt together; keep seals a separate logical artifact and survives restart', t => {
  const f = fixture(t), first = save(f, prepare(f));
  assert.equal(first.plan.nodes.filter(node => node.kind === 'chapter').length, 3);
  assert.equal(first.receipt.basis.planRevision, null); assert.equal(first.receipt.resultPlanRevision, first.plan.revision);
  assert.equal(f.store.getPlanningCoverageState(f.lease).previousUsable, true);
  const prepared = prepare(f, 'keep'), kept = save(f, prepared);
  assert.deepEqual(kept.plan, first.plan); assert.equal(kept.receipt.basis.previousReceiptId, first.receipt.id);
  assert.equal(f.store.getCanonReadManifest(f.project.id, prepared.scope.id).scope.sealed, true);
  assert.equal(f.store.listCanonReadScopes(f.project.id, f.job.id)[0].binding.kind, 'coverage');
  assert.throws(() => save(f, prepared), code('CANON_SCOPE_CHANGED'));
  const reopened = f.open('source.sqlite'); assert.deepEqual(reopened.getPlanningCoverageState(f.lease), f.store.getPlanningCoverageState(f.lease));
  const rows = archive(f).rows; assert.equal(rows.narrative_plans.length, 1); assert.equal(rows.planning_coverage_receipts.length, 2);
  assert.equal(rows.canon_plan_reads.length, 1); assert.deepEqual(f.store.getPlanningCoverageView(f.project.id).due, []);
});

test('future planned scenes are visible only in author v6 and actual reads authorize cross-window dependencies', t => {
  const f = fixture(t); save(f, prepare(f));
  const plan = f.store.getRunPlan(f.project.id, f.job.id);
  const old = f.store.beginCanonReadScope(f.lease, { operation: 'plan', chapter: 1, canonRevision: 0, planRevision: plan.revision, policyHash: f.project.policyHash, seed: [], inputHash: '0'.repeat(64) });
  assert.equal(old.recipeVersion, 'canon-read-v5'); assert.equal(f.store.readCanon(f.lease, old.id, { callId: 'old', view: 'plan', limit: 16 }).plan.nodes.length, 0);
  const prepared = prepare(f), edge = { from: 'scene-3', to: 'scene-4', relation: 'setup-payoff' }; prepared.input.plan.links.push(edge);
  assert.throws(() => save(f, prepared), code('CANON_PLAN_NOT_PROVIDED'));
  const page = f.store.readCanon(f.lease, prepared.scope.id, { callId: 'tail', view: 'plan', nodeIds: ['scene-3'] }); assert(page.plan.nodes.some(node => node.id === 'scene-3'));
  const saved = save(f, prepared); assert(saved.plan.links.some(link => link.from === edge.from && link.to === edge.to));
  assert.throws(() => f.store.beginCanonReadScope(f.lease, { operation: 'draft', chapter: 1, canonRevision: 0, planRevision: saved.plan.revision, policyHash: f.project.policyHash, seed: [], inputHash: '0'.repeat(64), planningFrontier: 'future-tail-v1' }));
});

test('v6 plans cannot bypass their coverage receipt through the legacy save API', t => {
  const f = fixture(t), prepared = prepare(f);
  assert.throws(() => f.store.savePlan(f.lease, { ...prepared.input.plan, baseCanonRevision: 0, expectedRevision: null }, prepared.scope.id), code('CANON_BINDING'));
  assert.equal(f.store.getCanonReadManifest(f.project.id, prepared.scope.id).scope.sealed, false);
  save(f, prepared); const stripped = archive(f); stripped.rows.planning_coverage_receipts = [];
  assert.throws(() => f.store.inspectProjectBackup(encode(stripped)), code('INVALID_BACKUP'));
});

test('stale source, lease, changed constraints, modified old nodes and non-contiguous appends cannot publish', t => {
  const f = fixture(t), delayed = prepare(f); save(f, prepare(f));
  assert.throws(() => save(f, delayed), code('CANON_SCOPE_CHANGED'));
  const changed = prepare(f); changed.input.request.append.maxAddedChapters++; assert.throws(() => save(f, changed), code('INVALID_PLANNING_COVERAGE'));
  const oldNode = prepare(f); oldNode.input.plan.nodes[0].title = '偷偷改名'; assert.throws(() => save(f, oldNode), code('CANON_PLAN_NOT_PROVIDED'));
  const gap = prepare(f); gap.input.plan.nodes.find(node => node.id === 'chapter-4').chapter = 99; assert.throws(() => save(f, gap), code('INVALID_PLANNING_COVERAGE'));
  const prepared = prepare(f); f.store.pauseJob(f.project.id, f.job.id); f.store.resumeJob(f.project.id, f.job.id); const current = f.store.claimJob(f.project.id, f.job.id);
  assert.throws(() => save(f, prepared)); f.lease = current;
  assert.equal(archive(f).rows.planning_coverage_receipts.length, 1);
});

test('capacity refusal rolls back plan, receipt and scope seal as one transaction', t => {
  const f = fixture(t), prepared = prepare(f), constrained = f.open('source.sqlite', { capacityLimits: { totalRows: 1 } });
  assert.throws(() => constrained.savePlanningCoverage(f.lease, prepared.scope.id, prepared.input), code('PROJECT_CAPACITY_EXCEEDED'));
  const rows = archive(f).rows; assert.equal(rows.narrative_plans.length, 0); assert.equal(rows.planning_coverage_receipts.length, 0);
  assert.equal(f.store.getCanonReadManifest(f.project.id, prepared.scope.id).scope.sealed, false);
  assert.equal(save(f, prepared).receipt.decision.action, 'extend');
});

test('natural accepted growth preserves a prior prefix and evidence can be inherited only after its original read is verified', t => {
  const f = fixture(t); save(f, prepare(f)); const accepted = accept(f, '𠮷雨 A😀\n');
  let state = f.store.getPlanningCoverageState(f.lease);
  assert.equal(state.previousUsable, true); assert.equal(state.basis.accepted.chapterCount, 1);
  assert.equal(state.basis.accepted.codePoints, 6); assert.equal(state.basis.accepted.hanCharacters, 2); assert.equal(state.acceptedCodePointsSinceReview, 6);
  const prepared = prepare(f, 'keep');
  const evidence = { revisionId: accepted.candidateId, textHash: accepted.textHash, start: 0, end: 2, quote: '𠮷雨' };
  prepared.input.decision.observations = [{ kind: 'phase-entered', key: 'waiting', statement: '作者认为阶段已经开始。', evidence: [evidence] }];
  assert.throws(() => save(f, prepared), code('INVALID_PLANNING_COVERAGE'));
  f.store.readCanonSource(f.lease, prepared.scope.id, { callId: 'actual-source', revisionId: accepted.candidateId, start: 0, limit: 2 });
  save(f, prepared); accept(f, '她仍在等船。');
  state = f.store.getPlanningCoverageState(f.lease); assert.equal(state.previousUsable, true);
  const inherited = prepare(f, 'keep'); inherited.input.decision.observations = structuredClone(prepared.input.decision.observations);
  save(f, inherited); f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
  const db = new DatabaseSync(join(f.directory, 'source.sqlite'));
  try { const row = db.prepare('SELECT payload FROM candidates WHERE id=?').get(accepted.candidateId), candidate = JSON.parse(row.payload); candidate.text += '改'; candidate.textHash = hashText(candidate.text);
    db.prepare('UPDATE candidates SET payload=? WHERE id=?').run(JSON.stringify(candidate), accepted.candidateId); } finally { db.close(); }
  assert.equal(f.store.getPlanningCoverageState(f.lease).previousUsable, false, 'changed earlier official prose invalidates inherited evidence');
});

test('an old scope cannot adopt a newer request after a same-prefix keep assessment', t => {
  const f = fixture(t); save(f, prepare(f)); const delayed = prepare(f, 'keep');
  save(f, prepare(f, 'keep')); const current = prepare(f, 'keep');
  delayed.input = current.input;
  assert.throws(() => save(f, delayed), code('CANON_BINDING'));
  assert.equal(f.store.getCanonReadManifest(f.project.id, delayed.scope.id).scope.sealed, false);
  assert.equal(archive(f).rows.planning_coverage_receipts.length, 2);
});

test('backup replays extend and independent no-op receipts, rejects rehashed tampering and preserves old schema without invented receipts', async t => {
  const f = fixture(t); save(f, prepare(f)); save(f, prepare(f, 'keep'));
  const file = join(f.directory, 'coverage.novelbackup'); await f.store.exportProjectBackupFile(f.project.id, file, f.options);
  const target = f.open('target.sqlite'); await target.restoreProjectBackupFile(file, { mode: 'import' }, f.options);
  assert.deepEqual(target.getPlanningCoverageView(f.project.id), f.store.getPlanningCoverageView(f.project.id));
  const original = archive(f);
  for (const change of [receipt => { receipt.basis.accepted.hash = '0'.repeat(64); }, receipt => { receipt.decision.phases[0].phaseKey = 'foreign-phase'; },
    receipt => { receipt.decision.observations = [{ kind: 'phase-entered', key: 'waiting', statement: '凭空完成。', evidence: [{ revisionId: 'invented', textHash: 'a'.repeat(64), start: 0, end: 1, quote: '雨' }] }]; },
    receipt => { receipt.basis.previousReceiptId = 'missing'; }]) {
    const forged = structuredClone(original), row = forged.rows.planning_coverage_receipts[1], receipt = JSON.parse(row.payload); change(receipt); row.payload = JSON.stringify(receipt);
    assert.throws(() => f.store.inspectProjectBackup(encode(forged)), code('INVALID_BACKUP'));
  }
  const legacy = fixture(t), old = archive(legacy); old.schema = 20; omitBookReviewTables(old); delete old.rows.planning_coverage_receipts;
  const restored = legacy.open('legacy.sqlite'); restored.restoreProjectBackup(encode(old), { mode: 'import' }); assert.equal(restored.getPlanningCoverageView(legacy.project.id).latest, null);
  old.rows.planning_coverage_receipts = []; assert.throws(() => legacy.store.inspectProjectBackup(encode(old)), code('INVALID_BACKUP'));
});

test('restore generation CAS rejects a delayed request even after re-admitting a current lease and scope', t => {
  const f = fixture(t); save(f, prepare(f)); const delayed = prepare(f, 'keep'), saved = f.store.exportProjectBackup(f.project.id);
  f.store.pauseJob(f.project.id, f.job.id);
  const preview = f.store.inspectProjectBackup(saved);
  f.store.restoreProjectBackup(saved, { mode: 'replace', expectedProjectFingerprint: preview.target.fingerprint });
  const recovery = f.store.getJobRecovery(f.project.id, f.job.id);
  f.store.configureRestoredJob(f.project.id, f.job.id, { expectedFence: recovery.expectedFence, connectionId: 'fixture', mcpBindings: [] });
  f.store.resumeJob(f.project.id, f.job.id); f.lease = f.store.claimJob(f.project.id, f.job.id);
  const current = prepare(f, 'keep'); current.input.request = delayed.input.request;
  assert.throws(() => save(f, current), code('PLANNING_COVERAGE_CHANGED'));
  assert.equal(archive(f).rows.planning_coverage_receipts.length, 1);
});

test('a re-signed fake preparation event cannot make arbitrary future-plan edits inherit an assessment', t => {
  const f = fixture(t), first = save(f, prepare(f));
  const changed = structuredClone(first.plan); changed.nodes.find(node => node.id === 'chapter-3').intent = '未来计划已改变，需要重新评价。';
  f.store.savePlan(f.lease, { nodes: changed.nodes, links: changed.links, baseCanonRevision: 0, expectedRevision: first.plan.revision });
  const state = f.store.getPlanningCoverageState(f.lease); assert.equal(state.previousUsable, false);
  const current = prepare(f, 'keep'); save(f, current);
  const forged = archive(f), receiptRow = forged.rows.planning_coverage_receipts[1], receipt = JSON.parse(receiptRow.payload);
  const source = f.store.getRunPlan(f.project.id, f.job.id), design = f.store.getRunCreativeDesign(f.project.id, f.job.id);
  const request = makeAdaptivePlanningRequest({ ...state, previousUsable: true }, design, source);
  receipt.triggers = request.triggers; receiptRow.payload = JSON.stringify(receipt);
  const scopeRow = forged.rows.canon_read_scopes.find(row => row.id === receipt.scopeId), scope = JSON.parse(scopeRow.payload);
  scope.planningRequestHash = hashNarrativeValue(request); scope.basisHash = scopeHash(scope); scopeRow.payload = JSON.stringify(scope);
  for (const row of forged.rows.canon_reads.filter(row => row.scope_id === scope.id)) {
    const result = JSON.parse(row.result); result.basisHash = scope.basisHash;
    const { resultHash: _hash, ...body } = result; result.resultHash = digest(body); row.result = JSON.stringify(result); row.result_hash = result.resultHash; row.result_units = units(result);
  }
  forged.rows.events.push({ sequence: Math.max(...forged.rows.events.map(row => row.sequence)) + 1, project_id: f.project.id, job_id: f.job.id,
    type: 'plan.temporal-recovered', data: JSON.stringify({ chapter: 1, previousPlanRevision: first.plan.revision, planRevision: source.revision, canonRevision: 0, reasons: ['identity'] }), created_at: f.now });
  assert.throws(() => f.store.inspectProjectBackup(encode(forged)), code('INVALID_BACKUP'));
});

test('a bound current-chapter identity preparation preserves coverage and survives archive replay', t => {
  const f = fixture(t), prepared = prepare(f);
  prepared.input.plan.nodes.find(node => node.id === 'scene-2').actors = [{ id: 'waiting-person', desire: '听完消息', identity: { kind: 'unbound', reason: 'new' } }];
  const first = save(f, prepared); accept(f, '她等到了船。');
  assert.equal(f.store.getChapterPreparation(f.project.id, f.job.id, 2).ready, false);
  const scope = f.store.beginCanonReadScope(f.lease, { operation: 'replan', chapter: 2, canonRevision: 1, planRevision: first.plan.revision,
    policyHash: f.project.policyHash, seed: [], inputHash: hashText('current chapter identity preparation') });
  const nodes = structuredClone(first.plan.nodes); nodes.find(node => node.id === 'scene-2').actors[0].identity.reason = 'unresolved';
  f.store.saveTemporalChapterPlan(f.lease, { nodes, links: first.plan.links, baseCanonRevision: 1, expectedRevision: first.plan.revision }, scope.id);
  assert.equal(f.store.getChapterPreparation(f.project.id, f.job.id, 2).ready, true);
  assert.equal(f.store.getPlanningCoverageState(f.lease).previousUsable, true);
  save(f, prepare(f, 'keep'));
  const target = f.open('prepared.sqlite'); target.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
  assert.deepEqual(target.getPlanningCoverageView(f.project.id), f.store.getPlanningCoverageView(f.project.id));
});
