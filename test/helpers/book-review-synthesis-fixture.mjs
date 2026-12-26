import { DatabaseSync } from 'node:sqlite';
import { migrateBookReviewSynthesis } from '../../dist/book-closure/synthesis-schema.js';
import { BookReviewSynthesisPersistence } from '../../dist/book-closure/synthesis-persistence.js';
import { fixture, budget, metadata, leaf, finish } from './book-review-execution-fixture.mjs';
import { startAuthorPlanRead } from './plan-read-fixture.mjs';

export function findingsFor(request) {
  if (request.binding.input.payload.version !== 'book-reading-unit-v1') return [];
  const range = request.binding.input.payload.ranges[0];
  return ['note', 'concern'].map(severity => ({ kind: 'reader-promise', severity, statement: '读者还不知道信中写了什么。',
    evidence: [{ sourceId: range.candidateId, sourceHash: range.textHash, start: range.start, end: range.start + 4, quote: [...range.text].slice(0, 4).join('') }] }));
}
export function adoptAll(f, makeFindings = findingsFor) {
  f.adopted = [];
  for (const unit of f.units) {
    const started = f.begin(unit), assessment = leaf(started.request, { findings: makeFindings(started.request) });
    const saved = finish(f, started, assessment); f.adopted.push({ unit, started, assessment, saved });
  }
  return f;
}
export function openSynthesis(t, f) {
  f.store.close(); f.generation = f.lease.restorationGeneration;
  f.db = new DatabaseSync(f.filename); f.db.exec('PRAGMA foreign_keys=ON'); migrateBookReviewSynthesis(f.db);
  f.synthesis = new BookReviewSynthesisPersistence(f.db, { now: () => f.now, generation: () => f.generation, assertAvailable: () => {} });
  const close = f.store.close.bind(f.store);
  f.store.close = () => { if (f.db?.isOpen) f.db.close(); close(); };
  t.after(() => { if (f.db.isOpen) f.db.close(); });
  return f;
}
export function transaction(f, fn) {
  f.db.exec('BEGIN IMMEDIATE');
  try { const result = fn(); f.db.exec('COMMIT'); return result; }
  catch (error) { f.db.exec('ROLLBACK'); throw error; }
}
export function synthesisFixture(t, { adopt = true, makeFindings = findingsFor, sourceText, readingLimits, executionBudget } = {}) {
  const configuredBudget = executionBudget ?? { ...budget, maxRequests: 100 };
  const f = fixture(t, configuredBudget, true);
  if (sourceText) {
    // A second real project permits a large accepted source without mutating the
    // existing helper or forging published/source/request rows.
    f.project = f.store.createProject({ title: '长引文', genres: ['现实'], brief: '以完整合法交付验证长引文。' });
    const job = f.store.createJob(f.project.id, 1, { inceptionMode: 'legacy' }), lease = f.store.claimJob(f.project.id, job.id);
    const plan = { baseCanonRevision: 0, expectedRevision: null, links: [], nodes: [
      { id: 'book', kind: 'book', parentId: null, order: 0, title: '长引文', intent: '选择。' },
      { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '卷', intent: '选择。' },
      { id: 'chapter', kind: 'chapter', parentId: 'volume', order: 1, chapter: 1, title: '章', intent: '选择。', targetCharacters: 5000 },
      { id: 'scene', kind: 'scene', parentId: 'chapter', order: 0, title: '场', intent: '选择。', storyTime: 1, actors: [], viewpoint: null, intendedChange: '作出选择。', requiredMemoryIds: [] },
    ] };
    f.store.savePlan(lease, plan, startAuthorPlanRead(f.store, lease, plan).id);
    const context = f.store.compileChapterContext(lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } });
    const candidate = f.store.saveCandidate(lease, { text: sourceText, contextId: context.id, baseCanonRevision: 0, policyHash: f.project.policyHash });
    for (const kind of ['continuity', 'state']) f.store.recordCheck(lease, { projectId: f.project.id, candidateId: candidate.id, kind, status: 'pass', issues: [], textHash: candidate.textHash,
      baseCanonRevision: 0, policyHash: f.project.policyHash, summary: '机制测试', ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
    f.store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
    f.task = f.store.createBookReviewTask(f.project.id, { requestId: 'large-review', readingLimits: readingLimits ?? { maxTextCodePoints: 16000, maxPayloadCodePoints: 20000, maxPayloadBytes: 96000, maxRanges: 2 } });
    f.store.configureBookReviewExecution(f.project.id, f.task.id, { budget: configuredBudget, connectionId: metadata.connectionId,
      expectedFence: f.task.fence, restorationGeneration: f.task.restorationGeneration });
    f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
    f.units = f.store.listBookReviewUnits(f.project.id, f.task.id, { limit: 100 }).items;
    f.read = unit => f.store.retrieveBookReviewUnit(f.lease, { callId: `${f.lease.fence}:${unit.id}`, unitId: unit.id });
    f.begin = unit => f.store.beginBookReviewRequest(f.lease, { readId: f.read(unit).receipt.id, metadata });
  }
  if (adopt) adoptAll(f, makeFindings);
  return f;
}
