import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { TemporalPersistence } from '../dist/temporal/persistence.js';
import { prepareFixtureActors, saveFixturePlan } from './helpers/actor-preparation.mjs';
import { createStoryNetworkUiFixture } from './helpers/story-network-ui-fixture.mjs';

// Original consecutive chapter material. Real accepted Store transactions and
// browser contracts are exercised, not model extraction or literary judgement.
const root = resolve('.test-runs');
const frame = { worldId: 'clinic', axisId: 'bell', coordinateSystem: '正文明确落定的钟响；不是自然日零点。' };
const official = { kind: 'official' };
const empty = { upsert: [], remove: [] };
const target = r => ({ id: r.id, version: r.version, hash: r.hash });
const temporalTarget = r => ({ assertionId: r.assertionId, interpretationVersion: r.interpretationVersion, interpretationHash: r.interpretationHash });
const ref = r => ({ kind: 'existing', target: target(r) });
const newRef = key => ({ kind: 'new', key });
const entity = (name, entityType = 'person', extra = {}) => ({ kind: 'entity', entityType, name, aliases: [], description: '本测试中有独立出处的叙事对象。', identity: 'established', ...extra });
const envelope = (operations, state = empty) => ({ version: 3, state, network: { operations } });
function span(c, quote = c.text) {
  const index = c.text.indexOf(quote); assert.ok(index >= 0); const start = [...c.text.slice(0, index)].length;
  return { revisionId: c.id, start, end: start + [...quote].length, quote };
}
const create = (c, key, content, quote) => ({ op: 'create', key, content, evidence: [span(c, quote)] });
const amend = (c, record, content) => ({ op: 'amend', target: target(record), content, reason: '本章明确修正同一记录的解释。', evidence: [span(c)] });
const reject = fn => assert.throws(fn, e => e && typeof e.code === 'string', 'Invalid browser authority must be rejected with a domain error.');

