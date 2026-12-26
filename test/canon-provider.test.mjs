import assert from 'node:assert/strict';
import test from 'node:test';
import { getCurrentTools } from '@earendil-works/pi-ai';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { createLiteraryCanonAccess } from '../dist/agent/canon-tools.js';
import { DomainError, hashPolicy, hashText } from '../dist/core/domain.js';
import { DEFAULT_POLICY } from '../dist/core/types.js';
import { CANON_READ_LIMITS } from '../dist/canon/types.js';
import { call, calls, results, deferred, fixtureModel, scriptedStream } from './helpers/pi-stream.mjs';

// Model messages and memory pages are deterministic fixtures. Both installed agent
// runtimes execute real tools. Durable retrieval itself has separate store/evaluation tests.
const signal = () => new AbortController().signal;
const oldText = '窗边留下𠀀青的铜印。莉拉并不知道。';
const oldSpan = { revisionId: 'accepted-distant', start: 4, end: 10, quote: [...oldText].slice(4, 10).join('') };
const entry = { id: 'distant-seal', layer: 'fact', subject: '铜印', value: '留在窗边', evidence: [oldSpan] };
function fixture(operation = 'review', kind = 'continuity') {
  const policy = structuredClone(DEFAULT_POLICY);
  const context = { project: { id: 'canon-provider-project', title: '雾岸', brief: '离线协议试验。', genres: ['悬疑'], canonRevision: 99,
    acceptedChapterCount: 99, policy, policyHash: hashPolicy(policy) }, chapter: 100, canon: { revision: 99, entries: [] }, previousChapters: [] };
  const candidate = { id: 'current-candidate', projectId: context.project.id, jobId: 'canon-provider-job', chapter: 100, parentId: null,
    attempt: 0, text: '铜印已离开窗边。', baseCanonRevision: 99, policyHash: context.project.policyHash, createdAt: 1 };
  candidate.textHash = hashText(candidate.text);
  const scope = { id: 'canon-scope', projectId: context.project.id, jobId: candidate.jobId, operation,
    checkKind: operation === 'review' ? kind : null, chapter: 100, canonRevision: 99, policyHash: context.project.policyHash,
    planRevision: null, candidateId: ['review', 'revise'].includes(operation) ? candidate.id : null,
    candidateTextHash: ['review', 'revise'].includes(operation) ? candidate.textHash : null, contextId: null,
    seed: [], providedSources: [], inputHash: hashText('input fixture'), audience: { kind: 'author' },
    basisHash: hashText('fixed fixture basis'), revisionJobId: null, recipeVersion: 'canon-read-v1', createdAt: 1, sealed: false, limits: { ...CANON_READ_LIMITS } };
  context.retrieval = { scopeId: scope.id, basisHash: scope.basisHash, recipeVersion: scope.recipeVersion,
    totalEntries: 990, seedEntries: 0, omittedEntries: 990, limits: scope.limits };
  const manifest = { scope, entries: [], windows: [], reads: [] }, executed = [], replies = [];
  const memory = {
    provided: scopeId => { assert.equal(scopeId, scope.id); return structuredClone(manifest); },
    async execute(scopeId, callId, name, args, active) {
      assert.equal(scopeId, scope.id); active.throwIfAborted(); executed.push({ scopeId, callId, name, args });
      const common = { scopeId, basisHash: scope.basisHash, readId: `read-${executed.length}`, resultHash: hashText(name + callId) };
      let page;
      if (name === 'search_canon') {
        if (!manifest.entries.length) manifest.entries.push(structuredClone(entry));
        page = { ...common, entries: [entry], nextCursor: args.cursor ? null : 'opaque-next-page', truncated: !args.cursor };
      } else {
        const window = { revisionId: oldSpan.revisionId, chapter: 1, textHash: hashText(oldText), start: args.start,
          end: Math.min([...oldText].length, args.start + args.limit), text: [...oldText].slice(args.start, args.start + args.limit).join('') };
        manifest.windows.push(window); page = { ...common, ...window };
      }
      const text = JSON.stringify(page); replies.push(text); return { text };
    },
  };
  return { context, candidate, memory, manifest, executed, replies };
}
const observation = evidence => ({ status: 'fail', summary: '远章原文与当前候选存在矛盾。', issues: [{ code: 'SEAL_CONTRADICTION', severity: 'critical', message: '铜印位置矛盾。', evidence: [evidence] }] });
const instructions = () => ({ name: 'read_context', args: {} });
const search = (args = { query: '铜印', limit: 1 }) => ({ name: 'search_canon', args });
const source = () => ({ name: 'read_canon_source', args: { revisionId: oldSpan.revisionId, start: 0, limit: 15 } });
const submit = result => ({ name: 'submit_review', args: result });
const last = view => view.results.at(-1);

