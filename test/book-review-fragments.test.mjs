import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { buildClosureInventory } from '../dist/book-closure/inventory.js';
import { CLOSURE_ITEM_FRAGMENT_LIMITS, fragmentClosureInventory, restoreClosureInventory, closureIntentFromInventory,
  closureInventorySourceManifest, validateClosureInventoryPartAssessments } from '../dist/book-closure/inventory-fragments.js';
import { compileBookReviewStorage, DEFAULT_BOOK_REVIEW_INVENTORY_LIMITS } from '../dist/book-closure/task-source.js';
import { initialCreationState, advanceCreation, designFromState } from '../dist/creation/persistence.js';
import { creationInput } from '../dist/creation/domain.js';
import { project, direction, foundation, architecture, review } from './helpers/creation-fixtures.mjs';
import { startAuthorPlanRead } from './helpers/plan-read-fixture.mjs';
import { omitBookReviewExecutionTables } from './helpers/backup-schema.mjs';

const root = resolve('.test-runs'), h = value => hashNarrativeValue(value), clone = value => structuredClone(value);
const seal = value => { const { hash, ...body } = value; return JSON.stringify({ ...body, hash: h(body) }); };
const reseal = value => { const { hash, ...body } = value; value.hash = h(body); return value; };
function emptyInventory(brief, design = null, explicitExpectations = []) {
  return buildClosureInventory({ intent: { projectId: project.id, title: project.title, genres: project.genres, brief, explicitExpectations },
    design, canonRevision: 0, branch: [], history: [], resolveSource: () => null });
}
function allPages(store, projectId, taskId) {
  const items = []; let cursor;
  do { const page = store.readBookReviewInventory(projectId, taskId, { maxItems: 3, maxCodePoints: 16000, maxBytes: 64000, ...(cursor ? { cursor } : {}) });
    assert([...JSON.stringify(page)].length <= 16000); assert(Buffer.byteLength(JSON.stringify(page)) <= 64000);
    assert(page.items.length || !page.next); items.push(...page.items); cursor = page.next;
  } while (cursor);
  return items;
}
function allUnits(store, projectId, taskId) {
  const result = []; let offset = 0;
  do { const page = store.listBookReviewUnits(projectId, taskId, { offset, limit: 3 }); result.push(...page.items); offset = page.nextOffset; } while (offset !== null);
  return result;
}
function fixture(t, brief = '冻结来源兼容机制夹具。') {
  mkdirSync(root, { recursive: true }); const directory = mkdtempSync(join(root, 'book-review-fragments-')), filename = join(directory, 'source.sqlite');
  const stores = [], f = { directory, filename };
  f.open = (name = 'source.sqlite') => { const store = new NovelStore(join(directory, name), { now: () => 10000 }); stores.push(store); return store; };
  f.store = f.open(); f.project = f.store.createProject({ title: '河岸', genres: ['现实'], brief });
  f.job = f.store.createJob(f.project.id, 1, { inceptionMode: 'legacy' }); f.lease = f.store.claimJob(f.project.id, f.job.id);
  const draft = { nodes: [
    { id: 'book', kind: 'book', parentId: null, order: 0, title: '河岸', intent: '作出选择。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '信', intent: '读完旧信。' },
    { id: 'chapter', kind: 'chapter', parentId: 'volume', order: 1, chapter: 1, title: '归来', intent: '明确边界。', targetCharacters: 1000 },
    { id: 'scene', kind: 'scene', parentId: 'chapter', order: 0, title: '桥', intent: '交还信。', storyTime: 1,
      actors: [], viewpoint: null, intendedChange: '作出决定。', requiredMemoryIds: [] },
  ], links: [], expectedRevision: null, baseCanonRevision: 0 };
  f.store.savePlan(f.lease, draft, startAuthorPlanRead(f.store, f.lease, draft).id);
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 500000, reservedUnits: 1000 } });
  const candidate = f.store.saveCandidate(f.lease, { text: '𠮷她把旧信交还，走过桥。', contextId: context.id, baseCanonRevision: 0, policyHash: f.project.policyHash });
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: candidate.id, kind,
    status: 'pass', issues: [], textHash: candidate.textHash, baseCanonRevision: 0, policyHash: f.project.policyHash, summary: '机制夹具，无模型调用。',
    ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: candidate.id });
  f.db = new DatabaseSync(filename);
  t.after(() => { f.db.close(); for (const store of stores) store.close(); const child = relative(root, directory);
    assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  return f;
}

test('v2 preserves every escaped Unicode source character, large labels, complete identities and deterministic fragments', () => {
  const brief = '𠮷"\\\n'.repeat(20000), expectation = '这一项完整的作者要求。'.repeat(12000);
  const original = emptyInventory(brief, null, [{ id: 'one-requirement', text: expectation }]), frozen = h(original);
  const stored = fragmentClosureInventory(original), restored = restoreClosureInventory(stored);
  assert.equal(stored.version, 'closure-inventory-v2'); assert.equal(stored.sourceInventoryHash, original.hash);
  assert.equal(stored.logicalItemCount, original.items.length); assert(stored.items.length > original.items.length + 50);
  assert.deepEqual(restored, original); assert.equal(h(original), frozen);
  assert.equal(closureIntentFromInventory(restored).brief, brief);
  assert.deepEqual(closureIntentFromInventory(restored).explicitExpectations, [{ id: 'one-requirement', text: expectation }]);
  assert.deepEqual(fragmentClosureInventory(clone(original)), stored);
  for (const item of stored.items) { const text = JSON.stringify(item);
    assert([...text].length <= CLOSURE_ITEM_FRAGMENT_LIMITS.itemCodePoints); assert(Buffer.byteLength(text) <= CLOSURE_ITEM_FRAGMENT_LIMITS.itemBytes);
    if (item.kind === 'closure-fragment-v1') {
      assert.equal(item.content.fragmentHash, hashText(item.content.text)); assert.equal([...item.content.text].length, item.content.end - item.content.start);
    }
  }
});

test('legal large structural objects retain all keys and values, including lists that exceed one provider page', () => {
  let state = initialCreationState(creationInput(project)); const f = foundation();
  f.content.world[0].limits = Array.from({ length: 8 }, (_, i) => `${i}边界`.repeat(400));
  f.content.world[0].description = '河岸规则。'.repeat(300); f.content.world[0].storyUse = '改变选择。'.repeat(300);
  for (const submission of [direction(), f, architecture()]) state = advanceCreation(state, submission, project);
  state = advanceCreation(state, review(state.materials), project);
  const original = emptyInventory(project.brief, designFromState(state)), stored = fragmentClosureInventory(original);
  const world = original.items.find(item => item.kind === 'design-world'); assert(world);
  assert(stored.items.some(item => item.id === world.id && item.kind === 'closure-fragment-header-v1'));
  assert.deepEqual(restoreClosureInventory(stored).items.find(item => item.id === world.id), world);
  assert.equal(restoreClosureInventory(stored).hash, original.hash);
});

test('resigned fragment omissions, duplicates, overlaps, changed contents and foreign parent identities never reconstruct', () => {
  const original = emptyInventory('内容𠮷"\\\n'.repeat(8000)), stored = fragmentClosureInventory(original);
  const first = stored.items.findIndex(item => item.kind === 'closure-fragment-v1'); assert(first > 0);
  for (const mutate of [
    value => { value.items.splice(first, 1); },
    value => { value.items.splice(first, 0, clone(value.items[first])); },
    value => { value.items[first].content.start++; },
    value => { value.items[first].content.text += '改'; value.items[first].content.fragmentHash = hashText(value.items[first].content.text); },
    value => { value.items[first].content.itemId = 'closure-source-foreign'; },
    value => { value.items[first].content.total = 1; },
    value => { value.items[first - 1].content.contentHash = '0'.repeat(64); },
  ]) {
    const changed = clone(stored); mutate(changed);
    for (const item of changed.items) item.contentHash = h(item.content); reseal(changed);
    assert.throws(() => restoreClosureInventory(changed));
  }
});

test('all valid LOCAL fragment assessments are required; reads, headers and the final fragment cannot classify a logical parent', () => {
  const original = emptyInventory('必须完整保留这一项作者要求。'.repeat(5000)), stored = fragmentClosureInventory(original);
  const manifest = closureInventorySourceManifest(stored), basisHash = h('basis');
  assert.equal(manifest.items.length, original.items.length);
  const brief = original.items.find(item => item.kind === 'project-brief'), source = manifest.items.find(item => item.itemId === brief.id);
  assert(source.parts.length > 1); assert.equal(source.contentHash, brief.contentHash);
  const proofs = manifest.items.flatMap(item => item.parts.map(part => ({ id: `proof-${part.partId}`, basisHash, inventoryHash: stored.hash,
    kind: 'assessment', status: 'valid', partId: part.partId, contentHash: part.contentHash, submissionHash: h(part.partId), assessmentHash: h(part) })));
  const covered = validateClosureInventoryPartAssessments(manifest, basisHash, proofs);
  assert.deepEqual(covered.items.map(item => item.itemId), original.items.map(item => item.id));
  assert.equal(Object.hasOwn(covered, 'disposition'), false); assert.equal(Object.hasOwn(covered, 'providedItems'), false);
  for (const edit of [
    rows => rows.slice(1), rows => [rows.at(-1)], rows => [...rows, clone(rows[0])],
    rows => rows.map((row, index) => index === 0 ? { ...row, kind: 'read' } : row),
    rows => rows.map((row, index) => index === 0 ? { ...row, status: 'unavailable' } : row),
    rows => rows.map((row, index) => index === 0 ? { ...row, basisHash: h('other') } : row),
    rows => rows.map((row, index) => index === 0 ? { ...row, partId: brief.id, contentHash: stored.items.find(item => item.id === brief.id).contentHash } : row),
  ]) assert.throws(() => validateClosureInventoryPartAssessments(manifest, basisHash, edit(clone(proofs))));
});

test('maximum legal escaped project brief creates a compact task, pages every source, retries exactly and roundtrips both codecs', async t => {
  const brief = '𠮷"\\\n'.repeat(20000); assert.equal(brief.length, 100000); const f = fixture(t, brief);
  const task = f.store.createBookReviewTask(f.project.id, { requestId: 'full-brief' }); assert.equal(task.basis.version, 'book-review-basis-v2');
  assert.equal(task.current, true); assert.deepEqual(task.basis.intent, { version: 'closure-intent-ref-v1', hash: task.basis.inventory.intentHash });
  assert(Buffer.byteLength(JSON.stringify(task)) < 64000); assert(!JSON.stringify(task.basis).includes(brief));
  assert.deepEqual(f.store.createBookReviewTask(f.project.id, { requestId: 'full-brief' }), task);
  const inventory = { ...task.basis.inventory, items: allPages(f.store, f.project.id, task.id) };
  assert.equal(closureIntentFromInventory(restoreClosureInventory(inventory)).brief, brief);
  const lease = f.store.claimBookReviewTask(f.project.id, task.id), units = allUnits(f.store, f.project.id, task.id), reads = [];
  assert.equal(units.length, task.basis.unitCount); assert(units.some(unit => unit.inventory?.sourceParts.some(part => part.role === 'fragment')));
  for (const unit of units) {
    const result = f.store.retrieveBookReviewUnit(lease, { callId: `read-${unit.id}`, unitId: unit.id }); reads.push(result);
    assert.equal(result.receipt.kind, 'host-retrieval'); assert([...JSON.stringify(result.payload)].length <= 16000); assert(Buffer.byteLength(JSON.stringify(result.payload)) <= 64000);
    assert.deepEqual(f.store.retrieveBookReviewUnit(lease, { callId: `read-${unit.id}`, unitId: unit.id }), result);
  }
  assert.equal(f.store.getBookReviewTask(f.project.id, task.id).retrievalCount, units.length);
  f.store.pauseBookReviewTask(f.project.id, task.id);
  const raw = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(raw), options = { scratchDirectory: join(f.directory, 'scratch') };
  mkdirSync(options.scratchDirectory);
  assert(archive.rows.book_review_inventory.every(row => Buffer.byteLength(row.payload) <= CLOSURE_ITEM_FRAGMENT_LIMITS.itemBytes));
  for (const codec of ['json', 'blocks']) {
    const target = f.open(`${codec}.sqlite`); let result;
    if (codec === 'json') result = target.restoreProjectBackup(raw, { mode: 'import' });
    else { const file = join(f.directory, 'fragmented.novelbackup'); await f.store.exportProjectBackupFile(f.project.id, file, options);
      result = await target.restoreProjectBackupFile(file, { mode: 'import' }, options); }
    assert.deepEqual(result.pausedBookReviewTaskIds, [task.id]);
    assert.deepEqual(target.getBookReviewTask(f.project.id, task.id).basis, task.basis);
    assert.deepEqual(allPages(target, f.project.id, task.id), inventory.items);
    for (const read of reads) assert.deepEqual(target.getBookReviewRead(f.project.id, task.id, read.receipt.id), read);
  }
  assert.equal(f.store.getModelUsage(f.project.id, f.job.id).totalRequests, 0);
  for (const mutate of [
    a => { a.rows.book_review_inventory.splice(1, 1); },
    a => { const row = a.rows.book_review_inventory.find(row => JSON.parse(row.payload).kind === 'closure-fragment-v1'), item = JSON.parse(row.payload);
      item.content.text += '伪造'; item.contentHash = h(item.content); row.payload = JSON.stringify(item); row.hash = h(item); },
  ]) { const changed = clone(archive); mutate(changed); const target = f.open(`bad-${Math.random()}.sqlite`);
    assert.throws(() => target.restoreProjectBackup(seal(changed), { mode: 'import' })); }
});

test('archive schema 23 v1 tasks retain exact old basis, page boundaries and host retrieval hashes after restore', t => {
  const f = fixture(t), task = f.store.createBookReviewTask(f.project.id, { requestId: 'old-v1' });
  const snapshot = f.store.captureBookClosureSources(f.project.id), intent = { projectId: f.project.id, title: f.project.title, genres: f.project.genres, brief: f.project.brief };
  const old = compileBookReviewStorage(snapshot, intent, DEFAULT_BOOK_REVIEW_INVENTORY_LIMITS, 'book-review-basis-v1');
  f.db.exec('BEGIN');
  f.db.prepare('DELETE FROM book_review_units WHERE task_id=?').run(task.id); f.db.prepare('DELETE FROM book_review_inventory WHERE task_id=?').run(task.id);
  const itemInsert = f.db.prepare('INSERT INTO book_review_inventory VALUES(?,?,?,?,?,?)'), unitInsert = f.db.prepare('INSERT INTO book_review_units VALUES(?,?,?,?,?,?,?)');
  old.inventory.forEach((item, ordinal) => itemInsert.run(f.project.id, task.id, ordinal, item.id, JSON.stringify(item), h(item)));
  old.units.forEach(unit => unitInsert.run(f.project.id, task.id, unit.ordinal, unit.id, unit.kind, JSON.stringify(unit), unit.hash));
  f.db.prepare('UPDATE book_review_tasks SET basis=?,basis_hash=? WHERE id=?').run(JSON.stringify(old.basis), old.basis.basisHash, task.id);
  f.db.prepare('UPDATE book_review_events SET data=? WHERE task_id=? AND sequence=1').run(JSON.stringify({ basisHash: old.basis.basisHash,
    sources: old.sources.length, items: old.inventory.length, units: old.units.length, fence: 0, generation: 0 }), task.id);
  f.db.exec('COMMIT');
  const lease = f.store.claimBookReviewTask(f.project.id, task.id), reads = old.units.map(unit => f.store.retrieveBookReviewUnit(lease, { callId: `v1-${unit.id}`, unitId: unit.id }));
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); archive.schema = 23;
  omitBookReviewExecutionTables(archive);
  const target = f.open('old-restored.sqlite'); target.restoreProjectBackup(seal(archive), { mode: 'import' });
  assert.deepEqual(target.getBookReviewTask(f.project.id, task.id).basis, old.basis);
  assert.deepEqual(allUnits(target, f.project.id, task.id), old.units);
  for (const read of reads) { assert.deepEqual(target.getBookReviewRead(f.project.id, task.id, read.receipt.id), read);
    if (read.payload.items) assert.equal(read.payload.version, 'closure-inventory-page-v1'); }
});