function fixture(t) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'network-browser-adversarial-'));
  const path = join(dir, 'novels.sqlite'), store = new NovelStore(path, { now: () => 10000 });
  const db = new DatabaseSync(path, { readOnly: true });
  t.after(() => { db.close(); store.close(); const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  return { store, db, path };
}
function project(f, count = 3, title = '两位沈澄与铜钥匙') {
  const p = f.store.createProject({ title, brief: '中文对象浏览与历史来源的确定性反例。', genres: ['悬疑'] });
  const job = f.store.createJob(p.id, count, { inceptionMode: 'legacy' }), lease = f.store.claimJob(p.id, job.id);
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title, intent: '检查身份与认知边界' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '诊所', intent: '核对钥匙交接' }];
  for (let n = 1; n <= count; n++) nodes.push(
    { id: `chapter-${n}`, kind: 'chapter', parentId: 'volume', order: n, chapter: n, title: `第${n}章`, intent: '核对交接', targetCharacters: 1000 },
    { id: `scene-${n}`, kind: 'scene', parentId: `chapter-${n}`, order: 0, title: '交接', intent: '核对交接', storyTime: n, timeFrame: frame,
      actors: [{ id: '叙事观察者', desire: '核对原文' }], viewpoint: '叙事观察者', intendedChange: '增加一项可核对的来源', requiredMemoryIds: [] });
  saveFixturePlan(f.store, lease, { nodes, links: [], expectedRevision: null, baseCanonRevision: 0 });
  return { ...f, p, job, lease };
}
function draft(f, text) {
  const run = f.store.getRunSnapshot(f.p.id, f.job.id);
  if (run.job.kind === 'revision') {
    const plan = f.store.getRunPlan(f.p.id, f.job.id), nodes = structuredClone(plan.nodes), chapter = run.job.startChapter + run.job.completedChapters;
    nodes.find(n => n.id === `scene-${chapter}`).intent = '按本次修订重新核对原文身份';
    prepareFixtureActors(f.store, f.lease, { nodes, links: plan.links, expectedRevision: plan.revision, baseCanonRevision: run.canon.revision });
  } else prepareFixtureActors(f.store, f.lease);
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } }); assert.equal(context.ready, true);
  return f.store.saveCandidate(f.lease, { text, contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
}
function accept(f, candidate, delta = empty) {
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.p.id, candidateId: candidate.id, kind, status: 'pass', textHash: candidate.textHash,
    baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash, issues: [], summary: '仅用于浏览机制测试的手工报告。', ...(kind === 'state' ? { proposedDelta: delta } : {}) });
  return f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: candidate.id });
}
const browse = (f, query, scope = official, options = {}) => f.store.queryStoryNetwork(f.p.id, { scope, query, ...options });
const sources = (f, page, source, options = {}) => f.store.readStoryNetworkSource(f.p.id, {
  scope: { kind: page.scope.kind, ...(page.scope.jobId ? { jobId: page.scope.jobId } : {}), readingThroughChapter: page.scope.readingThroughChapter },
  scopeKey: page.scope.scopeKey, source, ...options,
});
const network = (f, revision) => f.store.getStoryNetwork(f.p.id, revision).records;
const temporal = (f, revision) => new TemporalPersistence(f.db).load(f.p.id, revision ?? f.store.getProject(f.p.id).canonRevision);
function seed(f) {
  const quote = '医生沈澄把带缺口的铜钥匙交给同名的邮差沈澄。';
  const c = draft(f, `𠮷砂在灯下签了名。${quote}第一响落定时，邮差仍保管着这把钥匙。邮差误以为柜中还留着备用钥匙。`);
  const evidence = [span(c, quote)], support = { kind: 'operation-result', index: 0 };
  const state = { version: 2, operations: [{ op: 'assert', key: 'custody', activate: false, evidence: [span(c)], content: {
    entry: { id: 'key-custody', layer: 'fact', subject: '带缺口的铜钥匙', value: '邮差保管钥匙。', evidence }, nature: 'state',
    time: { kind: 'ongoing', frame, from: 1, through: 1, expression: '仅第一响保管情况有明确依据。', evidence: [span(c, '第一响落定时，邮差仍保管着这把钥匙。')] },
  } }] };
  accept(f, c, envelope([
    create(c, 'doctor', entity('沈澄', 'person', { description: '诊所医生，与同名邮差是两个人。' }), quote),
    create(c, 'courier', entity('沈澄', 'person', { description: '邮差，与同名医生是两个人。' }), quote),
    create(c, 'key', entity('带缺口的铜钥匙', 'item'), quote), create(c, 'handover', entity('第一响交钥匙', 'event'), quote),
    create(c, 'line', { kind: 'storyline', storylineType: 'mystery', name: '钥匙去向', summary: '核对交接与保管。', participants: [newRef('doctor'), newRef('courier')] }, quote),
    create(c, 'relation', { kind: 'relation', from: newRef('courier'), to: newRef('key'), predicate: '保管', support }, quote),
    create(c, 'advance', { kind: 'progress', storyline: newRef('line'), events: [newRef('handover')], activity: 'advance', summary: '钥匙已交接。', change: '保管人从医生变成邮差。', support }, quote),
  ], state));
  const rows = network(f), find = predicate => { const value = rows.find(predicate); assert.ok(value); return value; };
  return { c, quote, rows, doctor: find(r => r.content.kind === 'entity' && r.content.description.startsWith('诊所医生')),
    courier: find(r => r.content.kind === 'entity' && r.content.description.startsWith('邮差')),
    key: find(r => r.content.kind === 'entity' && r.content.entityType === 'item'), line: find(r => r.content.kind === 'storyline'),
    relation: find(r => r.content.kind === 'relation'), assertion: temporal(f).assertions[0] };
}
function second(f, s) {
  const c = draft(f, '邮差沈澄说：“小舟是我的旧称。”第二响，他把带缺口的铜钥匙归还诊所。');
  accept(f, c, envelope([amend(c, s.courier, { ...s.courier.content, aliases: ['小舟'] })], { version: 2, operations: [
    { op: 'end', target: temporalTarget(s.assertion), until: 2, reason: '第二响明确归还，结束此前保管状态。', evidence: [span(c)] },
  ] }));
  return c;
}
function finish(f) { const c = draft(f, '第三响，诊所熄了灯。寻找寄信人的疑问仍未解决。'); accept(f, c); return c; }
function revision(f) {
  const job = f.store.createRevisionJob(f.p.id, { chapter: 2, expectedCandidateId: f.store.getAcceptedChapter(f.p.id, 2).candidateId,
    instruction: '核对邮差的旧称；撤销小舟这一认定，不改第一章的两个人。' });
  return { ...f, job, lease: f.store.claimJob(f.p.id, job.id) };
}
function revisedSecond(f, s, alias) {
  const c = draft(f, `邮差澄清：“${alias}才是我的旧称，小舟不是。”钥匙的归还日期尚未确定。`);
  accept(f, c, envelope([amend(c, s.courier, { ...s.courier.content, aliases: [alias] })])); return c;
}

