import assert from 'node:assert/strict';
import test from 'node:test';
import { Value } from 'typebox/value';
import { modelReviewSchema, strictReviewSchema } from '../dist/agent/review-schema.js';

const evidence = [{ revisionId: 'candidate', start: 0, end: 2, quote: '归还' }];
const frame = { worldId: '渡口', axisId: '钟', coordinateSystem: '钟响顺序' };
const located = { frame, expression: '第二声钟', evidence };
const temporalTarget = { assertionId: 'assertion', interpretationVersion: 1, interpretationHash: 'a'.repeat(64) };
const networkTarget = { id: 'object', version: 1, hash: 'b'.repeat(64) };
const reference = { kind: 'new', key: 'person' }, oldReference = { kind: 'existing', target: networkTarget };
const support = { kind: 'operation-result', index: 0 }, oldSupport = { kind: 'existing', target: temporalTarget };
const entry = { id: 'key', layer: 'fact', subject: '钥匙', value: '归还', evidence };
const legacy = { upsert: [entry], remove: [{ id: 'older', reason: '原文更正', evidence }] };
const report = proposedDelta => ({ status: 'pass', summary: '格式机制样本', issues: [], proposedDelta });
const envelope = (state, operations) => ({ version: 3, state, network: { operations } });
const entity = { kind: 'entity', entityType: 'person', name: '沈澄', aliases: [], description: '河工', identity: 'established' };
const extents = [
  { kind: 'unannotated' }, { kind: 'unknown', expression: '时刻不明', evidence },
  { kind: 'uncertain', expression: '也许在此前', evidence }, { kind: 'uncertain', ...located },
  { kind: 'point', ...located, at: 2.5 }, { kind: 'interval', ...located, from: -1, until: 2 },
  { kind: 'ongoing', ...located, from: 1, through: 2 }, { kind: 'timeless', ...located },
];
const temporalContent = time => ({ entry, nature: time.kind === 'timeless' ? 'rule' : 'event', time, about: { kind: 'point', ...located, at: -1 } });

test('compact advertisement includes explicit legal legacy, temporal and network variants', () => {
  const examples = [report(legacy)];
  for (const time of extents) {
    const content = temporalContent(time);
    for (const operation of [
      { op: 'assert', key: 'new', content, activate: false, evidence },
      { op: 'amend', target: temporalTarget, content, reason: '时间更正', evidence },
      { op: 'end', target: temporalTarget, until: 3, reason: '正常结束', evidence },
      { op: 'retract', target: temporalTarget, reason: '原认定错误', evidence },
    ]) { const state = { version: 2, operations: [operation] }; examples.push(report(state), report(envelope(state, []))); }
  }
  const progress = { kind: 'progress', storyline: reference, events: [oldReference], summary: '钥匙借还', support };
  const contents = [
    ...['person', 'item', 'event', 'place', 'organization', 'concept'].map(entityType => ({ ...entity, entityType })),
    { ...entity, entityType: 'custom', customType: '仪式', identity: 'unresolved' },
    ...['main', 'subplot', 'character-arc', 'mystery', 'custom'].map(storylineType => ({ kind: 'storyline', storylineType, name: '借还', summary: '交接', participants: [reference, oldReference] })),
    { kind: 'relation', from: reference, to: oldReference, predicate: '归还', support },
    { kind: 'relation', from: oldReference, to: reference, predicate: '归还', support: oldSupport },
    { ...progress, activity: 'mention' }, { ...progress, activity: 'mention', reason: '只提及' },
    { ...progress, activity: 'seed' }, { ...progress, activity: 'seed', change: '铺垫', reason: '旧疑问' },
    ...['advance', 'payoff'].flatMap(activity => [{ ...progress, activity, change: '钥匙归还' }, { ...progress, activity, change: '钥匙归还', reason: '物件交接' }]),
    { ...progress, activity: 'defer', reason: '渡口封闭' }, { ...progress, activity: 'defer', reason: '渡口封闭', change: '改日', revisitChapter: 8 },
    ...['withdraw', 'open-ended'].flatMap(activity => [{ ...progress, activity, reason: '保持开放' }, { ...progress, activity, reason: '保持开放', change: '不再追查' }]),
  ];
  for (const content of contents) for (const operation of [
    { op: 'create', key: 'new', content, evidence },
    { op: 'amend', target: networkTarget, content, reason: '更正', evidence },
    { op: 'retract', target: networkTarget, reason: '撤回', evidence },
  ]) examples.push(report(envelope(legacy, [operation])));
  examples.push({ status: 'unavailable', issues: [], summary: '' }, { status: 'fail', issues: [{ code: 'X', severity: 'major', message: '冲突', evidence }], summary: '存在问题' });
  for (const [index, example] of examples.entries()) {
    assert.equal(Value.Check(strictReviewSchema, example), true, `strict example ${index}`);
    assert.equal(Value.Check(modelReviewSchema, example), true, `model example ${index}`);
  }
  assert.equal(examples.length, 151);
});

test('compact grammar lists exact branch fields while host rejects their illegal combinations', () => {
  const point = { kind: 'point', ...located, at: 2 }, content = temporalContent(point);
  const invalid = [
    report({ version: 2, operations: [{ op: 'assert', key: 'a', target: temporalTarget, content, activate: true, evidence }] }),
    report({ version: 2, operations: [{ op: 'assert', key: 'a', content: temporalContent({ ...point, until: 4 }), activate: true, evidence }] }),
    report({ version: 2, operations: [{ op: 'assert', key: 'a', content: temporalContent({ kind: 'interval', ...located, from: 1 }), activate: true, evidence }] }),
    report(envelope(legacy, [{ op: 'create', key: 'a', target: networkTarget, content: entity, evidence }])),
    report(envelope(legacy, [{ op: 'create', key: 'a', content: { kind: 'progress', storyline: reference, events: [], summary: '推进', activity: 'advance', support }, evidence }])),
    report(envelope(legacy, [{ op: 'create', key: 'a', content: { kind: 'progress', storyline: reference, events: [], summary: '提及', activity: 'mention', change: '伪推进', support }, evidence }])),
    report(envelope(legacy, [{ op: 'create', key: 'a', content: { kind: 'progress', storyline: reference, events: [], summary: '延后', activity: 'defer', support }, evidence }])),
    report(envelope(legacy, [{ op: 'create', key: 'a', content: { kind: 'relation', from: { ...reference, target: networkTarget }, to: oldReference, predicate: '借出', support }, evidence }])),
  ];
  for (const [index, example] of invalid.entries()) {
    assert.equal(Value.Check(modelReviewSchema, example), true, `model structural superset ${index}`);
    assert.equal(Value.Check(strictReviewSchema, example), false, `strict rejects combination ${index}`);
  }
  const extra = report(envelope(legacy, [{ op: 'create', key: 'a', content: { ...entity, projectId: 'foreign' }, evidence }]));
  assert.equal(Value.Check(modelReviewSchema, extra), false); assert.equal(Value.Check(strictReviewSchema, extra), false);
  const json = JSON.stringify(modelReviewSchema);
  assert.match(json, /Use only fields of the selected variant/);
  assert.match(json, /op=assert: required op,key,content,activate,evidence/);
  assert.match(json, /activity=advance\|payoff: required/);
  assert.match(json, /kind=interval: required kind,frame,expression,evidence,from,until/);
  assert.equal(json.includes('"$ref"'), false);
  assert.ok(json.length < 30_000); assert.ok(json.length < JSON.stringify(strictReviewSchema).length * 0.3);
});
