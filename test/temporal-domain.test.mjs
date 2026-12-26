import assert from 'node:assert/strict';
import test from 'node:test';
import { DomainError, hashText } from '../dist/core/validation.js';
import {
  applyTemporalDelta, applyTemporalEffect, interpretationHash, isTemporalDelta,
  temporalRelation, validateTemporalDelta, validateTemporalInterpretation,
  validateTemporalPoint, validateTimeFrame,
} from '../dist/temporal/domain.js';

// Original, explicitly annotated material. These are domain/provenance tests,
// not autonomous time extraction, narrative judgement or literary evaluation.
const frame = { worldId: 'harbor', axisId: 'bell', coordinateSystem: '落定钟响序位；不是日历午夜' };
const sourceTexts = new Map([
  ['chapter-1', '𠮷砂自第三响至第四响一直保管铜钥匙。'],
  ['chapter-2', '第三响到第五响交接前，钥匙一直由𠮷砂保管。第五响落定，𠮷砂将铜钥匙交给辛午；辛午持续保管至第七响前。'],
  ['chapter-3', '原记录有误。那段时间她保管的是银钥匙，铜钥匙仍在柜内。'],
  ['chapter-4', '第七响她收到描述第三响交接的信；第八响仍记得信中内容。'],
]);
const span = (revisionId = 'chapter-1', quote = sourceTexts.get(revisionId)) => {
  const source = sourceTexts.get(revisionId), start = [...source.slice(0, source.indexOf(quote))].length;
  return { revisionId, start, end: start + [...quote].length, quote };
};
const resolve = s => sourceTexts.has(s.revisionId) && [...sourceTexts.get(s.revisionId)].slice(s.start, s.end).join('') === s.quote;
const evidence = (source = 'chapter-1') => [span(source)];
const extent = (kind = 'ongoing', extra = {}, source = 'chapter-1') => ({
  kind, frame: structuredClone(frame), expression: '第三响至第四响有持续保管依据。', evidence: evidence(source),
  ...(kind === 'ongoing' ? { from: 3, through: 4 } : kind === 'interval' ? { from: 3, until: 5 } : kind === 'point' ? { at: 3 } : {}), ...extra,
});
const content = (options = {}) => ({
  entry: { id: 'copper-key-holder', layer: 'fact', subject: '铜钥匙', value: '𠮷砂持有', evidence: evidence(), ...(options.entry ?? {}) },
  nature: options.nature ?? 'state', time: options.time ?? extent(), ...(options.about ? { about: options.about } : {}),
});
const assertion = (key = 'initial', data = content(), activate = true, source = 'chapter-1') => ({ op: 'assert', key, content: data, activate, evidence: evidence(source) });
const delta = (...operations) => ({ version: 2, operations });
const empty = () => ({ assertions: [], bindings: [], axes: [] });
const canon = (entries = []) => ({ revision: 0, entries });
const target = item => ({ assertionId: item.assertionId, interpretationVersion: item.interpretationVersion, interpretationHash: item.interpretationHash });
const code = (fn, expected) => assert.throws(fn, error => error instanceof DomainError && error.code === expected, expected);
function updateCanon(before, effect) {
  const entries = new Map(before.entries.map(e => [e.id, structuredClone(e)]));
  for (const r of effect.projection.remove) entries.delete(r.id);
  for (const e of effect.projection.upsert) entries.set(e.id, structuredClone(e));
  return { revision: before.revision + 1, entries: [...entries.values()] };
}
function first(data = content(), activate = true, initialCanon = canon()) {
  const effect = applyTemporalDelta(empty(), delta(assertion('initial', data, activate)), 'chapter-1', initialCanon);
  return { effect, state: applyTemporalEffect(empty(), effect), canon: updateCanon(initialCanon, effect), item: effect.interpretations[0] };
}
const at = (value, otherFrame = frame) => ({ frame: structuredClone(otherFrame), at: value });
const end = (item, until = 5) => ({ op: 'end', target: target(item), until, reason: '第五响的交接结束旧持有；此前持续性由早文明确支持。', evidence: evidence('chapter-2') });
const amend = (item, data, source = 'chapter-3') => ({ op: 'amend', target: target(item), content: data, reason: '依新出处修正原解释，保留过去的读取记录。', evidence: evidence(source) });
const retract = item => ({ op: 'retract', target: target(item), reason: '原认定已被明确撤回，不自动恢复更早解释。', evidence: evidence('chapter-3') });

