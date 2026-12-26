import assert from 'node:assert/strict';
import test from 'node:test';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';

const options = { leaseMs: 10000, heartbeatMs: 100, providerTimeoutMs: 3000 };
function fixture(t) {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '作者提案隔离', brief: '确定性作者网络到场景的隔离测试，无真实模型。', genres: ['机制测试'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy' });
  return { store, project, job };
}

test('author network proposals remain in review history and never enter the viewpoint revision feedback or its input binding', async t => {
  const { store, project, job } = fixture(t);
  let revisions = 0, unaccepted;
  const secret = 'AUTHOR_ONLY_NETWORK_SECRET';
  class Provider extends FixtureProvider {
    async review(context, candidate, kind, signal) {
      const result = await super.review(context, candidate, kind, signal);
      if (kind === 'state' && candidate.attempt === 0) {
        unaccepted = candidate.id;
        const evidence = result.proposedDelta.state.upsert[0].evidence;
        result.proposedDelta.network.operations.push({ op: 'create', key: 'unaccepted-author-note', evidence,
          content: { kind: 'entity', entityType: 'person', name: '林青', aliases: [secret], description: secret, identity: 'unresolved' } });
      }
      return result;
    }
    async revise(context, candidate, reports, signal) {
      revisions++;
      assert.equal(context.retrieval.recipeVersion, 'canon-read-v5');
      assert.equal(JSON.stringify({ context, reports }).includes(secret), false);
      assert.ok(reports.every(report => !Object.hasOwn(report, 'proposedDelta')));
      assert.ok(reports.some(report => report.issues.some(issue => issue.code === 'FIXTURE_OBJECT_LOCATION')));
      assert.ok(store.getChecks(project.id, candidate.id).some(report => JSON.stringify(report).includes(secret)), 'the audit preserves the author proposal');
      return super.revise(context, candidate, reports, signal);
    }
  }
  const result = await new ChapterWorker(store, new Provider()).run(project.id, job.id, options);
  assert.equal(result.status, 'completed'); assert.equal(revisions, 1); assert.ok(unaccepted);
  assert.deepEqual(store.getStoryNetwork(project.id).records, [], 'a discarded candidate cannot seed the accepted network');
  store.inspectProjectBackup(store.exportProjectBackup(project.id));
});

test('new worker state reviews cannot silently pass without the explicit network proposal format', async t => {
  const { store, project, job } = fixture(t);
  class OldFormat extends FixtureProvider {
    async draft() { return '正文没有待修复标记。'; }
    async review(context, candidate, kind, signal) {
      const result = await super.review(context, candidate, kind, signal);
      if (kind === 'state') result.proposedDelta = { upsert: [], remove: [] };
      return result;
    }
  }
  const result = await new ChapterWorker(store, new OldFormat()).run(project.id, job.id, options);
  assert.equal(result.status, 'blocked'); assert.equal(store.listAccepted(project.id).length, 0);
  const report = store.getChecks(project.id, result.candidateId).find(item => item.kind === 'state');
  assert.equal(report.status, 'unavailable'); assert.equal(report.summary, 'review-invalid-network-authority');
});

test('graph revision source reaches authors across the suffix but grants no read authority and never reaches draft or revise', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '图上交办', brief: '历史编辑来源隔离夹具。', genres: ['悬疑'] });
  const secret = 'FUTURE_NETWORK_EDITORIAL_SECRET';
  const firstJob = store.createJob(project.id, 2, { inceptionMode: 'legacy' });
  class Seed extends FixtureProvider {
    async draft(context) { return `第${context.chapter}章。林青在门口留下一个纸包。`; }
    async review(context, candidate, kind, signal) {
      const result = await super.review(context, candidate, kind, signal);
      if (kind === 'state' && candidate.chapter === 2) result.proposedDelta.network.operations.push({ op: 'create', key: 'parcel',
        content: { kind: 'entity', entityType: 'item', name: '纸包', aliases: [], description: secret, identity: 'established' },
        evidence: [{ revisionId: candidate.id, start: 0, end: [...candidate.text].length, quote: candidate.text }] });
      return result;
    }
  }
  assert.equal((await new ChapterWorker(store, new Seed()).run(project.id, firstJob.id, options)).status, 'completed');
  const original = store.listAccepted(project.id), page = store.queryStoryNetwork(project.id, { scope: { kind: 'official' }, query: { kind: 'entities' } });
  const { job } = store.createNetworkRevision(project.id, { requestId: 'worker-source', scope: { kind: 'official' }, scopeKey: page.scope.scopeKey,
    target: page.items[0].target, chapter: 1, expectedCandidateId: original[0].candidateId, instruction: '核对纸包的来历，从第一章补足铺垫。',
    connectionId: 'offline-fixture', budget: { maxRequests: 100, unknownUsagePolicy: 'stop' } });
  const frozen = store.getNetworkRevisionSource(project.id, job.id), seen = { author: [], draft: 0, revise: 0 };
  class Editing extends FixtureProvider {
    assertAuthor(context, operation) {
      assert.equal(context.networkRevision.purpose, 'historical-editing-reference');
      assert.equal(context.networkRevision.sourceHash, frozen.hash);
      assert.equal(context.networkRevision.reference.record.content.description, secret);
      assert.equal(context.networkRevision.capturedThroughChapter, 2);
      const manifest = store.getCanonReadManifest(project.id, context.retrieval.scopeId);
      assert.deepEqual(manifest.networkRecords, []);
      assert.equal(manifest.windows.some(window => window.revisionId === original[1].candidateId), false);
      assert.deepEqual(store.listAccepted(project.id), original, 'suffix publication stays atomic');
      seen.author.push([operation, context.chapter]);
    }
    async replan(context, signal) { this.assertAuthor(context, 'replan'); return super.replan(context, signal); }
    async draft(context) {
      seen.draft++; assert.equal(Object.hasOwn(context, 'networkRevision'), false); assert.equal(JSON.stringify(context).includes(secret), false);
      return '林青把账本留在书房。\n【待修复】她随手翻开一直拿在手里的账本。';
    }
    async review(context, candidate, kind, signal) { this.assertAuthor(context, kind); return super.review(context, candidate, kind, signal); }
    async revise(context, candidate, reports, signal) {
      seen.revise++; assert.equal(Object.hasOwn(context, 'networkRevision'), false);
      assert.equal(JSON.stringify({ context, reports }).includes(secret), false);
      return super.revise(context, candidate, reports, signal);
    }
  }
  const result = await new ChapterWorker(store, new Editing()).run(project.id, job.id, options);
  assert.equal(result.status, 'completed', result.reason); assert.equal(result.revision.status, 'published');
  assert.equal(seen.draft, 1); assert.equal(seen.revise, 1);
  assert.ok(seen.author.some(([op, chapter]) => op === 'replan' && chapter === 1));
  assert.ok(seen.author.some(([op, chapter]) => op === 'state' && chapter === 2));
  assert.deepEqual(store.getNetworkRevisionSource(project.id, job.id), frozen);
  store.inspectProjectBackup(store.exportProjectBackup(project.id));
});
