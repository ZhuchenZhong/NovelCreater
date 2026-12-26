import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSceneContext } from '../dist/narrative/context.js';
import { validateNarrativePlan } from '../dist/narrative/planning.js';
import { applyTemporalDelta, applyTemporalEffect } from '../dist/temporal/domain.js';
import { scopedHistory } from '../dist/canon/history.js';

// Deliberately conflicting slot, display name and stable identity. Neither word
// matching nor time exclusion can accidentally make these examples pass.
function fixture(temporal = false) {
  const projectId = 'identity-context';
  const passages = ['医生沈澄记得药柜第三格的暗号。', '邮差沈澄记得渡口木箱的暗号。', '旧记录只写沈澄记得另一个暗号。'];
  const holders = ['network-doctor', 'network-courier', '沈澄'];
  const entries = passages.map((value, i) => ({ id: `knowledge-${i}`, layer: 'knowledge', subject: '沈澄', holder: holders[i], value,
    evidence: [{ revisionId: `source-${i}`, start: 0, end: [...value].length, quote: value }] }));
  const frame = { worldId: '渡口', axisId: '清晨', coordinateSystem: '第一晨为1，逐晨递增' };
  const base = (id, kind, parentId) => ({ id, kind, parentId, order: 0, title: '核对暗号', intent: '核对各自记忆' });
  const scene = { ...base('scene', 'scene', 'chapter'), storyTime: 2, intendedChange: '确认木箱暗号',
    actors: [{ id: 'network-doctor', desire: '找出自己的木箱', identity: { kind: 'entity', target: { id: 'network-courier', version: 1, hash: 'a'.repeat(64) } } }],
    viewpoint: 'network-doctor', requiredMemoryIds: [], ...(temporal ? { timeFrame: frame, requiredAssertions: [] } : {}) };
  const input = { projectId, sceneId: scene.id, actorIdentityMode: 'stable-v1',
    plan: { id: 'plan', projectId, revision: 1, createdAgainstCanonRevision: 1, links: [], nodes: [base('book', 'book', null), base('volume', 'volume', 'book'),
      { ...base('chapter', 'chapter', 'volume'), chapter: 2, targetCharacters: 2500 }, scene] },
    memory: { projectId, canonRevision: 1, items: entries.map(entry => ({ entry, entityIds: [entry.holder], availableFromChapter: 1, dependsOn: [] })) },
    contract: '原创同名人物验证材料，不能把另一人的认知当作当前视角已知。', budget: { maxUnits: 20000, reservedUnits: 500 },
    resolveSource: revisionId => {
      const index = entries.findIndex(entry => entry.evidence[0].revisionId === revisionId);
      return index < 0 ? undefined : { projectId, revisionId, chapter: 1, accepted: true, text: passages[index] };
    } };
  if (temporal) {
    const initial = { assertions: [], bindings: [], axes: [] };
    const effect = applyTemporalDelta(initial, { version: 2, operations: entries.map((entry, i) => ({ op: 'assert', key: `k${i}`, activate: true,
      content: { entry, nature: 'state', time: { kind: 'ongoing', frame, from: 1, through: 3, expression: '第一晨至第三晨均记得', evidence: entry.evidence } }, evidence: entry.evidence })) }, 'accepted', { revision: 0, entries: [] });
    input.temporal = applyTemporalEffect(initial, effect);
  }
  return { input, scene, entries, passages };
}
const selectedEntries = result => { const body = JSON.parse(result.text); return body.declarations ? body.declarations.map(item => item.entry) : body.claimed; };