function adapter(runtime, steps, options = {}) {
  const reservations = [], outcomes = [], requests = [], failures = [];
  if (runtime === 'Pi') {
    const stream = scriptedStream(steps.map((step, index) => transcript => {
      const view = { results: results(transcript).map(item => item.content[0].text), tools: getCurrentTools(transcript.messages), transcript };
      requests.push(view);
      const result = typeof step === 'function' ? step(view, index) : step;
      return calls(...(Array.isArray(result) ? result : [result]).map((item, callIndex) => call(`call-${index}-${callIndex}`, item.name, item.args)));
    }));
    const provider = new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn, ...options });
    return { provider, requests, reservations, outcomes, verify: () => stream.verify(), drain: async () => {} };
  }
  const modelId = 'gpt-4.1';
  const provider = new CopilotLiteraryProvider({ modelId, accountId: 'canon-synthetic-account', experimental: true, timeoutMs: 15_000,
    authorization: { async useAccessToken(_id, operation, active) { active?.throwIfAborted(); return operation('synthetic-canon-token', active ?? signal()); } },
    hooks: { async beforeRequest() { const id = `request-${reservations.length}`; reservations.push(id); return id; }, async afterRequest(id, outcome) { outcomes.push({ id, outcome }); } },
    ...options, testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-fixture' },
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body), index = requests.length;
        const view = { results: body.messages.filter(item => item.role === 'tool').map(item => item.content), tools: body.tools.map(item => item.function), transcript: body };
        requests.push(view);
        try {
          assert.ok(index < steps.length, 'Unexpected extra native model request');
          const step = steps[index], result = typeof step === 'function' ? step(view, index) : step;
          const tool_calls = (Array.isArray(result) ? result : [result]).map((item, callIndex) => ({ id: `call-${index}-${callIndex}`, type: 'function', function: { name: item.name, arguments: JSON.stringify(item.args) } }));
          return Response.json({ id: 'canon-fixture-completion', object: 'chat.completion', created: 1, model: modelId,
            choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
        } catch (error) { failures.push(error); throw error; }
      } },
  });
  return { provider, requests, reservations, outcomes, drain: () => provider.drain(), verify() { if (failures.length) throw failures[0]; assert.equal(requests.length, steps.length); } };
}

