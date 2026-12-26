import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import { omitImageTables } from './helpers/backup-schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NovelStore } from '../dist/core/store.js';
import { startAuthorPlanRead } from './helpers/plan-read-fixture.mjs';
import { hashText } from '../dist/core/domain.js';
import { digest, stable, searchCanon } from '../dist/canon/search.js';

const code = expected => error => error?.code === expected;
const root = resolve('.test-runs');
const canonTables = ['canon_candidate_reads', 'canon_report_reads', 'canon_plan_reads', 'canon_reads', 'canon_read_scopes'];
const seal = archive => { const { hash, ...data } = archive; return JSON.stringify({ ...data, hash: digest(data) }); };
const span = (c, start = 0, end = [...c.text].length) => ({ revisionId: c.id, start, end, quote: [...c.text].slice(start, end).join('') });
function fixture(t) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'canon-store-')), opened = [];
  const f = { dir, now: 10000 };
  f.open = (name = 'novels.sqlite') => { const store = new NovelStore(join(dir, name), { now: () => f.now }); opened.push(store); return store; };
  f.store = f.open(); f.project = f.store.createProject({ title: '分层检索', brief: '离线领域夹具，不代表文学或语义检索质量。', genres: ['悬疑'] });
  t.after(() => { for (const store of opened) store.close(); const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  return f;
}
function newJob(f, chapters = 1, mode = 'legacy') { f.job = f.store.createJob(f.project.id, chapters, { inceptionMode: 'legacy', planningMode: mode }); f.lease = f.store.claimJob(f.project.id, f.job.id, 1000); }
function candidate(f, text = '林舟继续寻找钥匙。', extra = {}) {
  const p = f.store.getRunSnapshot(f.project.id, f.job.id).project;
  return f.store.saveCandidate(f.lease, { text, baseCanonRevision: p.canonRevision, policyHash: p.policyHash, ...extra });
}
function report(f, c, kind = 'continuity', extra = {}) { return { projectId: f.project.id, candidateId: c.id, textHash: c.textHash, baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash,
  kind, status: 'pass', issues: [], summary: '确定性审核夹具', ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}), ...extra }; }
function accept(f, text, entries = () => [], extra = {}, network = () => []) {
  const c = candidate(f, text, extra); f.store.recordCheck(f.lease, report(f, c));
  const operations = network(c), state = { upsert: entries(c), remove: [] };
  f.store.recordCheck(f.lease, report(f, c, 'state', { proposedDelta: operations.length ? { version: 3, state, network: { operations } } : state }));
  f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: c.id }); return c;
}
function history(f, count = 4, stableHolders = false) {
  newJob(f, count); f.originals = [];
  for (let i = 1; i <= count; i++) f.originals.push(accept(f, i === 1 ? '林舟知道钥匙在 Q-7。苏禾相信钥匙在 Q-70。😀尾页。' : `第${i}章，核查旧日记录。`, c => i === 1 ? [
    { id: 'known-lin', subject: '林舟', layer: 'knowledge', holder: stableHolders ? '@network:lin' : '林舟', value: '钥匙在 Q-7', evidence: [span(c, 0, 13)] },
    { id: 'known-su', subject: '苏禾', layer: 'belief', holder: stableHolders ? '@network:su' : '苏禾', value: '钥匙在 Q-70', evidence: [span(c, 13, 27)] },
    { id: 'fact', subject: '钥匙', layer: 'fact', value: '钥匙曾在旧屋', evidence: [span(c, 0, 4)] },
  ] : [], {}, c => stableHolders && i === 1 ? [['lin', '林舟'], ['su', '苏禾']].map(([key, name]) => ({ op: 'create', key, content: { kind: 'entity', entityType: 'person', name, aliases: [], description: '正文中分别出现的人物', identity: 'established' }, evidence: [span(c)] })) : []));
}
function scope(f, operation = 'draft', extra = {}) {
  const run = f.store.getRunSnapshot(f.project.id, f.job.id), plan = f.store.getRunPlan(f.project.id, f.job.id), c = run.job.candidateId ? f.store.getCandidate(f.project.id, run.job.candidateId) : null;
  return f.store.beginCanonReadScope(f.lease, { operation, chapter: run.job.startChapter + run.job.completedChapters, canonRevision: run.canon.revision, policyHash: run.project.policyHash,
    planRevision: plan?.revision ?? null, candidateId: c?.id ?? null, candidateTextHash: c?.textHash ?? null, seed: [], inputHash: hashText('trusted host operation input'), ...(operation === 'review' ? { checkKind: 'continuity' } : {}), ...extra });
}
function nodes(count) {
  const result = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '钥匙', intent: '寻找旧物' }, { id: 'vol', kind: 'volume', parentId: 'book', order: 0, title: '卷', intent: '核对记忆' }];
  for (let i = 1; i <= count; i++) result.push({ id: `ch${i}`, kind: 'chapter', parentId: 'vol', order: i, chapter: i, targetCharacters: 1000, title: `第${i}章`, intent: '追查' },
    { id: `s${i}`, kind: 'scene', parentId: `ch${i}`, order: 0, title: '旧屋', intent: '核对', storyTime: i, actors: [{ id: '林舟', desire: '找到钥匙', identity: { kind: 'unbound', reason: 'unresolved' } }], viewpoint: '林舟', intendedChange: '排除错误地址', requiredMemoryIds: [] });
  return result;
}