test('homonyms remain distinct and an old reading prefix cannot search a later alias', t => {
  const f = project(fixture(t)), s = seed(f); second(f, s); finish(f);
  const sameNames = browse(f, { kind: 'entities', text: '沈澄' }); assert.equal(sameNames.items.length, 2);
  assert.equal(new Set(sameNames.items.map(item => item.target.id)).size, 2);
  const current = browse(f, { kind: 'entities', text: '小舟' }); assert.equal(current.items.length, 1); assert.equal(current.items[0].target.id, s.courier.id);
  const early = browse(f, { kind: 'entities', text: '小舟' }, { kind: 'official', readingThroughChapter: 1 });
  assert.equal(early.items.length, 0); assert.equal(early.scope.canonRevision, f.store.getAcceptedChapter(f.p.id, 1).canonRevision);
  assert.equal(early.coverage.completeness, 'not-verified');
  const first = browse(f, { kind: 'entities', text: '沈澄' }, { kind: 'official', readingThroughChapter: 1 });
  assert.ok(first.items.every(item => item.target.version === 1 && item.content.aliases.length === 0));
});

test('a stale edge retains its exact old support, never the new ending expression or latest time interval', t => {
  const f = project(fixture(t)), s = seed(f); second(f, s); finish(f);
  const page = browse(f, { kind: 'neighborhood', id: s.key.id }), edge = page.items.find(item => item.target.id === s.relation.id);
  assert.ok(edge); assert.equal(edge.support.status, 'stale'); assert.deepEqual(edge.support.target, temporalTarget(s.assertion));
  assert.equal(edge.support.exact.time.kind, 'ongoing'); assert.equal(edge.support.exact.time.through, 1);
  assert.equal(edge.support.exact.value, '邮差保管钥匙。'); assert.ok(!JSON.stringify(edge.support.exact).includes('第二响明确归还'));
  const past = browse(f, { kind: 'neighborhood', id: s.key.id }, { kind: 'official', readingThroughChapter: 1 });
  assert.equal(past.items.find(item => item.target.id === s.relation.id).support.status, 'current');
  const progress = browse(f, { kind: 'progress', storylineId: s.line.id });
  assert.ok(progress.items.some(item => item.content.activity === 'advance' && item.support.status === 'stale'));
  const at = (coordinate, relations) => browse(f, { kind: 'neighborhood', id: s.key.id,
    filter: { time: { frame, at: coordinate, ...(relations ? { relations } : {}) } } });
  assert.ok(at(1).items.some(item => item.target.id === s.relation.id));
  assert.ok(!at(1.5).items.some(item => item.target.id === s.relation.id), 'The later ending does not enlarge the exact support cited by this old edge.');
  assert.ok(at(1.5, ['uncertain']).items.some(item => item.target.id === s.relation.id), 'An observation through the first bell cannot establish the following interval.');
});

test('source windows bind exact original Unicode spans and reject forged adjacent text, hashes and origins', t => {
  const f = project(fixture(t)), s = seed(f); second(f, s); finish(f);
  const page = browse(f, { kind: 'neighborhood', id: s.key.id }), edge = page.items.find(item => item.target.id === s.relation.id);
  const source = edge.support.exact.evidence.find(item => item.revisionId === s.c.id && item.start === span(s.c, s.quote).start && item.end === span(s.c, s.quote).end);
  assert.ok(source, 'The actual entry evidence must be offered, not a synthesized quote.');
  const first = sources(f, page, source, { offset: 0, limit: 7 });
  assert.equal(first.text, [...s.quote].slice(0, 7).join('')); assert.equal(first.start, span(s.c, s.quote).start);
  let text = first.text, next = first.nextOffset;
  while (next !== null) { const nextPage = sources(f, page, source, { offset: next, limit: 7 }); text += nextPage.text; next = nextPage.nextOffset; }
  assert.equal(text, s.quote); assert.notEqual(s.c.text.indexOf(s.quote), source.start, 'Astral text before the quote distinguishes code points from UTF-16 offsets.');
  for (const mutate of [x => x.start--, x => x.end++, x => x.textHash = '0'.repeat(64), x => x.chapter++,
    x => x.origin.target.interpretationHash = '0'.repeat(64), x => x.preview = '伪造的引文', x => x.revisionId = 'guessed-candidate']) {
    const bad = structuredClone(source); mutate(bad); reject(() => sources(f, page, bad));
  }
  reject(() => sources(f, page, source, { offset: -1 })); reject(() => sources(f, page, source, { offset: 0.5 }));
});