test('any own version is routed to strict versioned validation, never downgraded to legacy', () => {
  assert.equal(isTemporalDelta({ upsert: [], remove: [] }), false);
  assert.equal(isTemporalDelta(Object.create({ version: 2 })), false);
  assert.equal(isTemporalDelta(null), false);
  for (const version of [2, 3, undefined, null, '2']) assert.equal(isTemporalDelta({ version }), true);
  for (const value of [{ version: 3, operations: [] }, { version: undefined, operations: [] }, { version: 2, operations: [], upsert: [] }, { version: 2 }]) code(() => validateTemporalDelta(value, resolve), 'INVALID_DELTA');
  validateTemporalDelta(delta(), resolve);
});

test('entry, operation, time and about each resolve exact allowed Unicode source spans', () => {
  const input = delta(assertion('known', content({ entry: { layer: 'knowledge', holder: '𠮷砂' }, time: extent('ongoing', { from: 7, through: 8 }, 'chapter-4'), about: extent('point', { at: 3 }, 'chapter-2') }), true, 'chapter-4'));
  const seen = [];
  validateTemporalDelta(input, s => { seen.push(s.revisionId); return resolve(s); });
  assert.deepEqual(new Set(seen), new Set(['chapter-1', 'chapter-2', 'chapter-4']));
  for (const mutate of [d => d.operations[0].evidence[0].start++, d => d.operations[0].content.entry.evidence[0].end++, d => d.operations[0].content.time.evidence[0].revisionId = 'foreign', d => d.operations[0].content.about.evidence[0].quote = '不存在的原文']) {
    const broken = structuredClone(input); mutate(broken); code(() => validateTemporalDelta(broken, resolve), 'INVALID_EVIDENCE');
  }
  code(() => validateTemporalDelta(input, () => { throw new Error('private source failure'); }), 'INVALID_EVIDENCE');
  code(() => validateTemporalDelta(delta({ ...assertion(), evidence: [] }), resolve), 'INVALID_EVIDENCE');
});

test('strict time shapes preserve fractional ordinals and reject illegal fields or unsafe numbers', () => {
  validateTimeFrame(frame); validateTemporalPoint(at(2.5));
  assert.equal(temporalRelation(extent('point', { at: 2.5 }), at(2.5)), 'match');
  for (const value of [NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, '3']) code(() => validateTemporalPoint(at(value)), 'INVALID_TEMPORAL_POINT');
  code(() => validateTimeFrame({ ...frame, axisId: 'two axes' }), 'INVALID_TIME_FRAME');
  for (const time of [extent('point', { until: 5 }), extent('interval', { from: 5, until: 5 }), extent('ongoing', { from: 5, through: 4 }), { kind: 'unknown', frame, expression: '日期不明', evidence: evidence() }, { kind: 'unannotated', expression: '自动补日期' }, { kind: 'uncertain', expression: '冬后春前', evidence: evidence(), frame: undefined }]) code(() => validateTemporalDelta(delta(assertion('bad', content({ time }))), resolve), 'INVALID_DELTA');
  validateTemporalDelta(delta(assertion('single', content({ time: extent('ongoing', { from: 2.5, through: 2.5 }) }))), resolve);
});

test('plans, rules and personal knowledge cannot be relabelled as observed factual events', () => {
  validateTemporalDelta(delta(assertion('rule', content({ nature: 'rule', entry: { layer: 'rule' }, time: extent('timeless') }))), resolve);
  validateTemporalDelta(delta(assertion('plan', content({ nature: 'intention', entry: { layer: 'plan' }, time: extent('point', { at: 6 }) }))), resolve);
  validateTemporalDelta(delta(assertion('event', content({ nature: 'event', time: extent('point') }))), resolve);
  for (const data of [content({ time: extent('timeless') }), content({ nature: 'rule', time: extent('timeless') }), content({ nature: 'event' }), content({ nature: 'state', entry: { layer: 'plan' } }), content({ nature: 'event', entry: { layer: 'knowledge', holder: '𠮷砂' }, time: extent('point') })]) code(() => validateTemporalDelta(delta(assertion('invalid', data)), resolve), 'INVALID_DELTA');
});

