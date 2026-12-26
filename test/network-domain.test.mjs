import assert from 'node:assert/strict';
import test from 'node:test';
import { Value } from 'typebox/value';
import { DomainError, hashText } from '../dist/core/validation.js';
import { validateDelta } from '../dist/core/domain.js';
import { applyTemporalDelta, applyTemporalEffect } from '../dist/temporal/domain.js';
import {
  applyNetworkDelta, applyNetworkEffect, deriveNetworkSupport, isStoryStateDelta, networkRecordHash,
  normalizeStoryState, unwrapStateDelta, validateNetworkRecord, validateStoryStateDelta,
} from '../dist/network/domain.js';
import { storyStateDeltaSchema } from '../dist/network/schema.js';

// Original prose with explicit annotations. These tests exercise identity, provenance,
// revision and bookkeeping contracts; they do not measure extraction or literary quality.
const texts = new Map([
  ['c1', '𠮷桥诊所的沈澄把铜钥匙交给同名的邮差沈澄。两人当面签了字。'],
  ['c2', '第二响，邮差沈澄把铜钥匙交回诊所。段舟误以为鹭生就是医生沈澄。'],
  ['c3', '第三响，乔亭当众承认鹭生是自己的笔名。段舟没有在场，仍以为鹭生是医生。'],
  ['c4', '第四响，大家又谈起找信的事，却没有新增线索，也没有改变决定。'],
  ['c9', '第九章的档案员补录了第一响交钥匙的旧记录。这不是再次交接。'],
]);
const span = (revisionId = 'c1', quote = texts.get(revisionId)) => {
  const text = texts.get(revisionId), at = text.indexOf(quote), start = [...text.slice(0, at)].length;
  assert.ok(at >= 0); return { revisionId, start, end: start + [...quote].length, quote };
};
const evidence = (candidate = 'c1') => [span(candidate)];
const resolver = s => texts.has(s.revisionId) && [...texts.get(s.revisionId)].slice(s.start, s.end).join('') === s.quote;
const emptyNetwork = () => ({ records: [] });
const emptyTime = () => ({ assertions: [], bindings: [], axes: [] });
const frame = { worldId: 'bridge', axisId: 'bell', coordinateSystem: '明确落定的钟响序位，非日历午夜' };
const target = r => ({ id: r.id, version: r.version, hash: r.hash });
const temporalTarget = r => ({ assertionId: r.assertionId, interpretationVersion: r.interpretationVersion, interpretationHash: r.interpretationHash });
const newRef = key => ({ kind: 'new', key });
const existing = r => ({ kind: 'existing', target: target(r) });
const supported = r => ({ kind: 'existing', target: temporalTarget(r) });
const operationResult = index => ({ kind: 'operation-result', index });
const entity = (name = '沈澄', entityType = 'person', extra = {}) => ({ kind: 'entity', entityType, name, aliases: [], description: '文本中的独立叙事对象。', identity: 'established', ...extra });
const storyline = (participants = []) => ({ kind: 'storyline', storylineType: 'mystery', name: '寻找旧信', summary: '弄清旧信由谁寄出。', participants });
const relation = (support = operationResult(0), from = newRef('doctor'), to = newRef('postman')) => ({ kind: 'relation', from, to, predicate: '将铜钥匙交给', support });
const progress = (activity = 'advance', support = operationResult(0), story = newRef('thread'), events = [newRef('handover')]) => ({
  kind: 'progress', storyline: story, events, activity, summary: '登记本次故事事项。', support,
  ...(['advance', 'payoff'].includes(activity) ? { change: '钥匙已交接，新的行动条件出现。' } : {}),
  ...(['defer', 'withdraw', 'open-ended'].includes(activity) ? { reason: '原文明确说明处理方式。' } : {}),
});
const create = (key, content, candidate = 'c1') => ({ op: 'create', key, content, evidence: evidence(candidate) });
const amend = (r, content, candidate = 'c2') => ({ op: 'amend', target: target(r), content, reason: '纠正同一条记录的解释。', evidence: evidence(candidate) });
const retract = (r, candidate = 'c2') => ({ op: 'retract', target: target(r), reason: '原认定有误，撤回但保留历史。', evidence: evidence(candidate) });
const temporalAssertion = (candidate = 'c1', extra = {}) => ({ op: 'assert', key: 'handover', activate: false, evidence: evidence(candidate), content: {
  entry: { id: 'handover-entry', layer: 'fact', subject: '铜钥匙交接', value: '医生把钥匙交给邮差。', evidence: evidence(candidate), ...(extra.entry ?? {}) },
  nature: extra.nature ?? 'event', time: extra.time ?? { kind: 'point', frame, at: 1, expression: '第一响交接。', evidence: evidence(candidate) },
} });
const td = (...operations) => ({ version: 2, operations });
const v3 = (operations = [], state = { upsert: [], remove: [] }) => ({ version: 3, state, network: { operations } });
const err = (fn, code) => assert.throws(fn, e => e instanceof DomainError && (!code || e.code === code), code);
function timeContext(delta = td(temporalAssertion()), candidate = 'c1', before = emptyTime()) {
  const effect = applyTemporalDelta(before, delta, candidate, { revision: 0, entries: [] });
  return { before, after: applyTemporalEffect(before, effect), delta, effect };
}
const noTime = () => ({ before: emptyTime(), after: emptyTime(), delta: { upsert: [], remove: [] } });
function seed(extra = [], context = timeContext()) {
  const input = v3([create('doctor', entity('沈澄', 'person', { description: '诊所医生。' })), create('postman', entity('沈澄', 'person', { description: '邮差；不是医生。' })),
    create('handover', entity('第一响交钥匙', 'event')), create('thread', storyline([newRef('doctor'), newRef('postman')])), ...extra], context.delta);
  const effect = applyNetworkDelta(emptyNetwork(), input.network, 'c1', 1, context), state = applyNetworkEffect(emptyNetwork(), effect);
  const byKey = key => state.records.find(r => r.id === `network-${hashText(JSON.stringify(['c1', key]))}`);
  return { state, effect, input, context, doctor: byKey('doctor'), postman: byKey('postman'), event: byKey('handover'), thread: byKey('thread') };
}
function rehash(item) { const { hash, ...body } = item; return { ...body, hash: networkRecordHash(body) }; }