test('private and cancelled revisions cannot leak through official scope or source reads; publishing replaces the suffix atomically', t => {
  const f = project(fixture(t)), s = seed(f), oldSecond = second(f, s); finish(f);
  const original = browse(f, { kind: 'entities', text: '小舟' }), originalSource = original.items[0].evidence[0];
  const work = revision(f), privateSecond = revisedSecond(work, s, '渡鸦'), workingScope = { kind: 'revision', jobId: work.job.id };
  const privatePage = browse(f, { kind: 'entities', text: '渡鸦' }, workingScope);
  assert.equal(privatePage.items.length, 1); assert.equal(privatePage.scope.revisionStatus, 'staging');
  assert.equal(browse(f, { kind: 'entities', text: '渡鸦' }).items.length, 0);
  reject(() => browse(f, { kind: 'entities' }, { kind: 'official', canonRevision: privatePage.scope.canonRevision }));
  assert.equal(browse(f, { kind: 'entities', text: '小舟' }, workingScope).items.length, 0);
  assert.equal(browse(f, { kind: 'entities', text: '渡鸦' }, { ...workingScope, readingThroughChapter: 1 }).items.length, 0);
  const privateSource = privatePage.items[0].evidence[0]; assert.equal(privateSource.revisionId, privateSecond.id);
  reject(() => sources(f, original, privateSource)); reject(() => sources(f, privatePage, originalSource));
  f.store.cancelJob(f.p.id, work.job.id);
  reject(() => browse(f, { kind: 'entities' }, workingScope, { scopeKey: privatePage.scope.scopeKey }));
  reject(() => sources(f, privatePage, privateSource));
  const discarded = browse(f, { kind: 'entities', text: '渡鸦' }, workingScope);
  assert.equal(discarded.scope.revisionStatus, 'discarded'); assert.equal(discarded.items.length, 1);
  assert.ok(sources(f, discarded, discarded.items[0].evidence[0]).text.includes('渡鸦'));
  assert.equal(browse(f, { kind: 'entities', text: '渡鸦' }).items.length, 0);
  const retry = revision(f), publishedSecond = revisedSecond(retry, s, '白鹭');
  const retryScope = { kind: 'revision', jobId: retry.job.id }, retryPage = browse(f, { kind: 'entities', text: '白鹭' }, retryScope);
  reject(() => browse(f, { kind: 'entities' }, retryScope, { scopeKey: discarded.scope.scopeKey }));
  reject(() => sources(f, retryPage, privateSource)); finish(retry);
  assert.equal(f.store.getJob(f.p.id, retry.job.id).revision.status, 'published');
  assert.equal(browse(f, { kind: 'entities', text: '白鹭' }).items[0].candidateId, publishedSecond.id);
  assert.equal(browse(f, { kind: 'entities', text: '小舟' }).items.length, 0);
  reject(() => browse(f, { kind: 'entities' }, official, { scopeKey: original.scope.scopeKey }));
  const current = browse(f, { kind: 'entities' }); reject(() => sources(f, current, originalSource));
  assert.notEqual(oldSecond.id, publishedSecond.id);
});