for (const runtime of ['Pi', 'native Copilot']) {
  test(`${runtime}: search/pagination/source are nonterminal, replay exact pages and accept only supplied source windows`, async () => {
    const f = fixture(), original = structuredClone(f.context);
    const subset = { ...oldSpan, start: 5, end: 9, quote: [...oldText].slice(5, 9).join('') };
    const a = adapter(runtime, [
      view => { assert.deepEqual(view.tools.map(tool => tool.name).sort(), ['read_context', 'read_canon_source', 'search_canon', 'submit_review'].sort()); assert.match(JSON.stringify(view.transcript), /主动使用search_canon/); return instructions(); },
      view => { const input = JSON.parse(last(view)); assert.deepEqual(input.context.retrieval, f.context.retrieval); assert.deepEqual(input.context.canon.entries, []); return search(); },
      view => { assert.equal(last(view), f.replies[0]); const page = JSON.parse(last(view)); assert.equal(page.truncated, true); return search({ query: '铜印', limit: 1, cursor: page.nextCursor }); },
      view => { assert.equal(last(view), f.replies[1]); assert.equal(JSON.parse(last(view)).nextCursor, null); return source(); },
      view => { assert.equal(last(view), f.replies[2]); return submit(observation({ ...subset, revisionId: 'unprovided-future' })); },
      view => { assert.match(last(view), /INVALID_EVIDENCE/); return submit(observation(subset)); },
    ], { memory: f.memory });
    assert.deepEqual(await a.provider.review(f.context, f.candidate, 'continuity', signal()), observation(subset)); await a.drain(); a.verify();
    assert.deepEqual(f.context, original, 'Reading supplementary canon must not mutate the hashed initial context');
    assert.equal(f.executed.length, 3); assert.ok(f.executed.every(item => !Object.hasOwn(item.args, 'scopeId')));
  });

  test(`${runtime}: read_context and canonical results must each reach a later model turn before submission`, async () => {
    const f = fixture();
    const a = adapter(runtime, [
      [instructions(), search()],
      () => { assert.equal(f.executed.length, 0); return [source(), submit(observation(oldSpan))]; },
      view => { assert.equal(f.executed.length, 1); assert.match(last(view), /下一模型轮|later model request/); return submit(observation(oldSpan)); },
    ], { memory: f.memory });
    assert.deepEqual(await a.provider.review(f.context, f.candidate, 'continuity', signal()), observation(oldSpan)); await a.drain(); a.verify();
  });

  test(`${runtime}: a model cannot select a foreign scope or attach authority fields`, async () => {
    const f = fixture(); const a = adapter(runtime, [instructions(), search({ query: '铜印', scopeId: 'foreign-scope' })], { memory: f.memory });
    await assert.rejects(a.provider.review(f.context, f.candidate, 'continuity', signal()), error => ['INVALID_INPUT', 'PROTOCOL_ERROR'].includes(error.code));
    await a.drain(); a.verify(); assert.equal(f.executed.length, 0);
  });

  test(`${runtime}: canonical host failure prevents a later submit and hides raw diagnostics`, async () => {
    const f = fixture(); f.memory.execute = async () => { throw new Error('PRIVATE_CANON_DATABASE_PATH_CANARY'); };
    const a = adapter(runtime, [instructions(), search()], { memory: f.memory });
    await assert.rejects(a.provider.review(f.context, f.candidate, 'continuity', signal()), error => error.code === 'PROVIDER_ERROR' && !error.message.includes('PRIVATE_CANON'));
    await a.drain(); a.verify();
  });

  test(`${runtime}: a failed manifest read during submission is fatal rather than a recoverable review error`, async () => {
    const f = fixture(); let reads = 0;
    f.memory.provided = () => { if (++reads > 1) throw new Error('PRIVATE_MANIFEST_CANARY'); return structuredClone(f.manifest); };
    const a = adapter(runtime, [instructions(), submit({ status: 'unavailable', summary: '无法完成审稿', issues: [] })], { memory: f.memory });
    await assert.rejects(a.provider.review(f.context, f.candidate, 'continuity', signal()), error => error.code === 'PROVIDER_ERROR' && !error.message.includes('PRIVATE_MANIFEST'));
    await a.drain(); a.verify(); assert.equal(reads, 2);
  });

  test(`${runtime}: an explicit canonical budget refusal remains visible and can produce unavailable`, async () => {
    const f = fixture(), refusal = JSON.stringify({ error: 'CANON_READ_BUDGET', coverage: 'incomplete' });
    f.memory.execute = async () => ({ text: refusal, isError: true });
    const result = { status: 'unavailable', summary: '检索预算已耗尽，未能核对全部所需证据。', issues: [] };
    const a = adapter(runtime, [instructions(), search(), view => { assert.equal(last(view), refusal); return submit(result); }], { memory: f.memory });
    assert.deepEqual(await a.provider.review(f.context, f.candidate, 'continuity', signal()), result); await a.drain(); a.verify();
  });

  test(`${runtime}: cancellation blocks an uncooperative late canonical reply`, async () => {
    const f = fixture(), entered = deferred(), release = deferred(), stop = new AbortController(); let toolSignal;
    f.memory.execute = async (_scope, _call, _name, _args, active) => { toolSignal = active; entered.resolve(); await release.promise; return { text: 'LATE_CANON_REPLY' }; };
    const a = adapter(runtime, [instructions(), search()], { memory: f.memory });
    const running = a.provider.review(f.context, f.candidate, 'continuity', stop.signal);
    const rejected = assert.rejects(running, error => ['ABORTED', 'CANCELLED'].includes(error.code));
    await entered.promise; stop.abort(); release.resolve(); await rejected; await a.drain(); a.verify(); assert.equal(toolSignal.aborted, true);
  });

  test(`${runtime}: accumulated canonical material is subject to the actual transcript input cap`, async () => {
    const f = fixture(); f.memory.execute = async () => ({ text: '料'.repeat(60_000) });
    // Admit the compact model schema/context, then refuse the next request after
    // a real 60k retrieval result. The production budget is unchanged.
    const a = adapter(runtime, [instructions(), search()], { memory: f.memory, maxInputChars: 50_000 });
    await assert.rejects(a.provider.review(f.context, f.candidate, 'continuity', signal()), error => ['INPUT_LIMIT', 'BUDGET_EXCEEDED'].includes(error.code));
    await a.drain(); a.verify();
    if (runtime === 'native Copilot') {
      // The final SDK body is checked before request admission. The rejected
      // third turn neither reaches HTTP nor creates a synthetic ledger request.
      assert.equal(a.requests.length, 2); assert.equal(a.reservations.length, 2); assert.equal(a.outcomes.length, 2);
      assert.deepEqual(a.outcomes.map(item => item.id), a.reservations);
      assert.ok(a.outcomes.every(item => item.outcome.status === 'succeeded' && item.outcome.usage.status === 'known'));
    }
  });

  test(`${runtime}: no host capability or mismatched basis fails before any model request`, async () => {
    const f = fixture();
    for (const options of [{}, { memory: { ...f.memory, provided: () => ({ ...f.manifest, scope: { ...f.manifest.scope, basisHash: 'changed' } }) } }]) {
      const a = adapter(runtime, [], options);
      await assert.rejects(a.provider.review(f.context, f.candidate, 'continuity', signal()), error => ['INVALID_INPUT', 'INVALID_REQUEST'].includes(error.code)); await a.drain(); a.verify();
    }
  });

  for (const operation of ['plan', 'replan']) test(`${runtime}: ${operation} may reference an actually retrieved memory ID without changing the initial canon`, async () => {
    const f = fixture(operation);
    const chapter = { id: 'chapter-current', title: '追索铜印', intent: '从窗边的线索追查去向', targetCharacters: 2000 };
    const scene = { id: 'scene-current', title: '查看窗边', intent: '重新核验线索', storyTime: 100,
      actors: [{ id: 'lila', desire: '找到铜印' }], viewpoint: 'lila', intendedChange: '发现新的去向', requiredMemoryIds: [] };
    let proposed;
    if (operation === 'plan') {
      f.context.planning = { mode: 'append-only-v1', requiredChapters: [100], existingOutline: { nodes: [], links: [] }, omittedMemoryCount: 990, scope: 'long-form-open-ended', nodeNamespace: 'host-reserved' };
      proposed = { nodes: [
        { id: 'book', parentId: null, kind: 'book', order: 0, title: '雾岸', intent: '追踪铜印的秘密' },
        { id: 'volume', parentId: 'book', kind: 'volume', order: 0, title: '疑云', intent: '逐步展开线索' },
        { ...chapter, kind: 'chapter', parentId: 'volume', order: 0, chapter: 100 },
        { ...scene, kind: 'scene', parentId: chapter.id, order: 0, requiredMemoryIds: [entry.id] },
      ], links: [] };
    } else {
      f.context.revision = { requestId: 'revision-job', instruction: '补上远章的铜印线索', targetChapter: 100,
        original: { projectId: f.context.project.id, chapter: 100, candidateId: 'old-current', canonRevision: 100, text: oldText, textHash: hashText(oldText), committedAt: 1 } };
      f.context.replanning = { mode: 'fixed-topology-v1', current: { chapter, scenes: [scene] }, omittedMemoryCount: 990 };
      proposed = { chapter, scenes: [{ ...scene, requiredMemoryIds: [entry.id] }] };
    }
    const original = structuredClone(f.context);
    const a = adapter(runtime, [instructions(), search({ entryIds: [entry.id] }), view => {
      assert.equal(last(view), f.replies[0]); return { name: `submit_${operation}`, args: proposed };
    }], { memory: f.memory });
    assert.deepEqual(await a.provider[operation](f.context, signal()), proposed); await a.drain(); a.verify(); assert.deepEqual(f.context, original);
  });
}

