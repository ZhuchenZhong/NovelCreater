import assert from 'node:assert/strict';
import test from 'node:test';
import { dependencyClosure, hashText } from '../dist/core/domain.js';
import {
  compileSceneContext, codePointMeter, contextDependencies, hashNarrativeValue,
  narrativeDependencyId, selectScenePlan, validateNarrativePlan,
} from '../dist/narrative/index.js';

// Original synthetic story fragments. These assertions test machinery, not literary quality.
const PROJECT = 'narrative-test';
const base = (id, parentId, kind, order = 0) => ({ id, parentId, kind, order, title: `计划 ${id}`, intent: '改变关系并留下可追溯的后果。' });
function makePlan(chapter = 3) {
  return {
    id: 'plan-1', projectId: PROJECT, revision: 2, createdAgainstCanonRevision: 1,
    nodes: [base('book', null, 'book'), base('volume', 'book', 'volume'),
      { ...base('chapter', 'volume', 'chapter'), chapter, targetCharacters: 2500 },
      { ...base('scene', 'chapter', 'scene'), storyTime: 20, actors: [{ id: '阿禾', desire: '找到迟到的同伴。' }], viewpoint: '阿禾', intendedChange: '确认对方去了哪里。', requiredMemoryIds: [] }],
    links: [],
  };
}
function setup() {
  const sources = new Map();
  const input = {
    projectId: PROJECT, plan: makePlan(), sceneId: 'scene',
    memory: { projectId: PROJECT, canonRevision: 4, items: [] },
    contract: '中文现实题材，克制、具体，变化来自人物选择。',
    budget: { maxUnits: 20000, reservedUnits: 300 },
    resolveSource: revisionId => sources.get(revisionId),
  };
  const add = (id, quote, overrides = {}, metadata = {}) => {
    const revisionId = `source-${id}`;
    sources.set(revisionId, { projectId: PROJECT, revisionId, chapter: 1, accepted: true, text: quote });
    const item = {
      entry: { id, layer: 'fact', subject: '阿禾', value: quote,
        evidence: [{ revisionId, start: 0, end: [...quote].length, quote }], ...overrides },
      entityIds: ['阿禾'], availableFromChapter: 1, dependsOn: [], ...metadata,
    };
    input.memory.items.push(item); return item;
  };
  return { input, sources, add, scene: input.plan.nodes[3] };
}
const errorCode = (run, code) => assert.throws(run, error => error?.code === code);
const ids = result => result.manifest.selected.map(item => item.id);

test('four-level plan produces an isolated scene path without sibling plot details', () => {
  const plan = makePlan();
  plan.nodes.push({ ...base('other-chapter', 'volume', 'chapter', 1), chapter: 9, targetCharacters: 2500 });
  plan.nodes.push({ ...plan.nodes[3], id: 'other-scene', parentId: 'other-chapter', title: '结局秘密' });
  validateNarrativePlan(plan, PROJECT);
  const result = selectScenePlan(plan, 'scene');
  assert.deepEqual(result.path.map(node => node.kind), ['book', 'volume', 'chapter', 'scene']);
  assert.equal(JSON.stringify(result).includes('结局秘密'), false);
  result.path[0].title = 'changed';
  assert.notEqual(plan.nodes[0].title, 'changed');
});

test('malformed hierarchy, duplicate reading order and foreign project fail closed', () => {
  for (const mutate of [
    plan => { plan.nodes[3].parentId = 'book'; },
    plan => { plan.nodes.push({ ...plan.nodes[3], id: 'sibling' }); },
    plan => { plan.nodes[3].viewpoint = '不存在'; },
    plan => { plan.nodes[2].targetCharacters = 0; },
    plan => { plan.nodes[3].actors.push({ ...plan.nodes[3].actors[0] }); },
    plan => { plan.nodes[0].surpriseField = true; },
  ]) {
    const plan = makePlan(); mutate(plan); errorCode(() => validateNarrativePlan(plan, PROJECT), 'INVALID_NARRATIVE_PLAN');
  }
  errorCode(() => validateNarrativePlan(makePlan(), 'other'), 'NARRATIVE_SCOPE_MISMATCH');
});