test('a reading chapter limit follows ancestry, never a numeric revision cutoff including a cancelled sibling', t => {
  const f = project(fixture(t)), s = seed(f); second(f, s); finish(f);
  const abandoned = revision(f); revisedSecond(abandoned, s, '渡鸦'); f.store.cancelJob(f.p.id, abandoned.job.id);
  const replacement = revision(f), acceptedSecond = revisedSecond(replacement, s, '白鹭'); finish(replacement);
  const scope = { kind: 'official', readingThroughChapter: 2 };
  const selected = browse(f, { kind: 'entities', text: '白鹭' }, scope);
  assert.equal(selected.scope.canonRevision, f.store.getAcceptedChapter(f.p.id, 2).canonRevision);
  assert.ok(selected.scope.canonRevision > 3); assert.equal(selected.items[0].candidateId, acceptedSecond.id);
  assert.equal(browse(f, { kind: 'entities', text: '渡鸦' }, scope).items.length, 0);
  assert.equal(browse(f, { kind: 'entities', text: '小舟' }, scope).items.length, 0);
});

test('pagination cannot cross a project, query, reading prefix or exact-replacement restoration', t => {
  const fixtureState = fixture(t), f = project(fixtureState), s = seed(f); second(f, s); finish(f);
  const other = project(fixtureState, 1, '另一部同名小说'); seed(other);
  const first = browse(f, { kind: 'entities' }, official, { limit: 1 }); assert.ok(first.page.nextCursor);
  const firstSource = first.items[0].evidence[0], otherPage = browse(other, { kind: 'entities' });
  reject(() => sources(other, otherPage, firstSource));
  const options = { scopeKey: first.scope.scopeKey, cursor: first.page.nextCursor, limit: 1 };
  reject(() => browse(other, { kind: 'entities' }, official, options));
  reject(() => browse(f, { kind: 'storylines' }, official, options));
  reject(() => browse(f, { kind: 'entities' }, { kind: 'official', readingThroughChapter: 1 }, options));
  reject(() => browse(f, { kind: 'entities' }, official, { ...options, cursor: `${options.cursor}tampered` }));
  const ids = new Set(first.items.map(item => item.target.id)); let cursor = first.page.nextCursor, pages = 1;
  while (cursor !== null) {
    const page = browse(f, { kind: 'entities' }, official, { ...options, cursor });
    for (const item of page.items) { assert.ok(!ids.has(item.target.id)); ids.add(item.target.id); }
    cursor = page.page.nextCursor; assert.ok(++pages <= 10, 'A bounded four-entity result must not cycle forever.');
  }
  assert.equal(ids.size, 4);
  const archive = f.store.exportProjectBackup(f.p.id), fingerprint = f.store.getRestoration(f.p.id).fingerprint;
  const beforeRevision = f.store.getProject(f.p.id).canonRevision;
  f.store.restoreProjectBackup(archive, { mode: 'replace', expectedProjectFingerprint: fingerprint });
  assert.equal(f.store.getProject(f.p.id).canonRevision, beforeRevision, 'This specifically tests identical revision numbers after replacement.');
  reject(() => browse(f, { kind: 'entities' }, official, options));
  reject(() => sources(f, first, firstSource));
  const after = browse(f, { kind: 'entities' }); assert.notEqual(after.scope.scopeKey, first.scope.scopeKey);
  assert.ok(after.scope.restorationGeneration > first.scope.restorationGeneration);
});

test('object retraction, edge retraction and temporal support status are separate browser facts', t => {
  const f = project(fixture(t)), s = seed(f);
  const c2 = draft(f, '第二响的核对发现，名录中的铜钥匙条目应撤回，保管记录本身尚未改判。');
  accept(f, c2, envelope([{ op: 'retract', target: target(s.key), reason: '撤回对象名录条目。', evidence: [span(c2)] }]));
  const middle = browse(f, { kind: 'neighborhood', id: s.key.id }); assert.equal(middle.focus.status, 'retracted');
  const edge = middle.items.find(item => item.target.id === s.relation.id); assert.ok(edge);
  assert.equal(edge.status, 'active'); assert.equal(edge.support.status, 'current');
  assert.ok(edge.endpoints.some(endpoint => endpoint.id === s.key.id && endpoint.status === 'retracted'));
  const c3 = draft(f, '第三响，原保管关系的网络记录也被明确撤回。');
  accept(f, c3, envelope([{ op: 'retract', target: target(s.relation), reason: '撤回关系链接，不伪造时间声明已撤回。', evidence: [span(c3)] }]));
  const after = browse(f, { kind: 'neighborhood', id: s.key.id }), removed = after.items.find(item => item.target.id === s.relation.id);
  assert.ok(removed); assert.equal(removed.status, 'retracted'); assert.equal(removed.support.status, 'current');
  const past = browse(f, { kind: 'neighborhood', id: s.key.id }, { kind: 'official', readingThroughChapter: 1 });
  assert.equal(past.focus.status, 'active'); assert.equal(past.items.find(item => item.target.id === s.relation.id).status, 'active');
});