test('a point, half-open interval and observed ongoing span have different boundary behavior', () => {
  assert.equal(temporalRelation(extent('point'), at(3)), 'match');
  assert.equal(temporalRelation(extent('point'), at(4)), 'outside');
  assert.deepEqual([2.5, 3, 4, 5].map(t => temporalRelation(extent('interval'), at(t))), ['outside', 'match', 'match', 'outside']);
  assert.deepEqual([2.5, 3, 4, 5, 500].map(t => temporalRelation(extent(), at(t))), ['outside', 'match', 'match', 'uncertain', 'uncertain']);
});

test('unknown, unannotated and unresolved expressions remain explicit and never become timeless', () => {
  for (const time of [{ kind: 'unannotated' }, { kind: 'unknown', expression: '他不记得是哪一年。', evidence: evidence() }, { kind: 'uncertain', expression: '入冬之后启程之前', evidence: evidence() }, { kind: 'uncertain', frame, expression: '只有汛期没有时刻', evidence: evidence() }]) assert.equal(temporalRelation(time, at(300)), 'uncertain');
  assert.equal(temporalRelation(extent('timeless'), at(300)), 'match');
});

test('world, axis and coordinate definition must all match before numerical comparison', () => {
  for (const other of [{ ...frame, worldId: 'other-world' }, { ...frame, axisId: 'other-clock' }, { ...frame, coordinateSystem: 'hours-since-landing' }]) {
    for (const time of [extent('point'), extent('interval'), extent('ongoing'), extent('timeless'), { kind: 'uncertain', frame, expression: '有疑问', evidence: evidence() }]) assert.equal(temporalRelation(time, at(3, other)), 'incomparable');
  }
});

test('knowledge acquisition time is independent of the earlier event it describes', () => {
  const data = content({ entry: { layer: 'knowledge', holder: '𠮷砂' }, time: extent('ongoing', { from: 7, through: 8 }, 'chapter-4'), about: extent('point', { at: 3 }, 'chapter-2') });
  const setup = first(data);
  assert.equal(temporalRelation(setup.item.content.time, at(4)), 'outside');
  assert.equal(temporalRelation(setup.item.content.time, at(8)), 'match');
  assert.equal(temporalRelation(setup.item.content.about, at(3)), 'match');
  assert.equal(setup.item.content.entry.holder, '𠮷砂');
});

test('ending old and asserting new states on the same entry retains history independent of operation order', () => {
  const setup = first(), oldCopy = structuredClone(setup.state);
  const next = assertion('next-holder', content({ entry: { value: '辛午持有', evidence: evidence('chapter-2') }, time: extent('interval', { from: 5, until: 7 }, 'chapter-2') }), true, 'chapter-2');
  const effect = applyTemporalDelta(setup.state, delta(end(setup.item), next), 'chapter-2', setup.canon);
  const reversed = applyTemporalDelta(setup.state, delta(next, end(setup.item)), 'chapter-2', setup.canon);
  assert.deepEqual(effect, reversed);
  assert.equal(effect.projection.remove.length, 0); assert.equal(effect.projection.upsert.length, 1);
  const state = applyTemporalEffect(setup.state, effect), old = state.assertions.find(a => a.assertionId === setup.item.assertionId), newer = state.assertions.find(a => a.assertionId !== setup.item.assertionId);
  assert.equal(old.interpretationVersion, 2); assert.equal(newer.interpretationVersion, 1);
  assert.equal(temporalRelation(old.content.time, at(4)), 'match'); assert.equal(temporalRelation(old.content.time, at(6)), 'outside'); assert.equal(temporalRelation(newer.content.time, at(6)), 'match');
  assert.equal(temporalRelation(setup.item.content.time, at(6)), 'uncertain', 'earlier prefix never gains the future end boundary');
  assert.deepEqual(setup.state, oldCopy);
  assert.deepEqual(state.bindings, [{ entryId: 'copper-key-holder', assertionId: newer.assertionId }]);
});

test('assertion IDs depend on host candidate and local key, while overlapping assertions stay distinct', () => {
  const operations = delta(assertion('a', content({ time: extent('interval') }), false), assertion('b', content({ time: extent('interval') }), false));
  const effect = applyTemporalDelta(empty(), operations, 'chapter-1', canon());
  assert.equal(effect.interpretations.length, 2); assert.deepEqual(effect.bindingChanges, []); assert.deepEqual(effect.projection, { upsert: [], remove: [] });
  assert.deepEqual(effect.interpretations.map(a => temporalRelation(a.content.time, at(4))), ['match', 'match']);
  assert.ok(effect.interpretations.some(a => a.assertionId === `assertion-${hashText(JSON.stringify(['chapter-1', 'a']))}`));
  const changedCandidate = applyTemporalDelta(empty(), operations, 'chapter-2', canon());
  assert.notEqual(effect.interpretations[0].assertionId, changedCandidate.interpretations[0].assertionId);
});

