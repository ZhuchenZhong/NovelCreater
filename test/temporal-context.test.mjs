import assert from 'node:assert/strict';
import test from 'node:test';
import { hashText } from '../dist/core/domain.js';
import { applyTemporalDelta, applyTemporalEffect, interpretationHash } from '../dist/temporal/domain.js';
import { compileSceneContext, codePointMeter, contextDependencies, hashNarrativeValue, narrativeDependencyId, validateNarrativePlan } from '../dist/narrative/index.js';

// Original annotated Chinese sources: tests of selection/provenance, not prose quality.
const projectId = 'time-context';
const frame = { worldId: '渡口', axisId: '钟响', coordinateSystem: '钟响落定的序位；不是日历日的午夜' };
const texts = new Map([
  ['first', '第三响至第四响，𠮷砂一直保管铜钥匙。'],
  ['handoff', '第三响至第五响交接前，钥匙一直由𠮷砂保管。第五响落定，她交给辛午；辛午一直保管到第七响前。'],
  ['letter', '第七响𠮷砂才收到信，得知第三响库门被打开；第八响她仍记得这消息。'],
  ['other', '旁证有待核定。'],
  ['revision', '勘误：第三响至第五响，她保管的其实是银钥匙。'],
]);
const span = (revisionId, quote = texts.get(revisionId)) => {
  const start = [...texts.get(revisionId).slice(0, texts.get(revisionId).indexOf(quote))].length;
  return { revisionId, start, end: start + [...quote].length, quote };
};
const evidence = source => [span(source)];
const time = (kind = 'ongoing', values = { from: 3, through: 4 }, source = 'first', axis = frame) => ({ kind, frame: structuredClone(axis), ...values, expression: texts.get(source), evidence: evidence(source) });
const content = (value = '𠮷砂保管铜钥匙', period = time(), source = 'first', entry = {}, extra = {}) => ({
  entry: { id: 'key', layer: 'fact', subject: '𠮷砂', value, evidence: evidence(source), ...entry }, nature: 'state', time: period, ...extra,
});
const target = i => ({ assertionId: i.assertionId, interpretationVersion: i.interpretationVersion, interpretationHash: i.interpretationHash });
const mid = i => `${i.assertionId}@${i.interpretationVersion}`;
const empty = () => ({ assertions: [], bindings: [], axes: [] });
const assertOp = (key, data, source = 'first', activate = true) => ({ op: 'assert', key, content: data, evidence: evidence(source), activate });
function fixture() {
  let state = empty(), canon = { revision: 0, entries: [] };
  const apply = (candidateId, ...operations) => {
    const effect = applyTemporalDelta(state, { version: 2, operations }, candidateId, canon);
    state = applyTemporalEffect(state, effect);
    const entries = new Map(canon.entries.map(entry => [entry.id, entry]));
    for (const removal of effect.projection.remove) entries.delete(removal.id);
    for (const entry of effect.projection.upsert) entries.set(entry.id, entry);
    canon = { revision: canon.revision + 1, entries: [...entries.values()] }; return effect.interpretations;
  };
  const [old] = apply('first', assertOp('old', content()));
  const prefix = structuredClone(state);
  const ended = { op: 'end', target: target(old), until: 5, reason: '第五响交接，早文与后文均明确支持此前持续保管。', evidence: evidence('handoff') };
  apply('handoff', ended, assertOp('new', content('辛午保管铜钥匙', time('interval', { from: 5, until: 7 }, 'handoff'), 'handoff'), 'handoff'));
  const oldNow = state.assertions.find(i => i.assertionId === old.assertionId);
  const base = (id, kind, parentId, order = 0) => ({ id, kind, parentId, order, title: '核对钥匙', intent: '找出原物去向' });
  const input = (at = 4, selectedState = state) => ({
    projectId, sceneId: 'scene', plan: { id: 'plan', projectId, revision: 1, createdAgainstCanonRevision: 0, links: [], nodes: [
      base('book', 'book', null), base('volume', 'volume', 'book'),
      { ...base('chapter', 'chapter', 'volume'), chapter: 4, targetCharacters: 2500 },
      { ...base('scene', 'scene', 'chapter'), storyTime: at, timeFrame: structuredClone(frame), requiredMemoryIds: [], requiredAssertions: [],
        actors: [{ id: '𠮷砂', desire: '取回钥匙' }], viewpoint: '𠮷砂', intendedChange: '确认保管人' },
    ] }, memory: { projectId, canonRevision: canon.revision, items: canon.entries.map(entry => ({ entry, entityIds: [entry.subject], availableFromChapter: 2, dependsOn: [] })) },
    temporal: structuredClone(selectedState), contract: '原创中文渡口故事；依原文区分各人获知时间。', budget: { maxUnits: 20000, reservedUnits: 300 },
    resolveSource: revisionId => texts.has(revisionId) ? { projectId, revisionId, chapter: revisionId === 'first' ? 1 : revisionId === 'letter' ? 3 : 2, accepted: true, text: texts.get(revisionId) } : undefined,
  });
  return { apply, input, old, oldNow, prefix, get state() { return state; }, get canon() { return canon; } };
}
const scene = input => input.plan.nodes[3];
const declarations = result => JSON.parse(result.text).declarations;
const errorCode = (run, code) => assert.throws(run, error => error?.code === code);