test('world time supports flashback causes while setup must precede payoff in reading order', () => {
  const plan = makePlan();
  plan.nodes.push({ ...base('later-chapter', 'volume', 'chapter', 1), chapter: 7, targetCharacters: 2500 });
  plan.nodes.push({ ...plan.nodes[3], id: 'flashback', parentId: 'later-chapter', storyTime: 10 });
  plan.links = [{ from: 'flashback', to: 'scene', relation: 'causes' }];
  validateNarrativePlan(plan, PROJECT);
  assert.equal(selectScenePlan(plan, 'scene').links[0].from, 'flashback');
  plan.links[0].relation = 'setup-payoff';
  errorCode(() => validateNarrativePlan(plan, PROJECT), 'INVALID_NARRATIVE_PLAN');
  plan.links = [{ from: 'scene', to: 'flashback', relation: 'causes' }];
  errorCode(() => validateNarrativePlan(plan, PROJECT), 'INVALID_NARRATIVE_PLAN');
});

test('cycles between declared scene prerequisites are rejected', () => {
  const plan = makePlan();
  plan.nodes.push({ ...plan.nodes[3], id: 'scene-two', order: 1 });
  plan.links = [{ from: 'scene', to: 'scene-two', relation: 'enables' }, { from: 'scene-two', to: 'scene', relation: 'causes' }];
  errorCode(() => validateNarrativePlan(plan, PROJECT), 'INVALID_DEPENDENCY_GRAPH');
});

test('planned, observed, claimed, reader and promises remain distinct with exact source spans', () => {
  const { input, add } = setup();
  add('fact', '阿禾把钥匙放在桌上。🗝️');
  add('plan', '阿禾决定明晚去车站。', { layer: 'plan' });
  add('knowledge', '阿禾知道末班车已经开走。', { layer: 'knowledge', holder: '阿禾' });
  add('belief', '阿禾仍相信同伴会来。', { layer: 'belief', holder: '阿禾' });
  add('reader', '窗外的人把信藏进了袖口。', { layer: 'reader' });
  add('promise', '信封上的第二道折痕还没有得到解释。', { layer: 'promise' });
  add('rule', '车站在夜里十一点关门。', { layer: 'rule' });
  const result = compileSceneContext(input), payload = JSON.parse(result.text);
  assert.equal(result.ready, true);
  assert.deepEqual(payload.observed.facts.map(entry => entry.id), ['fact']);
  assert.deepEqual(payload.planned.intentions.map(entry => entry.id), ['plan']);
  assert.deepEqual(payload.claimed.map(entry => [entry.layer, entry.holder]), [['belief', '阿禾'], ['knowledge', '阿禾']]);
  assert.equal(payload.reader[0].layer, 'reader'); assert.equal(payload.promises[0].layer, 'promise');
  assert.equal(result.manifest.textHash, hashText(result.text));
  assert.equal(result.manifest.sourceReads.length, 7);
  assert.equal(result.manifest.budget.usedUnits, [...result.text].length);
});

test('same entity cannot leak another holder knowledge into a viewpoint scene', () => {
  const { input, add, scene } = setup();
  scene.actors.push({ id: '小满', desire: '把秘密留到明天。' });
  add('禾知', '阿禾知道信封是空的。', { layer: 'knowledge', subject: '信封', holder: '阿禾' });
  add('满知', '小满知道信纸在袖口里。', { layer: 'knowledge', subject: '信封', holder: '小满' });
  let result = compileSceneContext(input);
  assert.deepEqual(ids(result), ['禾知']);
  assert.equal(result.text.includes('信纸在袖口里'), false);
  assert.equal(result.manifest.omitted.find(item => item.id === '满知').reason, 'OTHER_KNOWLEDGE_HOLDER');
  scene.requiredMemoryIds = ['满知']; result = compileSceneContext(input);
  assert.equal(result.ready, false); assert.equal(result.text, null);
  scene.viewpoint = null; result = compileSceneContext(input);
  assert.equal(result.ready, true); assert.equal(JSON.parse(result.text).claimed.length, 2);
});