test('a long object cannot overflow the response budget or trap every following page behind it', t => {
  const f = project(fixture(t), 1), c = draft(f, '𠮷砂查看了一份冗长的诊所名录，也看到了门边的小铜铃。');
  accept(f, c, envelope([
    create(c, 'large', entity('诊所名录', 'item', { description: '名录条目'.repeat(1500) })),
    create(c, 'small', entity('小铜铃', 'item')),
  ]));
  const visited = new Set(), cursors = new Set(); let cursor, scopeKey, skipped = 0, pages = 0;
  do {
    const page = browse(f, { kind: 'entities' }, official, { limit: 1, maxBytes: 4096, ...(cursor ? { cursor, scopeKey } : {}) });
    assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= 4096, 'The complete transport response, including metadata and cursors, fits its declared budget.');
    for (const item of page.items) visited.add(item.content.name);
    skipped += page.page.skipped; cursor = page.page.nextCursor; scopeKey = page.scope.scopeKey;
    if (cursor !== null) { assert.ok(!cursors.has(cursor)); cursors.add(cursor); }
    assert.ok(++pages <= 4, 'An oversized record must not wedge a two-object collection.');
  } while (cursor !== null);
  assert.ok(skipped >= 1); assert.ok(visited.has('小铜铃'));
});

test('ordinary records that fit one page are deferred to subsequent pages rather than silently skipped when a page fills', t => {
  const f = project(fixture(t), 1), c = draft(f, '医生清点了三份各自独立的病例册，每册都有一段详细说明。');
  const names = ['甲册', '乙册', '丙册'];
  accept(f, c, envelope(names.map((name, index) => create(c, `case-${index}`, entity(name, 'item', { description: '有独立病史。'.repeat(80) })))));
  for (const name of names) {
    const single = browse(f, { kind: 'entities', text: name }, official, { maxBytes: 4096 });
    assert.equal(single.items.length, 1, 'Each record independently fits the transport budget.'); assert.equal(single.page.skipped, 0);
  }
  const found = new Set(); let cursor, scopeKey, pages = 0;
  do {
    const page = browse(f, { kind: 'entities' }, official, { maxBytes: 4096, ...(cursor ? { cursor, scopeKey } : {}) });
    assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= 4096); assert.equal(page.page.skipped, 0, 'A full page must postpone ordinary records, not label them oversized.');
    for (const item of page.items) { assert.ok(!found.has(item.content.name)); found.add(item.content.name); }
    cursor = page.page.nextCursor; scopeKey = page.scope.scopeKey; assert.ok(++pages <= 4);
  } while (cursor !== null);
  assert.deepEqual(found, new Set(names)); assert.ok(pages > 1);
});

