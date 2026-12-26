import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NovelStore } from '../../dist/core/store.js';
import { hashText } from '../../dist/core/domain.js';
import { TemporalPersistence } from '../../dist/temporal/persistence.js';
import { prepareFixtureActors, saveFixturePlan } from './actor-preparation.mjs';

export const frame = { worldId: 'ferry', axisId: 'bell', coordinateSystem: '渡口正文明确的钟响锚点，不等于自然日。' };
export const target = r => ({ id: r.id, version: r.version, hash: r.hash });
export const temporalTarget = r => ({ assertionId: r.assertionId, interpretationVersion: r.interpretationVersion, interpretationHash: r.interpretationHash });
export const ref = r => ({ kind: 'existing', target: target(r) });
export const fresh = key => ({ kind: 'new', key });
export const entity = (name, entityType = 'person', extra = {}) => ({ kind: 'entity', entityType, name, aliases: [], description: '原文中独立指称的对象。', identity: 'established', ...extra });
export const envelope = (operations = [], state = { upsert: [], remove: [] }) => ({ version: 3, state, network: { operations } });
export function span(c, quote = c.text) {
  const offset = c.text.indexOf(quote); assert.ok(offset >= 0);
  const start = [...c.text.slice(0, offset)].length;
  return { revisionId: c.id, start, end: start + [...quote].length, quote };
}
export const create = (c, key, content, quote) => ({ op: 'create', key, content, evidence: [span(c, quote)] });
export const amend = (c, r, content) => ({ op: 'amend', target: target(r), content, reason: '本章原文明确补充或纠正同一对象。', evidence: [span(c)] });
export const reject = fn => assert.throws(fn, e => e && typeof e.code === 'string', 'The host must reject unauthorized data with a domain error.');

const root = resolve('.test-runs');
export function fixture(t, chapters = 3) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'network-agent-store-')), opened = [];
  const f = { dir, now: 10000 };
  f.open = (name = 'novels.sqlite') => { const store = new NovelStore(join(dir, name), { now: () => f.now }); opened.push(store); return store; };
  f.store = f.open(); f.db = new DatabaseSync(join(dir, 'novels.sqlite'), { readOnly: true });
  f.p = f.store.createProject({ title: '同名信使与渡口钥匙', brief: '原创中文连续章机制夹具；不调用模型，不声称文学质量。', genres: ['悬疑'] });
  startJob(f, chapters);
  t.after(() => { f.db.close(); for (const store of opened) store.close(); const inside = relative(root, dir);
    assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  return f;
}
export function startJob(f, count = 1, planningMode = 'legacy') {
  f.job = f.store.createJob(f.p.id, count, { inceptionMode: 'legacy', planningMode }); f.lease = f.store.claimJob(f.p.id, f.job.id); return f;
}
export function nodes(count, viewpoint = '叙事观察者') {
  const result = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '核对身份与认知' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '钟响', intent: '核对钥匙交接' }];
  for (let chapter = 1; chapter <= count; chapter++) result.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: `第${chapter}章`, intent: '核对身份', targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '渡口', intent: '核对原文', storyTime: chapter,
      timeFrame: frame, actors: [{ id: viewpoint, desire: '查明钥匙去向' }], viewpoint, intendedChange: '新增可核对的证据', requiredMemoryIds: [] });
  return result;
}
export function installPlan(f, count = 3, viewpoint) {
  const run = f.store.getRunSnapshot(f.p.id, f.job.id);
  saveFixturePlan(f.store, f.lease, { nodes: nodes(count, viewpoint), links: [], expectedRevision: null, baseCanonRevision: run.canon.revision });
}
export function candidate(f, text = '𠮷砂核对了旧日的名录。', extra = {}) {
  const run = f.store.getRunSnapshot(f.p.id, f.job.id);
  let context;
  if (run.job.planningMode === 'required') {
    if (run.job.kind === 'revision') {
      const plan = f.store.getRunPlan(f.p.id, f.job.id), planNodes = structuredClone(plan.nodes), chapter = run.job.startChapter + run.job.completedChapters;
      planNodes.find(n => n.id === `scene-${chapter}`).intent = '根据本次修订核对独立身份';
      prepareFixtureActors(f.store, f.lease, { nodes: planNodes, links: plan.links, expectedRevision: plan.revision, baseCanonRevision: run.canon.revision });
    } else prepareFixtureActors(f.store, f.lease);
    context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } }); assert.equal(context.ready, true);
  }
  return f.store.saveCandidate(f.lease, { text, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash, ...(context ? { contextId: context.id } : {}), ...extra });
}
export function scope(f, operation = 'review', extra = {}) {
  const run = f.store.getRunSnapshot(f.p.id, f.job.id), plan = f.store.getRunPlan(f.p.id, f.job.id);
  const c = run.job.candidateId ? f.store.getCandidate(f.p.id, run.job.candidateId) : null;
  return f.store.beginCanonReadScope(f.lease, { operation, chapter: run.job.startChapter + run.job.completedChapters,
    canonRevision: run.canon.revision, policyHash: run.project.policyHash, planRevision: plan?.revision ?? null,
    candidateId: c?.id ?? null, candidateTextHash: c?.textHash ?? null, seed: [], inputHash: hashText('trusted host network fixture input'),
    ...(operation === 'review' ? { checkKind: 'state' } : {}), ...extra });
}
export const read = (f, s, query = {}, callId = 'network-read') => f.store.readCanon(f.lease, s.id, { callId, view: 'network', ...query });
export const manifest = (f, s) => f.store.getCanonReadManifest(f.p.id, s.id);
export const records = (f, revision) => f.store.getStoryNetwork(f.p.id, revision).records;
export const temporal = (f, revision) => new TemporalPersistence(f.db).load(f.p.id, revision ?? f.store.getRunSnapshot(f.p.id, f.job.id).canon.revision);
export const report = (f, c, kind, delta, extra = {}) => ({ projectId: f.p.id, candidateId: c.id, kind, status: 'pass',
  textHash: c.textHash, baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, issues: [], summary: '独立机制测试的确定性报告。',
  ...(kind === 'state' ? { proposedDelta: delta } : {}), ...extra });