test('v3 routing rejects damaged envelopes; raw v1/v2 are unchanged', () => {
  for (const input of [v3(), v3([], td())]) { assert.equal(isStoryStateDelta(input), true); validateDelta(input, resolver); assert.equal(unwrapStateDelta(input), input.state); }
  for (const input of [{ upsert: [], remove: [] }, td()]) { assert.equal(isStoryStateDelta(input), false); assert.equal(unwrapStateDelta(input), input); validateDelta(input, resolver); }
  for (const bad of [{ ...v3(), version: 4 }, { ...v3(), version: undefined }, { ...v3(), extra: true }, { version: 3, state: td() }, v3([], v3())]) err(() => validateDelta(bad, resolver), 'INVALID_DELTA');
});

test('strict network shapes and Unicode evidence are source-checked, with schema agreement', () => {
  const input = v3([create('doctor', entity('𠮷砂'))]);
  validateStoryStateDelta(input, resolver); assert.equal(Value.Check(storyStateDeltaSchema, input), true);
  for (const mutate of [d => d.network.operations[0].content.name = ' ', d => d.network.operations[0].content.aliases = Array(17).fill('别名'),
    d => d.network.operations[0].content.name = '𠮷'.repeat(257), d => d.network.operations[0].content.identity = 'certain',
    d => d.network.operations[0].content.extra = true, d => d.network.operations[0].content.description = '',
    d => d.network.operations[0].content.customType = '冒充扩展字段', d => d.network.operations[0].key = '有 空格']) {
    const bad = structuredClone(input); mutate(bad); err(() => validateStoryStateDelta(bad, resolver), 'INVALID_DELTA');
    assert.equal(Value.Check(storyStateDeltaSchema, bad), false);
  }
  const badSpan = structuredClone(input); badSpan.network.operations[0].evidence[0].start++; err(() => validateStoryStateDelta(badSpan, resolver), 'INVALID_EVIDENCE');
  const foreign = structuredClone(input); foreign.network.operations[0].evidence[0].revisionId = 'other-project'; err(() => validateStoryStateDelta(foreign, resolver), 'INVALID_EVIDENCE');
  err(() => validateStoryStateDelta(input, () => { throw new Error('private storage detail'); }), 'INVALID_EVIDENCE');
  validateStoryStateDelta(v3([create('custom', entity('誓契', 'custom', { customType: '具有法律效力的誓契' }))]), resolver);
});

