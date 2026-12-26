import test from 'node:test';
import assert from 'node:assert/strict';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { PiLiteraryError } from '../dist/agent/pi-literary-provider.js';
import { CopilotProviderError } from '../dist/agent/copilot-request-handler.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';

// Deterministic host/provenance checks, not real model or literary-quality evidence.
const options = { leaseMs: 10_000, heartbeatMs: 100, providerTimeoutMs: 3000 };
const units = value => [...JSON.stringify(value)].length;
const emptyDelta = { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } };
function setup(t, brief = '预算机制夹具。') {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '有界创作依据', brief, genres: ['关系'] });
  return { store, project };
}
function largeSubmission(context) {
  const result = creationSubmission(context);
  if (result.stage === 'foundation') {
    for (const character of result.content.characters) for (const field of ['role', 'desire', 'tension', 'voice']) character[field] = '设'.repeat(1600);
    result.content.world[0].description = '界'.repeat(1600);
    result.content.world[0].storyUse = '用'.repeat(1600);
    result.content.world[0].limits = Array.from({ length: 5 }, () => '限'.repeat(1600));
    result.content.samples = Array.from({ length: 4 }, (_, index) => ({ key: `trial-${index}`, purpose: '试写不进入运行包。', text: 'TRIAL_ONLY_' + '试'.repeat(1000), characterKeys: ['doctor'] }));
  }
  return result;
}
class LargeDesigner extends FixtureProvider {
  async design(context, signal) { signal.throwIfAborted(); return largeSubmission(context); }
}
function observe(input, operation, candidate, kind, reports) {
  assert.ok(units(input) <= 60_000, `${operation} context: ${units(input)}`);
  assert.ok(units({ operation, context: input, candidate, kind, reports }) <= 120_000);
  assert.match(input.project.brief, /本次绑定设计为创作依据/);
  assert.equal(JSON.stringify(input).includes('ORIGINAL_BRIEF_'), false);
  assert.equal(JSON.stringify(input).includes('TRIAL_ONLY_'), false);
}