test('future narrative chapters, source acceptance and source project are separate gates', () => {
  for (const kind of ['future-metadata', 'future-source', 'unaccepted', 'foreign-project', 'wrong-revision', 'missing']) {
    const { input, add, scene, sources } = setup();
    const item = add('secret', '迟到的原因被写在票背面。'); scene.requiredMemoryIds = ['secret'];
    const source = sources.get('source-secret');
    if (kind === 'future-metadata') item.availableFromChapter = 3;
    if (kind === 'future-source') source.chapter = 3;
    if (kind === 'unaccepted') source.accepted = false;
    if (kind === 'foreign-project') source.projectId = 'foreign';
    if (kind === 'wrong-revision') source.revisionId = 'different';
    if (kind === 'missing') sources.clear();
    const result = compileSceneContext(input);
    assert.equal(result.ready, false, kind); assert.equal(result.text, null, kind);
    assert.ok(result.manifest.blockers.length > 0, kind);
  }
});

test('source offsets count Unicode code points and altered quotations are blocked', () => {
  const { input, add, sources, scene } = setup();
  const item = add('emoji', '🗝️门'); scene.requiredMemoryIds = ['emoji'];
  sources.get('source-emoji').text = '前🗝️门后';
  item.entry.evidence[0] = { revisionId: 'source-emoji', start: 1, end: 4, quote: '🗝️门' };
  assert.equal(compileSceneContext(input).ready, true);
  item.entry.evidence[0].start = 2; item.entry.evidence[0].end = 5;
  const result = compileSceneContext(input);
  assert.equal(result.ready, false); assert.match(result.manifest.blockers[0].reason, /INVALID_EVIDENCE/);
});

test('world-time intervals and explicit stale entries block required memory', () => {
  const { input, add, scene } = setup();
  add('钥匙', '阿禾暂时保管钥匙。', {}, { validDuring: { from: 10, until: 20 } });
  scene.requiredMemoryIds = ['钥匙'];
  assert.match(compileSceneContext(input).manifest.blockers[0].reason, /OUTSIDE_STORY_TIME/);
  scene.storyTime = 19; assert.equal(compileSceneContext(input).ready, true);
  input.staleMemoryIds = ['钥匙'];
  assert.match(compileSceneContext(input).manifest.blockers[0].reason, /STALE_MEMORY/);
  delete input.staleMemoryIds; input.stalePlanNodeIds = ['volume'];
  assert.equal(compileSceneContext(input).manifest.blockers[0].reason, 'STALE_PLAN');
});

test('required supports form an atomic bundle and cannot be dropped for budget', () => {
  const { input, add, scene } = setup();
  add('premise', '被保管的车票确实属于小满。', {}, { entityIds: ['小满'] });
  add('consequence', '票背面的日期让阿禾决定等待。', {}, { dependsOn: ['premise'] });
  scene.requiredMemoryIds = ['consequence'];
  const full = compileSceneContext(input);
  assert.deepEqual(ids(full), ['consequence', 'premise']);
  assert.deepEqual(full.manifest.selected.find(item => item.id === 'premise').reasons, ['DEPENDENCY_OF:consequence']);
  input.budget.maxUnits = full.manifest.budget.usedUnits + input.budget.reservedUnits - 1;
  const blocked = compileSceneContext(input);
  assert.equal(blocked.ready, false); assert.equal(blocked.text, null);
  assert.equal(blocked.manifest.blockers[0].reason, 'REQUIRED_CONTEXT_OVER_BUDGET');
  errorCode(() => contextDependencies(blocked.manifest, { id: 'draft', projectId: PROJECT, kind: 'chapter' }), 'CONTEXT_NOT_READY');
});

test('optional dependencies fit together or the entire candidate is omitted', () => {
  const { input, add } = setup();
  add('premise', '另一端的事实。'.repeat(80), {}, { entityIds: ['另一人物'] });
  add('consequence', '阿禾改变主意。', {}, { dependsOn: ['premise'] });
  const full = compileSceneContext(input);
  input.budget.maxUnits = full.manifest.budget.usedUnits + input.budget.reservedUnits - 1;
  const result = compileSceneContext(input);
  assert.equal(result.ready, true); assert.deepEqual(ids(result), []);
  assert.equal(result.manifest.omitted.find(item => item.id === 'consequence').reason, 'BUDGET');
  assert.deepEqual(result.manifest.sourceReads, []);
});

test('missing required entry, unknown support and memory cycles cannot silently pass', () => {
  const { input, add, scene } = setup(); scene.requiredMemoryIds = ['missing'];
  assert.match(compileSceneContext(input).manifest.blockers[0].reason, /MISSING_MEMORY/);
  scene.requiredMemoryIds = []; const item = add('a', '一条事实。', {}, { dependsOn: ['missing'] });
  errorCode(() => compileSceneContext(input), 'INVALID_DEPENDENCY_GRAPH');
  item.dependsOn = ['b']; add('b', '另一条事实。', {}, { dependsOn: ['a'] });
  errorCode(() => compileSceneContext(input), 'INVALID_DEPENDENCY_GRAPH');
});

