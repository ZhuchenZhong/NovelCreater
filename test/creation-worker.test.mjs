import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { validateCreationContext } from '../dist/creation/domain.js';
import { planningContext, mergePlanExpansion } from '../dist/agent/literary-planning.js';
import { decodeManuscript, suggestSections } from '../dist/manuscript/parser.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { deferred } from './helpers/pi-stream.mjs';

// Hand-authored outputs test host state, binding and restart, never literary quality.
const options = { leaseMs: 10_000, heartbeatMs: 100, providerTimeoutMs: 3000 };
const signal = () => new AbortController().signal;
function setup(t) {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '设计流程', brief: 'BRIEF_SECRET_结尾揭示守门人寄信。', genres: ['悬疑'] });
  return { store, project, job: store.createJob(project.id, 1) };
}
class Designer extends FixtureProvider {
  designs = [];
  async design(context, abort) {
    abort.throwIfAborted(); validateCreationContext(context); this.designs.push(structuredClone(context));
    return creationSubmission(context);
  }
}

test('default empty novels finish four saved design stages before planning, writing and review', async t => {
  const f = setup(t), observed = [];
  class Observe extends Designer {
    async plan(ctx, abort) { observed.push(['plan', structuredClone(ctx)]); return super.plan(ctx, abort); }
    async draft(ctx, abort) { observed.push(['draft', structuredClone(ctx)]); return super.draft(ctx, abort); }
    async review(ctx, ...args) { observed.push(['review', structuredClone(ctx)]); return super.review(ctx, ...args); }
    async revise(ctx, ...args) { observed.push(['revise', structuredClone(ctx)]); return super.revise(ctx, ...args); }
  }
  const provider = new Observe();
  assert.equal((await new ChapterWorker(f.store, provider).run(f.project.id, f.job.id, options)).status, 'completed');
  assert.deepEqual(provider.designs.map(ctx => ctx.creation.stage), ['direction', 'foundation', 'architecture', 'review']);
  const creation = f.store.getJobCreation(f.project.id, f.job.id);
  assert.equal(creation.state.status, 'ready');
  assert.equal(creation.state.revision, 8); // admitted attempt + immutable submission per stage
  assert.equal(f.store.listAccepted(f.project.id).length, 1);
  const accepted = f.store.listAccepted(f.project.id)[0];
  assert.deepEqual(f.store.getCandidateContext(f.project.id, accepted.candidateId).manifest.creationRef, creation.design);
  assert.deepEqual(f.store.getActivePlan(f.project.id).creationRef, creation.design);
  for (const [operation, ctx] of observed) {
    assert.deepEqual(ctx.creative.ref, creation.design);
    assert.deepEqual(ctx.creative.writing.writerGuidance, creation.state.materials[0].content.writerGuidance);
    if (operation === 'draft' || operation === 'revise') {
      assert.equal(Object.hasOwn(ctx.creative, 'author'), false);
      for (const secret of ['AUTHOR_SECRET_', 'FUTURE_ENDING_', 'BRIEF_SECRET_']) assert.equal(JSON.stringify(ctx).includes(secret), false);
    } else assert.deepEqual(Object.keys(ctx.creative.author.guide), ['direction', 'foundation', 'architecture']);
  }
  assert.ok(observed.some(([op]) => op === 'revise'));
  const next = f.store.createJob(f.project.id, 1);
  assert.deepEqual(f.store.getJobCreation(f.project.id, next.id).design, creation.design);
  assert.equal((await new ChapterWorker(f.store, provider).run(f.project.id, next.id, options)).status, 'completed');
  assert.equal(provider.designs.length, 4);
});

test('a missing designer cannot bypass inception or save an opening plan', async t => {
  const f = setup(t);
  const provider = { plan() { assert.fail('not ready'); }, draft() { assert.fail('not ready'); } };
  assert.equal((await new ChapterWorker(f.store, provider).run(f.project.id, f.job.id, options)).reason, 'designer-unavailable');
  assert.equal(f.store.getActivePlan(f.project.id), null);
  assert.equal(f.store.getProjectCreation(f.project.id).revision, 0);
});

