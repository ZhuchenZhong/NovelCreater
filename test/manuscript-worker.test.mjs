import test from 'node:test';
import assert from 'node:assert/strict';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { decodeManuscript, suggestSections, sliceCodePoints } from '../dist/manuscript/parser.js';

const budget = { maxRequests: 100, unknownUsagePolicy: 'stop' };
function setup(t, text, options = {}) {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '原稿复核', brief: '独立工作器来源回放验证', genres: ['悬疑', '历史'] });
  const raw = Buffer.from(text), decoded = decodeManuscript(raw, 'utf-8');
  const sections = suggestSections(decoded.text, 'txt');
  const job = store.createImportJob(project.id, { filename: '原稿.txt', format: 'txt', encoding: 'utf-8', rawBase64: raw.toString('base64'), sections,
    expectedProjectFingerprint: store.getRestoration(project.id).fingerprint });
  const configure = (allowRewrite = false) => store.configureImportJob(project.id, job.id, {
    expectedFence: store.getJob(project.id, job.id).fence, connectionId: 'fixture', budget, allowRewrite });
  configure(options.allowRewrite ?? false);
  return { store, project, job, decoded, sections, configure, resume() { store.resumeJob(project.id, job.id); } };
}
class ObservedProvider extends FixtureProvider {
  calls = [];
  async plan() { throw Error('Source review must never plan unwritten text'); }
  async draft() { throw Error('Source review must never replace original prose with a generated draft'); }
  async review(context, candidate, kind, signal) {
    this.calls.push({ operation: 'review', context: structuredClone(context), candidate: structuredClone(candidate), kind });
    return super.review(context, candidate, kind, signal);
  }
  async revise(context, candidate, reports, signal) {
    this.calls.push({ operation: 'revise', context: structuredClone(context), candidate: structuredClone(candidate) });
    return super.revise(context, candidate, reports, signal);
  }
}

test('source worker preserves every normalized code point, exposes only current source and reviewed prefix, and commits sourced facts', async t => {
  const f = setup(t, '\ufeff第一章 雨夜\r\n林青把账本留在书房。😀\r\n\r\n第二章 码头\r\n尚未审核的秘密是红色信封。\r\n');
  const provider = new ObservedProvider(); f.resume();
  const result = await new ChapterWorker(f.store, provider).run(f.project.id, f.job.id);
  assert.equal(result.status, 'completed'); assert.equal(result.completedChapters, 2);
  assert.deepEqual(provider.calls.map(c => [c.operation, c.context.chapter, c.kind]), [
    ['review', 1, 'continuity'], ['review', 1, 'state'], ['review', 2, 'continuity'], ['review', 2, 'state'],
  ]);
  const accepted = f.store.listAccepted(f.project.id);
  assert.equal(accepted.map(c => c.text).join(''), f.decoded.text);
  assert.equal(accepted[0].text, sliceCodePoints(f.decoded.text, f.sections[0].start, f.sections[0].end));
  for (const call of provider.calls.filter(c => c.context.chapter === 1)) {
    assert.equal(JSON.stringify(call).includes('尚未审核的秘密'), false);
    assert.deepEqual(call.context.previousChapters, []); assert.deepEqual(call.context.canon.entries, []);
    assert.equal(call.context.import.sourceOrder, 1); assert.equal(call.context.import.allowRewrite, false);
  }
  const second = provider.calls.find(c => c.context.chapter === 2);
  assert.equal(second.context.canon.revision, 1); assert.equal(second.context.previousChapters[0].text, accepted[0].text);
  assert.equal(second.context.canon.entries[0].evidence[0].revisionId, accepted[0].candidateId);
  assert.equal(f.store.getCanon(f.project.id).entries[0].value, '留在书房');
  assert.equal(f.store.getActivePlan(f.project.id), null);
});

