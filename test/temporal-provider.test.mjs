import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { getCurrentTools } from '@earendil-works/pi-ai';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { createLiteraryCanonAccess } from '../dist/agent/canon-tools.js';
import { TemporalPersistence } from '../dist/temporal/persistence.js';
import { digest, units } from '../dist/canon/search.js';
import { DEFAULT_POLICY } from '../dist/core/types.js';
import { hashPolicy, hashText } from '../dist/core/domain.js';
import { calls, call, results, fixtureModel, scriptedStream } from './helpers/pi-stream.mjs';

// Deterministic model messages exercise the installed agents and production store.
// These are not real model calls, OAuth checks, or literary-quality judgments.
const root = resolve('.test-runs');
const frame = { worldId: 'harbor', axisId: 'handoffs', coordinateSystem: '正文给出的交接顺序锚点，不推断公历时间。' };
const firstText = '第三日交接时阿弥开始保管铜钥匙，一直保管到第四日查看。';
const secondText = '阿弥一直保管到第五日交接时交给辛午；辛午一直保管至第六日查看。';
const flashback = '第四日，阿弥从贴身布袋里取出铜钥匙，核对完锁孔又收了回去。';
const span = c => ({ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text });
const target = a => ({ assertionId: a.assertionId, interpretationVersion: a.interpretationVersion, interpretationHash: a.interpretationHash });
const last = transcript => results(transcript).at(-1);
const payload = transcript => { assert.equal(last(transcript).toolName, 'read_context'); assert.equal(last(transcript).isError, false); return JSON.parse(last(transcript).content[0].text); };
const passed = delta => ({ status: 'pass', issues: [], summary: '确定性协议报告，不代表真实模型评价。', ...(delta === undefined ? {} : { proposedDelta: delta }) });
const scopedState = state => passed({ version: 3, state, network: { operations: [] } });
function assertion(c, key, value, from, through) {
  const evidence = [span(c)]; return { op: 'assert', key, activate: true, evidence, content: {
    entry: { id: 'key-holder', layer: 'fact', subject: '铜钥匙', value, evidence }, nature: 'state',
    time: { kind: 'ongoing', frame, from, through, expression: c.text, evidence },
  } };
}
function fixture(t) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'temporal-provider-')), path = join(dir, 'novel.sqlite');
  const store = new NovelStore(path), db = new DatabaseSync(path, { readOnly: true });
  const project = store.createProject({ title: '倒叙雾港', brief: '验证真实工具循环与时间状态存储。', genres: ['悬疑'] });
  t.after(() => { db.close(); store.close(); const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  return { store, project, db, temporal: new TemporalPersistence(db) };
}
const operation = submit => [calls(call('read', 'read_context', {})), transcript => submit(payload(transcript))];
function worker(f, stream) {
  return new ChapterWorker(f.store, lease => new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn, memory: createLiteraryCanonAccess(f.store, lease) }));
}
const runOptions = { leaseMs: 5000, heartbeatMs: 50, providerTimeoutMs: 3000 };