test('an unavailable first-cycle design review resumes only that stage with the same materials', async t => {
  const f = setup(t); let unavailable = true;
  class RetryReview extends Designer {
    async design(ctx, abort) {
      const result = await super.design(ctx, abort);
      if (ctx.creation.stage === 'review' && unavailable) { unavailable = false; return creationSubmission(ctx, 'unavailable'); }
      return result;
    }
  }
  const provider = new RetryReview(), worker = new ChapterWorker(f.store, provider);
  assert.equal((await worker.run(f.project.id, f.job.id, options)).reason, 'creation-review-unavailable');
  assert.equal(f.store.listAccepted(f.project.id).length, 0);
  const frozen = f.store.getProjectCreation(f.project.id).materials;
  f.store.resumeJob(f.project.id, f.job.id);
  assert.equal((await worker.run(f.project.id, f.job.id, options)).status, 'completed');
  assert.deepEqual(provider.designs.map(ctx => ctx.creation.stage), ['direction', 'foundation', 'architecture', 'review', 'review']);
  assert.equal(provider.designs.at(-1).creation.previousReview, undefined);
  assert.deepEqual(f.store.getProjectCreation(f.project.id).materials, frozen);
});

test('design failures stop after three admitted attempts even across cancel and new jobs', async t => {
  const f = setup(t); let calls = 0; let job = f.job;
  const provider = { async design() { calls++; throw new Error('synthetic provider outage'); }, draft() { assert.fail(); } };
  for (let attempt = 1; attempt <= 4; attempt++) {
    const result = await new ChapterWorker(f.store, provider).run(f.project.id, job.id, options);
    assert.equal(result.reason, attempt <= 3 ? 'design-provider-unavailable' : 'creation-attempt-limit');
    assert.equal(calls, Math.min(attempt, 3));
    if (attempt < 4) { f.store.cancelJob(f.project.id, job.id); job = f.store.createJob(f.project.id, 1); }
  }
  assert.equal(f.store.getProjectCreation(f.project.id).attempts[0].count, 3);
  assert.throws(() => f.store.resumeJob(f.project.id, job.id), error => error.code === 'CREATION_RESTART_REQUIRED');
  assert.equal(calls, 3);
});

test('failed design reviews admit only two revision cycles and never reach prose', async t => {
  const f = setup(t);
  class Reject extends Designer {
    async design(ctx, abort) { await super.design(ctx, abort); return creationSubmission(ctx, 'revise'); }
    async plan() { assert.fail('Rejected design must not plan chapters'); }
  }
  const provider = new Reject();
  assert.equal((await new ChapterWorker(f.store, provider).run(f.project.id, f.job.id, options)).reason, 'creation-revision-limit');
  assert.equal(provider.designs.length, 12);
  assert.deepEqual([...new Set(provider.designs.map(ctx => ctx.creation.cycle))], [1, 2, 3]);
  assert.ok(provider.designs.filter(ctx => ctx.creation.cycle > 1).every(ctx => ctx.creation.previousReview.status === 'revise'));
  assert.equal(f.store.listAccepted(f.project.id).length, 0);
});