test('an information holder is a genuine neighborhood member even when the claimed relation connects two other objects', t => {
  const f = project(fixture(t)), c1 = draft(f, '𠮷砂听信传言，误以为医生沈澄仍保管铜钥匙；邮差没有在场。');
  const belief = (c, key, holder, entryId) => ({ op: 'assert', key, activate: false, evidence: [span(c)], content: {
    entry: { id: entryId, layer: 'belief', subject: '铜钥匙保管人', value: '医生沈澄保管铜钥匙。', holder, evidence: [span(c)] },
    nature: 'state', time: { kind: 'unknown', expression: '这段认知的准确时间尚未确定。', evidence: [span(c)] },
  } });
  accept(f, c1, envelope([
    create(c1, 'observer', entity('𠮷砂')), create(c1, 'doctor', entity('医生沈澄')), create(c1, 'key', entity('铜钥匙', 'item')),
    create(c1, 'claimed-custody', { kind: 'relation', from: newRef('doctor'), to: newRef('key'), predicate: '保管', support: { kind: 'operation-result', index: 0 } }),
  ], { version: 2, operations: [belief(c1, 'first-belief', '@network:observer', 'first-belief-entry')] }));
  const rows = network(f), oldObserver = rows.find(r => r.content.name === '𠮷砂'), doctor = rows.find(r => r.content.name === '医生沈澄'), key = rows.find(r => r.content.name === '铜钥匙');
  const oldLink = rows.find(r => r.content.kind === 'relation'), oldBelief = temporal(f).assertions[0];
  const first = browse(f, { kind: 'neighborhood', id: oldObserver.id }), claim = first.items.find(item => item.target.id === oldLink.id);
  assert.ok(claim, 'Selecting a character must show their belief even though they are neither endpoint of the claimed possession.');
  assert.equal(claim.support.exact.layer, 'belief'); assert.equal(claim.support.exact.holder, oldObserver.id);
  assert.ok(claim.endpoints.some(endpoint => endpoint.id === oldObserver.id));
  const c2 = draft(f, '核对录音后，记录员撤回了对𠮷砂的归属认定；实际持有这一想法的人是邮差。');
  // A holder is immutable within one assertion. Correcting attribution therefore
  // retracts it and creates a distinct assertion rather than forging an amendment.
  accept(f, c2, envelope([
    create(c2, 'courier', entity('邮差')),
    create(c2, 'courier-claim', { kind: 'relation', from: ref(doctor), to: ref(key), predicate: '保管', support: { kind: 'operation-result', index: 1 } }),
  ], { version: 2, operations: [
    { op: 'retract', target: temporalTarget(oldBelief), reason: '原认知归属认定被撤回。', evidence: [span(c2)] },
    belief(c2, 'courier-belief', '@network:courier', 'courier-belief-entry'),
  ] }));
  finish(f);
  const newObserver = network(f).find(r => r.content.name === '邮差');
  const oldView = browse(f, { kind: 'neighborhood', id: oldObserver.id }), oldClaim = oldView.items.find(item => item.target.id === oldLink.id);
  assert.ok(oldClaim); assert.equal(oldClaim.support.status, 'retracted'); assert.equal(oldClaim.support.exact.holder, oldObserver.id);
  const newView = browse(f, { kind: 'neighborhood', id: newObserver.id });
  assert.ok(newView.items.some(item => item.content.kind === 'relation' && item.support.exact.holder === newObserver.id));
  assert.ok(!newView.items.some(item => item.target.id === oldLink.id), 'The old exact attribution must not be silently transferred to the new holder.');
  const filtered = (holderId, relations) => browse(f, { kind: 'neighborhood', id: key.id,
    filter: { holderId, layers: ['belief'], time: { frame, at: 1, relations } } });
  const unknown = filtered(oldObserver.id, ['uncertain']);
  assert.ok(unknown.items.some(item => item.target.id === oldLink.id && item.support.status === 'retracted'));
  assert.ok(!unknown.items.some(item => item.support.exact?.holder === newObserver.id));
  for (const relations of [['match'], ['incomparable']]) {
    assert.ok(!filtered(oldObserver.id, relations).items.some(item => item.target.id === oldLink.id), 'Unknown time remains uncertain; it is neither a proven match nor a different coordinate frame.');
  }
  assert.ok(!filtered(newObserver.id, ['uncertain']).items.some(item => item.target.id === oldLink.id));
});