test('budget covers serialized text including JSON escaping, frame and reserve', () => {
  const { input, add } = setup();
  add('escape', '阿禾说："明天见。"\n\t🗝️');
  const full = compileSceneContext(input);
  input.budget.maxUnits = [...full.text].length + input.budget.reservedUnits;
  const exactFit = compileSceneContext(input);
  assert.equal(exactFit.ready, true); assert.equal(exactFit.text, full.text);
  assert.equal(exactFit.manifest.budget.usedUnits + exactFit.manifest.budget.reservedUnits, exactFit.manifest.budget.maxUnits);
  input.budget.maxUnits = 301;
  const result = compileSceneContext(input);
  assert.equal(result.text, null); assert.equal(result.manifest.blockers[0].reason, 'BASE_CONTEXT_OVER_BUDGET');
});

test('meters are explicit, injectable and reject invalid counts without inventing token estimates', () => {
  assert.equal(codePointMeter.count('🗝️汉'), 3);
  const { input } = setup();
  input.meter = { id: 'test-only-character-meter', unit: 'tokens', count: value => [...value].length };
  const result = compileSceneContext(input);
  assert.equal(result.manifest.budget.unit, 'tokens');
  assert.equal(result.manifest.budget.meterId, 'test-only-character-meter');
  for (const count of [-1, 0, NaN, 1.5]) {
    input.meter.count = () => count;
    errorCode(() => compileSceneContext(input), 'INVALID_CONTEXT_METER');
  }
});

test('retrieval is deterministic across snapshot order and caps optional root candidates', () => {
  const { input, add } = setup();
  for (const entryId of ['c', 'a', 'b']) add(entryId, `${entryId} 留下了一条事实。`);
  input.budget.maxOptionalCandidates = 1;
  const first = compileSceneContext(input);
  input.memory.items.reverse(); const second = compileSceneContext(input);
  assert.deepEqual(first, second); assert.deepEqual(ids(first), ['a']);
  assert.equal(first.manifest.budget.optionalCandidatesExamined, 1);
  assert.ok(first.manifest.omitted.every(item => item.reason === 'CANDIDATE_LIMIT'));
});

test('Chinese lexical retrieval can find a nonparticipant without any embedding service', () => {
  const { input, add } = setup();
  add('signal', '票背有两道折痕。', { subject: '车票' }, { entityIds: ['车票'] });
  add('unrelated', '院子里落了一层雪。', { subject: '院子' }, { entityIds: ['院子'] });
  input.query = '寻找折痕';
  const result = compileSceneContext(input);
  assert.deepEqual(ids(result), ['signal']); assert.deepEqual(result.manifest.selected[0].reasons, ['LEXICAL_MATCH']);
});

test('source failure remains visible while invalid optional memory is safely omitted', () => {
  const { input, add } = setup(); add('bad', '来源暂时不可用。');
  input.resolveSource = () => { throw new Error('storage temporarily unavailable'); };
  const result = compileSceneContext(input);
  assert.equal(result.ready, true); assert.deepEqual(ids(result), []);
  assert.match(result.manifest.omitted[0].reason, /INVALID_EVIDENCE/);
});

test('snapshots bind canon revision and reject malformed metadata before resolving sources', () => {
  const { input, add } = setup(); add('a', '来源。');
  let calls = 0; input.resolveSource = () => { calls++; throw new Error('should not run'); };
  input.memory.canonRevision = 0;
  errorCode(() => compileSceneContext(input), 'STALE_CANON'); assert.equal(calls, 0);
  input.memory.canonRevision = 4; input.memory.items[0].validDuring = { from: 10, until: 10 };
  errorCode(() => compileSceneContext(input), 'INVALID_NARRATIVE_CONTEXT'); assert.equal(calls, 0);
  delete input.memory.items[0].validDuring; input.memory.projectId = 'other';
  errorCode(() => compileSceneContext(input), 'NARRATIVE_SCOPE_MISMATCH'); assert.equal(calls, 0);
});