test('cancelled late stage output cannot be saved; durable successful stages survive reopening', async t => {
  const root = mkdtempSync(join(tmpdir(), 'novel-creation-worker-'));
  let store = new NovelStore(join(root, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const project = store.createProject({ title: '重启', brief: '构思停在人物阶段。', genres: ['现实'] }), job = store.createJob(project.id, 1);
  const entered = deferred(), late = deferred(), stop = new AbortController();
  class Wait extends Designer {
    async design(ctx, abort) {
      if (ctx.creation.stage === 'foundation') { entered.resolve(); await late.promise; return creationSubmission(ctx); }
      return super.design(ctx, abort);
    }
  }
  const running = new ChapterWorker(store, new Wait()).run(project.id, job.id, { ...options, signal: stop.signal });
  await entered.promise; stop.abort();
  assert.equal((await running).status, 'paused');
  const saved = store.getProjectCreation(project.id);
  assert.equal(saved.stage, 'foundation'); assert.equal(saved.materials.length, 1);
  late.resolve(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(store.getProjectCreation(project.id), saved);
  store.close(); store = new NovelStore(join(root, 'state.sqlite'));
  store.resumeJob(project.id, job.id); const provider = new Designer();
  assert.equal((await new ChapterWorker(store, provider).run(project.id, job.id, options)).status, 'completed');
  assert.deepEqual(provider.designs.map(ctx => ctx.creation.stage), ['foundation', 'architecture', 'review']);
});

test('an unused legacy opening plan is rebuilt after a new design instead of silently adopted', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const f = { store, project: store.createProject({ title: '历史空书计划', brief: '尚未起稿。', genres: ['悬疑'] }) };
  const legacy = f.store.createJob(f.project.id, 1, { inceptionMode: 'legacy' }), lease = f.store.claimJob(f.project.id, legacy.id);
  const planner = new FixtureProvider(), input = planningContext(f.project, f.store.getCanon(f.project.id), [], 1, null);
  const draft = mergePlanExpansion(input, await planner.plan(input, signal()), null);
  const old = f.store.savePlan(lease, { ...draft, baseCanonRevision: 0, expectedRevision: null });
  f.store.cancelJob(f.project.id, legacy.id);
  const next = f.store.createJob(f.project.id, 1), provider = new Designer();
  assert.equal((await new ChapterWorker(f.store, provider).run(f.project.id, next.id, options)).status, 'completed');
  const active = f.store.getActivePlan(f.project.id);
  assert.ok(active.revision > old.revision);
  assert.ok(active.creationRef);
  assert.ok(active.nodes.every(node => !old.nodes.some(prior => prior.id === node.id)));
  const coverage = f.store.getPlanningCoverageView(f.project.id);
  assert.equal(coverage.latest.basis.creationRef.hash, active.creationRef.hash);
  assert.ok(coverage.latest.resultPlanRevision <= active.revision);
  assert.equal(f.store.getPlan(f.project.id, old.revision).creationRef, undefined);
});

test('source import after approved design retains its source workflow and does not plan or draft chapters', async t => {
  const f = setup(t);
  assert.equal((await new ChapterWorker(f.store, new Designer()).run(f.project.id, f.job.id, options)).status, 'completed');
  const raw = Buffer.from('第二章\n窗外的雨已经停了。'), decoded = decodeManuscript(raw, 'utf-8');
  const job = f.store.createImportJob(f.project.id, { filename: '续稿.txt', format: 'txt', encoding: 'utf-8', rawBase64: raw.toString('base64'),
    sections: suggestSections(decoded.text, 'txt'), expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  f.store.configureImportJob(f.project.id, job.id, { expectedFence: job.fence, connectionId: 'fixture', budget: { maxRequests: 20, unknownUsagePolicy: 'stop' }, allowRewrite: false });
  f.store.resumeJob(f.project.id, job.id);
  class Source extends FixtureProvider {
    async design() { assert.fail('Source review must not restart design'); }
    async plan() { assert.fail('Source review must not plan'); }
    async draft() { assert.fail('Source review must preserve imported prose'); }
    async review(ctx, ...args) {
      assert.ok(ctx.creative.ref); assert.equal(ctx.narrative, undefined); assert.equal(ctx.import.allowRewrite, false);
      return super.review(ctx, ...args);
    }
  }
  assert.equal((await new ChapterWorker(f.store, new Source()).run(f.project.id, job.id, options)).status, 'completed');
  assert.equal(f.store.getAcceptedChapter(f.project.id, 2).text, decoded.text);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});
