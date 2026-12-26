import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { intentStoreFixture } from './helpers/book-intent-store-fixture.mjs';
import { seal } from './helpers/book-review-execution-fixture.mjs';

const eventContent = ({ sequence: _sequence, ...event }) => event;

for (const mode of ['import', 'replace']) test(`JSON ${mode} restores shuffled event rows in their validated sequence while preserving local numbering`, async t => {
  const f = await intentStoreFixture(t);
  f.finish('continue-writing'); f.advance();
  f.store.pauseBookCompletion(f.project.id, f.completion.id);
  const serialized = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(serialized);
  const expected = archive.rows.events.toSorted((a, b) => a.sequence - b.sequence);
  assert(expected.length > 4);
  assert(expected.some(event => event.type === 'job.completed'));
  assert.equal(new Set(expected.map(event => event.created_at)).size, 1, 'timestamps deliberately do not encode execution order');
  archive.rows.events.reverse();
  assert.notDeepEqual(archive.rows.events.map(event => event.sequence), expected.map(event => event.sequence));

  const target = f.open({ filename: join(f.directory, `event-order-${mode}.sqlite`) });
  const other = target.createProject({ title: '保留本机事件', brief: '导入不能重用全局事件序号或改动另一部小说。', genres: ['现实'] });
  const localJob = target.createJob(other.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' });
  target.claimJob(other.id, localJob.id); target.pauseJob(other.id, localJob.id);
  const otherBefore = target.getRestoration(other.id).fingerprint, localBefore = target.getEvents(other.id, localJob.id);
  if (mode === 'replace') target.restoreProjectBackup(serialized, { mode: 'import' });
  // Replacement may reuse deleted sequence numbers; retained local history is
  // the allocation floor because events uses INTEGER PRIMARY KEY.
  const priorMax = Math.max(...localBefore.map(event => event.sequence));
  const shuffled = seal(archive);
  target.inspectProjectBackup(shuffled);
  target.restoreProjectBackup(shuffled, { mode, ...(mode === 'replace' ? { expectedProjectFingerprint: target.getRestoration(f.project.id).fingerprint } : {}) });

  const restored = JSON.parse(target.exportProjectBackup(f.project.id)), historical = restored.rows.events.filter(event => event.type !== 'job.restored');
  assert.deepEqual(historical.map(eventContent), expected.map(eventContent), 'restore must preserve the execution order used by stage validation');
  assert(historical.every(event => event.sequence > priorMax), 'restored history must allocate after retained local events');
  const notices = restored.rows.events.filter(event => event.type === 'job.restored');
  assert.equal(notices.length, archive.rows.jobs.length);
  assert(notices.every(event => event.sequence > historical.at(-1).sequence));
  assert.deepEqual(target.getEvents(other.id, localJob.id), localBefore);
  assert.equal(target.getRestoration(other.id).fingerprint, otherBefore);
  // Re-exported history must still satisfy the same lifecycle/source checks.
  target.inspectProjectBackup(target.exportProjectBackup(f.project.id));
  assert.equal(target.getBookCompletion(f.project.id, f.completion.id).writingBatches, 2);
});