test('inbound planned prerequisites are attributed and invalidated without becoming observed facts', () => {
  const { input } = setup();
  input.plan.nodes.push({ ...input.plan.nodes[3], id: 'earlier-scene', order: 1, storyTime: 10, intendedChange: '计划让门被打开。' });
  input.plan.links = [{ from: 'earlier-scene', to: 'scene', relation: 'enables' }];
  let result = compileSceneContext(input);
  assert.equal(JSON.parse(result.text).planned.prerequisites[0].node.intendedChange, '计划让门被打开。');
  assert.deepEqual(JSON.parse(result.text).observed.facts, []);
  assert.ok(result.manifest.planReads.some(item => item.id === 'earlier-scene'));
  input.stalePlanNodeIds = ['earlier-scene']; result = compileSceneContext(input);
  assert.equal(result.ready, false);
});

test('transitive planned predecessors and their volume/chapter ancestors propagate invalidation', () => {
  const { input } = setup();
  const scene = input.plan.nodes[3];
  input.plan.nodes.push(base('volume-a', 'book', 'volume', 1),
    { ...base('chapter-a', 'volume-a', 'chapter'), chapter: 1, targetCharacters: 2500 },
    { ...scene, id: 'a', parentId: 'chapter-a', storyTime: 0, requiredMemoryIds: ['a-private-memory'] },
    { ...scene, id: 'b', order: 1, storyTime: 10, requiredMemoryIds: ['missing-critical-memory'] });
  input.plan.links = [{ from: 'a', to: 'b', relation: 'causes' }, { from: 'b', to: 'scene', relation: 'causes' }];
  const result = compileSceneContext(input);
  assert.equal(result.ready, true);
  const payload = JSON.parse(result.text);
  assert.deepEqual(payload.planned.prerequisites.map(item => item.node.id), ['b']);
  assert.equal(JSON.stringify(payload).includes('missing-critical-memory'), false);
  assert.equal(JSON.stringify(payload).includes('a-private-memory'), false);
  assert.ok(result.manifest.planReads.some(item => item.id === 'a'));
  const graph = contextDependencies(result.manifest, { id: 'draft', projectId: PROJECT, kind: 'chapter' });
  const impact = dependencyClosure(graph.nodes, graph.edges, [narrativeDependencyId('plan', 'volume-a', 'plan-1')], PROJECT);
  for (const affected of ['a', 'b', 'scene']) assert.ok(impact.includes(narrativeDependencyId('plan', affected, 'plan-1')));
  assert.ok(impact.includes('draft'));
  input.stalePlanNodeIds = ['a'];
  assert.equal(compileSceneContext(input).ready, false);
  input.stalePlanNodeIds = ['chapter-a'];
  assert.equal(compileSceneContext(input).ready, false);
  input.stalePlanNodeIds = ['volume-a'];
  assert.equal(compileSceneContext(input).ready, false);
  delete input.stalePlanNodeIds;
  input.plan.nodes.find(item => item.id === 'a').intent = '修改传递前提';
  const changed = compileSceneContext(input);
  assert.notEqual(result.manifest.planReads.find(item => item.id === 'a').hash, changed.manifest.planReads.find(item => item.id === 'a').hash);
});

test('context read sets drive transitive retcon invalidation without affecting unrelated artifacts', () => {
  const { input, add } = setup(); add('a', '钥匙在阿禾手中。');
  const result = compileSceneContext(input);
  const graph = contextDependencies(result.manifest, { id: 'draft-3', projectId: PROJECT, kind: 'chapter' });
  graph.nodes.push({ id: 'summary-3', projectId: PROJECT, kind: 'summary' },
    { id: 'export-book', projectId: PROJECT, kind: 'export' }, { id: 'unrelated', projectId: PROJECT, kind: 'chapter' });
  graph.edges.push({ from: 'draft-3', to: 'summary-3' }, { from: 'summary-3', to: 'export-book' });
  assert.deepEqual(dependencyClosure(graph.nodes, graph.edges, [narrativeDependencyId('source', 'source-a')], PROJECT), ['draft-3', 'export-book', narrativeDependencyId('memory', 'a'), 'summary-3']);
  assert.deepEqual(dependencyClosure(graph.nodes, graph.edges, [narrativeDependencyId('memory', 'a')], PROJECT), ['draft-3', 'export-book', 'summary-3']);
  errorCode(() => contextDependencies(result.manifest, { id: 'other', projectId: 'foreign', kind: 'chapter' }), 'NARRATIVE_SCOPE_MISMATCH');
});