test('day 3 to 5 to flashback 4 recovers old same-ID state while the active value stays new', () => {
  const f = fixture(), earlier = compileSceneContext(f.input(3, f.prefix)), handoff = compileSceneContext(f.input(5)), flashback = compileSceneContext(f.input(4));
  assert.equal(f.canon.entries[0].value, '辛午保管铜钥匙');
  assert.equal(declarations(earlier)[0].entry.value, '𠮷砂保管铜钥匙');
  assert.equal(declarations(handoff)[0].entry.value, '辛午保管铜钥匙');
  assert.equal(declarations(flashback)[0].entry.value, '𠮷砂保管铜钥匙');
  assert.equal(flashback.manifest.version, 'scene-context-v2');
  assert.deepEqual(flashback.manifest.selected[0].assertion, target(f.oldNow));
  assert.equal(flashback.manifest.selected[0].entryHash, hashNarrativeValue(f.oldNow));
  assert.deepEqual(flashback.manifest.sourceReads.map(s => s.revisionId), ['first', 'handoff']);
  assert.equal(JSON.stringify(flashback).includes('辛午保管铜钥匙'), false);
});

test('knowledge acquired at 7 about event 3 cannot become character knowledge at 4', () => {
  const f = fixture();
  f.apply('letter', assertOp('knows', content('得知第三响库门被打开', time('ongoing', { from: 7, through: 8 }, 'letter'), 'letter',
    { id: 'door-knowledge', layer: 'knowledge', holder: '𠮷砂' }, { about: time('point', { at: 3 }, 'letter') }), 'letter'));
  const item = f.state.assertions.find(i => i.content.entry.id === 'door-knowledge');
  const early = compileSceneContext(f.input(4)), late = compileSceneContext(f.input(7));
  assert.equal(early.manifest.omitted.find(i => i.id === mid(item)).reason, 'OUTSIDE_STORY_TIME');
  assert.equal(declarations(early).some(i => i.entry.layer === 'knowledge'), false);
  const known = declarations(late).find(i => i.entry.layer === 'knowledge');
  assert.equal(known.time.from, 7); assert.equal(known.about.at, 3);
  const stranger = f.input(7); scene(stranger).actors = [{ id: '辛午', desire: '守住库门' }]; scene(stranger).viewpoint = '辛午';
  assert.equal(compileSceneContext(stranger).manifest.omitted.find(i => i.id === mid(item)).reason, 'OTHER_KNOWLEDGE_HOLDER');
});

test('unknown end is not infinity, and earlier narration prefixes cannot borrow the later endpoint', () => {
  const f = fixture(), early = f.input(4.5, f.prefix), late = f.input(4.5);
  const a = compileSceneContext(early), b = compileSceneContext(late);
  assert.equal(a.manifest.selected.length, 0); assert.equal(a.manifest.omitted[0].reason, 'UNCERTAIN_TIME');
  assert.equal(declarations(b)[0].time.until, 5);
  assert.equal(JSON.stringify(a).includes('第五响交接'), false);
  scene(early).requiredAssertions = [target(f.old)];
  assert.equal(compileSceneContext(early).manifest.blockers[0].reason, 'UNCERTAIN_TIME');
});

test('revision prefix uses its own interpretation and exact source scope, never official newer sources', () => {
  const f = fixture(), original = structuredClone(f.state);
  f.apply('revision', { op: 'amend', target: target(f.oldNow), content: content('𠮷砂保管银钥匙', time('interval', { from: 3, until: 5 }, 'revision'), 'revision'), reason: '修正物件认定。', evidence: evidence('revision') });
  const input = f.input(4, original); input.plan.revision = 2; input.plan.createdAgainstCanonRevision = 3; input.memory.canonRevision = 2;
  input.revisionScope = { kind: 'revision', scopeId: 'branch', targetChapter: 3, originalChapterCount: 4, officialCanonRevision: 3, officialPlanRevision: 2, workingCanonRevision: 2, planRevision: 2 };
  const resolve = input.resolveSource; input.resolveSource = id => { const value = resolve(id); return value && { ...value, scopeId: 'branch' }; };
  scene(input).requiredAssertions = [target(f.oldNow)];
  const result = compileSceneContext(input); assert.equal(result.ready, true);
  assert.equal(declarations(result)[0].entry.value, '𠮷砂保管铜钥匙');
  assert.equal(JSON.stringify(result).includes('银钥匙'), false);
  input.resolveSource = resolve;
  assert.equal(compileSceneContext(input).manifest.blockers[0].reason, 'INVALID_EVIDENCE');
});