test('network operation limit is 128; duplicate keys/targets and empty evidence fail', () => {
  validateStoryStateDelta(v3(Array.from({ length: 128 }, (_, i) => create(`key${i}`, entity()))), resolver);
  err(() => validateStoryStateDelta(v3(Array.from({ length: 129 }, (_, i) => create(`key${i}`, entity()))), resolver), 'INVALID_DELTA');
  err(() => validateStoryStateDelta(v3([create('same', entity()), create('same', entity())]), resolver), 'INVALID_DELTA');
  err(() => validateStoryStateDelta(v3([{ ...create('one', entity()), evidence: [] }]), resolver), 'INVALID_EVIDENCE');
  const s = seed(); err(() => validateStoryStateDelta(v3([retract(s.doctor), amend(s.doctor, entity())]), resolver), 'INVALID_DELTA');
});

test('two same-named people receive distinct stable IDs; aliases never cause automatic merging', () => {
  const s = seed([create('unresolved', entity('鹭生', 'person', { aliases: ['沈澄'], identity: 'unresolved' }))]);
  assert.notEqual(s.doctor.id, s.postman.id); assert.equal(s.state.records.filter(r => r.content.name === '沈澄').length, 2);
  assert.equal(s.state.records.length, 5); assert.equal(s.state.records.find(r => r.content.name === '鹭生').content.identity, 'unresolved');
  assert.deepEqual(applyNetworkDelta(emptyNetwork(), s.input.network, 'c1', 1, s.context), s.effect);
});

test('forward references resolve by create key and expected kind; they never fall back to a name', () => {
  const operations = [create('edge', relation()), create('thread', storyline([newRef('doctor')])), create('doctor', entity()), create('postman', entity())];
  const effect = applyNetworkDelta(emptyNetwork(), { operations }, 'c1', 1, timeContext());
  assert.equal(effect.records.find(r => r.content.kind === 'relation').content.from, effect.records.find(r => r.content.kind === 'entity').id);
  for (const ref of [newRef('沈澄'), newRef('thread')]) {
    const bad = structuredClone(operations); bad[0].content.from = ref; err(() => applyNetworkDelta(emptyNetwork(), { operations: bad }, 'c1', 1, timeContext()));
  }
});

test('directional multiple relations can coexist; one pair is not limited to one undirected edge', () => {
  const s = seed([create('edge1', relation()), create('edge2', { ...relation(operationResult(0), newRef('postman'), newRef('doctor')), predicate: '向其出具收条' })]);
  const edges = s.state.records.filter(r => r.content.kind === 'relation'); assert.equal(edges.length, 2);
  assert.equal(edges[0].content.from, edges[1].content.to); assert.equal(edges[0].content.to, edges[1].content.from);
  assert.equal(deriveNetworkSupport(edges[0], s.context.after).status, 'current');
  const bad = v3([create('edge', { ...relation(), layer: 'fact' })]); err(() => validateStoryStateDelta(bad, resolver), 'INVALID_DELTA');
});