test('lexical identifiers exclude opaque IDs and distinguish Q-7 from Q-70 without claiming alias recall', () => {
  const entries = [
    { id: 'uuid-Q-7', subject: '无关', value: '未提及编号', layer: 'fact', evidence: [] },
    { id: 'real', subject: '钥匙', value: '保存在 Q-7', layer: 'fact', evidence: [] },
    { id: 'near', subject: '钥匙', value: '保存在 Q-70', layer: 'fact', evidence: [] },
    { id: 'unicode', subject: '𠮷宁', value: '莉拉的旧名未知', layer: 'fact', evidence: [] },
  ];
  assert.deepEqual(searchCanon(entries, { callId: 'x', query: 'Q-7' }).map(e => e.id), ['real']);
  assert.deepEqual(searchCanon(entries, { callId: 'x', query: 'Q-70' }).map(e => e.id), ['near']);
  assert.deepEqual(searchCanon(entries, { callId: 'x', entryIds: ['uuid-Q-7'] }).map(e => e.id), ['uuid-Q-7']);
  assert.deepEqual(searchCanon(entries, { callId: 'x', query: '𠮷宁' }).map(e => e.id), ['unicode']);
  assert.deepEqual(searchCanon(entries, { callId: 'x', query: '另一别名' }), []);
});

test('fixed snapshot search audits zero hits, exact pagination, replay and bounded source windows across reopen', t => {
  const f = fixture(t); history(f); newJob(f); const s = scope(f);
  assert.equal(f.store.listCanonReadScopes(f.project.id, f.job.id)[0].readCount, 0);
  const page = f.store.readCanon(f.lease, s.id, { callId: 'first', limit: 1, query: undefined }); assert.equal(page.entries.length, 1); assert.equal(page.truncated, true);
  assert.deepEqual(f.store.readCanon(f.lease, s.id, { callId: 'first', limit: 1 }), page);
  assert.throws(() => f.store.readCanon(f.lease, s.id, { callId: 'first', query: 'Q-7' }), code('CANON_READ_CONFLICT'));
  const next = f.store.readCanon(f.lease, s.id, { callId: 'next', limit: 1, cursor: page.nextCursor }); assert.notEqual(next.entries[0].id, page.entries[0].id);
  assert.throws(() => f.store.readCanon(f.lease, s.id, { callId: 'different-query', query: 'Q-7', limit: 1, cursor: page.nextCursor }), code('CANON_CURSOR'));
  const empty = f.store.readCanon(f.lease, s.id, { callId: 'empty', query: '从未出现的人名' }); assert.deepEqual(empty.entries, []);
  const source = f.store.readCanonSource(f.lease, s.id, { callId: 'source', revisionId: f.originals[0].id, start: 1, limit: 7 }); assert.equal(source.text, [...f.originals[0].text].slice(1, 8).join(''));
  const manifest = f.store.getCanonReadManifest(f.project.id, s.id); assert.equal(manifest.reads.length, 4); assert.equal(manifest.reads[2].query.query, '从未出现的人名'); assert.equal(manifest.reads[2].returnedEntries, 0); assert.equal(manifest.reads[2].truncated, false);
  assert.equal(manifest.reads[3].start, 1); assert.equal(manifest.reads[3].end, 8);
  f.store.close(); f.store = f.open(); assert.deepEqual(f.store.getCanonReadManifest(f.project.id, s.id), manifest);
  const another = f.store.createProject({ title: '他书', brief: '独立项目', genres: ['悬疑'] }); assert.throws(() => f.store.getCanonReadManifest(another.id, s.id), code('CANON_SCOPE_NOT_FOUND'));
});