test('duplicate keys, duplicate updates and multiple activations cannot hide last-write-wins', () => {
  const setup = first();
  for (const value of [delta(assertion('same'), assertion('same')), delta(assertion('a'), assertion('b')), delta(end(setup.item), retract(setup.item))]) code(() => validateTemporalDelta(value, resolve), 'INVALID_DELTA');
  code(() => validateTemporalDelta(delta({ ...assertion(), activate: 1 }), resolve), 'INVALID_DELTA');
});

test('operation budget is enforced by the domain even without provider JSON schema', () => {
  const operations = Array.from({ length: 256 }, (_, index) => assertion(`source-${index}`, content(), false));
  validateTemporalDelta(delta(...operations), resolve);
  code(() => validateTemporalDelta(delta(...operations, assertion('overflow', content(), false)), resolve), 'INVALID_DELTA');
});

test('precise CAS rejects stale versions, stale content hashes, unknown targets and repeated assertion IDs', () => {
  const setup = first();
  for (const patch of [{ interpretationVersion: 2 }, { interpretationHash: 'f'.repeat(64) }]) code(() => applyTemporalDelta(setup.state, delta({ ...end(setup.item), target: { ...target(setup.item), ...patch } }), 'chapter-2', setup.canon), 'STALE_TEMPORAL_TARGET');
  code(() => applyTemporalDelta(setup.state, delta({ ...end(setup.item), target: { ...target(setup.item), assertionId: 'other-branch' } }), 'chapter-2', setup.canon), 'UNKNOWN_TEMPORAL_ASSERTION');
  code(() => applyTemporalDelta(setup.state, delta(assertion()), 'chapter-1', setup.canon), 'TEMPORAL_ASSERTION_EXISTS');
});

test('normal end must follow all observed support; corrections require explicit amend', () => {
  const setup = first();
  for (const until of [3, 4]) code(() => applyTemporalDelta(setup.state, delta(end(setup.item, until)), 'chapter-2', setup.canon), 'TEMPORAL_END_CONFLICT');
  const observedOnly = first(content({ time: extent('point') }));
  code(() => applyTemporalDelta(observedOnly.state, delta(end(observedOnly.item)), 'chapter-2', observedOnly.canon), 'TEMPORAL_END_REQUIRES_ONGOING');
  const corrected = applyTemporalDelta(setup.state, delta(amend(setup.item, content({ time: extent('interval', { from: 3, until: 4 }) }))), 'chapter-3', setup.canon);
  assert.equal(corrected.interpretations[0].operation, 'amend');
  assert.equal(temporalRelation(corrected.interpretations[0].content.time, at(4)), 'outside');
});

test('ending composes old and boundary evidence without duplicate ranges', () => {
  const setup = first();
  const operation = end(setup.item); operation.evidence.unshift(span());
  const effect = applyTemporalDelta(setup.state, delta(operation), 'chapter-2', setup.canon), item = effect.interpretations[0];
  assert.deepEqual(item.content.time.evidence.map(s => s.revisionId), ['chapter-1', 'chapter-2']);
  assert.equal(item.content.time.expression, `${setup.item.content.time.expression}\n${operation.reason}`);
  assert.deepEqual(effect.projection.remove[0].evidence, operation.evidence);
  applyTemporalEffect(setup.state, effect);
});

test('amending a historical unbound assertion cannot overwrite the newer active entry', () => {
  const setup = first();
  const replacement = applyTemporalDelta(setup.state, delta(assertion('later', content({ entry: { value: '辛午持有' }, time: extent('interval', { from: 5, until: 7 }) }))), 'chapter-2', setup.canon);
  const state = applyTemporalEffect(setup.state, replacement), activeCanon = updateCanon(setup.canon, replacement);
  const correction = applyTemporalDelta(state, delta(amend(setup.item, content({ entry: { value: '𠮷砂仅代管，不属于她' } }))), 'chapter-3', activeCanon);
  assert.deepEqual(correction.projection, { upsert: [], remove: [] }); assert.deepEqual(correction.bindingChanges, []);
  assert.equal(applyTemporalEffect(state, correction).bindings[0].assertionId, replacement.interpretations[0].assertionId);
});