test('lease-enclosed canonical access forwards exact fixed authority and returns only safe recoverable errors', async () => {
  const f = fixture(), lease = { projectId: f.context.project.id, jobId: f.candidate.jobId, token: 'HOST_LEASE_CANARY', fence: 7 }, requests = [];
  const access = createLiteraryCanonAccess({
    getCanonReadManifest(project, scope) { assert.equal(project, lease.projectId); assert.equal(scope, f.manifest.scope.id); return structuredClone(f.manifest); },
    readCanon(received, scope, args) { requests.push({ received, scope, args }); throw new DomainError('CANON_READ_BUDGET', 'PRIVATE_DATABASE_CANARY'); },
  }, lease);
  lease.token = 'mutated-outside';
  const reply = await access.execute(f.manifest.scope.id, 'call-one', 'search_canon', { query: '铜印' }, signal());
  assert.deepEqual(JSON.parse(reply.text), { error: 'CANON_READ_BUDGET', coverage: 'incomplete' }); assert.equal(reply.isError, true);
  assert.equal(requests[0].received.token, 'HOST_LEASE_CANARY'); assert.deepEqual(requests[0].args, { query: '铜印', callId: 'call-one' });
  assert.equal(JSON.stringify(reply).includes('CANARY'), false);
  const stopped = new AbortController(); stopped.abort();
  await assert.rejects(access.execute(f.manifest.scope.id, 'call-two', 'search_canon', {}, stopped.signal)); assert.equal(requests.length, 1);
  const other = access.provided(f.manifest.scope.id); other.scope.jobId = 'changed'; assert.equal(access.provided(f.manifest.scope.id).scope.jobId, f.candidate.jobId);
});