test('required targets bind version and hash; active entry IDs or stale interpretations cannot substitute', () => {
  const f = fixture();
  for (const wanted of [target(f.old), { ...target(f.oldNow), interpretationHash: '0'.repeat(64) }]) {
    const input = f.input(); scene(input).requiredAssertions = [wanted];
    const result = compileSceneContext(input); assert.equal(result.ready, false); assert.equal(result.manifest.blockers[0].reason, 'STALE_TEMPORAL_TARGET');
  }
  const missing = f.input(); scene(missing).requiredAssertions = [{ ...target(f.oldNow), assertionId: 'absent' }];
  assert.equal(compileSceneContext(missing).manifest.blockers[0].reason, 'MISSING_ASSERTION');
  const byEntry = f.input(); scene(byEntry).requiredMemoryIds = ['key'];
  errorCode(() => compileSceneContext(byEntry), 'INVALID_NARRATIVE_PLAN');
});

test('all evidence categories contribute to source reads and source-to-assertion dependency edges', () => {
  const f = fixture(), input = f.input(); scene(input).requiredAssertions = [target(f.oldNow)];
  const result = compileSceneContext(input), read = result.manifest.selected[0];
  assert.ok(read.evidence.some(s => s.revisionId === 'handoff')); assert.ok(read.evidence.some(s => s.revisionId === 'first'));
  const graph = contextDependencies(result.manifest, { id: 'consumer', projectId, kind: 'chapter' });
  for (const revisionId of ['first', 'handoff']) assert.ok(graph.edges.some(e => e.from === narrativeDependencyId('source', revisionId) && e.to === narrativeDependencyId('memory', mid(f.oldNow))));
  const original = input.resolveSource;
  input.resolveSource = id => id === 'handoff' ? undefined : original(id);
  assert.equal(compileSceneContext(input).manifest.blockers[0].reason, 'INVALID_EVIDENCE');
});

test('retracted, incomparable, unannotated and future narration sources are explicit exclusions', () => {
  const f = fixture();
  f.apply('other', assertOp('unknown', content('保管期不明', { kind: 'unknown', expression: '旁证未能定位', evidence: evidence('other') }, 'other', { id: 'unknown' }), 'other'),
    assertOp('unannotated', content('未标注时间', { kind: 'unannotated' }, 'other', { id: 'unannotated' }), 'other'),
    assertOp('elsewhere', content('异界的钥匙', time('point', { at: 4 }, 'other', { ...frame, worldId: '镜中' }), 'other', { id: 'elsewhere' }), 'other'));
  f.apply('revision', { op: 'retract', target: target(f.oldNow), reason: '原认定撤回。', evidence: evidence('revision') });
  const result = compileSceneContext(f.input());
  const reasons = Object.fromEntries(f.state.assertions.map(i => [i.content.entry.id, result.manifest.omitted.find(o => o.id === mid(i))?.reason]));
  assert.equal(result.manifest.omitted.find(o => o.id === mid(f.state.assertions.find(i => i.assertionId === f.old.assertionId))).reason, 'RETRACTED_ASSERTION');
  assert.equal(reasons.unknown, 'UNCERTAIN_TIME'); assert.equal(reasons.unannotated, 'UNCERTAIN_TIME'); assert.equal(reasons.elsewhere, 'INCOMPARABLE_TIME');
  const fresh = fixture(), input = fresh.input(); scene(input).requiredAssertions = [target(fresh.oldNow)];
  const resolve = input.resolveSource; input.resolveSource = id => ({ ...resolve(id), chapter: 4 });
  assert.equal(compileSceneContext(input).manifest.blockers[0].reason, 'FUTURE_CHAPTER');
});

test('different assertions sharing one logical ID both survive selection, without a last-write winner', () => {
  const f = fixture();
  f.apply('other', assertOp('rival', content('另一份记录称铜钥匙在柜内', time('point', { at: 4 }, 'other'), 'other'), 'other', false));
  const result = compileSceneContext(f.input());
  assert.equal(declarations(result).length, 2); assert.deepEqual(declarations(result).map(i => i.entry.id), ['key', 'key']);
  assert.equal(new Set(result.manifest.selected.map(i => i.id)).size, 2);
});

