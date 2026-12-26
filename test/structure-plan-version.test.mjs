import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NovelStore } from '../dist/core/store.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { validateStructurePlanInput } from '../dist/narrative/structure-plan-persistence.js';
import { compileStructurePlanScope } from '../dist/narrative/structure-plan-domain.js';
import { seedStructurePlanManuscript, structurePlanResponder, structurePlanTransport } from './helpers/structure-plan-transport.mjs';

const owner = value => ({ fence: value.fence, restorationGeneration: value.restorationGeneration });
const seal = value => { const { hash: _hash, ...body } = value; return JSON.stringify({ ...body, hash: hash(body) }); };
const downgraded = value => seal({ ...structuredClone(value), schema: 52 });
const code = expected => error => error?.code === expected;

test('an unpaid schema52 v1 task retains strict replay, then produces genuine v1 requests that remain portable', { timeout: 180000 }, async t => {
  const root = resolve('.local/test-data'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'structure-plan-version-')), path = join(directory, 'novels.sqlite');
  const seed = new NovelStore(':memory:'), store = new NovelStore(':memory:'); let imported = new NovelStore(path);
  t.after(() => { imported.close(); store.close(); seed.close();
    const inside = relative(root, directory); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(directory, { recursive: true, force: true }); });
  const project = await seedStructurePlanManuscript(seed), pid = project.id;
  const wire = await structurePlanTransport(t, 'api', structurePlanResponder());
  const created = seed.createStructurePlan(pid, { requestId: 'legacy-unpaid-v1', instruction: '将首章拆为两章。',
    connectionId: wire.connectionId, budget: { maxRequests: 40, maxTotalTokens: 20000, unknownUsagePolicy: 'stop' } });
  assert.equal(created.input.version, 'structure-plan-input-v2');
  const legacy = JSON.parse(seed.exportProjectBackup(pid));
  // Construct an old-format task BEFORE any scope, request, raw or adoption
  // exists. No paid history or delivery proof is changed to claim compatibility.
  for (const name of ['structure_plan_work', 'structure_plan_requests', 'structure_plan_received_outputs', 'structure_plan_adoptions', 'billing_requests'])
    assert.deepEqual(legacy.rows[name], []);
  const taskRow = legacy.rows.structure_plan_tasks[0], frozen = JSON.parse(taskRow.input);
  frozen.version = 'structure-plan-input-v1'; taskRow.input = JSON.stringify(frozen); taskRow.input_hash = hash(frozen);
  store.restoreProjectBackup(downgraded(legacy), { mode: 'import' });
  let task = store.getStructurePlan(pid, created.id);
  assert.deepEqual(task.input, frozen); assert.equal(task.status, 'paused');
  task = store.resumeStructurePlan(pid, task.id, owner(task));
  let strictChecks = 0;
  const host = new Proxy(store, { get(target, key) {
    if (key === 'validateStructurePlanSubmission') return (lease, scopeId, submission) => {
      if (submission.action === 'operations') {
        const partial = structuredClone(submission), chapter = partial.patch.upsertNodes.find(item => item.node.kind === 'chapter');
        assert.ok(chapter); chapter.node.chapter = 5000;
        assert.throws(() => target.validateStructurePlanSubmission(lease, scopeId, partial),
          error => ['INVALID_NARRATIVE_PLAN', 'FUTURE_PLAN_CHAPTER_GAP'].includes(error?.code), 'v1 rejects incomplete chapter numbering at the operation step');
        strictChecks++;
      }
      return target.validateStructurePlanSubmission(lease, scopeId, submission);
    };
    const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
  } });
  const session = wire.start(host); t.after(() => session.drain());
  const result = await session.worker.run(pid, task.id, { signal: AbortSignal.timeout(120000), expected: owner(task) }); await session.drain();
  assert.deepEqual(wire.errors, []); assert.equal(result.task.status, 'ready', result.task.reason); assert.ok(strictChecks > 0);
  const history = store.getStructurePlanHistory(pid, task.id); assert.ok(history.length > 0);
  for (const work of history) {
    assert.equal(work.scope.input.version, 'structure-plan-work-input-v1');
    const request = store.getStructurePlanRequest(pid, work.result.requestId), raw = store.getStructurePlanReceivedOutput(pid, work.result.requestId);
    assert.equal(JSON.parse(request.binding.packet.text).scope.input.version, 'structure-plan-work-input-v1');
    assert.deepEqual(raw.binding, request.binding);
  }
  const archive = JSON.parse(store.exportProjectBackup(pid)); assert.equal(archive.schema, 57);
  imported.restoreProjectBackup(downgraded(archive), { mode: 'import' });
  assert.deepEqual(imported.getStructurePlan(pid, task.id).input, frozen);
  assert.equal(imported.getStructurePlanProgress(pid, task.id).checkpoint.hash, result.progress.checkpoint.hash);
  for (const work of history) assert.deepEqual(imported.getStructurePlanReceivedOutput(pid, work.result.requestId), store.getStructurePlanReceivedOutput(pid, work.result.requestId));
  assert.deepEqual(imported.getStructurePlanUsage(pid, task.id), store.getStructurePlanUsage(pid, task.id));
  // DB45 and DB46 have identical DDL. This is a valid old database fixture:
  // every workflow payload/request above is genuine v1; only its header is set
  // to the old version. Migration must not rewrite their original bytes.
  imported.close();
  const oldDatabase = new DatabaseSync(path);
  const originals = oldDatabase.prepare('SELECT * FROM structure_plan_received_outputs ORDER BY request_id').all();
  oldDatabase.exec('PRAGMA user_version=45'); oldDatabase.close();
  imported = new NovelStore(path);
  const migrated = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 50);
    assert.deepEqual(migrated.prepare('SELECT * FROM structure_plan_received_outputs ORDER BY request_id').all(), originals);
  } finally { migrated.close(); }
  assert.deepEqual(imported.getStructurePlan(pid, task.id).input, frozen);
  assert.equal(imported.getStructurePlanProgress(pid, task.id).checkpoint.hash, result.progress.checkpoint.hash);
});