test('large approved design replaces a 70k brief, trims optional prior prose, and reviews/revises a 45k candidate', async t => {
  const f = setup(t, 'ORIGINAL_BRIEF_' + '创'.repeat(70000)), seen = [];
  const job = f.store.createJob(f.project.id, 3);
  class Provider extends LargeDesigner {
    async plan(ctx, signal) { observe(ctx, 'plan'); seen.push(['plan', structuredClone(ctx)]); return super.plan(ctx, signal); }
    async replan(ctx, signal) { observe(ctx, 'replan'); seen.push(['replan', structuredClone(ctx)]); return super.replan(ctx, signal); }
    async draft(ctx) { observe(ctx, 'draft'); seen.push(['draft', structuredClone(ctx)]); return '雨'.repeat(ctx.chapter === 3 ? 45000 : 11000); }
    async review(ctx, candidate, kind) {
      observe(ctx, 'review', candidate, kind); seen.push(['review', structuredClone(ctx)]);
      const evidence = [{ revisionId: candidate.id, start: 0, end: 1, quote: [...candidate.text][0] }];
      if (kind === 'continuity' && candidate.chapter === 3 && candidate.attempt === 0)
        return { status: 'fail', summary: '确定性返修，不是文学判断。', issues: [{ code: 'FIXTURE', severity: 'critical', message: '改一处用词。', evidence }] };
      return { status: 'pass', issues: [], summary: '确定性预算夹具。', ...(kind === 'state' ? { proposedDelta: {
        version: 3, state: { upsert: Array.from({ length: 3 }, (_, index) => ({ id: `memory-${index}`, layer: 'fact', subject: `物件${index}`, value: '忆'.repeat(3000), evidence })), remove: [] }, network: { operations: [] },
      } } : {}) };
    }
    async revise(ctx, candidate, reports) { observe(ctx, 'revise', candidate, undefined, reports); seen.push(['revise', structuredClone(ctx)]); return '风'.repeat(45000); }
  }
  const result = await new ChapterWorker(f.store, new Provider()).run(f.project.id, job.id, options);
  assert.equal(result.status, 'completed', result.reason);
  assert.equal([...f.store.getAcceptedChapter(f.project.id, 3).text].length, 45000);
  const thirdPreparation = seen.find(([op, ctx]) => op === 'replan' && ctx.chapter === 3)?.[1];
  assert.ok(thirdPreparation);
  assert.ok(thirdPreparation.previousChapters.length < 2, 'the two real prior chapters must not defeat the context budget');
  assert.ok(units(thirdPreparation.creative) > 25_000, 'exercise a substantial legal author guide');
  assert.ok(seen.some(([op]) => op === 'revise'));
  const design = f.store.getRunCreativeDesign(f.project.id, job.id);
  assert.ok(JSON.stringify(design.materials).includes('TRIAL_ONLY_'), 'immutable materials remain complete');
  for (const [operation, ctx] of seen) {
    if (operation === 'draft' || operation === 'revise') assert.equal(ctx.creative.author, undefined);
    else assert.ok(ctx.creative.author.guide.foundation);
    if (ctx.narrative) {
      const saved = f.store.getCandidateContext(f.project.id, f.store.listAccepted(f.project.id).find(ch => ch.chapter === ctx.chapter).candidateId);
      assert.equal(ctx.narrative.text, saved.text, 'required scene package is never truncated');
    }
    const manifest = f.store.getCanonReadManifest(f.project.id, ctx.retrieval.scopeId);
    assert.deepEqual(manifest.scope.seed, ctx.canon.entries);
    assert.equal(ctx.retrieval.omittedEntries, manifest.totalEntries - ctx.canon.entries.length);
    for (const previous of ctx.previousChapters) assert.ok(manifest.windows.some(window => window.revisionId === previous.candidateId && window.text === previous.text));
  }
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('mandatory review context over budget blocks before a review scope or unavailable report is recorded', async t => {
  const f = setup(t), job = f.store.createJob(f.project.id, 1);
  let reviews = 0;
  class Provider extends LargeDesigner {
    async plan(ctx, signal) {
      const result = await super.plan(ctx, signal);
      // Escaped JSON is valid scene text. The second serialization in read_context
      // is deliberately much larger, and required scene fields cannot be trimmed.
      // Keep the adaptive plan response itself within its 50k bound. Only the
      // mandatory current chapter needs the oversized serialized review packet.
      const current = result.nodes.find(node => node.kind === 'chapter' && node.chapter === ctx.chapter);
      for (const node of result.nodes) if (node.kind === 'scene' && node.parentId === current.id) {
        node.intent = '"'.repeat(3900); node.intendedChange = '"'.repeat(3900);
      }
      return result;
    }
    async draft() { return '雨'.repeat(45000); }
    async review() { reviews++; assert.fail('mandatory packet must be rejected by the host'); }
  }
  const result = await new ChapterWorker(f.store, new Provider()).run(f.project.id, job.id, options);
  assert.equal(result.reason, 'review-context-over-budget');
  assert.equal(reviews, 0);
  assert.equal(f.store.getChecks(f.project.id, result.candidateId).length, 0);
  assert.equal(f.store.listCanonReadScopes(f.project.id, job.id, { limit: 50 }).some(scope => scope.operation === 'review'), false);
  assert.ok(f.store.getCandidateContext(f.project.id, result.candidateId).text.includes('\\"'));
});

test('oversized required revision feedback reports a request budget failure before revise admission', async t => {
  const f = setup(t), job = f.store.createJob(f.project.id, 1);
  let revisions = 0;
  class Provider extends LargeDesigner {
    async draft() { return '雨'.repeat(45000); }
    async review(ctx, candidate, kind) {
      observe(ctx, 'review', candidate, kind);
      return kind === 'state' ? { status: 'pass', issues: [], summary: '明确空状态。', proposedDelta: emptyDelta } : {
        status: 'fail', summary: '保留完整有来源意见，不得为过预算裁掉。', issues: Array.from({ length: 3 }, (_, index) => ({
          code: `LARGE_${index}`, severity: 'critical', message: '机制测试长引用。', evidence: [{ revisionId: candidate.id, start: 0, end: 30000, quote: candidate.text.slice(0, 30000) }],
        })),
      };
    }
    async revise() { revisions++; assert.fail('oversized feedback must not reach the provider'); }
  }
  const result = await new ChapterWorker(f.store, new Provider()).run(f.project.id, job.id, options);
  assert.equal(result.reason, 'revise-request-over-budget');
  assert.equal(revisions, 0);
  assert.equal(f.store.getChecks(f.project.id, result.candidateId).length, 2, 'the complete failed reports are retained');
  assert.equal(f.store.listCanonReadScopes(f.project.id, job.id, { limit: 50 }).some(scope => scope.operation === 'revise'), false);
});

for (const [name, error] of [['Pi', () => new PiLiteraryError('INPUT_LIMIT')], ['Copilot', () => new CopilotProviderError('CONTEXT_LIMIT')]]) {
  test(`${name} final packet budget failure is explicit instead of an unavailable literary verdict`, async t => {
    const f = setup(t), job = f.store.createJob(f.project.id, 1);
    class Provider extends LargeDesigner {
      async draft() { return '雨停了。'; }
      async review() { throw error(); }
    }
    const result = await new ChapterWorker(f.store, new Provider()).run(f.project.id, job.id, options);
    assert.equal(result.reason, 'model-input-over-budget');
    assert.equal(f.store.getChecks(f.project.id, result.candidateId).length, 0);
  });
}