test('exact whole-package budget includes Unicode sources and required declaration envelopes', () => {
  const f = fixture(), input = f.input(); scene(input).requiredAssertions = [target(f.oldNow)];
  input.budget.maxOptionalCandidates = 0;
  const complete = compileSceneContext(input), size = codePointMeter.count(complete.text);
  assert.equal(complete.manifest.budget.usedUnits, size); assert.equal(complete.manifest.textHash, hashText(complete.text));
  input.budget.maxUnits = size + input.budget.reservedUnits;
  assert.equal(compileSceneContext(input).text, complete.text);
  input.budget.maxUnits--;
  const blocked = compileSceneContext(input); assert.equal(blocked.ready, false); assert.equal(blocked.text, null);
  assert.equal(blocked.manifest.blockers[0].reason, 'REQUIRED_CONTEXT_OVER_BUDGET');
});

test('legacy unannotated projection is counted only; no temporal scope can silently use legacy scene format', () => {
  const f = fixture(), input = f.input(); input.memory.items.push({ entry: { id: 'legacy-secret', value: '不得当成确定历史' } });
  const result = compileSceneContext(input);
  assert.equal(JSON.parse(result.text).unannotatedLegacyCount, 1); assert.equal(result.text.includes('不得当成确定历史'), false);
  delete scene(input).timeFrame; delete scene(input).requiredAssertions;
  errorCode(() => compileSceneContext(input), 'TEMPORAL_FRAME_REQUIRED');
  const blank = f.input(2.5, empty()); blank.memory.items = []; delete scene(blank).timeFrame; delete scene(blank).requiredAssertions;
  const legacy = compileSceneContext(blank); assert.equal(legacy.manifest.version, 'scene-context-v1');
  assert.equal(JSON.parse(legacy.text).planned.path.at(-1).storyTime, 2.5);
  const withoutTemporal = { ...blank }; delete withoutTemporal.temporal;
  assert.equal(compileSceneContext(withoutTemporal).text, legacy.text);
});

test('plan validation preserves fractional coordinates, rejects malformed targets, and never orders separate axes', () => {
  const f = fixture(), input = f.input(2.5); validateNarrativePlan(input.plan, projectId);
  for (const change of [s => s.requiredAssertions = [target(f.oldNow), target(f.oldNow)], s => s.requiredAssertions = [{ ...target(f.oldNow), surprise: true }],
    s => s.storyTime = Number.MAX_SAFE_INTEGER + 1, s => s.timeFrame = { worldId: '渡口', axisId: '钟响' }]) {
    const plan = structuredClone(input.plan); change(plan.nodes[3]); errorCode(() => validateNarrativePlan(plan, projectId), 'INVALID_NARRATIVE_PLAN');
  }
  input.plan.nodes.push({ ...scene(input), id: 'elsewhere', order: 1, storyTime: 1, timeFrame: { ...frame, axisId: '旅人自身经历' } });
  input.plan.links.push({ from: 'scene', to: 'elsewhere', relation: 'causes' }); validateNarrativePlan(input.plan, projectId);
});

test('mutating resolvers cannot alter frozen interpretation or plan inputs', () => {
  const f = fixture(), input = f.input(); scene(input).requiredAssertions = [target(f.oldNow)];
  const resolve = input.resolveSource;
  input.resolveSource = id => { input.temporal.assertions[0].content.entry.value = '回调污染'; scene(input).storyTime = 99; return resolve(id); };
  const result = compileSceneContext(input); assert.equal(result.ready, true); assert.equal(result.text.includes('回调污染'), false); assert.equal(result.manifest.point.at, 4);
});

test('4000 unmatched declarations retain reason totals but only 128 omission detail samples', () => {
  const f = fixture(), input = f.input(), template = structuredClone(f.old), assertions = [];
  for (let index = 0; index < 4000; index++) {
    const { interpretationHash: _oldHash, ...item } = template;
    item.assertionId = `assertion-many-${String(index).padStart(5, '0')}`;
    item.content = content('另一个时间位置的状态', time('point', { at: 100 + index }));
    assertions.push({ ...item, interpretationHash: interpretationHash(item) });
  }
  input.temporal = { assertions, bindings: [], axes: [structuredClone(frame)] };
  const result = compileSceneContext(input);
  assert.equal(result.ready, true); assert.equal(result.manifest.selected.length, 0);
  assert.equal(result.manifest.omitted.length, 128);
  assert.deepEqual(result.manifest.omissionSummary, { total: 4000, counts: { OUTSIDE_STORY_TIME: 4000 }, detailsTruncated: true });
  assert.ok([...JSON.stringify(result.manifest)].length < 20000);
  assert.ok(codePointMeter.count(result.text) < 2500);
});