test('seed identity, call count, current phase, policy and lease generation fail closed', t => {
  const f = fixture(t); history(f); newJob(f); const canon = f.store.getCanon(f.project.id);
  assert.throws(() => scope(f, 'draft', { seed: [{ ...canon.entries[0], value: '伪造' }] }), code('CANON_SEED_MISMATCH'));
  const s = scope(f); for (let i = 0; i < 24; i++) f.store.readCanon(f.lease, s.id, { callId: `empty-${i}`, query: '未出现' });
  assert.throws(() => f.store.readCanon(f.lease, s.id, { callId: 'over', query: '未出现' }), code('CANON_READ_BUDGET'));
  const fresh = scope(f); const old = f.lease; f.now += 1001; const anotherStore = f.open(); f.lease = anotherStore.claimJob(f.project.id, f.job.id, 1000);
  assert.throws(() => f.store.readCanon(old, fresh.id, { callId: 'late' }), code('LEASE_LOST'));
  assert.throws(() => f.store.readCanon(f.lease, fresh.id, { callId: 'stolen' }), code('CANON_SCOPE_OWNER'));
  const current = scope(f); f.store.updatePolicy(f.project.id, { ...f.project.policy, maxRevisions: 3 });
  assert.throws(() => f.store.readCanon(f.lease, current.id, { callId: 'new-policy' }), code('CANON_SCOPE_CHANGED'));
  const c = candidate(f); assert.throws(() => scope(f, 'draft'), code('CANON_SCOPE_CHANGED')); assert.equal(c.chapter, 5);
});