test('schema53 gates v2 current tasks, displaced raw packets and retained adoption inputs without granting restored execution', { timeout: 180000 }, async t => {
  const store = new NovelStore(':memory:'), rawOnly = new NovelStore(':memory:'), adoptedOnly = new NovelStore(':memory:');
  t.after(() => { adoptedOnly.close(); rawOnly.close(); store.close(); });
  const project = await seedStructurePlanManuscript(store), pid = project.id, before = store.exportProjectBackup(pid);
  const wire = await structurePlanTransport(t, 'api', structurePlanResponder('delete'));
  const input = { requestId: 'v2-version-gates', instruction: '删除唯一已写章。', connectionId: wire.connectionId,
    budget: { maxRequests: 40, maxTotalTokens: 20000, unknownUsagePolicy: 'stop' } };
  const task = store.createStructurePlan(pid, input), created = JSON.parse(store.exportProjectBackup(pid));
  assert.equal(task.input.version, 'structure-plan-input-v2');
  assert.throws(() => store.inspectProjectBackup(downgraded(created)), code('INVALID_BACKUP'));
  const unsupported = { ...task.input, version: 'structure-plan-input-v3' };
  assert.throws(() => validateStructurePlanInput(unsupported, pid), code('STRUCTURE_PLAN_CORRUPT'));
  const session = wire.start(store); t.after(() => session.drain());
  const result = await session.worker.run(pid, task.id, { signal: AbortSignal.timeout(120000), expected: owner(task) }); await session.drain();
  assert.deepEqual(wire.errors, []); assert.equal(result.task.status, 'ready', result.task.reason);
  const history = store.getStructurePlanHistory(pid, task.id), paid = store.exportProjectBackup(pid);
  assert.ok(history.length > 0);
  for (const work of history) assert.equal(work.scope.input.version, 'structure-plan-work-input-v2');
  const first = history[0].scope;
  assert.throws(() => compileStructurePlanScope({ projectId: pid, taskId: task.id, inputHash: task.inputHash }, 0, first.previousWorkHash,
    { input: { ...first.input, version: 'structure-plan-work-input-v3' } }), code('STRUCTURE_PLAN_INVALID'));
  assert.throws(() => store.inspectProjectBackup(downgraded(JSON.parse(paid))), code('INVALID_BACKUP'));
  rawOnly.restoreProjectBackup(paid, { mode: 'import' });
  rawOnly.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: rawOnly.getRestoration(pid).fingerprint });
  const displaced = JSON.parse(rawOnly.exportProjectBackup(pid));
  for (const name of ['structure_plan_tasks', 'structure_plan_work', 'structure_plan_requests', 'structure_plan_adoptions']) assert.deepEqual(displaced.rows[name], []);
  assert.equal(displaced.rows.structure_plan_received_outputs.length, history.length);
  assert.equal(rawOnly.inspectProjectBackup(seal(displaced)).project.chapters, 1);
  assert.throws(() => rawOnly.inspectProjectBackup(downgraded(displaced)), code('INVALID_BACKUP'));
  assert.throws(() => rawOnly.createStructurePlan(pid, input), code('STRUCTURE_PLAN_HISTORY_MISSING'));
  const adoption = store.applyStructurePlan(pid, task.id, owner(result.task)).adoption;
  adoptedOnly.restoreProjectBackup(store.exportProjectBackup(pid), { mode: 'import' });
  adoptedOnly.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: adoptedOnly.getRestoration(pid).fingerprint });
  const detached = JSON.parse(adoptedOnly.exportProjectBackup(pid));
  assert.deepEqual(detached.rows.structure_plan_tasks, []); assert.equal(detached.rows.structure_plan_adoptions.length, 1);
  assert.deepEqual(adoptedOnly.getStructurePlanAdoption(pid, task.id), adoption);
  // A missing raw is not an execution substitute: this orphan-only archive
  // remains valid accounting history, and its retained adoption alone gates v2.
  detached.rows.structure_plan_received_outputs = [];
  assert.equal(adoptedOnly.inspectProjectBackup(seal(detached)).project.chapters, 1);
  assert.throws(() => adoptedOnly.inspectProjectBackup(downgraded(detached)), code('INVALID_BACKUP'));
  assert.throws(() => adoptedOnly.createStructurePlan(pid, input), code('STRUCTURE_PLAN_HISTORY_MISSING'));
});