test('failed source review blocks without rewriting, then explicit permission revises and keeps the immutable original', async t => {
  const original = '第一章 码头\n林青把账本留在书房。\n【待修复】她随手翻开一直拿在手里的账本。';
  const f = setup(t, original), provider = new ObservedProvider(), worker = new ChapterWorker(f.store, provider); f.resume();
  const blocked = await worker.run(f.project.id, f.job.id);
  assert.equal(blocked.reason, 'import-review-failed'); assert.deepEqual(f.store.listAccepted(f.project.id), []);
  assert.equal(provider.calls.some(c => c.operation === 'revise'), false);
  const beforeChecks = f.store.getChecks(f.project.id, blocked.candidateId);
  f.configure(true); assert.equal(f.store.getJob(f.project.id, f.job.id).status, 'paused');
  f.resume(); const complete = await worker.run(f.project.id, f.job.id); assert.equal(complete.status, 'completed');
  const revised = f.store.listAccepted(f.project.id)[0]; assert.notEqual(revised.text, original);
  assert.equal(f.store.getCandidate(f.project.id, revised.candidateId).parentId, blocked.candidateId);
  assert.equal(provider.calls.filter(c => c.operation === 'revise').length, 1);
  assert.equal(provider.calls.filter(c => c.operation === 'review' && c.candidate.id === blocked.candidateId).length, 2, 'Cached immutable reports are reused');
  assert.deepEqual(f.store.getChecks(f.project.id, blocked.candidateId), beforeChecks);
  const source = f.store.listManuscriptSources(f.project.id)[0]; assert.equal(f.store.getManuscriptSource(f.project.id, source.id).text, original);
});

test('unavailable review resumes on the same immutable candidate without repeating completed checks', async t => {
  const f = setup(t, '第一章\n林青把账本留在书房。'), provider = new ObservedProvider(true), worker = new ChapterWorker(f.store, provider); f.resume();
  const blocked = await worker.run(f.project.id, f.job.id); assert.equal(blocked.reason, 'required-check-unavailable');
  assert.equal(f.store.getProject(f.project.id).canonRevision, 0); assert.equal(f.store.listAccepted(f.project.id).length, 0);
  f.resume(); const complete = await worker.run(f.project.id, f.job.id); assert.equal(complete.status, 'completed');
  assert.deepEqual(provider.calls.map(c => c.kind), ['continuity', 'state', 'state']);
  assert.ok(provider.calls.every(c => c.candidate.id === blocked.candidateId));
  assert.equal(f.store.listAccepted(f.project.id)[0].candidateId, blocked.candidateId);
});

test('interrupted source queue retains accepted prefix, fences late response and resumes the exact remaining chapter', async t => {
  const f = setup(t, '第一章\n林青把账本留在书房。\n第二章\n林青走到码头。'), provider = new ObservedProvider();
  let release, reached; const barrier = new Promise(resolve => { reached = resolve; });
  const old = provider.review.bind(provider);
  provider.review = async (...args) => {
    if (args[0].chapter === 2) { reached(); return await new Promise(resolve => { release = () => resolve({ status: 'pass', issues: [], summary: 'Late result must be fenced' }); }); }
    return old(...args);
  };
  f.resume(); const stop = new AbortController(), pending = new ChapterWorker(f.store, provider).run(f.project.id, f.job.id, { signal: stop.signal });
  await barrier; const accepted = f.store.listAccepted(f.project.id); assert.equal(accepted.length, 1);
  stop.abort(); const paused = await pending; assert.equal(paused.status, 'paused'); assert.equal(paused.completedChapters, 1);
  const candidateId = paused.candidateId; release(); await Promise.resolve();
  assert.deepEqual(f.store.getChecks(f.project.id, candidateId), []);
  f.resume(); const resumed = new ObservedProvider();
  assert.equal((await new ChapterWorker(f.store, resumed).run(f.project.id, f.job.id)).status, 'completed');
  assert.ok(resumed.calls.every(c => c.context.chapter === 2)); assert.equal(f.store.listAccepted(f.project.id)[0].candidateId, accepted[0].candidateId);
  assert.equal(f.store.listAccepted(f.project.id)[1].candidateId, candidateId);
});

test('oversized source review is stopped before calling provider or saving an unreviewable candidate', async t => {
  const f = setup(t, '第一章\n' + '长'.repeat(60_000)), provider = new ObservedProvider(); f.resume();
  const result = await new ChapterWorker(f.store, provider).run(f.project.id, f.job.id);
  assert.equal(result.status, 'blocked'); assert.equal(result.reason, 'import-context-over-budget');
  assert.equal(result.candidateId, null); assert.deepEqual(provider.calls, []); assert.deepEqual(f.store.listAccepted(f.project.id), []);
  assert.equal(f.store.listManuscriptSources(f.project.id).length, 1, 'Unreviewable source is still recoverable and exportable as original bytes');
});