test('network filters retain navigation while respecting exact cognition time, holder identity and revelation prefix', t => {
  const base = fixture(t), story = createStoryNetworkUiFixture(base.store, base.path), f = { ...base, p: story.project };
  const id = key => story.targets.get(key).id, early = { kind: 'official', readingThroughChapter: 3 };
  const bell = { worldId: '石桥镇', axisId: '渡口钟响', coordinateSystem: '渡口钟响次数，与验桥时段坐标不可直接相比。' };
  const bridge = { worldId: '石桥镇', axisId: '验桥四日', coordinateSystem: '作者约定的四日时段顺序，非实际小时数。' };
  const cognition = { layers: ['belief'], holderId: id('shen-yi'), time: { frame: bell, at: 7 } };
  const beliefPage = browse(f, { kind: 'neighborhood', id: id('copper-key'), filter: cognition });
  const belief = beliefPage.items.find(item => item.target.id === id('belief-edge'));
  assert.ok(belief); assert.equal(belief.support.status, 'stale'); assert.equal(belief.support.exact.time.through, 7);
  assert.equal(belief.support.exact.holder, id('shen-yi')); assert.equal(belief.support.exact.about.at, 40);
  assert.ok(beliefPage.items.some(item => item.target.id === id('copper-key')), 'Filtering claims must preserve the selected object for navigation.');
  const navigation = browse(f, { kind: 'neighborhood', id: id('line-school'), filter: cognition });
  assert.ok(navigation.items.some(item => item.target.id === id('line-school') && item.content.kind === 'storyline'));
  assert.ok(navigation.items.some(item => item.content.kind === 'entity'), 'A claim filter must not erase a storyline’s participant links.');
  const bySubjectTime = { ...cognition, time: { frame: bridge, at: 40 } };
  assert.ok(!browse(f, { kind: 'neighborhood', id: id('copper-key'), filter: bySubjectTime }).items.some(item => item.target.id === id('belief-edge')), 'The subject matter date is not the time this character holds the belief.');
  assert.ok(browse(f, { kind: 'neighborhood', id: id('copper-key'), filter: { ...bySubjectTime, time: { ...bySubjectTime.time, relations: ['incomparable'] } } }).items.some(item => item.target.id === id('belief-edge')));
  assert.ok(!browse(f, { kind: 'neighborhood', id: id('copper-key'), filter: { layers: ['fact'], holderId: id('shen-yi') } }).items.some(item => item.content.kind === 'relation'), 'A character filter cannot turn public facts into that character’s knowledge.');
  assert.ok(!browse(f, { kind: 'neighborhood', id: id('copper-key'), filter: { holderId: '沈意' } }).items.some(item => item.content.kind === 'relation'), 'Holder filtering uses the stable identity, not a display name.');
  const lateKnowledge = browse(f, { kind: 'progress', storylineId: id('line-school'), filter: { layers: ['knowledge'], holderId: id('tao-he') } });
  assert.deepEqual(lateKnowledge.items.map(item => item.target.id), [id('school-open')]);
  assert.equal(browse(f, { kind: 'progress', storylineId: id('line-school'), filter: { holderId: id('tao-he') } }, early).items.length, 0);
  const worldQuery = { kind: 'progress', storylineId: id('line-wages'), filter: { time: { frame: bridge, order: 'world' } } };
  const world = browse(f, worldQuery), reading = browse(f, { ...worldQuery, filter: { time: { frame: bridge, order: 'reading' } } });
  assert.equal(world.items[0].target.id, id('old-reveal')); assert.equal(world.items[0].recordedChapter, 4);
  assert.ok(reading.items.findIndex(item => item.target.id === id('old-reveal')) > 0);
  const neighborhood = browse(f, { kind: 'neighborhood', id: id('copper-key'), filter: { time: { frame: bridge, order: 'reading' } } });
  assert.equal(neighborhood.items[0].target.id, id('copper-key'));
  const recordedChapters = neighborhood.items.filter(item => item.content.kind === 'relation' || item.content.kind === 'progress').map(item => item.recordedChapter);
  assert.ok(new Set(recordedChapters).size > 1); assert.deepEqual(recordedChapters, [...recordedChapters].sort((a, b) => a - b));
  assert.ok(!browse(f, worldQuery, early).items.some(item => item.target.id === id('old-reveal')), 'A low world coordinate revealed in chapter four cannot appear in a chapter-three prefix.');
  assert.equal(browse(f, { kind: 'storylines' }, early).items.length, 3);
  assert.equal(browse(f, { kind: 'entities', text: '桥东先生' }, early).items.length, 0);
  assert.equal(browse(f, { kind: 'entities', text: '桥东先生' }).items[0].target.id, id('archive-lin'));
  const first = browse(f, worldQuery, official, { limit: 1 }); assert.ok(first.page.nextCursor);
  const continuation = { scopeKey: first.scope.scopeKey, cursor: first.page.nextCursor, limit: 1 };
  reject(() => browse(f, { ...worldQuery, filter: { layers: ['fact'], time: worldQuery.filter.time } }, official, continuation));
  reject(() => browse(f, { ...worldQuery, filter: { time: { frame: bridge, order: 'reading' } } }, official, continuation));
  assert.equal(story.modelRequests(), 0);
});