export const submit = (f, c, delta, s) => f.store.recordCheck(f.lease, report(f, c, 'state', delta), s?.id);
export function accept(f, c, delta = envelope(), s) {
  f.store.recordCheck(f.lease, report(f, c, 'continuity'));
  submit(f, c, delta, s);
  return f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: `accept:${c.id}` });
}
export function seed(f, withScope = false) {
  const quote = '医生沈澄把带缺口的铜钥匙交给同名邮差沈澄。';
  const c = candidate(f, `𠮷砂在门外停步。${quote}第一响时，𠮷砂误以为医生仍拿着钥匙。`), evidence = [span(c, quote)];
  const support = { kind: 'operation-result', index: 0 };
  const state = { version: 2, operations: [{ op: 'assert', key: 'belief', activate: false, evidence: [span(c)], content: {
    entry: { id: 'believed-custody', layer: 'belief', holder: '@network:observer', subject: '铜钥匙的保管人', value: '医生仍拿着铜钥匙。', evidence },
    nature: 'state', time: { kind: 'point', frame, at: 1, expression: '第一响', evidence: [span(c)] },
    about: { kind: 'point', frame, at: 1, expression: '第一响的钥匙位置', evidence: [span(c)] },
  } }] };
  const delta = envelope([
    create(c, 'doctor', entity('沈澄', 'person', { description: '医生，与同名邮差是两个独立的人。' }), quote),
    create(c, 'courier', entity('沈澄', 'person', { description: '邮差，与同名医生是两个独立的人。' }), quote),
    create(c, 'observer', entity('𠮷砂')), create(c, 'key', entity('带缺口的铜钥匙', 'item'), quote),
    create(c, 'handoff', entity('第一响交接', 'event'), quote),
    create(c, 'line', { kind: 'storyline', storylineType: 'mystery', name: '钥匙去向', summary: '核对交接记录与认知落差。', participants: [fresh('doctor'), fresh('courier')] }, quote),
    create(c, 'belief-link', { kind: 'relation', from: fresh('doctor'), to: fresh('key'), predicate: '持有', support }),
    create(c, 'seed-line', { kind: 'progress', storyline: fresh('line'), events: [fresh('handoff')], activity: 'seed', summary: '钥匙归属疑问出现。', support }),
  ], state), s = withScope ? scope(f) : undefined;
  accept(f, c, delta, s);
  const all = records(f), find = predicate => { const r = all.find(predicate); assert.ok(r); return r; };
  return { c, quote, delta, scope: s, rows: all, doctor: find(r => r.content.description?.startsWith('医生')),
    courier: find(r => r.content.description?.startsWith('邮差')), observer: find(r => r.content.name === '𠮷砂'),
    key: find(r => r.content.entityType === 'item'), line: find(r => r.content.kind === 'storyline'),
    link: find(r => r.content.kind === 'relation'), assertion: temporal(f).assertions[0] };
}
export function revision(f, chapter = 2) {
  const job = f.store.createRevisionJob(f.p.id, { chapter, expectedCandidateId: f.store.getAcceptedChapter(f.p.id, chapter).candidateId,
    instruction: '校正邮差的旧称，保持两个沈澄独立。' });
  return { ...f, job, lease: f.store.claimJob(f.p.id, job.id) };
}
