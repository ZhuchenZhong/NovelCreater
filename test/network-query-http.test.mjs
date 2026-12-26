import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { NETWORK_QUERY_LIMITS } from '../dist/network/query-types.js';
import { saveFixturePlan, prepareFixtureActors } from './helpers/actor-preparation.mjs';
import { createStoryNetworkUiFixture } from './helpers/story-network-ui-fixture.mjs';

async function fixture(t, revisionReady = false) {
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
  const project = store.createProject({ title: '双胞胎的钥匙', brief: '手工存储夹具；不是模型生成或文学验收。', genres: ['悬疑'] });
  const job = store.createJob(project.id, 1, revisionReady ? { inceptionMode: 'legacy' } : { planningMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  let contextId;
  if (revisionReady) {
    saveFixturePlan(store, lease, { nodes: [
      { id: 'book', kind: 'book', parentId: null, order: 0, title: '钥匙', intent: '核对身份' },
      { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '门前', intent: '核对交接' },
      { id: 'chapter', kind: 'chapter', parentId: 'volume', order: 0, chapter: 1, title: '交接', intent: '交接钥匙', targetCharacters: 1000 },
      { id: 'scene', kind: 'scene', parentId: 'chapter', order: 0, title: '门前', intent: '辨认人物', storyTime: 1,
        actors: [{ id: '阿弥', desire: '取钥匙' }], viewpoint: '阿弥', intendedChange: '完成交接', requiredMemoryIds: [] },
    ], links: [], expectedRevision: null, baseCanonRevision: 0 });
    prepareFixtureActors(store, lease); contextId = store.compileChapterContext(lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } }).id;
  }
  const c = store.saveCandidate(lease, { text: '阿弥😀接过钥匙。另一个阿弥站在门外。', baseCanonRevision: 0, policyHash: project.policyHash, ...(contextId ? { contextId } : {}) });
  const evidence = [{ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text }];
  const entity = key => ({ op: 'create', key, content: { kind: 'entity', entityType: 'person', name: '阿弥', aliases: [key], description: '两个同名人物有独立身份。', identity: 'established' }, evidence });
  const delta = { version: 3, state: { upsert: [], remove: [] }, network: { operations: [entity('inside'), entity('outside')] } };
  for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: project.id, candidateId: c.id, kind, status: 'pass', textHash: c.textHash,
    baseCanonRevision: 0, policyHash: c.policyHash, issues: [], summary: '确定性机制报告。', ...(kind === 'state' ? { proposedDelta: delta } : {}) });
  store.commitCandidate(lease, { candidateId: c.id, operationId: c.id });
  return serve(t, { store, connections, project, c }, revisionReady);
}
async function serve(t, { store, connections, project, c }, allowFixture = false, cleanup = () => {}) {
  const app = await startWorkbench({ store, connections, port: 0, allowFixture }), token = (await (await fetch(app.url + '/api/session')).json()).token;
  t.after(async () => { await app.close(); connections.close(); store.close(); cleanup(); });
  return { store, project, c, app, token, async api(suffix, input, extra = {}) {
    const response = await fetch(`${app.url}/api/projects/${project.id}${suffix}`, { method: 'POST',
      headers: { 'X-Novel-Session': token, 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(input) });
    const raw = await response.text(); return { status: response.status, raw, value: JSON.parse(raw), headers: response.headers };
  } };
}
const scope = { kind: 'official' };
test('network HTTP returns bounded explicit pages and exact Unicode source without changing project polling', async t => {
  const f = await fixture(t), request = { scope, query: { kind: 'entities', entityType: 'person' }, limit: 1, maxBytes: 4096 };
  const first = await f.api('/network/query', request); assert.equal(first.status, 200); assert.ok(Buffer.byteLength(first.raw) <= 4096);
  assert.equal(first.headers.get('cache-control'), 'no-store'); assert.equal(first.value.items.length, 1); assert.ok(first.value.page.nextCursor);
  const next = await f.api('/network/query', { ...request, scopeKey: first.value.scope.scopeKey, cursor: first.value.page.nextCursor });
  assert.equal(next.status, 200); assert.equal(next.value.items.length, 1); assert.notEqual(next.value.items[0].target.id, first.value.items[0].target.id);
  const item = first.value.items[0], source = item.evidence[0];
  const read = await f.api('/network/source', { scope, scopeKey: first.value.scope.scopeKey, source, offset: 2, limit: 2 });
  assert.equal(read.status, 200); assert.equal(read.value.text, '😀接'); assert.equal(read.value.start, 2); assert.equal(read.value.end, 4); assert.equal(read.value.nextOffset, 4);
  const detail = await (await fetch(`${f.app.url}/api/projects/${f.project.id}`, { headers: { 'X-Novel-Session': f.token } })).json();
  assert.equal(JSON.stringify(detail).includes(item.target.id), false, 'Polling must not embed the story graph');
  const focus = await f.api('/network/query', { scope, query: { kind: 'neighborhood', id: item.target.id }, scopeKey: first.value.scope.scopeKey });
  assert.equal(focus.status, 200); assert.equal(focus.value.items[0].target.id, item.target.id);
});

test('network HTTP uses existing local session and rejects oversized or unknown request fields', async t => {
  const f = await fixture(t), request = { scope, query: { kind: 'entities' } };
  assert.equal((await f.api('/network/query', request, { 'X-Novel-Session': 'wrong-session' })).status, 403);
  const large = await f.api('/network/query', { ...request, junk: 'x'.repeat(NETWORK_QUERY_LIMITS.requestBytes) });
  assert.equal(large.value.error.code, 'BODY_TOO_LARGE');
  const unknown = await f.api('/network/query', { ...request, canonRevision: 1 }); assert.equal(unknown.value.error.code, 'INVALID_NETWORK_QUERY');
  const excessive = await f.api('/network/query', { ...request, limit: 51 }); assert.equal(excessive.value.error.code, 'INVALID_NETWORK_QUERY');
  const fakeScope = await f.api('/network/query', { ...request, scopeKey: '0'.repeat(64) }); assert.equal(fakeScope.value.error.code, 'NETWORK_SCOPE_CHANGED');
});

test('HTTP evidence cannot change candidate, hash, quote preview or exceed its cited source window', async t => {
  const f = await fixture(t), page = (await f.api('/network/query', { scope, query: { kind: 'entities' } })).value;
  const source = page.items[0].evidence[0], request = { scope, scopeKey: page.scope.scopeKey, source };
  for (const change of [{ textHash: 'f'.repeat(64) }, { revisionId: 'another-candidate' }, { start: 1 }, { preview: '伪造引文' }]) {
    const result = await f.api('/network/source', { ...request, source: { ...source, ...change } });
    assert.equal(result.status, 400); assert.equal(result.value.error.code, 'NETWORK_SOURCE_NOT_ALLOWED');
  }
  assert.equal((await f.api('/network/source', { ...request, offset: source.end - source.start })).value.error.code, 'INVALID_NETWORK_QUERY');
  assert.equal((await f.api('/network/source', { ...request, limit: NETWORK_QUERY_LIMITS.sourceMax + 1 })).value.error.code, 'INVALID_NETWORK_QUERY');
});

test('HTTP filter options stay within the reading prefix and paginate with scope and query bound cursors', async t => {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'network-filter-http-')), path = join(dir, 'novels.sqlite');
  const store = new NovelStore(path), connections = new ConnectionStore(':memory:'), story = createStoryNetworkUiFixture(store, path);
  const f = await serve(t, { store, connections, project: story.project }, false, () => {
    const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true });
  });
  const request = { scope, kind: 'holders', limit: 1, maxBytes: 4096 };
  assert.equal((await f.api('/network/filter-options', request, { 'X-Novel-Session': 'wrong' })).status, 403);
  const first = await f.api('/network/filter-options', request);
  assert.equal(first.status, 200, first.raw); assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.equal(first.value.options.length, 1); assert.ok(first.value.page.nextCursor);
  const holders = new Set(); let result = first, pages = 0;
  do {
    assert.ok(Buffer.byteLength(result.raw) <= 4096); assert.equal(result.value.page.skipped, 0);
    for (const option of result.value.options) { assert.equal(option.kind, 'holder'); assert.ok(!holders.has(option.holder.id)); holders.add(option.holder.id); }
    assert.ok(++pages <= 3, 'Two holder identities must finish without repeated pages.');
    if (!result.value.page.nextCursor) break;
    result = await f.api('/network/filter-options', { ...request, scopeKey: first.value.scope.scopeKey, cursor: result.value.page.nextCursor });
    assert.equal(result.status, 200, result.raw);
  } while (true);
  assert.deepEqual(holders, new Set([story.targets.get('shen-yi').id, story.targets.get('tao-he').id]));
  const continuation = { ...request, scopeKey: first.value.scope.scopeKey, cursor: first.value.page.nextCursor };
  for (const changed of [{ kind: 'timeframes' }, { text: '沈' }, { limit: 2 }, { cursor: `${first.value.page.nextCursor}tampered` }]) {
    assert.equal((await f.api('/network/filter-options', { ...continuation, ...changed })).value.error.code, 'INVALID_NETWORK_CURSOR');
  }
  assert.equal((await f.api('/network/filter-options', { ...continuation, scope: { kind: 'official', readingThroughChapter: 3 } })).value.error.code, 'NETWORK_SCOPE_CHANGED');
  const early = await f.api('/network/filter-options', { scope: { kind: 'official', readingThroughChapter: 3 }, kind: 'holders' });
  assert.equal(early.status, 200, early.raw);
  assert.deepEqual(early.value.options.map(option => option.holder.id), [story.targets.get('shen-yi').id]);
  const beforeCognition = await f.api('/network/filter-options', { scope: { kind: 'official', readingThroughChapter: 2 }, kind: 'holders' });
  assert.equal(beforeCognition.status, 200, beforeCognition.raw); assert.deepEqual(beforeCognition.value.options, []);
  const oldFrames = await f.api('/network/filter-options', { scope: { kind: 'official', readingThroughChapter: 2 }, kind: 'timeframes' });
  assert.equal(oldFrames.status, 200, oldFrames.raw); assert.deepEqual(oldFrames.value.options.map(option => option.frame.axisId), ['验桥四日']);
  const frames = await f.api('/network/filter-options', { scope: { kind: 'official', readingThroughChapter: 3 }, kind: 'timeframes', limit: 1, maxBytes: 4096 });
  assert.equal(frames.status, 200, frames.raw); assert.ok(frames.value.page.nextCursor); assert.ok(Buffer.byteLength(frames.raw) <= 4096);
  const nextFrame = await f.api('/network/filter-options', { scope: { kind: 'official', readingThroughChapter: 3 }, kind: 'timeframes', limit: 1, maxBytes: 4096,
    scopeKey: frames.value.scope.scopeKey, cursor: frames.value.page.nextCursor });
  assert.equal(nextFrame.status, 200, nextFrame.raw); assert.equal(nextFrame.value.page.nextCursor, null);
  assert.deepEqual(new Set([...frames.value.options, ...nextFrame.value.options].map(option => option.frame.axisId)), new Set(['验桥四日', '渡口钟响']));
  const bell = [...frames.value.options, ...nextFrame.value.options].find(option => option.frame.axisId === '渡口钟响').frame;
  const filtered = await f.api('/network/query', { scope: { kind: 'official', readingThroughChapter: 3 }, query: { kind: 'neighborhood', id: story.targets.get('copper-key').id,
    filter: { layers: ['belief'], holderId: story.targets.get('shen-yi').id, time: { frame: bell, at: 7 } } } });
  assert.equal(filtered.status, 200, filtered.raw);
  assert.deepEqual(filtered.value.items.filter(item => item.content.kind === 'relation').map(item => item.target.id), [story.targets.get('belief-edge').id]);
  for (const invalid of [{ kind: 'unknown' }, { limit: 51 }, { maxBytes: 4095 }, { canonRevision: 1 }]) {
    assert.equal((await f.api('/network/filter-options', { ...request, ...invalid })).value.error.code, 'INVALID_NETWORK_QUERY');
  }
  const oversized = await f.api('/network/filter-options', { ...request, text: 'x'.repeat(NETWORK_QUERY_LIMITS.requestBytes) });
  assert.equal(oversized.value.error.code, 'BODY_TOO_LARGE');
  const invalidFilter = await f.api('/network/query', { scope, query: { kind: 'neighborhood', id: story.targets.get('copper-key').id, filter: { layers: ['invented'] } } });
  assert.equal(invalidFilter.value.error.code, 'INVALID_NETWORK_QUERY');
  assert.equal(story.modelRequests(), 0);
});