test('ending an unbound historical assertion leaves a same-entry current binding alone', () => {
  const setup = first();
  const replacement = applyTemporalDelta(setup.state, delta(assertion('later', content({ entry: { value: '辛午持有' } }))), 'chapter-2', setup.canon);
  const state = applyTemporalEffect(setup.state, replacement), activeCanon = updateCanon(setup.canon, replacement);
  const effect = applyTemporalDelta(state, delta(end(setup.item)), 'chapter-3', activeCanon);
  assert.deepEqual(effect.projection, { upsert: [], remove: [] }); assert.deepEqual(effect.bindingChanges, []);
  assert.deepEqual(applyTemporalEffect(state, effect).bindings, state.bindings);
});

test('the removal reason belongs to the actually bound assertion, not another retired same-entry assertion', () => {
  const setup = first();
  const historical = applyTemporalDelta(setup.state, delta(assertion('unbound', content(), false)), 'chapter-2', setup.canon);
  const state = applyTemporalEffect(setup.state, historical);
  const firstEnd = end(setup.item), otherEnd = { ...end(historical.interpretations[0]), reason: '另一条从未活动的声明结束。' };
  const effect = applyTemporalDelta(state, delta(firstEnd, otherEnd), 'chapter-3', setup.canon);
  assert.equal(effect.projection.remove[0].reason, firstEnd.reason);
});

test('retract preserves original content; explicit amendment restores history without reactivating it', () => {
  const setup = first();
  const withdrawn = applyTemporalDelta(setup.state, delta(retract(setup.item)), 'chapter-3', setup.canon);
  const item = withdrawn.interpretations[0], state = applyTemporalEffect(setup.state, withdrawn), activeCanon = updateCanon(setup.canon, withdrawn);
  assert.equal(item.status, 'retracted'); assert.deepEqual(item.content, setup.item.content); assert.deepEqual(state.bindings, []);
  for (const operation of [end(item), retract(item)]) code(() => applyTemporalDelta(state, delta(operation), 'chapter-4', activeCanon), 'TEMPORAL_ASSERTION_RETRACTED');
  const restored = applyTemporalDelta(state, delta(amend(item, content())), 'chapter-4', activeCanon);
  assert.equal(restored.interpretations[0].status, 'asserted'); assert.equal(restored.interpretations[0].interpretationVersion, 3);
  assert.deepEqual(restored.projection, { upsert: [], remove: [] }); assert.deepEqual(restored.bindingChanges, []);
  assert.deepEqual(applyTemporalEffect(state, restored).bindings, []);
});

test('amendment retains entry identity; an active assertion cannot overwrite a conflicting legacy identity', () => {
  const setup = first();
  for (const entry of [{ id: 'other' }, { subject: '银钥匙' }, { layer: 'reader' }]) code(() => applyTemporalDelta(setup.state, delta(amend(setup.item, content({ entry }))), 'chapter-3', setup.canon), 'CANON_IDENTITY_CONFLICT');
  const know = first(content({ entry: { layer: 'knowledge', holder: '𠮷砂' } }));
  code(() => applyTemporalDelta(know.state, delta(amend(know.item, content({ entry: { layer: 'knowledge', holder: '辛午' } }))), 'chapter-3', know.canon), 'CANON_IDENTITY_CONFLICT');
  const legacy = canon([content({ entry: { subject: '其他物品' } }).entry]);
  code(() => applyTemporalDelta(empty(), delta(assertion()), 'chapter-1', legacy), 'CANON_IDENTITY_CONFLICT');
});

test('axis definitions remain reserved after amendments and retractions', () => {
  const setup = first();
  const otherFrame = { ...frame, axisId: 'traveler-sequence', coordinateSystem: '人物经历序，不与岸钟换算' };
  const correction = applyTemporalDelta(setup.state, delta(amend(setup.item, content({ time: extent('point', { frame: otherFrame, at: 2.5 }) }))), 'chapter-3', setup.canon);
  const state = applyTemporalEffect(setup.state, correction), activeCanon = updateCanon(setup.canon, correction);
  assert.equal(state.axes.length, 2); assert.deepEqual(correction.axes, [otherFrame]);
  const withdrawal = applyTemporalDelta(state, delta(retract(correction.interpretations[0])), 'chapter-4', activeCanon);
  const withdrawnState = applyTemporalEffect(state, withdrawal), withdrawnCanon = updateCanon(activeCanon, withdrawal);
  code(() => applyTemporalDelta(withdrawnState, delta(assertion('redefined', content({ time: extent('point', { frame: { ...frame, coordinateSystem: '改为公历日期' } }) }))), 'chapter-5', withdrawnCanon), 'TEMPORAL_AXIS_CONFLICT');
});

