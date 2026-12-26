import { omitImageTables } from './helpers/backup-schema.mjs';
import { confirmUnboundActors } from './helpers/confirm-unbound-actors.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NovelStore } from '../dist/core/store.js';
import { decodeManuscript, suggestSections } from '../dist/manuscript/parser.js';
import { hashText } from '../dist/core/domain.js';

const root = resolve('.test-runs'), code = expected => error => error?.code === expected;
const budget = { maxRequests: 20, unknownUsagePolicy: 'stop' };
const stable = value => Array.isArray(value) ? `[${value.map(stable).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}` : JSON.stringify(value);
function seal(value) { const { hash, ...data } = value; return JSON.stringify({ ...data, hash: hashText(stable(data)) }); }
function fixture(t) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'manuscript-store-')), stores = [];
  const open = (name = 'novels.sqlite', options) => { const store = new NovelStore(join(dir, name), options); stores.push(store); return store; };
  t.after(() => { for (const store of stores) store.close(); const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  const store = open(), project = store.createProject({ title: '来源稿', brief: '通过真实存储审查固定来源，不模拟模型能力。', genres: ['悬疑'] });
  return { dir, open, store, project };
}
const manuscript = '\ufeff  前言 😀\r\n\r\n第一章 钥匙\r\n林舟收起钥匙。\r\n\r\n第二章 车站\r\n  他在车站等候。\r\n';
function input(store, project, raw = Buffer.from(manuscript), extra = {}) {
  const decoded = decodeManuscript(raw, 'utf-8');
  return { filename: '原稿.txt', format: 'txt', encoding: 'utf-8', rawBase64: raw.toString('base64'), sections: suggestSections(decoded.text, 'txt', 'auto'), expectedProjectFingerprint: store.getRestoration(project.id).fingerprint, ...extra };
}
function configured(f, job, allowRewrite = false) {
  return f.store.configureImportJob(f.project.id, job.id, { expectedFence: f.store.getJob(f.project.id, job.id).fence, connectionId: 'fixture-connection', budget, allowRewrite });
}
function checks(store, lease, c, status = 'pass') {
  for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: lease.projectId, candidateId: c.id, textHash: c.textHash, baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash,
    kind, status, issues: [], summary: 'offline domain fixture', ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
}
function sourceCandidate(store, lease) {
  const source = store.getImportChapter(lease), run = store.getRunSnapshot(lease.projectId, lease.jobId);
  return store.saveCandidate(lease, { text: source.text, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
}
function acceptSource(store, lease) { const c = sourceCandidate(store, lease); checks(store, lease, c); store.commitCandidate(lease, { candidateId: c.id, operationId: `accept:${c.id}` }); return c; }

test('confirm preserves original bytes, normalized headings and Unicode ranges across reopen without accepting any text', t => {
  const f = fixture(t), raw = Buffer.from(manuscript), request = input(f.store, f.project, raw), job = f.store.createImportJob(f.project.id, request);
  assert.equal(job.kind, 'import'); assert.equal(job.planningMode, 'source'); assert.equal(job.status, 'paused');
  assert.equal(f.store.getProject(f.project.id).canonRevision, 0); assert.deepEqual(f.store.listAccepted(f.project.id), []); assert.equal(f.store.listModelRequests(f.project.id, job.id).length, 0);
  assert.throws(() => f.store.resumeJob(f.project.id, job.id), code('IMPORT_CONFIGURATION_REQUIRED'));
  const summary = f.store.listManuscriptSources(f.project.id)[0]; assert.equal('text' in summary, false); assert.equal('rawBase64' in summary, false);
  const normalized = decodeManuscript(raw, 'utf-8'); assert.equal(summary.rawHash, normalized.rawHash); assert.equal(summary.hanCharacters, normalized.hanCharacters); assert.equal(summary.codePoints, normalized.codePoints);
  f.store.close(); const reopened = f.open(); assert.deepEqual(reopened.getManuscriptSourceBytes(f.project.id, summary.id), raw);
  const saved = reopened.getManuscriptSource(f.project.id, summary.id); assert.equal(saved.text, normalized.text); assert.deepEqual(saved.sections, request.sections);
  assert.equal(saved.sections.map(s => [...saved.text].slice(s.start, s.end).join('')).join(''), saved.text);
  const foreign = reopened.createProject({ title: '另一部', brief: '不同项目', genres: ['测试'] }); assert.throws(() => reopened.getManuscriptSource(foreign.id, summary.id), code('MANUSCRIPT_NOT_FOUND'));
});

test('confirmation rechecks full project CAS and invalid ranges leave no source or half-created job', t => {
  const f = fixture(t), request = input(f.store, f.project); f.store.updatePolicy(f.project.id, { ...f.project.policy, maxRevisions: 8 });
  assert.throws(() => f.store.createImportJob(f.project.id, request), code('BACKUP_CONFLICT')); assert.deepEqual(f.store.listManuscriptSources(f.project.id), []);
  const broken = input(f.store, f.project); broken.sections[0].start = 1; assert.throws(() => f.store.createImportJob(f.project.id, broken));
  assert.deepEqual(f.store.listJobs(f.project.id), []); assert.deepEqual(f.store.listManuscriptSources(f.project.id), []);
  f.store.setProjectArchived(f.project.id, true); assert.throws(() => f.store.createImportJob(f.project.id, input(f.store, f.project)), code('PROJECT_ARCHIVED'));
});

test('source review preserves initial candidates, blocks failed gates and requires explicit permission for parent-linked rewrites', t => {
  const f = fixture(t), job = f.store.createImportJob(f.project.id, input(f.store, f.project)); configured(f, job);
  assert.equal(f.store.getJob(f.project.id, job.id).status, 'paused'); f.store.resumeJob(f.project.id, job.id); let lease = f.store.claimJob(f.project.id, job.id);
  const current = f.store.getImportChapter(lease); assert.equal(current.sourceOrder, 1);
  assert.throws(() => f.store.saveCandidate(lease, { text: current.text.trim(), baseCanonRevision: 0, policyHash: f.project.policyHash }), code('IMPORT_SOURCE_MISMATCH'));
  assert.equal(f.store.getJob(f.project.id, job.id).candidateId, null);
  const c = sourceCandidate(f.store, lease); checks(f.store, lease, c, 'fail'); assert.throws(() => f.store.commitCandidate(lease, { candidateId: c.id, operationId: 'bad' }), code('QUALITY_BLOCKED'));
  assert.throws(() => f.store.saveCandidate(lease, { parentId: c.id, text: '改写后的前言。', baseCanonRevision: 0, policyHash: f.project.policyHash }), code('IMPORT_REWRITE_DISABLED'));
  f.store.blockJob(lease, 'source-needs-review'); configured(f, job, true); f.store.resumeJob(f.project.id, job.id); lease = f.store.claimJob(f.project.id, job.id);
  const rewrite = f.store.saveCandidate(lease, { parentId: c.id, text: '改写后的前言。', baseCanonRevision: 0, policyHash: f.project.policyHash });
  f.store.pauseJob(f.project.id, job.id); assert.throws(() => configured(f, job, false), code('IMPORT_REWRITE_STARTED'));
  f.store.resumeJob(f.project.id, job.id); lease = f.store.claimJob(f.project.id, job.id); checks(f.store, lease, rewrite); f.store.commitCandidate(lease, { candidateId: rewrite.id, operationId: 'rewrite' });
  assert.equal(f.store.getImportChapter(lease).sourceOrder, 2); assert.equal(f.store.getRunSnapshot(f.project.id, job.id).canon.revision, 1);
  assert.equal(f.store.getManuscriptSource(f.project.id, current.sourceId).text, decodeManuscript(Buffer.from(manuscript), 'utf-8').text);
  assert.throws(() => f.store.savePlan(lease, { nodes: [], links: [], baseCanonRevision: 1, expectedRevision: null }), code('IMPORT_CONTEXT_INVALID'));
});

test('queue resumes at the exact next chapter, lease fencing prevents duplicate accepts, export contains only formal source versions', t => {
  const f = fixture(t), job = f.store.createImportJob(f.project.id, input(f.store, f.project)); configured(f, job); f.store.resumeJob(f.project.id, job.id);
  const old = f.store.claimJob(f.project.id, job.id), first = acceptSource(f.store, old); f.store.pauseJob(f.project.id, job.id); f.store.close();
  f.store = f.open(); f.store.resumeJob(f.project.id, job.id); const lease = f.store.claimJob(f.project.id, job.id);
  assert.throws(() => f.store.getImportChapter(old), code('LEASE_LOST')); assert.equal(f.store.getImportChapter(lease).sourceOrder, 2);
  const pending = sourceCandidate(f.store, lease), before = f.store.getAcceptedExportSnapshot(f.project.id);
  assert.equal(before.chapters.length, 1); assert.equal(before.chapters[0].candidateId, first.id); assert.equal(before.chapters[0].sourceFormat, 'txt'); assert.ok(before.chapters[0].title);
  checks(f.store, lease, pending); f.store.commitCandidate(lease, { candidateId: pending.id, operationId: pending.id });
  while (f.store.getJob(f.project.id, job.id).status !== 'completed') acceptSource(f.store, lease);
  const exported = f.store.getAcceptedExportSnapshot(f.project.id); assert.equal(exported.chapters.length, job.targetChapters);
  assert.equal(exported.chapters.map(c => c.text).join(''), f.store.getManuscriptSource(f.project.id, f.store.getJobImport(f.project.id, job.id).sourceId).text);
});

test('source queues and candidate provenance survive replacement and portable restore; rehashed corrupt sources or mappings are rejected', t => {
  const f = fixture(t), job = f.store.createImportJob(f.project.id, input(f.store, f.project)); configured(f, job); f.store.resumeJob(f.project.id, job.id);
  const lease = f.store.claimJob(f.project.id, job.id), first = acceptSource(f.store, lease); sourceCandidate(f.store, lease); f.store.pauseJob(f.project.id, job.id);
  const backup = f.store.exportProjectBackup(f.project.id), target = f.open('target.sqlite'); target.restoreProjectBackup(backup, { mode: 'import' });
  assert.equal(target.getJob(f.project.id, job.id).kind, 'import'); assert.deepEqual(target.listManuscriptSources(f.project.id), f.store.listManuscriptSources(f.project.id));
  assert.equal(target.getAcceptedChapter(f.project.id, 1).textHash, first.textHash); assert.throws(() => target.resumeJob(f.project.id, job.id), code('RESTORATION_REQUIRED'));
  target.configureRestoredJob(f.project.id, job.id, { expectedFence: target.getJob(f.project.id, job.id).fence, connectionId: 'new-model', mcpBindings: [] });
  target.resumeJob(f.project.id, job.id); const resumed = target.claimJob(f.project.id, job.id); assert.equal(target.getImportChapter(resumed).sourceOrder, 2);
  for (const mutate of [a => { a.rows.manuscript_sources[0].raw_base64 = Buffer.from('偷换原文').toString('base64'); }, a => { a.rows.manuscript_sections[0].start = 1; }, a => { a.rows.manuscript_candidates[0].source_order = 2; }, a => { a.rows.manuscript_candidates = []; }]) {
    const invalid = JSON.parse(backup); mutate(invalid); assert.throws(() => target.inspectProjectBackup(seal(invalid)), code('INVALID_BACKUP'));
  }
  f.store.restoreProjectBackup(backup, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  assert.equal(f.store.listRestorePoints(f.project.id).length, 1); f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('schema 7 databases and schema 7 v1 backups migrate without inventing sources or changing official text', t => {
  const f = fixture(t), old = JSON.parse(f.store.exportProjectBackup(f.project.id)); old.schema = 7; omitImageTables(old); delete old.rows.received_model_submissions;
  for (const name of ['manuscript_sources', 'manuscript_sections', 'manuscript_import_jobs', 'manuscript_candidates', 'canon_read_scopes', 'canon_reads', 'canon_candidate_reads', 'canon_report_reads', 'canon_plan_reads', 'temporal_interpretations', 'temporal_bindings', 'network_changes', 'creation_projects', 'creation_versions', 'creation_jobs', 'billing_requests', 'billing_observations', 'material_blobs', 'material_versions', 'material_read_scopes', 'material_reads', 'material_extractions', 'material_images', 'material_image_views', 'material_image_deliveries']) delete old.rows[name];
  const target = f.open('old-backup.sqlite'); target.restoreProjectBackup(seal(old), { mode: 'import' }); assert.deepEqual(target.listManuscriptSources(f.project.id), []);
  f.store.close(); const db = new DatabaseSync(join(f.dir, 'novels.sqlite'));
  db.exec(`DROP TABLE material_image_deliveries; ALTER TABLE material_reads DROP COLUMN request_anchor;
    DROP TABLE manuscript_candidates; DROP TABLE manuscript_import_jobs; DROP TABLE manuscript_sections; DROP TABLE manuscript_sources;
    CREATE TABLE old_narrative_jobs (job_id TEXT PRIMARY KEY REFERENCES jobs(id),project_id TEXT NOT NULL REFERENCES projects(id),mode TEXT NOT NULL CHECK(mode IN ('required','legacy')),plan_id TEXT,plan_revision INTEGER,FOREIGN KEY(project_id,plan_revision) REFERENCES narrative_plans(project_id,revision)) STRICT;
    INSERT INTO old_narrative_jobs SELECT * FROM narrative_jobs; DROP TABLE narrative_jobs; ALTER TABLE old_narrative_jobs RENAME TO narrative_jobs; PRAGMA user_version=7;`); db.close();
  const migrated = f.open(); const job = migrated.createImportJob(f.project.id, input(migrated, f.project)); assert.equal(job.planningMode, 'source'); migrated.inspectProjectBackup(migrated.exportProjectBackup(f.project.id));
});

test('accepted export fixes title and all formal versions in one read transaction while another connection commits', t => {
  const f = fixture(t), job = f.store.createImportJob(f.project.id, input(f.store, f.project)); configured(f, job); f.store.resumeJob(f.project.id, job.id); const lease = f.store.claimJob(f.project.id, job.id);
  const first = acceptSource(f.store, lease); let called = false;
  const reader = f.open('novels.sqlite', { onSnapshotRead() { if (!called) { called = true; acceptSource(f.store, lease); } } });
  const snapshot = reader.getAcceptedExportSnapshot(f.project.id); assert.equal(called, true); assert.equal(snapshot.chapters.length, 1); assert.equal(snapshot.chapters[0].candidateId, first.id);
  assert.equal(f.store.listAccepted(f.project.id).length, 2); assert.equal(reader.getAcceptedExportSnapshot(f.project.id).chapters.length, 2);
});

test('published revisions retain imported title provenance while export uses the current accepted body', t => {
  const f = fixture(t), job = f.store.createImportJob(f.project.id, input(f.store, f.project, Buffer.from('第一章 渡口\n原稿正文。'))); configured(f, job); f.store.resumeJob(f.project.id, job.id);
  const original = acceptSource(f.store, f.store.claimJob(f.project.id, job.id)), revision = f.store.createRevisionJob(f.project.id, { chapter: 1, expectedCandidateId: original.id, instruction: '复核原稿', replacementText: '新的正式正文。' });
  const lease = f.store.claimJob(f.project.id, revision.id), nodes = [
    { id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '展开故事' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '卷', intent: '展开故事' },
    { id: 'chapter', kind: 'chapter', parentId: 'volume', order: 0, title: '章', intent: '复核', chapter: 1, targetCharacters: 1000 },
    { id: 'scene', kind: 'scene', parentId: 'chapter', order: 0, title: '渡口', intent: '复核', storyTime: 1, actors: [{ id: '林舟', desire: '过河' }], viewpoint: '林舟', intendedChange: '决定过河', requiredMemoryIds: [] },
  ];
  const plan = f.store.savePlan(lease, { nodes, links: [], baseCanonRevision: 0, expectedRevision: null });
  confirmUnboundActors(f.store, lease);
  const context = f.store.compileChapterContext(lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } });
  const c = f.store.saveCandidate(lease, { text: '新的正式正文。', baseCanonRevision: 0, policyHash: f.project.policyHash, contextId: context.id }); checks(f.store, lease, c);
  f.store.commitCandidate(lease, { candidateId: c.id, operationId: c.id });
  const exported = f.store.getAcceptedExportSnapshot(f.project.id); assert.equal(exported.chapters[0].candidateId, c.id); assert.equal(exported.chapters[0].text, c.text); assert.equal(exported.chapters[0].title, '第一章 渡口'); assert.equal(exported.chapters[0].sourceFormat, 'txt');
});

test('export rejects a current manuscript above the 64 MiB raw text bound before returning a partial snapshot', t => {
  const f = fixture(t), job = f.store.createImportJob(f.project.id, input(f.store, f.project, Buffer.from('单章。'))); configured(f, job); f.store.resumeJob(f.project.id, job.id); const c = acceptSource(f.store, f.store.claimJob(f.project.id, job.id));
  // Fault fixture injects an oversized current row, avoiding dozens of irrelevant
  // model/gate calls; this specifically exercises the production export boundary.
  const oversized = { ...c, text: 'x'.repeat(64 * 1024 * 1024 + 1) }; oversized.textHash = hashText(oversized.text);
  const db = new DatabaseSync(join(f.dir, 'novels.sqlite')); db.prepare('UPDATE candidates SET payload=? WHERE id=?').run(JSON.stringify(oversized), c.id); db.close();
  assert.throws(() => f.store.getAcceptedExportSnapshot(f.project.id), code('EXPORT_TOO_LARGE'));
});
