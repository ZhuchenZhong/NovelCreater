import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashText } from '../dist/core/domain.js';
import { NovelStore } from '../dist/core/store.js';
import { AuthorDesk, findPassages, publishedSource } from '../dist/app/author-desk.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';

async function setup(t) {
  const store = new NovelStore(':memory:');
  t.after(() => store.close());
  const { id } = store.createProject({ title: '书桌验收', genres: ['悬疑'], brief: '雨夜渡船。' });
  const job = store.createJob(id, 2, { inceptionMode: 'legacy' });
  const model = new FixtureProvider();
  model.draft = async ctx => '第' + ctx.chapter + '章\n\n' + '🌧️夜雨𠮷\n'.repeat(24);
  assert.equal((await new ChapterWorker(store, model).run(id, job.id)).status, 'completed');
  const source = store.getAcceptedChapter(id, 1).candidateId;
  return { store, id, source, basis: { source, chapter: 1, generation: store.getRestorationState(id).generation } };
}

test('notes on a draft bind the saved copy, independently of the matching official text', async t => {
  const { store, id, basis } = await setup(t);
  const desk = new AuthorDesk(); t.after(() => desk.close());
  const quote = '又是一夜雨𠮷。', body = '⛴️\r\n' + quote;
  const saved = desk.save(store, id, { ...basis, version: 0, body });
  const mark = { ...basis, start: 4, end: [...body].length, quote, note: '查时间' };
  assert.throws(() => desk.mark(store, id, mark), { code: 'DESK_CHANGED' });
  desk.mark(store, id, { ...mark, draftHash: hashText(body) });
  const current = desk.index(store, id).marks[0];
  assert.equal(current.quote, quote);
  assert.equal(current.draftHash, hashText(body));
  desk.save(store, id, { ...basis, version: saved.version, body: body + '。' });
  assert.throws(() => desk.mark(store, id, { ...mark, draftHash: hashText(body) }), { code: 'DESK_CONFLICT' });
  assert.equal(desk.index(store, id).marks.length, 1);
});

test('personal draft survives reopening, rejects stale writes, and cannot cross a restore or remove its tombstone', async t => {
  const { store, id, source, basis } = await setup(t);
  const dir = mkdtempSync(join(tmpdir(), 'novel-desk-'));
  const path = join(dir, 'author-desk.sqlite');
  let desk = new AuthorDesk(path);
  t.after(() => { desk.close(); rmSync(dir, { recursive: true, force: true }); });
  const official = store.getAcceptedChapter(id, 1);
  const first = { ...basis, version: 0, body: '🌧️待定结局' };
  const wrote = desk.save(store, id, first);
  desk.close(); desk = new AuthorDesk(path);
  assert.equal(desk.draft(store, id, source).body, first.body);
  assert.equal(desk.index(store, id).drafts[0].characters, [...first.body].length);
  assert.throws(() => desk.save(store, id, first), { code: 'DESK_CONFLICT' });
  assert.throws(() => desk.save(store, id, { ...first, source: 'invalid' }), { code: 'DESK_CHANGED' });
  assert.throws(() => desk.save(store, id, { ...first, body: '\ud834' }), { code: 'INVALID_INPUT' });
  const erased = desk.save(store, id, { ...first, version: wrote.version, body: null });
  assert.equal(desk.index(store, id).drafts.length, 0);
  assert.throws(() => desk.save(store, id, first), { code: 'DESK_CONFLICT' });
  desk.save(store, id, { ...first, version: erased.version });
  assert.deepEqual(store.getAcceptedChapter(id, 1), official);
  const backup = store.exportProjectBackup(id);
  assert.ok(!backup.includes(first.body));
  store.setProjectArchived(id, true);
  assert.throws(() => desk.save(store, id, first), { code: 'PROJECT_ARCHIVED' });
  store.setProjectArchived(id, false);
  store.restoreProjectBackup(backup, { mode: 'replace', expectedProjectFingerprint: store.getRestoration(id).fingerprint });
  assert.throws(() => desk.save(store, id, first), { code: 'DESK_CHANGED' });
  assert.equal(desk.index(store, id).drafts.length, 0);
});