test('interpretation hash ignores key insertion order but binds exact values, provenance and previous version', () => {
  const setup = first(), { interpretationHash: digest, ...body } = setup.item;
  assert.equal(interpretationHash(Object.fromEntries(Object.entries(body).reverse())), digest);
  const altered = structuredClone(body); altered.content.entry.value += ' '; assert.notEqual(interpretationHash(altered), digest);
  validateTemporalInterpretation(setup.item, resolve);
  const wrong = structuredClone(setup.item); wrong.content.time.through = 4.5;
  code(() => validateTemporalInterpretation(wrong, resolve), 'INVALID_TEMPORAL_INTERPRETATION');
});

test('state and effect outputs are detached from caller mutations', () => {
  const input = delta(assertion()), state = empty(), snapshot = canon();
  const effect = applyTemporalDelta(state, input, 'chapter-1', snapshot);
  input.operations[0].content.entry.value = 'mutated'; input.operations[0].evidence[0].quote = 'bad';
  assert.equal(effect.interpretations[0].content.entry.value, '𠮷砂持有');
  const result = applyTemporalEffect(state, effect); effect.interpretations[0].content.entry.value = 'later mutation';
  assert.equal(result.assertions[0].content.entry.value, '𠮷砂持有'); assert.deepEqual(state, empty()); assert.deepEqual(snapshot, canon());
});

test('replayed effects reject tampered hashes, stale previous targets and unsupported reactivation', () => {
  const setup = first();
  const effect = applyTemporalDelta(setup.state, delta(end(setup.item)), 'chapter-2', setup.canon);
  const wrongHash = structuredClone(effect); wrongHash.interpretations[0].reason = 'tampered'; code(() => applyTemporalEffect(setup.state, wrongHash), 'INVALID_TEMPORAL_INTERPRETATION');
  const wrongPrevious = structuredClone(effect), item = wrongPrevious.interpretations[0]; item.previous.interpretationHash = 'f'.repeat(64); const { interpretationHash: _, ...body } = item; item.interpretationHash = interpretationHash(body);
  code(() => applyTemporalEffect(setup.state, wrongPrevious), 'STALE_TEMPORAL_TARGET');
  const withdrawn = applyTemporalDelta(setup.state, delta(retract(setup.item)), 'chapter-3', setup.canon), state = applyTemporalEffect(setup.state, withdrawn);
  const restored = applyTemporalDelta(state, delta(amend(withdrawn.interpretations[0], content())), 'chapter-4', updateCanon(setup.canon, withdrawn));
  restored.bindingChanges.push({ entryId: 'copper-key-holder', assertionId: setup.item.assertionId });
  code(() => applyTemporalEffect(state, restored), 'INVALID_TEMPORAL_EFFECT');
});

test('replayed retraction cannot secretly replace withdrawn content even with a recomputed hash', () => {
  const setup = first(), effect = applyTemporalDelta(setup.state, delta(retract(setup.item)), 'chapter-3', setup.canon);
  const item = effect.interpretations[0]; item.content.entry.value = '新的假历史'; const { interpretationHash: _, ...body } = item; item.interpretationHash = interpretationHash(body);
  code(() => applyTemporalEffect(setup.state, effect), 'INVALID_TEMPORAL_EFFECT');
});

test('a mismatched canon binding is rejected before a new proposal can disguise it', () => {
  const setup = first(), wrong = structuredClone(setup.canon); wrong.entries[0].value = '未经声明的覆盖';
  code(() => applyTemporalDelta(setup.state, delta(), 'chapter-2', wrong), 'INVALID_TEMPORAL_STATE');
  const invalidState = structuredClone(setup.state); invalidState.bindings[0].assertionId = 'missing';
  code(() => applyTemporalDelta(invalidState, delta(), 'chapter-2', setup.canon), 'INVALID_TEMPORAL_STATE');
});