test('network HTTP launches one revision, returns a lazy frozen source, and replays without restarting after publication', async t => {
  const f = await fixture(t, true), page = (await f.api('/network/query', { scope, query: { kind: 'entities' } })).value;
  const request = { requestId: 'one-browser-action', scope, scopeKey: page.scope.scopeKey, target: page.items[0].target,
    chapter: 1, expectedCandidateId: f.c.id, instruction: '让接钥匙的人先敲门。', connectionId: 'fixture', budget: { maxRequests: 100, unknownUsagePolicy: 'stop' } };
  assert.equal((await f.api('/network/revisions', request, { 'X-Novel-Session': 'wrong' })).status, 403);
  const created = await f.api('/network/revisions', request); assert.equal(created.status, 201, created.raw); assert.equal(created.value.replayed, false);
  const id = created.value.job.id;
  const replay = await f.api('/network/revisions', request); assert.equal(replay.status, 200, replay.raw); assert.equal(replay.value.job.id, id); assert.equal(replay.value.replayed, true);
  const get = async suffix => {
    const response = await fetch(`${f.app.url}/api/projects/${f.project.id}${suffix}`, { headers: { 'X-Novel-Session': f.token } });
    assert.equal(response.status, 200); return response.json();
  };
  let detail;
  for (let n = 0; n < 200; n++) {
    detail = await get(`/jobs/${id}`);
    if (!detail.active && ['completed', 'cancelled', 'blocked', 'paused'].includes(detail.job.status)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(detail.job.status, 'completed', JSON.stringify(detail.job)); assert.equal(detail.job.revision.status, 'published');
  const { source } = await get(`/jobs/${id}/network-source`);
  assert.equal(source.hash, detail.networkRevisionSourceHash); assert.deepEqual(source.target, request.target);
  assert.equal(source.reference.sources[0].quote, f.c.text); assert.equal(source.instruction, request.instruction);
  assert.equal(Object.hasOwn(detail, 'networkRevisionSource'), false);
  const event = detail.events.find(item => item.type === 'network.revision-requested');
  assert.equal(event.data.sourceHash, source.hash); assert.equal(Object.hasOwn(event.data, 'reference'), false);
  const terminal = await f.api('/network/revisions', request); assert.equal(terminal.status, 200); assert.equal(terminal.value.job.status, 'completed');
  assert.equal(f.store.listJobs(f.project.id).length, 2);
  const conflict = await f.api('/network/revisions', { ...request, instruction: '改成另一要求。' });
  assert.equal(conflict.value.error.code, 'NETWORK_REVISION_REQUEST_CONFLICT');
  const stale = await f.api('/network/revisions', { ...request, requestId: 'new-action-old-page' });
  assert.equal(stale.value.error.code, 'NETWORK_SCOPE_CHANGED');
  assert.deepEqual((await get(`/jobs/${id}/network-source`)).source, source);
});