test('real Pi worker accepts temporal reports and later planning/scene tools recover the old owner at day four', async t => {
  const f = fixture(t), job = f.store.createJob(f.project.id, 2, { planningMode: 'legacy' });
  let stateCandidate, earlierScope, originalAssertion, planPayload, required, planScope, draftScope;
  const initial = scriptedStream([
    ...operation(p => { assert.equal(p.operation, 'draft'); return calls(call('draft-one', 'submit_text', { text: firstText })); }),
    ...operation(p => { assert.equal(p.kind, 'continuity'); return calls(call('continuity-one', 'submit_review', passed())); }),
    ...operation(p => { assert.equal(p.kind, 'state'); earlierScope = p.context.retrieval.scopeId; return calls(call('state-one', 'submit_review', scopedState({ version: 2, operations: [assertion(p.candidate, 'amy', '阿弥保管', 3, 4)] }))); }),
    ...operation(p => { assert.equal(p.context.chapter, 2); return calls(call('draft-two', 'submit_text', { text: secondText })); }),
    ...operation(() => calls(call('continuity-two', 'submit_review', passed()))),
    ...operation(p => { stateCandidate = p.candidate; assert.equal(p.context.retrieval.recipeVersion, 'canon-read-v5');
      return calls(call('state-history', 'search_canon', { view: 'history', entryIds: ['key-holder'], point: { frame, at: 4 } })); }),
    transcript => { const page = JSON.parse(last(transcript).content[0].text); assert.equal(page.history.items[0].relation, 'match');
      originalAssertion = page.history.items[0].interpretation; assert.equal(originalAssertion.content.entry.value, '阿弥保管');
      return calls(call('state-two', 'submit_review', scopedState({ version: 2, operations: [
        { op: 'end', target: target(originalAssertion), until: 5, reason: '持续保管后第五日交接', evidence: [span(stateCandidate)] },
        assertion(stateCandidate, 'xinwu', '辛午保管', 5, 6),
      ] }))); },
  ]);
  const accepted = await worker(f, initial).run(f.project.id, job.id, runOptions); initial.verify(); assert.equal(accepted.status, 'completed');
  assert.equal(f.store.getCanon(f.project.id).entries[0].value, '辛午保管');
  assert.equal(f.temporal.load(f.project.id, 1).assertions[0].content.time.kind, 'ongoing');
  assert.equal(f.store.getCanonReadManifest(f.project.id, earlierScope).assertions.length, 0);
  const next = f.store.createJob(f.project.id, 1, { inceptionMode: 'legacy' });
  const continuation = scriptedStream([
    ...operation(p => { planPayload = p; planScope = p.context.retrieval.scopeId; assert.equal(p.operation, 'plan');
      assert.equal(p.context.canon.entries[0].value, '辛午保管'); return calls(call('plan-history', 'search_canon', { view: 'history', entryIds: ['key-holder'], point: { frame, at: 4 } })); }),
    transcript => {
      const page = JSON.parse(last(transcript).content[0].text); assert.equal(page.history.items.length, 1); assert.equal(page.history.outsideCount, 1);
      const old = page.history.items[0].interpretation; assert.equal(old.content.entry.value, '阿弥保管'); assert.equal(old.interpretationVersion, 2); required = target(old);
      const nodes = [{ id: 'book', parentId: null, order: 0, kind: 'book', title: '倒叙雾港', intent: '追查钥匙' },
        { id: 'volume', parentId: 'book', order: 0, kind: 'volume', title: '雾港卷', intent: '交接与回忆' }];
      for (const chapter of planPayload.context.planning.requiredChapters) nodes.push(
        { id: `chapter-${chapter}`, parentId: 'volume', order: chapter, kind: 'chapter', chapter, title: `第${chapter}章`, intent: '追查钥匙', targetCharacters: 1000 },
        { id: `scene-${chapter}`, parentId: `chapter-${chapter}`, order: 0, kind: 'scene', title: '回忆第四日', intent: '核对阿弥保管钥匙',
          storyTime: 4, timeFrame: frame, actors: [{ id: '阿弥', desire: '保管钥匙', identity: { kind: 'unbound', reason: 'unresolved' } }], viewpoint: '阿弥', intendedChange: '核验锁孔', requiredMemoryIds: [], requiredAssertions: [required] });
      return calls(call('plan-submit', 'submit_plan', { nodes, links: [] }));
    },
    ...operation(p => {
      assert.equal(p.operation, 'draft'); draftScope = p.context.retrieval.scopeId;
      assert.deepEqual(p.context.canon.entries, [], 'temporal scene must not receive today\'s same-ID active entry');
      assert.deepEqual(p.context.previousChapters, [], 'temporal writer uses the selected scene package rather than whole recent chapters');
      assert.ok(p.context.narrative.text.includes('阿弥保管'));
      return calls(call('scene-history', 'search_canon', { view: 'history', entryIds: ['key-holder'] }), call('too-soon', 'submit_text', { text: '未读结果不能提交。' }));
    }),
    transcript => {
      assert.equal(last(transcript).isError, true); assert.match(last(transcript).content[0].text, /下一模型轮|later model request/);
      const result = results(transcript).find(x => x.toolName === 'search_canon'); assert.equal(result.isError, false);
      const page = JSON.parse(result.content[0].text); assert.equal(page.history.point.at, 4); assert.equal(page.history.items.length, 1);
      assert.deepEqual(target(page.history.items[0].interpretation), required); assert.equal(page.history.items[0].interpretation.content.entry.value, '阿弥保管');
      return calls(call('flashback', 'submit_text', { text: flashback }));
    },
    ...operation(p => { assert.equal(p.kind, 'continuity'); return calls(call('continuity-three', 'submit_review', passed())); }),
    ...operation(p => { assert.equal(p.kind, 'state'); return calls(call('state-three', 'submit_review', scopedState({ version: 2, operations: [] }))); }),
  ]);
  const completed = await worker(f, continuation).run(f.project.id, next.id, runOptions); continuation.verify(); assert.equal(completed.status, 'completed');
  assert.equal(f.store.listAccepted(f.project.id).at(-1).text, flashback); assert.equal(f.store.getCanon(f.project.id).entries[0].value, '辛午保管');
  const manifest = f.store.getCanonReadManifest(f.project.id, draftScope); assert.equal(manifest.scope.audience.kind, 'scenes'); assert.equal(manifest.scope.sealed, true);
  assert.deepEqual(manifest.assertions.map(target), [required]); assert.deepEqual(f.store.getCanonReadManifest(f.project.id, planScope).assertions.map(target), [required]);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM temporal_interpretations').get().n, 3);
  // Replay every persisted scope and report under the backup validator, not just the runtime path.
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); f.store.inspectProjectBackup(JSON.stringify(archive));
  const read = archive.rows.canon_reads.find(row => row.scope_id === planScope && row.kind === 'search'), altered = JSON.parse(read.result);
  altered.history.items[0].interpretation = f.temporal.load(f.project.id, 2).assertions.find(a => a.assertionId !== required.assertionId);
  const { resultHash: oldResultHash, ...body } = altered; altered.resultHash = digest(body);
  read.result = JSON.stringify(altered); read.result_hash = altered.resultHash; read.result_units = units(altered);
  const { hash: oldArchiveHash, ...archiveBody } = archive; archive.hash = digest(archiveBody);
  const before = f.store.getRestoration(f.project.id).fingerprint;
  assert.throws(() => f.store.restoreProjectBackup(JSON.stringify(archive), { mode: 'replace', expectedProjectFingerprint: before }), error => error.code === 'INVALID_BACKUP');
  assert.equal(f.store.getRestoration(f.project.id).fingerprint, before); assert.equal(f.store.listRestorePoints(f.project.id).length, 0);
});