test('existing object references bind exact current versions and hashes in the supplied prefix', () => {
  const s = seed(); const content = storyline([existing(s.doctor)]), context = { before: s.context.after, after: s.context.after, delta: td() };
  applyNetworkDelta(s.state, { operations: [create('new-thread', content, 'c2')] }, 'c2', 2, context);
  for (const change of [r => r.target.version++, r => r.target.hash = '0'.repeat(64), r => r.target.id = 'other-prefix']) {
    const bad = structuredClone(content); change(bad.participants[0]); err(() => applyNetworkDelta(s.state, { operations: [create('bad', bad, 'c2')] }, 'c2', 2, context));
  }
  err(() => applyNetworkDelta(emptyNetwork(), { operations: [create('bad', content, 'c2')] }, 'c2', 2, context), 'UNKNOWN_NETWORK_TARGET');
});

test('amend/retract CAS preserves immutable identity, source history and exact record hashes', () => {
  const s = seed(), input = structuredClone(s.state);
  const effect = applyNetworkDelta(s.state, { operations: [amend(s.doctor, { ...s.doctor.content, description: '补充诊所岗位。' })] }, 'c2', 2, noTime());
  const amended = effect.records[0]; assert.equal(amended.version, 2); assert.deepEqual(amended.previous, target(s.doctor)); validateNetworkRecord(amended, resolver);
  assert.deepEqual(s.state, input); const after = applyNetworkEffect(s.state, effect);
  err(() => applyNetworkDelta(after, { operations: [retract(s.doctor, 'c3')] }, 'c3', 3, noTime()), 'NETWORK_CAS_CONFLICT');
  err(() => applyNetworkDelta(s.state, { operations: [amend(s.doctor, entity('沈澄', 'item'))] }, 'c2', 2, noTime()), 'NETWORK_IDENTITY_CONFLICT');
  const removed = applyNetworkDelta(after, { operations: [retract(amended, 'c3')] }, 'c3', 3, noTime()).records[0];
  assert.equal(removed.status, 'retracted'); assert.deepEqual(removed.content, amended.content); assert.equal(removed.version, 3);
  const forged = structuredClone(amended); forged.content.name = '换名'; err(() => validateNetworkRecord(forged, resolver), 'INVALID_NETWORK_RECORD');
  const reordered = Object.fromEntries(Object.entries(amended).reverse()); validateNetworkRecord(reordered, resolver);
});

test('retracted entities cannot be new references, including same-delta retraction; explicit amendment can restore', () => {
  const s = seed(); const remove = applyNetworkDelta(s.state, { operations: [retract(s.doctor)] }, 'c2', 2, noTime());
  const after = applyNetworkEffect(s.state, remove), dead = after.records.find(r => r.id === s.doctor.id);
  err(() => applyNetworkDelta(after, { operations: [create('new', storyline([existing(dead)]), 'c3')] }, 'c3', 3, noTime()), 'INVALID_NETWORK_REFERENCE');
  err(() => applyNetworkDelta(s.state, { operations: [retract(s.doctor), create('new', storyline([existing(s.doctor)]), 'c2')] }, 'c2', 2, noTime()), 'INVALID_NETWORK_REFERENCE');
  err(() => applyNetworkDelta(after, { operations: [retract(dead, 'c3')] }, 'c3', 3, noTime()), 'NETWORK_ALREADY_RETRACTED');
  const restored = applyNetworkDelta(after, { operations: [amend(dead, dead.content, 'c3')] }, 'c3', 3, noTime()).records[0];
  assert.equal(restored.id, dead.id); assert.equal(restored.status, 'active'); assert.equal(restored.version, 3);
});