test('a changed support invalidates dependent memory as well as its consumer', () => {
  const { input, add, scene } = setup();
  add('premise', '木门只能由里面打开。');
  add('consequence', '屋里必须还有人。', { layer: 'belief', holder: '阿禾' }, { dependsOn: ['premise'] });
  scene.requiredMemoryIds = ['consequence'];
  const result = compileSceneContext(input);
  const graph = contextDependencies(result.manifest, { id: 'draft', projectId: PROJECT, kind: 'chapter' });
  assert.deepEqual(dependencyClosure(graph.nodes, graph.edges, [narrativeDependencyId('memory', 'premise')], PROJECT), ['draft', narrativeDependencyId('memory', 'consequence')]);
});

test('changing source text changes its read hash even when cited excerpt is unchanged', () => {
  const { input, add, sources } = setup(); add('a', '钥匙。');
  const first = compileSceneContext(input);
  sources.get('source-a').text += '尾部被改写。';
  const second = compileSceneContext(input);
  assert.equal(first.text, second.text);
  assert.notEqual(first.manifest.sourceReads[0].hash, second.manifest.sourceReads[0].hash);
  assert.equal(hashNarrativeValue({ b: 1, a: 2 }), hashNarrativeValue({ a: 2, b: 1 }));
});

for (const [genre, quote, secret] of [
  ['mystery', '窗户从里面扣住。', '目击者误认了时间。'],
  ['urban', '账单交给了合伙人。', '合伙人知道款项尚未到账。'],
  ['historical', '驿使在日落前入城。', '随从误以为城门已经封闭。'],
  ['science_fiction', '舱门气压恢复正常。', '导航员知道坐标仍有偏差。'],
  ['fantasy', '石碑上的纹路熄灭。', '守碑人相信誓约仍然有效。'],
  ['romance', '花束被留在门口。', '收花的人知道卡片没有署名。'],
]) {
  test(`original ${genre} case keeps occurrence, intent and another holder separate`, () => {
    const { input, add } = setup(); input.contract = `中文${genre}题材。`;
    add('happened', quote);
    add('intention', '计划下一场解释原因。', { layer: 'plan' });
    add('private', secret, { layer: 'belief', holder: '另一人' });
    const result = compileSceneContext(input), payload = JSON.parse(result.text);
    assert.equal(payload.observed.facts[0].value, quote);
    assert.equal(payload.planned.intentions[0].id, 'intention');
    assert.equal(result.text.includes(secret), false);
  });
}

test('one million synthetic source characters and 10000 indexed memories yield a bounded context', () => {
  const { input, sources } = setup();
  input.plan = makePlan(401); input.plan.nodes[3].requiredMemoryIds = ['old-setup'];
  input.budget = { maxUnits: 4000, reservedUnits: 400, maxOptionalCandidates: 3 };
  for (let chapter = 1; chapter <= 400; chapter++) {
    const revisionId = `chapter-${chapter}`;
    sources.set(revisionId, { projectId: PROJECT, revisionId, chapter, accepted: true, text: '汉'.repeat(2500) });
  }
  for (let index = 0; index < 10000; index++) {
    const chapter = index % 400 + 1;
    input.memory.items.push({
      entry: { id: index === 0 ? 'old-setup' : `memory-${String(index).padStart(5, '0')}`, layer: 'fact',
        subject: '远处人物', value: '汉', evidence: [{ revisionId: `chapter-${chapter}`, start: 0, end: 1, quote: '汉' }] },
      entityIds: ['远处人物'], availableFromChapter: chapter, dependsOn: [],
    });
  }
  let reads = 0; input.resolveSource = revisionId => { reads++; return sources.get(revisionId); };
  const result = compileSceneContext(input);
  assert.equal([...sources.values()].reduce((sum, source) => sum + [...source.text].length, 0), 1000000);
  assert.equal(result.ready, true); assert.deepEqual(ids(result), ['old-setup']);
  assert.equal(reads, 1); assert.equal(result.manifest.omitted.length, 9999);
  assert.ok(result.manifest.budget.usedUnits + result.manifest.budget.reservedUnits <= 4000);
  assert.ok(result.manifest.budget.usedUnits < 2500);
});