for (const runtime of ['Pi shared API/ChatGPT adapter', 'native Copilot']) test(`${runtime}: temporal state tool schema accepts sourced v2 and rejects authority injection`, async () => {
  const policy = structuredClone(DEFAULT_POLICY), context = { project: { id: 'fixture-project', title: '工具合同', brief: '离线', genres: ['悬疑'], canonRevision: 0,
    acceptedChapterCount: 0, policy, policyHash: hashPolicy(policy) }, chapter: 1, canon: { revision: 0, entries: [] }, previousChapters: [] };
  const candidate = { id: 'fixture-candidate', projectId: context.project.id, jobId: 'fixture-job', chapter: 1, parentId: null, attempt: 0,
    text: firstText, textHash: hashText(firstText), baseCanonRevision: 0, policyHash: context.project.policyHash, createdAt: 1 };
  const valid = passed({ version: 2, operations: [assertion(candidate, 'amy', '阿弥保管', 3, 4)] }), invalid = structuredClone(valid);
  invalid.proposedDelta.operations[0].content.projectId = 'foreign-project';
  for (const [result, succeeds] of [[valid, true], [invalid, false]]) {
    let provider, verify, drain = async () => {};
    if (runtime.startsWith('Pi')) {
      const stream = scriptedStream([calls(call('read', 'read_context', {})), transcript => {
        payload(transcript); const tool = getCurrentTools(transcript.messages).find(x => x.name === 'submit_review');
        assert.match(JSON.stringify(tool), /interpretationVersion/); return calls(call('submit', 'submit_review', result));
      }]); provider = new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn }); verify = () => stream.verify();
    } else {
      const requests = [], failures = [];
      provider = new CopilotLiteraryProvider({ modelId: 'gpt-4.1', accountId: 'synthetic-account', experimental: true, timeoutMs: 15000,
        authorization: { async useAccessToken(_id, fn, signal) { return fn('synthetic-token', signal); } },
        hooks: { async beforeRequest() { return `request-${requests.length}`; }, async afterRequest() {} },
        testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-fixture' }, fetch: async (_url, init) => {
          try { const body = JSON.parse(init.body); requests.push(body); assert.ok(requests.length <= 2);
            const tool = body.tools.find(x => x.function.name === 'submit_review'); assert.match(JSON.stringify(tool), /interpretationVersion/);
            if (requests.length === 2) assert.ok(body.messages.some(m => m.role === 'tool' && m.content.includes(candidate.id)));
            const name = requests.length === 1 ? 'read_context' : 'submit_review', args = requests.length === 1 ? {} : result;
            return Response.json({ id: 'synthetic', object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0, message: { role: 'assistant', content: null,
              tool_calls: [{ id: `call-${requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
          } catch (error) { failures.push(error); throw error; }
        } } });
      verify = () => { if (failures.length) throw failures[0]; assert.equal(requests.length, 2); }; drain = () => provider.drain();
    }
    const operation = provider.review(context, candidate, 'state', new AbortController().signal);
    if (succeeds) assert.deepEqual(await operation, valid); else await assert.rejects(operation, error => ['INVALID_INPUT', 'PROTOCOL_ERROR'].includes(error.code));
    await drain(); verify();
  }
});