test('atomic restoration permits exact-before references regardless of operation order, but requires final active status', () => {
  const s = seed(), removal = applyNetworkDelta(s.state, { operations: [retract(s.doctor)] }, 'c2', 2, noTime());
  const before = applyNetworkEffect(s.state, removal), dead = removal.records[0];
  const context = { before: s.context.after, after: s.context.after, delta: td() };
  const links = [create('restored-thread', storyline([existing(dead)]), 'c3'),
    create('restored-edge', relation(supported(s.context.after.assertions[0]), existing(dead), existing(s.postman)), 'c3')];
  for (const operations of [[...links, amend(dead, dead.content, 'c3')], [amend(dead, dead.content, 'c3'), ...links]]) {
    const effect = applyNetworkDelta(before, { operations }, 'c3', 3, context), after = applyNetworkEffect(before, effect);
    assert.equal(after.records.find(r => r.id === dead.id).status, 'active');
    assert.equal(effect.records.find(r => r.content.kind === 'relation').content.from, dead.id);
    assert.deepEqual(effect.records.find(r => r.content.kind === 'storyline').content.participants, [dead.id]);
  }
  err(() => applyNetworkDelta(before, { operations: links }, 'c3', 3, context), 'INVALID_NETWORK_REFERENCE');
  const stale = structuredClone(links); stale[0].content.participants[0] = existing(s.doctor);
  err(() => applyNetworkDelta(before, { operations: [...stale, amend(dead, dead.content, 'c3')] }, 'c3', 3, context), 'NETWORK_CAS_CONFLICT');
});

test('every operation requires current candidate evidence, even when linking old factual support', () => {
  const s = seed(); err(() => applyNetworkDelta(s.state, { operations: [create('late', storyline(), 'c1')] }, 'c9', 9, noTime()), 'INVALID_EVIDENCE');
  const effect = applyNetworkDelta(s.state, { operations: [create('late', relation(supported(s.context.after.assertions[0]), existing(s.doctor), existing(s.postman)), 'c9')] }, 'c9', 9,
    { before: s.context.after, after: s.context.after, delta: td() });
  assert.equal(effect.records[0].recordedChapter, 9); assert.equal(deriveNetworkSupport(effect.records[0], s.context.after).interpretation.candidateId, 'c1');
});

test('reserved holder placeholders resolve only in v3 and only for entity creates', () => {
  const state = td(temporalAssertion('c2', { entry: { layer: 'belief', holder: '@network:observer' }, nature: 'state' }));
  const input = v3([create('observer', entity('段舟'), 'c2')], state), normalized = normalizeStoryState(input, 'c2', emptyNetwork());
  assert.equal(normalized.operations[0].content.entry.holder, `network-${hashText(JSON.stringify(['c2', 'observer']))}`);
  assert.equal(input.state.operations[0].content.entry.holder, '@network:observer');
  assert.equal(unwrapStateDelta(state), state); // old raw v2 is not normalized.
  const bad = structuredClone(input); bad.network.operations[0].content = storyline(); err(() => normalizeStoryState(bad, 'c2', emptyNetwork()), 'UNKNOWN_NETWORK_REFERENCE');
});

test('cognitive relationship support needs an actual entity holder; belief is never relabelled objective fact', () => {
  const state = td(temporalAssertion('c1', { entry: { layer: 'belief', holder: '@network:observer' }, nature: 'state' }));
  const input = v3([create('doctor', entity()), create('postman', entity()), create('observer', entity('段舟')), create('edge', relation())], state);
  const normalized = normalizeStoryState(input, 'c1', emptyNetwork()), context = timeContext(normalized);
  const effect = applyNetworkDelta(emptyNetwork(), input.network, 'c1', 1, context), edge = effect.records.find(r => r.content.kind === 'relation');
  const result = deriveNetworkSupport(edge, context.after); assert.equal(result.status, 'current'); assert.equal(result.interpretation.content.entry.layer, 'belief');
  assert.equal(result.interpretation.content.entry.holder, effect.records.find(r => r.content.name === '段舟').id);
  const badContext = timeContext(td(temporalAssertion('c1', { entry: { layer: 'belief', holder: '段舟' }, nature: 'state' })));
  err(() => applyNetworkDelta(emptyNetwork(), input.network, 'c1', 1, badContext), 'INVALID_NETWORK_HOLDER');
});