test('personal file restores only saved writing and notes, with an explicit preview and no overwrite or duplicate on replay', async t => {
  const { store, id, source, basis } = await setup(t);
  const desk = new AuthorDesk(), target = new AuthorDesk();
  t.after(() => { desk.close(); target.close(); });
  const body = '🌧️' + '她在渡口等谁？', mark = { ...basis, start: 2, end: [...body].length, quote: '她在渡口等谁？', note: '先别说破' };
  desk.save(store, id, { ...basis, version: 0, body });
  desk.mark(store, id, { ...mark, draftHash: hashText(body) });
  desk.mark(store, id, { ...basis, start: 0, end: 3, quote: '第1章', note: '' });
  desk.remember(store, id, 'job', { connectionId: 'private-id', planningId: 'private-id', reviewId: 'private-id',
    pauseAfterChapter: false, pauseAfterDesign: true, targetChapters: 5, budget: { maxRequests: 2, unknownUsagePolicy: 'stop' } });
  const file = JSON.parse(JSON.stringify(desk.download(store, id, { generation: basis.generation })));
  assert.ok(!JSON.stringify(file).includes('private-id'));
  const confirm = (approval = null, data = file) => target.import(store, id, { generation: basis.generation, file: data, approval });
  const plan = confirm();
  assert.equal(plan.drafts, 1); assert.equal(plan.marks, 2);
  assert.equal(target.index(store, id).drafts.length, 0);
  assert.throws(() => confirm(null, { ...file, projectId: 'different' }), { code: 'DESK_WRONG_BOOK' });
  assert.throws(() => confirm(null, { ...file, settings: {} }), { code: 'DESK_FORMAT' });
  const invalid = structuredClone(file);
  invalid.marks.find(m => !m.draftHash).quote = '第2章';
  assert.throws(() => confirm(null, invalid), { code: 'DESK_FORMAT' });
  target.save(store, id, { ...basis, version: 0, body: '已有的不同结局' });
  assert.throws(() => confirm(plan.approval), { code: 'DESK_PREVIEW_CHANGED' });
  assert.equal(target.index(store, id).marks.length, 0);
  const conflict = confirm();
  assert.equal(conflict.conflicts, 1); assert.equal(conflict.drafts, 0);
  confirm(conflict.approval);
  assert.equal(target.draft(store, id, source).body, '已有的不同结局');
  target.save(store, id, { ...basis, version: 1, body: null });
  const next = confirm();
  assert.equal(next.existing, 2); assert.equal(next.drafts, 1);
  confirm(next.approval);
  assert.equal(target.draft(store, id, source).body, body);
  assert.equal(target.draft(store, id, source).version, 3);
  assert.equal(confirm().existing, 3);
  assert.equal(target.index(store, id).marks.length, 2);
  assert.equal(confirm(null, { ...file, drafts: [{ ...file.drafts[0], source: 'missing' }] }).missing, 1);
  store.setProjectArchived(id, true);
  assert.throws(() => confirm(), { code: 'PROJECT_ARCHIVED' });
  store.setProjectArchived(id, false);

  const backup = store.exportProjectBackup(id);
  store.restoreProjectBackup(backup, { mode: 'replace', expectedProjectFingerprint: store.getRestoration(id).fingerprint });
  const { copies, generation } = desk.collections(store, id);
  assert.equal(copies[0].generation, basis.generation);
  assert.equal(copies[0].marks, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(desk.download(store, id, { generation: basis.generation }))), file);
  assert.throws(() => confirm(), { code: 'DESK_CHANGED' });
  const restored = desk.import(store, id, { generation, file, approval: null });
  desk.import(store, id, { generation, file, approval: restored.approval });
  assert.equal(desk.draft(store, id, source).body, body);
  assert.equal(desk.index(store, id).marks.length, 2);
});

test('search paginates exact repeated Unicode quotes, and marks resolve to the archived publication after revision', async t => {
  const { store, id, source, basis } = await setup(t);
  const desk = new AuthorDesk(); t.after(() => desk.close());
  const q = { generation: basis.generation, query: '𠮷\n' };
  const page = findPassages(store, id, { ...q, chapter: 1, offset: 0 });
  assert.equal(page.matches.length, 40);
  const last = findPassages(store, id, { ...q, ...page.next });
  assert.equal(last.matches.length, 8); assert.equal(last.next, null);
  const all = [...page.matches, ...last.matches];
  assert.equal(new Set(all.map(m => m.source + ':' + m.start)).size, 48);
  for (const { chapter, start, end, quote } of all) {
    assert.equal([...store.getAcceptedChapter(id, chapter).text].slice(start, end).join(''), quote);
  }
  const { start, end, quote } = all[6];
  const mark = { ...basis, start, end, quote, note: '此处应停顿' };
  assert.throws(() => desk.mark(store, id, { ...mark, start: start - 1 }), { code: 'DESK_CHANGED' });
  const created = desk.mark(store, id, mark);
  assert.equal(publishedSource(store, id, source).current, true);
  const job = store.createRevisionJob(id, { expectedCandidateId: source, chapter: 1, instruction: '增加结尾' });
  const completed = await new ChapterWorker(store, new FixtureProvider()).run(id, job.id);
  assert.equal(completed.status, 'completed', completed.reason);
  const old = publishedSource(store, id, source);
  assert.equal(old.current, false);
  assert.equal([...old.chapter.text].slice(start, end).join(''), quote);
  assert.equal(desk.index(store, id).marks[0].source, old.chapter.candidateId);
  assert.throws(() => desk.mark(store, id, mark), { code: 'DESK_CHANGED' });
  assert.ok(desk.removeMark(store, id, { generation: basis.generation, id: created.id }).deleted);
});