for (const temporal of [false, true]) {
  test(`${temporal ? 'temporal' : 'active'} stable scene follows the bound identity, not slot spelling or a homonym`, () => {
    const f = fixture(temporal), result = compileSceneContext(f.input);
    assert.equal(result.ready, true); assert.equal(result.manifest.version, 'scene-context-v3');
    assert.deepEqual(selectedEntries(result).map(entry => entry.id), ['knowledge-1']);
    assert.deepEqual(result.manifest.actorBindings, [{ actorId: 'network-doctor', entityId: 'network-courier' }]);
    const authorActor = f.scene.actors[0], writerActor = JSON.parse(result.text).planned.path.at(-1).actors[0];
    assert.deepEqual(writerActor, { id: authorActor.id, desire: authorActor.desire, entityId: 'network-courier' });
    assert.equal(result.text.includes(authorActor.identity.target.hash), false); assert.equal(result.text.includes('"target"'), temporal);
    assert.ok(result.manifest.omitted.some(item => item.reason === 'OTHER_KNOWLEDGE_HOLDER'));
    authorActor.identity = { kind: 'unbound', reason: 'new' };
    const unbound = compileSceneContext(f.input); assert.equal(unbound.ready, true); assert.deepEqual(selectedEntries(unbound), []);
    assert.equal(unbound.text.includes('"reason":"new"'), false);
    if (temporal) f.scene.requiredAssertions = [result.manifest.selected[0].assertion];
    else f.scene.requiredMemoryIds = ['knowledge-1'];
    const required = compileSceneContext(f.input); assert.equal(required.ready, false); assert.equal(required.text, null);
    assert.ok(required.manifest.blockers.some(item => item.reason.includes('OTHER_KNOWLEDGE_HOLDER')));
  });
}

test('stable history tools match the compiler, including external narration and unresolved actors', () => {
  const f = fixture(true), audience = { kind: 'scenes', sceneIds: [f.scene.id] }, query = { callId: 'read', view: 'history' };
  const search = () => scopedHistory(f.input.temporal, f.entries, query, audience, [f.scene], 'stable-v1').found.items.map(item => item.interpretation.content.entry.id).sort();
  assert.deepEqual(search(), ['knowledge-1']);
  f.scene.actors.push({ id: 'doctor-slot', desire: '保管药柜', identity: { kind: 'entity', target: { id: 'network-doctor', version: 1, hash: 'b'.repeat(64) } } });
  assert.deepEqual(search(), ['knowledge-1'], 'Other participants do not become the selected viewpoint.');
  f.scene.viewpoint = null; assert.deepEqual(search(), ['knowledge-0', 'knowledge-1']);
  assert.deepEqual(selectedEntries(compileSceneContext(f.input)).map(entry => entry.id).sort(), search());
  f.scene.actors.forEach(actor => { actor.identity = { kind: 'unbound', reason: 'unresolved' }; });
  assert.deepEqual(search(), []);
});

test('historical scene recipes retain original slot-based semantics while stable compilation refuses missing decisions', () => {
  for (const temporal of [false, true]) {
    const f = fixture(temporal); delete f.scene.actors[0].identity;
    assert.throws(() => compileSceneContext(f.input), error => error.code === 'ACTOR_IDENTITY_REQUIRED');
    delete f.input.actorIdentityMode;
    const legacy = compileSceneContext(f.input);
    assert.equal(legacy.manifest.version, temporal ? 'scene-context-v2' : 'scene-context-v1');
    assert.deepEqual(selectedEntries(legacy).map(entry => entry.id), ['knowledge-0']); assert.equal(Object.hasOwn(legacy.manifest, 'actorBindings'), false);
  }
});

test('plan actor identity rejects authority injection, ambiguous shapes and invalid exact targets', () => {
  for (const identity of [
    { kind: 'entity', target: { id: 'network-courier', version: 1, hash: 'a'.repeat(64) }, reason: 'I guessed' },
    { kind: 'unbound', reason: 'new', target: { id: 'network-courier', version: 1, hash: 'a'.repeat(64) } },
    { kind: 'unbound', reason: 'unknown' },
    { kind: 'entity', target: { id: 'network-courier', version: 0, hash: 'a'.repeat(64) } },
    { kind: 'entity', target: { id: 'network-courier', version: 1, hash: 'a'.repeat(64), projectId: 'foreign' } },
  ]) {
    const f = fixture(); f.scene.actors[0].identity = identity;
    assert.throws(() => validateNarrativePlan(f.input.plan, f.input.projectId), error => error.code === 'INVALID_NARRATIVE_PLAN');
  }
});