test('same-delta holder restoration is valid for new cognitive links while unlinked free-text holders stay compatible', () => {
  const s = seed(), removal = applyNetworkDelta(s.state, { operations: [retract(s.doctor)] }, 'c2', 2, noTime());
  const before = applyNetworkEffect(s.state, removal), dead = removal.records[0];
  const state = td(temporalAssertion('c3', { entry: { layer: 'belief', holder: dead.id }, nature: 'state' }));
  // Endpoints remain active, so the negative branch specifically tests the holder.
  const link = create('cognitive-edge', relation(operationResult(0), existing(s.postman), existing(s.event)), 'c3');
  const input = v3([link, amend(dead, dead.content, 'c3')], state);
  const normalized = normalizeStoryState(input, 'c3', before), context = timeContext(normalized, 'c3', s.context.after);
  assert.equal(normalized.operations[0].content.entry.holder, dead.id);
  const effect = applyNetworkDelta(before, input.network, 'c3', 3, context);
  assert.equal(deriveNetworkSupport(effect.records.find(r => r.content.kind === 'relation'), context.after).interpretation.content.entry.holder, dead.id);
  err(() => applyNetworkDelta(before, { operations: [link] }, 'c3', 3, context), 'INVALID_NETWORK_HOLDER');
  for (const holder of ['诊所的沈澄', dead.id]) {
    const unlinked = v3([], td(temporalAssertion('c3', { entry: { layer: 'belief', holder }, nature: 'state' })));
    assert.equal(normalizeStoryState(unlinked, 'c3', before).operations[0].content.entry.holder, holder);
    assert.deepEqual(applyNetworkDelta(before, unlinked.network, 'c3', 3, timeContext(unlinked.state, 'c3', s.context.after)), { records: [] });
  }
});

test('support operation-result uses the requested operation, not effect sort order, and cannot guess IDs', () => {
  const one = temporalAssertion(), two = { ...temporalAssertion(), key: 'other', content: { ...temporalAssertion().content, entry: { ...temporalAssertion().content.entry, id: 'other-entry' } } };
  const context = timeContext(td(one, two)); const s = seed([create('edge', relation(operationResult(1)))], context);
  assert.equal(s.state.records.find(r => r.content.kind === 'relation').content.support.assertionId, `assertion-${hashText(JSON.stringify(['c1', 'other']))}`);
  for (const index of [-1, 0.5, 256, Number.NaN]) err(() => validateStoryStateDelta(v3([create('bad', relation(operationResult(index)))]), resolver), 'INVALID_DELTA');
  err(() => seed([create('bad', relation(operationResult(2)))], context), 'INVALID_NETWORK_SUPPORT');
  err(() => seed([create('bad', relation(supported(context.after.assertions[0])))], context), 'UNKNOWN_NETWORK_SUPPORT');
  err(() => seed([create('bad', relation())], noTime()), 'INVALID_NETWORK_SUPPORT');
  const altered = structuredClone(context); altered.effect.interpretations[0].candidateId = 'other'; err(() => seed([create('bad', relation(operationResult(context.effect.interpretations[0].content.entry.id === one.content.entry.id ? 0 : 1)))], altered), 'INVALID_NETWORK_SUPPORT');
});

test('support correction, normal end and retraction explicitly invalidate old exact links without retargeting', () => {
  const initial = temporalAssertion('c1', { nature: 'state', time: { kind: 'ongoing', frame, from: 1, through: 1, expression: '第一响仍保管钥匙。', evidence: evidence() } });
  const s = seed([create('edge', relation())], timeContext(td(initial))), edge = s.state.records.find(r => r.content.kind === 'relation'), old = s.context.after.assertions[0];
  const ending = td({ op: 'end', target: temporalTarget(old), until: 2, reason: '第二响交回诊所。', evidence: evidence('c2') });
  const ended = timeContext(ending, 'c2', s.context.after); assert.equal(deriveNetworkSupport(edge, ended.after).status, 'stale');
  assert.deepEqual(edge.content.support, temporalTarget(old));
  const correction = td({ op: 'amend', target: temporalTarget(old), content: { ...old.content, time: { ...old.content.time, expression: '纠正原表达，仍只观察到第一响。' } }, reason: '纠错。', evidence: evidence('c2') });
  assert.equal(deriveNetworkSupport(edge, timeContext(correction, 'c2', s.context.after).after).status, 'stale');
  const withdrawal = timeContext(td({ op: 'retract', target: temporalTarget(old), reason: '撤回认定。', evidence: evidence('c2') }), 'c2', s.context.after);
  assert.equal(deriveNetworkSupport(edge, withdrawal.after).status, 'retracted'); assert.equal(deriveNetworkSupport(edge, emptyTime()).status, 'missing');
  err(() => applyNetworkDelta(s.state, { operations: [create('new', relation(supported(old), existing(s.doctor), existing(s.postman)), 'c2')] }, 'c2', 2, ended), 'INVALID_NETWORK_SUPPORT');
  err(() => applyNetworkDelta(s.state, { operations: [create('new', relation(operationResult(0), existing(s.doctor), existing(s.postman)), 'c2')] }, 'c2', 2, withdrawal), 'INVALID_NETWORK_SUPPORT');
});

