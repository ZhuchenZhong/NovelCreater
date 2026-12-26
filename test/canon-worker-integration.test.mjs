import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { boundedCanonSeed } from '../dist/agent/canon-seed.js';

const root = resolve('.test-runs/canon-worker');
mkdirSync(root, { recursive: true });
function setup(t) {
  const dir = mkdtempSync(`${root}/case-`);
  const store = new NovelStore(`${dir}/novel.sqlite`);
  const project = store.createProject({ title: '远章查证', brief: '确定性机制验证', genres: ['悬疑'] });
  const job = store.createJob(project.id, 2, { planningMode: 'legacy' });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, project, job };
}
const entry = (id, layer = 'fact', value = '仍待查证。') => ({
  id, layer, subject: id, value, evidence: [{ revisionId: 'accepted-one', start: 0, end: 1, quote: '文' }],
});

test('opening canon packet stays bounded, preserves mandatory evidence and balances old obligations with newer state', () => {
  const entries = [entry('old-promise', 'promise'), ...Array.from({ length: 500 }, (_, i) => entry(`person-${i}`, 'fact', '𠀀中文资料'.repeat(40)))];
  const canon = { revision: 5, entries };
  const before = JSON.stringify(canon);
  const seed = boundedCanonSeed(canon, { requiredIds: ['person-0'], query: 'person-499', recentRevisionIds: ['accepted-one'] });
  assert.ok([...JSON.stringify(seed.entries)].length <= 12000);
  assert.ok(seed.entries.some(item => item.id === 'old-promise'));
  assert.ok(seed.entries.some(item => item.id === 'person-0'));
  assert.ok(seed.entries.some(item => item.id === 'person-499'));
  assert.ok(seed.entries.length < entries.length);
  assert.equal(JSON.stringify(canon), before);
  assert.throws(() => boundedCanonSeed(canon, { requiredIds: ['person-0'], maxUnits: 100 }), /Required memory/);
  assert.throws(() => boundedCanonSeed(canon, { requiredIds: ['missing'] }), /Required memory/);
});

for (const retrieve of [false, true]) test(`worker ${retrieve ? 'accepts actually retrieved' : 'rejects merely guessed'} remote evidence outside the opening packet`, async t => {
  const { store, project, job } = setup(t);
  let originalId, readScope, page;
  const original = `${'文'.repeat(1000)}铜钥匙藏在钟楼。${'文'.repeat(13000)}`;
  const proof = { start: 1000, end: 1009, quote: '铜钥匙藏在钟楼。' };
  // Count code points explicitly instead of relying on the expected Chinese length.
  proof.end = proof.start + [...proof.quote].length;
  let lookupCount = 0;
  const worker = new ChapterWorker(store, lease => ({
    async draft(context) {
      assert.ok(context.retrieval);
      assert.ok([...JSON.stringify(context.canon.entries)].length <= 12000);
      return context.chapter === 1 ? original : '她没有找到铜钥匙。';
    },
    async review(context, candidate, kind) {
      if (context.chapter === 1) {
        originalId = candidate.id;
        return { status: 'pass', issues: [], summary: 'mechanism fixture', ...(kind === 'state' ? { proposedDelta: { version: 3, state: {
          upsert: [
            { id: 'remote-key', layer: 'fact', subject: '铜钥匙', value: '藏于钟楼。', evidence: [{ revisionId: candidate.id, ...proof }] },
            ...Array.from({ length: 300 }, (_, i) => ({ ...entry(`noise-${i}`, 'fact', '无关材料。'.repeat(30)), evidence: [{ revisionId: candidate.id, start: 0, end: 1, quote: '文' }] })),
          ], remove: [],
        }, network: { operations: [] } } } : {}) };
      }
      assert.equal(context.previousChapters.length, 0, 'oversized old prose must not have been silently included');
      assert.ok(!context.canon.entries.some(entry => entry.id === 'remote-key'), 'target is absent from seed');
      assert.ok(context.retrieval.omittedEntries > 0);
      if (kind === 'state') return { status: 'pass', issues: [], summary: 'no state change', proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } };
      readScope = context.retrieval.scopeId;
      if (retrieve) {
        const hit = store.readCanon(lease, readScope, { callId: 'find-key', entryIds: ['remote-key'] });
        assert.equal(hit.entries[0].id, 'remote-key');
        page = store.readCanonSource(lease, readScope, { callId: 'read-key-source', revisionId: originalId, start: 999, limit: 12 });
        assert.ok(page.text.includes(proof.quote)); lookupCount++;
      }
      return { status: 'pass', issues: [{ code: 'SOURCE_CHECKED', severity: 'minor', message: 'mechanism fixture', evidence: [{ revisionId: originalId, ...proof }] }], summary: 'mechanism fixture' };
    },
    async revise() { throw Error('unexpected rewrite'); },
  }));
  const result = await worker.run(project.id, job.id);
  assert.equal(result.status, retrieve ? 'completed' : 'blocked');
  assert.equal(result.completedChapters, retrieve ? 2 : 1);
  assert.equal(lookupCount, retrieve ? 1 : 0);
  const manifest = store.getCanonReadManifest(project.id, readScope);
  assert.equal(manifest.scope.sealed, true);
  assert.equal(manifest.reads.length, retrieve ? 2 : 0);
  assert.equal(manifest.entries.some(entry => entry.id === 'remote-key'), retrieve);
  if (!retrieve) assert.equal(store.getChecks(project.id, result.candidateId).find(report => report.kind === 'continuity').summary, 'review-invalid-report');
});