test('candidate and report bindings seal atomically; unread evidence leaves scope and report head unchanged', t => {
  const f = fixture(t); history(f); newJob(f); const draft = scope(f), c = candidate(f, undefined, { readScopeId: draft.id });
  assert.equal(f.store.getCanonReadManifest(f.project.id, draft.id).scope.sealed, true);
  assert.throws(() => f.store.readCanon(f.lease, draft.id, { callId: 'late' }), code('CANON_SCOPE_CHANGED'));
  const review = scope(f, 'review'), issue = { code: 'past', severity: 'minor', message: '核对旧文', evidence: [span(f.originals[0], 0, 4)] };
  assert.throws(() => f.store.recordCheck(f.lease, report(f, c, 'continuity', { issues: [issue] }), review.id), code('INVALID_EVIDENCE'));
  assert.deepEqual(f.store.getChecks(f.project.id, c.id), []); assert.equal(f.store.getCanonReadManifest(f.project.id, review.id).scope.sealed, false);
  f.store.readCanonSource(f.lease, review.id, { callId: 'past', revisionId: f.originals[0].id, start: 0, limit: 4 });
  const recorded = f.store.recordCheck(f.lease, report(f, c, 'continuity', { issues: [issue] }), review.id);
  assert.deepEqual(f.store.listCanonReadScopes(f.project.id, f.job.id)[0].binding, { kind: 'report', id: recorded.id });
  const state = scope(f, 'review', { checkKind: 'state' }); f.store.recordCheck(f.lease, report(f, c, 'state'), state.id);
  f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: c.id });
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('required planning reads authorize new memory dependencies, with rollback before plan publication', t => {
  const f = fixture(t); history(f); newJob(f, 1, 'required'); const s = scope(f, 'plan'), planNodes = nodes(5); planNodes.find(n => n.id === 's5').requiredMemoryIds = ['known-lin'];
  const draft = { nodes: planNodes, links: [], expectedRevision: null, baseCanonRevision: 4 };
  assert.throws(() => f.store.savePlan(f.lease, draft, s.id), code('CANON_MEMORY_NOT_PROVIDED')); assert.equal(f.store.getActivePlan(f.project.id), null);
  f.store.readCanon(f.lease, s.id, { callId: 'require', entryIds: ['known-lin'] }); const plan = f.store.savePlan(f.lease, draft, s.id);
  assert.equal(plan.revision, 1); assert.equal(f.store.getCanonReadManifest(f.project.id, s.id).scope.sealed, true);
  assert.deepEqual(f.store.listCanonReadScopes(f.project.id, f.job.id)[0].binding, { kind: 'plan', id: 1 });
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('scene audience hides other holders and never extends one permitted evidence snippet into a full old chapter', t => {
  const f = fixture(t); history(f, 4, true); newJob(f, 1, 'required');
  const entity = f.store.getStoryNetwork(f.project.id).records.find(record => record.content.name === '林舟');
  const draft = { nodes: nodes(5), links: [], expectedRevision: null, baseCanonRevision: 4 };
  for (const scene of draft.nodes.filter(node => node.kind === 'scene')) scene.actors[0].identity = { kind: 'entity', target: { id: entity.id, version: entity.version, hash: entity.hash } };
  f.store.savePlan(f.lease, draft, startAuthorPlanRead(f.store, f.lease, draft).id);
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } }); assert.equal(context.ready, true);
  assert.throws(() => scope(f, 'draft'), code('CANON_CONTEXT_REQUIRED'));
  assert.throws(() => scope(f, 'draft', { contextId: context.id, audience: { kind: 'author' } }), code('CANON_AUDIENCE'));
  assert.throws(() => scope(f, 'draft', { contextId: context.id, providedSources: [span(f.originals[0])] }), code('CANON_SOURCE_NOT_ALLOWED'));
  const s = scope(f, 'draft', { contextId: context.id }); const visible = f.store.readCanon(f.lease, s.id, { callId: 'visible' });
  assert.deepEqual(visible.entries.map(e => e.id), ['fact', 'known-lin']);
  assert.deepEqual(f.store.readCanon(f.lease, s.id, { callId: 'hidden', subjects: ['苏禾'] }).entries, []);
  const allowed = f.store.readCanonSource(f.lease, s.id, { callId: 'snippet', revisionId: f.originals[0].id, start: 0, limit: 4 }); assert.equal(allowed.text, span(f.originals[0], 0, 4).quote);
  assert.throws(() => f.store.readCanonSource(f.lease, s.id, { callId: 'whole', revisionId: f.originals[0].id, start: 0, limit: 100 }), code('CANON_SOURCE_NOT_ALLOWED'));
  assert.throws(() => candidate(f, undefined, { readScopeId: s.id }), code('CANON_BINDING'));
  const c = candidate(f, undefined, { readScopeId: s.id, contextId: context.id }); assert.equal(c.chapter, 5);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('revision scope sees the actual prefix and rejects original future suffix despite higher official head', t => {
  const f = fixture(t); history(f); f.job = f.store.createRevisionJob(f.project.id, { chapter: 2, expectedCandidateId: f.originals[1].id, instruction: '复核旧章', replacementText: '修订章' }); f.lease = f.store.claimJob(f.project.id, f.job.id);
  const s = scope(f, 'plan'); assert.equal(s.canonRevision, 1); assert.equal(s.revisionJobId, f.job.id);
  f.store.readCanonSource(f.lease, s.id, { callId: 'prefix', revisionId: f.originals[0].id, start: 0, limit: 4 });
  for (const source of f.originals.slice(1)) assert.throws(() => f.store.readCanonSource(f.lease, s.id, { callId: source.id, revisionId: source.id, start: 0, limit: 2 }), code('CANON_SOURCE_NOT_ALLOWED'));
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('portable backup preserves sealed reads but restores no scope write capability, rejecting rehashed forged query/results', t => {
  const f = fixture(t); history(f); newJob(f); const s = scope(f); f.store.readCanon(f.lease, s.id, { callId: 'q', query: 'Q-7' }); candidate(f, undefined, { readScopeId: s.id });
  f.store.pauseJob(f.project.id, f.job.id); const encoded = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(encoded);
  assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(archive.rows.canon_read_scopes[0].owner_token, 'backup-owner-removed');
  const target = f.open('import.sqlite'); target.restoreProjectBackup(encoded, { mode: 'import' }); assert.deepEqual(target.getCanonReadManifest(f.project.id, s.id), f.store.getCanonReadManifest(f.project.id, s.id));
  target.configureRestoredJob(f.project.id, f.job.id, { expectedFence: target.getJob(f.project.id, f.job.id).fence, connectionId: 'reconnected', mcpBindings: [] }); target.resumeJob(f.project.id, f.job.id); const lease = target.claimJob(f.project.id, f.job.id);
  assert.throws(() => target.readCanon(lease, s.id, { callId: 'reuse' }), code('CANON_SCOPE_OWNER'));
  for (const mutate of [
    a => { const r = a.rows.canon_reads[0], q = JSON.parse(r.query); q.query = 'Q-70'; r.query = stable(q); },
    a => { const r = a.rows.canon_reads[0], q = JSON.parse(r.query); q.untrusted = 'extra'; r.query = stable(q); },
    a => { a.rows.canon_read_scopes[0].sealed = 0; },
    a => { const r = a.rows.canon_reads[0], page = JSON.parse(r.result); page.entries[0].value = '偷换记忆'; const { resultHash, ...body } = page; page.resultHash = digest(body); r.result = JSON.stringify(page); r.result_hash = page.resultHash; r.result_units = [...r.result].length; },
  ]) { const bad = structuredClone(archive); mutate(bad); assert.throws(() => target.inspectProjectBackup(seal(bad)), code('INVALID_BACKUP')); }
});

test('schema 8 databases and v1 backups migrate with empty read history while preserving official canon', t => {
  const f = fixture(t); history(f, 1); const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); archive.schema = 8; omitImageTables(archive); for (const table of [...canonTables, 'temporal_interpretations', 'temporal_bindings', 'network_changes', 'creation_projects', 'creation_versions', 'creation_jobs', 'billing_requests', 'billing_observations', 'material_blobs', 'material_versions', 'material_read_scopes', 'material_reads', 'material_extractions', 'material_images', 'material_image_views', 'material_image_deliveries','received_model_submissions']) delete archive.rows[table];
  const target = f.open('legacy.sqlite'); target.restoreProjectBackup(seal(archive), { mode: 'import' }); assert.equal(target.listAccepted(f.project.id)[0].text, f.originals[0].text);
  assert.deepEqual(target.listCanonReadScopes(f.project.id, f.job.id), []);
  f.store.close(); const db = new DatabaseSync(join(f.dir, 'novels.sqlite')); for (const table of canonTables) db.exec(`DROP TABLE ${table}`); db.exec('DROP TABLE material_image_deliveries; ALTER TABLE material_reads DROP COLUMN request_anchor; PRAGMA user_version=8'); db.close();
  f.store = f.open(); newJob(f); const s = scope(f); assert.equal(f.store.readCanon(f.lease, s.id, { callId: 'migrated', query: 'Q-7' }).entries.length, 1);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('oversized entries are explicit incomplete metadata and cannot block later matches or become provided memories', t => {
  const f = fixture(t); newJob(f);
  accept(f, '铜印'.repeat(4000), c => [
    { id: 'a-large', subject: '铜印', layer: 'fact', value: '旧日线索', evidence: [span(c)] },
    { id: 'b-small', subject: '铜印', layer: 'fact', value: '可核对的短条目', evidence: [span(c, 0, 2)] },
    { id: 'z'.repeat(8000), subject: '铜印', layer: 'fact', value: '历史长ID', evidence: [span(c, 0, 2)] },
  ]);
  newJob(f); const s = scope(f);
  const first = f.store.readCanon(f.lease, s.id, { callId: 'first', query: '铜印', limit: 1 });
  assert.deepEqual(first.entries, []); assert.equal(first.skipped[0].id, 'a-large'); assert.equal(first.incomplete, true); assert.equal(first.truncated, true);
  const second = f.store.readCanon(f.lease, s.id, { callId: 'second', query: '铜印', limit: 1, cursor: first.nextCursor });
  assert.deepEqual(second.entries.map(e => e.id), ['b-small']); assert.equal(second.incomplete, false);
  const third = f.store.readCanon(f.lease, s.id, { callId: 'third', query: '铜印', limit: 1, cursor: second.nextCursor });
  assert.equal(third.skipped[0].id, null); assert.equal([...third.skipped[0].idPreview].length, 128); assert.equal(third.skipped[0].idHash, hashText('z'.repeat(8000))); assert.equal(third.truncated, false);
  const exact = f.store.readCanon(f.lease, s.id, { callId: 'exact', entryIds: ['a-large'] }); assert.equal(exact.skipped[0].reason, 'entry-too-large'); assert.equal(exact.nextCursor, null);
  const manifest = f.store.getCanonReadManifest(f.project.id, s.id); assert.deepEqual(manifest.entries.map(e => e.id), ['b-small']); assert.equal(manifest.totalEntries, 3); assert.equal(manifest.reads[0].incomplete, true);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});