test('payoff needs actual fact/reader state/event support; future plans, promises and guesses cannot settle a line', () => {
  seed([create('paid', progress('payoff'))]);
  seed([create('paid', progress('payoff'))], timeContext(td(temporalAssertion('c1', { entry: { layer: 'reader' } }))));
  for (const layer of ['plan', 'promise']) {
    const context = timeContext(td(temporalAssertion('c1', { entry: { layer }, nature: 'intention' })));
    err(() => seed([create('false-payoff', progress('payoff'))], context), 'INVALID_NETWORK_PAYOFF');
  }
  const input = v3([create('observer', entity('段舟')), create('thread', storyline()), create('paid', progress('payoff', operationResult(0), newRef('thread'), []))],
    td(temporalAssertion('c1', { entry: { layer: 'belief', holder: '@network:observer' }, nature: 'state' })));
  err(() => applyNetworkDelta(emptyNetwork(), input.network, 'c1', 1, timeContext(normalizeStoryState(input, 'c1', emptyNetwork()))), 'INVALID_NETWORK_PAYOFF');
});

test('progress mention does not carry change; advance/payoff/reasons are structurally explicit only', () => {
  for (const activity of ['seed', 'mention', 'advance', 'payoff', 'defer', 'withdraw', 'open-ended']) validateStoryStateDelta(v3([create('progress', progress(activity))]), resolver);
  for (const content of [{ ...progress('mention'), change: '仅靠字段硬说推进。' }, { ...progress('advance'), change: undefined },
    { ...progress('defer'), reason: '' }, { ...progress('mention'), revisitChapter: 5 }, { ...progress('defer'), revisitChapter: 2.5 }]) err(() => validateStoryStateDelta(v3([create('invalid', content)]), resolver), 'INVALID_DELTA');
  const s = seed([create('mention', progress('mention')), create('advance', progress('advance'))]);
  assert.equal(s.state.records.filter(r => r.content.kind === 'progress').length, 2);
});

test('same storyline/activity/exact support cannot be counted twice, including a later extraction chapter', () => {
  err(() => seed([create('first', progress()), create('second', progress())]), 'DUPLICATE_NETWORK_PROGRESS');
  const s = seed([create('first', progress())]);
  const late = create('late', progress('advance', supported(s.context.after.assertions[0]), existing(s.thread), [existing(s.event)]), 'c9');
  err(() => applyNetworkDelta(s.state, { operations: [late] }, 'c9', 9, { before: s.context.after, after: s.context.after, delta: td() }), 'DUPLICATE_NETWORK_PROGRESS');
  const revised = { ...late, content: { ...late.content, activity: 'mention' } }; delete revised.content.change;
  const result = applyNetworkDelta(s.state, { operations: [revised] }, 'c9', 9, { before: s.context.after, after: s.context.after, delta: td() });
  assert.equal(result.records[0].recordedChapter, 9); assert.equal(deriveNetworkSupport(result.records[0], s.context.after).interpretation.candidateId, 'c1');
});

