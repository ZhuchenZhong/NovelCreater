import test from 'node:test';
import assert from 'node:assert/strict';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { ReadingManager } from '../dist/app/reading-manager.js';
import { startWorkbench } from '../dist/app/server.js';
import { readingHash } from '../dist/evaluation/reading-review.js';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

function fixture(t, filename = ':memory:') {
  const store = new NovelStore(filename); t.after(() => store.close());
  const project = store.createProject({ title: '阅读工具夹具', brief: 'private-canary 剧情谜底', genres: ['日常'] });
  const other = store.createProject({ title: '另一本书', brief: '同一个用户的另一部小说', genres: ['日常'] });
  const job = store.createJob(project.id, 1, { planningMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  const candidate = store.saveCandidate(lease, { text: '她没有收下钥匙。𠀀字招牌歪了一点。', baseCanonRevision: 0, policyHash: project.policyHash });
  for (const kind of project.policy.requiredChecks) store.recordCheck(lease, { projectId: project.id, candidateId: candidate.id, kind, status: 'pass', issues: [], summary: '离线夹具',
    textHash: candidate.textHash, baseCanonRevision: 0, policyHash: candidate.policyHash, ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
  let now = 10000; const manager = new ReadingManager(store, () => now); t.after(() => manager.close());
  return { store, project, other, job, candidate, manager, advance: ms => { now += ms; } };
}
const review = bundle => ({ format: 'novelcreater-reading-review-v1', packageId: bundle.packet.packageId, packetHash: bundle.packetHash,
  reviewerId: 'mechanism-fixture', reviewerKind: 'human', involvedInWriting: true, items: [{ sampleId: bundle.packet.samples[0].id,
    preference: 'unassessable', dimension: '因果与连续性', explanation: '此为测试输入，不是文学判断。', evidence: [] }] });

test('temporary manager separates downloads, survives ticket release via moderator file, and does not call a model', t => {
  const f = fixture(t), p = f.manager.create(f.project.id, 1, 0, f.candidate.id);
  const host = f.manager.download(f.project.id, p.ticketId, 'moderator'), reader = f.manager.download(f.project.id, p.ticketId, 'reader');
  assert.ok(host.text.includes('private-canary')); assert.ok(!reader.text.includes('private-canary'));
  assert.equal(p.identical, true); assert.equal(p.historical, false);
  const bundle = JSON.parse(host.text); assert.equal(host.text, JSON.stringify(bundle), 'Moderator download must use the same byte representation as its admission cap.'); f.manager.release(f.project.id, p.ticketId);
  const reopened = f.manager.import(f.project.id, bundle); assert.notEqual(reopened.ticketId, p.ticketId); assert.equal(reopened.packageId, p.packageId);
  const result = f.manager.summarize(f.project.id, reopened.ticketId, [review(bundle)]);
  assert.equal(result.reviewers[0].counts.unassessable, 1); assert.equal(result.reviewers[0].counts.identical, 1); assert.equal(result.literaryPass, null);
  assert.equal(f.store.getModelUsage(f.project.id, f.job.id).totalRequests, 0);
});
test('temporary tickets have project scope, count bound, fixed expiry and close lifecycle', t => {
  const f = fixture(t); const tickets = Array.from({ length: 4 }, () => f.manager.create(f.project.id, 1, 0, f.candidate.id));
  assert.throws(() => f.manager.create(f.project.id, 1, 0, f.candidate.id), { code: 'READING_PACKAGE_LIMIT' });
  assert.throws(() => f.manager.download(f.other.id, tickets[0].ticketId, 'reader'), { code: 'READING_PACKAGE_EXPIRED' });
  assert.throws(() => f.manager.release(f.other.id, tickets[0].ticketId), { code: 'READING_PACKAGE_EXPIRED' });
  f.advance(29 * 60_000); f.manager.download(f.project.id, tickets[0].ticketId, 'reader'); f.advance(60_000);
  assert.throws(() => f.manager.download(f.project.id, tickets[0].ticketId, 'reader'), { code: 'READING_PACKAGE_EXPIRED' });
  const next = f.manager.create(f.project.id, 1, 0, f.candidate.id); f.manager.close();
  assert.throws(() => f.manager.download(f.project.id, next.ticketId, 'reader'), { code: 'APP_CLOSING' });
});
test('stale selection, cross-project host file, private packet fields and wrong/large returns are rejected', t => {
  const f = fixture(t);
  assert.throws(() => f.manager.create(f.project.id, 1, 0, 'old-candidate'), { code: 'READING_SOURCE_CHANGED' });
  const p = f.manager.create(f.project.id, 1, 0, f.candidate.id), bundle = JSON.parse(f.manager.download(f.project.id, p.ticketId, 'moderator').text);
  assert.throws(() => f.manager.import(f.other.id, bundle), { code: 'READING_SOURCE_MISMATCH' });
  for (const change of [b => { b.packet.privateExtra = 'private-canary'; }, b => { b.packet.samples[0].extra = 'private-canary'; },
    b => { b.packet.contract.brief = 'private-canary'; }]) {
    const copy = structuredClone(bundle); change(copy); copy.packetHash = readingHash(copy.packet);
    assert.throws(() => f.manager.import(f.project.id, copy), { code: 'READING_BUNDLE_INVALID' });
  }
  const wrong = review(bundle); wrong.packageId = 'another'; assert.throws(() => f.manager.summarize(f.project.id, p.ticketId, [wrong]), { code: 'READING_REVIEW_INVALID' });
  const large = review(bundle); large.items[0].explanation = 'x'.repeat(1024 * 1024);
  assert.throws(() => f.manager.summarize(f.project.id, p.ticketId, [large]), { code: 'READING_REVIEW_TOO_LARGE' });
});
test('cancelling a known request ID before creation prevents late resurrection and preserves other packages', t => {
  const f = fixture(t), early = randomUUID(); f.manager.release(f.project.id, early);
  assert.throws(() => f.manager.create(f.project.id, 1, 0, f.candidate.id, early), { code: 'READING_PACKAGE_EXPIRED' });
  const active = f.manager.create(f.project.id, 1, 0, f.candidate.id), saved = JSON.parse(f.manager.download(f.project.id, active.ticketId, 'moderator').text);
  assert.throws(() => f.manager.import(f.project.id, saved, early), { code: 'READING_PACKAGE_EXPIRED' });
  assert.throws(() => f.manager.import(f.project.id, saved, active.ticketId), { code: 'READING_PACKAGE_EXPIRED' });
  assert.ok(f.manager.download(f.project.id, active.ticketId, 'reader').text.includes('小说独立阅读评审'));
});
test('a full cancellation log suppresses late admission for the overflow cancellation lifetime', t => {
  const f = fixture(t), active = f.manager.create(f.project.id, 1, 0, f.candidate.id);
  const saved = JSON.parse(f.manager.download(f.project.id, active.ticketId, 'moderator').text);
  for (let i = 0; i < 4096; i++) f.manager.release(f.project.id, randomUUID());
  f.advance(29 * 60_000); const overflow = randomUUID(); f.manager.release(f.project.id, overflow);
  assert.throws(() => f.manager.create(f.project.id, 1, 0, f.candidate.id, overflow), { code: 'READING_PACKAGE_LIMIT' });
  assert.ok(f.manager.download(f.project.id, active.ticketId, 'reader').text.includes('小说独立阅读评审'));
  f.advance(2 * 60_000); // Original tombstones expired, but the overflow cancel has not.
  assert.throws(() => f.manager.import(f.project.id, saved, overflow), { code: 'READING_PACKAGE_LIMIT' });
  assert.throws(() => f.manager.create(f.project.id, 1, 0, f.candidate.id), { code: 'READING_PACKAGE_LIMIT' });
  f.advance(28 * 60_000);
  assert.ok(f.manager.import(f.project.id, saved).ticketId);
});
test('HTTP workbench creates/imports/collects/downloads with guarded attachments and existing auth', async t => {
  const f = fixture(t), connections = new ConnectionStore(':memory:');
  const app = await startWorkbench({ store: f.store, connections, port: 0 });
  try {
    const token = (await (await fetch(`${app.url}/api/session`)).json()).token;
    const path = `/api/projects/${f.project.id}/reading/packages`;
    const call = (route, options = {}) => fetch(`${app.url}${route}`, { ...options, headers: { 'X-Novel-Session': token, ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers } });
    const input = JSON.stringify({ chapter: 1, contextChapters: 0, expectedCandidateId: f.candidate.id });
    assert.equal((await fetch(`${app.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: input })).status, 403);
    assert.equal((await call(path, { method: 'POST', body: input, headers: { Origin: 'https://example.test' } })).status, 403);
    const created = await call(path, { method: 'POST', body: input }); assert.equal(created.status, 201);
    const { package: p } = await created.json();
    const download = await call(`${path}/${p.ticketId}/reader`); assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition'), /^attachment;/u); assert.equal(download.headers.get('cache-control'), 'no-store');
    const html = await download.text(); assert.ok(!html.includes('private-canary')); assert.ok(html.includes('小说独立阅读评审'));
    const moderator = await call(`${path}/${p.ticketId}/moderator`); const bundle = await moderator.json();
    const wrongProject = await call(`/api/projects/${f.other.id}/reading/packages/${p.ticketId}/reader`); assert.equal(wrongProject.status, 400);
    const rejected = await call(`${path}/${p.ticketId}/reviews`, { method: 'POST', body: JSON.stringify({ reviews: [{ ...review(bundle), packetHash: 'other' }] }) });
    assert.equal(rejected.status, 400); assert.equal((await rejected.json()).error.code, 'READING_REVIEW_INVALID');
    const submitted = await call(`${path}/${p.ticketId}/reviews`, { method: 'POST', body: JSON.stringify({ reviews: [review(bundle)] }) });
    assert.equal(submitted.status, 200); assert.equal((await submitted.json()).summary.literaryPass, null);
    assert.equal((await call(`${path}/${p.ticketId}`, { method: 'DELETE' })).status, 200);
    const reopened = await call(`${path}/import`, { method: 'POST', body: JSON.stringify(bundle) }); assert.equal(reopened.status, 201);
    const publicInput = await call(`${path}/import`, { method: 'POST', body: JSON.stringify(bundle.packet) });
    assert.equal(publicInput.status, 400); assert.equal((await publicInput.json()).error.code, 'READING_BUNDLE_INVALID');
    assert.equal(f.store.getModelUsage(f.project.id, f.job.id).totalRequests, 0);
  } finally { await app.close(); connections.close(); }
});

test('deleted official chapter retains its history and verified reading package without a current candidate', async t => {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'deleted-chapter-reading-')), filename = join(directory, 'novels.sqlite');
  const f = fixture(t, filename);
  t.after(() => {
    const target = relative(root, resolve(directory));
    assert.ok(target && !target.startsWith('..') && !isAbsolute(target)); rmSync(directory, { recursive: true, force: true });
  });
  const packageBefore = f.manager.create(f.project.id, 1, 0, f.candidate.id);
  const moderator = f.manager.download(f.project.id, packageBefore.ticketId, 'moderator').text;
  f.manager.release(f.project.id, packageBefore.ticketId);
  const versionsBefore = f.store.listChapterVersions(f.project.id, 1);
  const connections = new ConnectionStore(':memory:'), app = await startWorkbench({ store: f.store, connections, port: 0 });
  try {
    const token = (await (await fetch(`${app.url}/api/session`)).json()).token;
    const base = `/api/projects/${f.project.id}`, versions = `${base}/chapters/1/versions`, packages = `${base}/reading/packages`;
    const call = (route, options = {}) => fetch(`${app.url}${route}`, { ...options, headers: {
      'X-Novel-Session': token, ...(options.body ? { 'Content-Type': 'application/json' } : {}) } });
    const before = await call(versions); assert.equal(before.status, 200);
    const current = await before.json(); assert.equal(current.currentCandidateId, f.candidate.id); assert.equal(current.versions[0].current, true);
    // Consumer fixture for a removed suffix: retain real published sources and
    // clear only the current projection. This does not test publication authority.
    const db = new DatabaseSync(filename);
    try {
      db.exec('BEGIN IMMEDIATE');
      db.prepare('DELETE FROM accepted WHERE project_id=?').run(f.project.id);
      db.prepare('UPDATE projects SET chapter_count=0,canon_revision=0 WHERE id=?').run(f.project.id);
      db.exec('COMMIT');
    } finally { db.close(); }
    assert.equal(f.store.getProject(f.project.id).acceptedChapterCount, 0);
    assert.deepEqual(f.store.listChapterVersions(f.project.id, 1), versionsBefore);
    const history = await call(versions); assert.equal(history.status, 200);
    const result = await history.json(); assert.equal(result.currentCandidateId, null);
    assert.equal(result.versions.length, 1); assert.equal(result.versions[0].current, false);
    const detail = await call(`${versions}/${f.candidate.id}`); assert.equal(detail.status, 200);
    assert.equal((await detail.json()).chapter.text, f.candidate.text);
    const missingCurrent = await call(`${base}/chapters/1`); assert.equal((await missingCurrent.json()).error.code, 'CHAPTER_NOT_FOUND');
    const missingHistory = await call(`${base}/chapters/2/versions`); assert.equal((await missingHistory.json()).error.code, 'CHAPTER_NOT_FOUND');
    const newPackage = await call(packages, { method: 'POST', body: JSON.stringify({ chapter: 1, contextChapters: 0, expectedCandidateId: f.candidate.id }) });
    assert.equal(newPackage.status, 400); assert.equal((await newPackage.json()).error.code, 'INVALID_READING_RANGE');
    const imported = await call(`${packages}/import`, { method: 'POST', body: moderator }); assert.equal(imported.status, 201);
    const historical = (await imported.json()).package; assert.equal(historical.historical, true);
    const download = await call(`${packages}/${historical.ticketId}/moderator`); assert.equal(download.status, 200);
    assert.equal(await download.text(), moderator);
    const unpublish = new DatabaseSync(filename);
    try { unpublish.prepare('UPDATE chapter_versions SET published=0 WHERE candidate_id=?').run(f.candidate.id); } finally { unpublish.close(); }
    const unpublished = await call(`${packages}/import`, { method: 'POST', body: moderator });
    assert.equal(unpublished.status, 400); assert.equal((await unpublished.json()).error.code, 'READING_SOURCE_MISMATCH');
    assert.equal(f.store.getModelUsage(f.project.id, f.job.id).totalRequests, 0);
  } finally { await app.close(); connections.close(); }
});
