import assert from 'node:assert/strict';
import { NovelStore } from '../../dist/core/store.js';
import { hashNarrativeValue } from '../../dist/narrative/planning.js';
import { prepareBookReviewDelivery } from '../../dist/book-closure/execution-admission.js';
import { startAuthorPlanRead } from './plan-read-fixture.mjs';
import { omitLegacyNetworkRevisionColumn } from './backup-schema.mjs';

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
const code = expected => error => error?.code === expected;
const metadata = { connectionId: 'book-model', modelId: 'fixture-model', protocol: 'openai-completions',
  billing: { source: 'openrouter', mode: 'api', displayName: 'Fixture', revision: 1, activity: { operation: 'review' } } };
const outcome = { status: 'succeeded', usage: { status: 'known', inputTokens: 100, outputTokens: 50, cachedInputTokens: null, reasoningTokens: null }, errorCode: null };
const budget = { maxRequests: 30, unknownUsagePolicy: 'allow-with-request-cap' };
function fixture(t, configuredBudget = budget, file = false) {
  const stores = [], root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = file ? mkdtempSync(join(root, 'book-execution-')) : null;
  const f = { now: 10000, directory, filename: directory ? join(directory, 'novel.sqlite') : ':memory:' };
  f.open = (options = {}) => { const store = new NovelStore(options.filename ?? ':memory:', { now: () => f.now, ...options }); stores.push(store); return store; };
  f.tight = limits => { f.store.close(); f.store = f.open({ filename: f.filename, capacityLimits: limits }); };
  f.usage = () => f.store.getProjectCapacityUsage(f.project.id);
  t.after(() => { stores.forEach(store => store.close()); if (directory) { const child = relative(root, directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); } }); f.store = f.open({ filename: f.filename }); f.project = f.store.createProject({ title: '归舟', genres: ['现实'], brief: '真实保存流程的机制夹具。' });
  const job = f.store.createJob(f.project.id, 1, { inceptionMode: 'legacy' }), lease = f.store.claimJob(f.project.id, job.id);
  const plan = { baseCanonRevision: 0, expectedRevision: null, links: [], nodes: [
    { id: 'book', kind: 'book', parentId: null, order: 0, title: '归舟', intent: '作出选择。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '旧信', intent: '承担后果。' },
    { id: 'chapter', kind: 'chapter', parentId: 'volume', order: 1, chapter: 1, title: '岸', intent: '登船。', targetCharacters: 1000 },
    { id: 'scene', kind: 'scene', parentId: 'chapter', order: 0, title: '船', intent: '登船。', storyTime: 1, actors: [], viewpoint: null, intendedChange: '作出选择。', requiredMemoryIds: [] },
  ] };
  f.store.savePlan(lease, plan, startAuthorPlanRead(f.store, lease, plan).id);
  const context = f.store.compileChapterContext(lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } });
  const candidate = f.store.saveCandidate(lease, { text: '𠮷她把信放进口袋，登上最后一班船。'.repeat(10), contextId: context.id, baseCanonRevision: 0, policyHash: f.project.policyHash });
  for (const kind of ['continuity', 'state']) f.store.recordCheck(lease, { projectId: f.project.id, candidateId: candidate.id, kind, status: 'pass', issues: [], textHash: candidate.textHash,
    baseCanonRevision: 0, policyHash: f.project.policyHash, summary: '机制夹具', ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  f.store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
  f.task = f.store.createBookReviewTask(f.project.id, { requestId: 'review', readingLimits: { maxTextCodePoints: 80, maxPayloadCodePoints: 4000, maxPayloadBytes: 16000, maxRanges: 2 } });
  f.unconfiguredArchive = f.store.exportProjectBackup(f.project.id);
  f.config = { budget: configuredBudget, connectionId: metadata.connectionId, expectedFence: f.task.fence, restorationGeneration: f.task.restorationGeneration };
  f.store.configureBookReviewExecution(f.project.id, f.task.id, f.config); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  f.units = f.store.listBookReviewUnits(f.project.id, f.task.id, { limit: 100 }).items;
  f.read = unit => f.store.retrieveBookReviewUnit(f.lease, { callId: `${f.lease.fence}:${unit.id}`, unitId: unit.id });
  f.begin = unit => f.store.beginBookReviewRequest(f.lease, { readId: f.read(unit).receipt.id, metadata });
  return f;
}
function leaf(request, overrides = {}) { const input = request.binding.input;
  return { version: 'book-review-leaf-v1', unitId: input.unit.id, unitHash: input.unit.hash, view: input.unit.view, status: 'assessed', summary: '她把信放进口袋并登船。', findings: [],
    sourceAssessments: input.payload.version === 'book-reading-unit-v1' ? [] : input.payload.items.map(item => ({ itemId: item.id, itemHash: item.contentHash, disposition: 'context', reason: '本单元是来源。' })), ...overrides }; }
const rawFor = assessment => ({ protocol: 'openai-completions', terminal: 'tool_calls', text: '', toolCalls: [{ id: 'call1', name: 'submit_book_assessment', arguments: JSON.stringify(assessment) }] });
function deliver(f, started) { const actual = { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: started.packet.text }] }) };
  f.store.recordBookReviewDelivery(started.ticket, prepareBookReviewDelivery(started.request.binding, started.packet, actual)); }
function finish(f, started, assessment = leaf(started.request)) { deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, rawFor(assessment));
  f.store.settleBookReviewRequest(started.ticket, outcome); const saved = f.store.saveBookReviewAssessment(f.lease, started.request.id, assessment); f.store.closeBookReviewRequest(started.ticket); return saved; }
function seal(value) {
  const archived = value.schema < 37 ? structuredClone(value) : value; omitLegacyNetworkRevisionColumn(archived);
  const { hash, ...body } = archived; return JSON.stringify({ ...body, hash: hashNarrativeValue(body) });
}


export { code, metadata, outcome, budget, fixture, leaf, rawFor, deliver, finish, seal };