test('retract-and-recreate cannot disguise the same evidence as another progress occurrence', () => {
  const s = seed([create('first', progress())]), old = s.state.records.find(r => r.content.kind === 'progress');
  const replacement = create('replacement', progress('advance', supported(s.context.after.assertions[0]), existing(s.thread), [existing(s.event)]), 'c2');
  const context = { before: s.context.after, after: s.context.after, delta: td() };
  err(() => applyNetworkDelta(s.state, { operations: [retract(old), replacement] }, 'c2', 2, context), 'DUPLICATE_NETWORK_PROGRESS');
  const removal = applyNetworkDelta(s.state, { operations: [retract(old)] }, 'c2', 2, context), deadState = applyNetworkEffect(s.state, removal);
  const later = { ...replacement, evidence: evidence('c3') };
  err(() => applyNetworkDelta(deadState, { operations: [later] }, 'c3', 3, context), 'DUPLICATE_NETWORK_PROGRESS');
  const restored = applyNetworkDelta(deadState, { operations: [amend(removal.records[0], later.content, 'c3')] }, 'c3', 3, context);
  assert.equal(restored.records[0].id, old.id); assert.equal(restored.records[0].version, 3);
});

test('progress event roles require event entities; arbitrary people or a storyline cannot masquerade as events', () => {
  for (const ref of [newRef('doctor'), newRef('thread')]) err(() => seed([create('bad', progress('advance', operationResult(0), newRef('thread'), [ref]))]), 'INVALID_NETWORK_REFERENCE');
  err(() => seed([create('bad', progress('advance', operationResult(0), newRef('doctor'), []))]), 'INVALID_NETWORK_REFERENCE');
});

test('effect replay preserves prefix isolation, rejects tampering and retains branch-local history', () => {
  const s = seed(), changed = applyNetworkDelta(s.state, { operations: [amend(s.doctor, { ...s.doctor.content, name: '沈澄（诊所）' })] }, 'c2', 2, noTime());
  const original = structuredClone(s.state), branch = applyNetworkEffect(s.state, changed);
  assert.deepEqual(s.state, original); assert.equal(branch.records.find(r => r.id === s.doctor.id).version, 2);
  assert.equal(s.state.records.find(r => r.id === s.doctor.id).version, 1);
  err(() => applyNetworkEffect(emptyNetwork(), changed), 'NETWORK_CAS_CONFLICT'); err(() => applyNetworkEffect(branch, changed), 'NETWORK_CAS_CONFLICT');
  err(() => applyNetworkEffect(s.state, { records: [changed.records[0], changed.records[0]] }), 'INVALID_NETWORK_EFFECT');
  const bad = structuredClone(changed); bad.records[0].content.description = '未重新绑定哈希。'; err(() => applyNetworkEffect(s.state, bad), 'INVALID_NETWORK_RECORD');
  const dead = applyNetworkDelta(s.state, { operations: [retract(s.doctor)] }, 'c2', 2, noTime()); dead.records[0].content.name = '撤回顺带篡改'; dead.records[0] = rehash(dead.records[0]);
  err(() => applyNetworkEffect(s.state, dead), 'INVALID_NETWORK_EFFECT');
});

test('record validation rejects unsafe versions, malformed previous chains and forged current evidence', () => {
  const item = seed().doctor;
  for (const mutate of [r => r.version = Number.MAX_SAFE_INTEGER + 1, r => r.recordedChapter = 0, r => r.previous = target(item),
    r => r.status = 'retracted', r => r.candidateId = 'c2', r => r.extra = true]) {
    const bad = structuredClone(item); mutate(bad); err(() => validateNetworkRecord(bad, resolver));
  }
  const exhausted = rehash({ ...item, version: Number.MAX_SAFE_INTEGER, operation: 'amend', previous: { ...target(item), version: Number.MAX_SAFE_INTEGER - 1 }, reason: '模拟耗尽的已校验版本链。' });
  err(() => applyNetworkDelta({ records: [exhausted] }, { operations: [amend(exhausted, exhausted.content)] }, 'c2', 2, noTime()));
});
