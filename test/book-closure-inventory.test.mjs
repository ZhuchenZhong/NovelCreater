import assert from 'node:assert/strict';
import test from 'node:test';
import { DomainError, hashText } from '../dist/core/domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { networkRecordHash } from '../dist/network/domain.js';
import { interpretationHash } from '../dist/temporal/domain.js';
import { initialCreationState, advanceCreation, designFromState } from '../dist/creation/persistence.js';
import { creationInput } from '../dist/creation/domain.js';
import { project, direction, foundation, architecture, review } from './helpers/creation-fixtures.mjs';
import { buildClosureInventory, validateClosureInventory, closureInventoryPage, summarizeClosureInventory } from '../dist/book-closure/inventory.js';

// Original explicit fixtures. These tests measure provenance and complete
// bookkeeping, never literary quality or an autonomous book-completion verdict.
const clone = value => structuredClone(value);
const error = (fn, expected) => assert.throws(fn, e => e instanceof DomainError && (!expected || e.code === expected), expected);
function design() {
  let state = initialCreationState(creationInput(project));
  const d = direction(); d.content.writerGuidance[0].origin = 'user-request';
  d.content.unresolved.push({ key: 'voice-question', question: '是否保留两种不同语气？', blocking: false, revisitWhen: '终稿复核。' });
  const a = architecture();
  a.content.storylines.push({ key: 'courier-arc', title: '信任边界', kind: 'character-arc', question: '邮差是否学会询问？', characterKeys: ['courier'], trajectory: '从代拆到询问。', closure: '放下未拆的信。' });
  a.content.unresolved.push({ key: 'open-river', question: '渡口何时重开？', blocking: false, revisitWhen: '结尾允许开放。' });
  for (const submission of [d, foundation(), a]) state = advanceCreation(state, submission, project);
  state = advanceCreation(state, review(state.materials), project);
  return designFromState(state);
}
const metadata = source => { const { text, ...rest } = source; return rest; };
const target = item => ({ id: item.id, version: item.version, hash: item.hash });
const temporalTarget = item => ({ assertionId: item.assertionId, interpretationVersion: item.interpretationVersion, interpretationHash: item.interpretationHash });
function fixture(withDesign = true) {
  const revisions = [1, 2, 4, 7, 8, 9];
  const sources = revisions.map((canonRevision, index) => {
    const text = `𠮷沈澄守住约定。第${index + 1}章明确记载寄信、撤回与保留的问题。`;
    return { projectId: project.id, chapter: index + 1, candidateId: `closure-c${index + 1}`, canonRevision,
      parentCanonRevision: revisions[index - 1] ?? 0, textHash: hashText(text), text };
  });
  const evidence = n => [{ revisionId: sources[n - 1].candidateId, start: 0, end: 1, quote: '𠮷' }];
  const entry = (id, n, value = '把信完整交还。') => ({ id, layer: 'promise', subject: '沈澄的约定', value, evidence: evidence(n) });
  const temporal = (n, previous = null, operation = 'assert') => {
    const body = { assertionId: 'promise-a', interpretationVersion: (previous?.interpretationVersion ?? 0) + 1,
      candidateId: sources[n - 1].candidateId, operation, status: operation === 'retract' ? 'retracted' : 'asserted',
      content: operation === 'retract' ? clone(previous.content) : { entry: entry('promise-entry', n), nature: 'intention', time: { kind: 'unannotated' } },
      evidence: evidence(n), reason: previous ? '正文重新说明这项承诺。' : null, previous: previous ? temporalTarget(previous) : null };
    return { ...body, interpretationHash: interpretationHash(body) };
  };
  const p1 = temporal(1), p2 = temporal(2, p1, 'amend'), p3 = temporal(3, p2, 'retract');
  const network = (id, n, content, previous = null, operation = previous ? 'amend' : 'create') => {
    const body = { id, version: (previous?.version ?? 0) + 1, candidateId: sources[n - 1].candidateId, recordedChapter: n,
      operation, status: operation === 'retract' ? 'retracted' : 'active', content, evidence: evidence(n),
      reason: previous ? '本章明确调整旧记录。' : null, previous: previous ? target(previous) : null };
    return { ...body, hash: networkRecordHash(body) };
  };
  const entity = description => ({ kind: 'entity', entityType: 'person', name: '沈澄', aliases: [], description, identity: 'established' });
  const doctor = network('doctor', 1, entity('渡口医生。')), courier = network('courier', 1, entity('邮差，和医生同名。'));
  const line = network('letter-line', 1, { kind: 'storyline', storylineType: 'mystery', name: '信任边界', summary: '谁寄出了这封信？', participants: ['doctor', 'courier'] });
  const progress = (activity, support, reason) => ({ kind: 'progress', storyline: 'letter-line', events: [], activity, summary: '来信问题的处理。', support: temporalTarget(support), ...(reason ? { reason } : {}) });
  const seed = network('letter-progress', 1, progress('mention', p1));
  const withdrawn = network('letter-progress', 2, progress('withdraw', p2, '不再追问寄信人。'), seed);
  const opened = network('letter-progress', 3, progress('open-ended', p2, '允许身份未知。'), withdrawn);
  const retracted = network('letter-progress', 4, clone(opened.content), opened, 'retract');
  const history = sources.map(source => ({ source: clone(source), network: [], temporal: [], legacy: null }));
  history[0].network = [doctor, courier, line, seed]; history[0].temporal = [p1];
  history[1].network = [withdrawn]; history[1].temporal = [p2];
  history[2].network = [opened]; history[2].temporal = [p3]; history[3].network = [retracted];
  history[4].network = [network('third-person', 5, entity('新来的同名旅客。'))];
  history[0].legacy = { upsert: [entry('legacy-promise', 1)], remove: [] };
  history[2].legacy = { upsert: [], remove: [{ id: 'legacy-promise', reason: '原文撤销此前约定。', evidence: evidence(3) }] };
  history[4].legacy = { upsert: [entry('legacy-promise', 5, '重新约定次日交还。')], remove: [] };
  const input = { intent: { projectId: project.id, title: project.title, genres: [...project.genres], brief: project.brief,
    explicitExpectations: [{ id: 'quiet-end', text: '允许安静结尾。' }] }, design: withDesign ? design() : null,
    canonRevision: sources.at(-1).canonRevision, branch: sources.map(metadata), history,
    resolveSource: id => clone(sources.find(value => value.candidateId === id) ?? null) };
  return { input, sources, history, evidence };
}
function fullPages(inventory, limits) {
  const pages = [], ids = []; let cursor;
  do {
    const page = closureInventoryPage(inventory, { ...limits, ...(cursor ? { cursor } : {}) });
    assert.ok(page.items.length || !page.next);
    assert.ok(page.items.length <= limits.maxItems);
    assert.ok([...JSON.stringify(page)].length <= limits.maxCodePoints);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= limits.maxBytes);
    ids.push(...page.items.map(item => item.id)); pages.push(page); cursor = page.next;
  } while (cursor);
  assert.deepEqual(ids, inventory.items.map(item => item.id));
  assert.equal(new Set(ids).size, ids.length); return pages;
}

test('complete approved design yields distinct source identities for every obligation and same-name character', () => {
  const { input } = fixture(); const inventory = buildClosureInventory(input);
  validateClosureInventory(inventory, fixture().input);
  const required = ['/architecture/book/throughline', '/architecture/book/endingDirection', '/architecture/book/deliberatelyOpen/0',
    '/architecture/storylines/trust', '/architecture/storylines/courier-arc', '/architecture/phases/waiting', '/architecture/setups/setup-letter',
    '/foundation/characters/doctor', '/foundation/characters/courier', '/architecture/unresolved/open-river', '/direction/unresolved/voice-question'];
  for (const key of required) assert.equal(inventory.items.filter(item => item.source.key === key).length, 1, key);
  const characters = inventory.items.filter(item => item.kind === 'design-character-expectation');
  assert.deepEqual(characters.map(item => item.label), ['沈澄', '沈澄']); assert.notEqual(characters[0].id, characters[1].id);
  const modelUserClaim = inventory.items.find(item => item.source.key === '/direction/writerGuidance/0');
  assert.equal(modelUserClaim.content.origin, 'user-request'); assert.equal(modelUserClaim.origin, 'approved-design');
  assert.ok(inventory.items.some(item => item.origin === 'agent-artistic-choice'));
  assert.ok(inventory.items.filter(item => item.origin === 'author-explicit').every(item => item.source.domain === 'intent'));
  for (const item of inventory.items) assert.equal(item.contentHash, hashNarrativeValue(item.content));
});

test('full network/promise history retains withdrawn, deliberately open, retracted and removed source chains', () => {
  const inventory = buildClosureInventory(fixture().input);
  const progress = inventory.items.filter(item => item.source.domain === 'network' && item.source.key === 'letter-progress');
  assert.deepEqual(progress.map(item => item.status), ['active', 'withdrawn', 'open-ended', 'retracted']);
  for (let i = 0; i < progress.length; i++) {
    assert.equal(progress[i].previousId, progress[i - 1]?.id ?? null);
    assert.equal(progress[i].supersededBy, progress[i + 1]?.id ?? null);
    assert.equal(progress[i].origin, 'inferred-from-prose');
  }
  const promises = inventory.items.filter(item => item.source.domain === 'temporal-promise');
  assert.deepEqual(promises.map(item => item.status), ['active', 'active', 'retracted']);
  const legacy = inventory.items.filter(item => item.source.domain === 'legacy-promise');
  assert.deepEqual(legacy.map(item => item.status), ['active', 'removed', 'active']);
  assert.equal(legacy[1].content.value.reason, '原文撤销此前约定。'); assert.equal(legacy[2].previousId, legacy[1].id);
  assert.equal(inventory.items.filter(item => item.source.domain === 'network' && item.label === '沈澄').length, 3);
  const summary = summarizeClosureInventory(inventory);
  assert.equal(summary.total, inventory.items.length); assert.equal(summary.byStatus.withdrawn, 1); assert.equal(summary.byStatus.retracted, 2);
  assert.equal(summary.supersededVersions, 7);
});

test('source IDs and hashes bind exact fixed provenance and remain deterministic across storage row/key order', () => {
  const first = fixture(); const second = fixture(); second.input.branch.reverse();
  for (const envelope of second.history) { envelope.network.reverse(); envelope.temporal.reverse(); envelope.legacy?.upsert.reverse(); }
  const a = buildClosureInventory(first.input), b = buildClosureInventory(second.input);
  assert.deepEqual(a, b);
  const record = a.items.find(item => item.source.domain === 'network' && item.source.key === 'letter-progress' && item.source.version === '2');
  assert.equal(record.id, `closure-source-${hashNarrativeValue({ projectId: project.id, domain: 'network', key: 'letter-progress', version: '2' })}`);
  assert.equal(record.sourceHash, first.history[1].network[0].hash);
  assert.equal(record.contentHash, hashNarrativeValue(first.history[1].network[0]));
  const changed = fixture(); changed.input.intent.explicitExpectations[0].text += '开放渡口的未来。';
  const c = buildClosureInventory(changed.input); assert.notEqual(c.intentHash, a.intentHash); assert.notEqual(c.hash, a.hash);
  assert.deepEqual(c.items.filter(item => item.source.domain === 'network'), a.items.filter(item => item.source.domain === 'network'));
});

test('complete inventory pages obey item, serialized Unicode and byte budgets without a first-N cutoff', () => {
  const inventory = buildClosureInventory(fixture().input);
  const pages = fullPages(inventory, { maxItems: 3, maxCodePoints: 7600, maxBytes: 13500 });
  assert.ok(pages.length > 10);
  assert.ok(pages.flatMap(page => page.items).some(item => item.status === 'removed'));
  const all = closureInventoryPage(inventory, { maxItems: 10000, maxCodePoints: 1000000, maxBytes: 2000000 });
  const exact = { maxItems: all.items.length, maxCodePoints: [...JSON.stringify(all)].length, maxBytes: Buffer.byteLength(JSON.stringify(all)) };
  assert.deepEqual(closureInventoryPage(inventory, exact), all);
  const byteLimited = closureInventoryPage(inventory, { ...exact, maxBytes: exact.maxBytes - 1 });
  assert.ok(byteLimited.items.length < all.items.length); assert.ok(byteLimited.next);
  const pointLimited = closureInventoryPage(inventory, { ...exact, maxCodePoints: exact.maxCodePoints - 1 });
  assert.ok(pointLimited.items.length < all.items.length); assert.ok(pointLimited.next);
});

test('oversized single items explicitly reject rather than truncate and foreign/stale cursors reject', () => {
  const inventory = buildClosureInventory(fixture().input);
  error(() => closureInventoryPage(inventory, { maxItems: 1, maxCodePoints: 1, maxBytes: 1 }), 'CLOSURE_INVENTORY_PAGE_TOO_SMALL');
  error(() => closureInventoryPage(inventory, { maxItems: 1, maxCodePoints: 700, maxBytes: 1400 }), 'CLOSURE_INVENTORY_ITEM_TOO_LARGE');
  const page = closureInventoryPage(inventory, { maxItems: 1, maxCodePoints: 20000, maxBytes: 50000 });
  error(() => closureInventoryPage(inventory, { maxItems: 2, maxCodePoints: 20000, maxBytes: 50000, cursor: { ...page.next, inventoryHash: 'f'.repeat(64) } }), 'CLOSURE_INVENTORY_CURSOR_CHANGED');
  error(() => closureInventoryPage(inventory, { maxItems: 2, maxCodePoints: 20000, maxBytes: 50000, cursor: { inventoryHash: inventory.hash, offset: inventory.items.length + 1 } }), 'CLOSURE_INVENTORY_CURSOR_CHANGED');
  page.items[0].label = '调用方修改显示页'; assert.notEqual(inventory.items[0].label, page.items[0].label);
});

test('cross-project, wrong-branch, incomplete ancestry and incomplete chapter envelopes reject', () => {
  for (const mutate of [
    f => { f.input.intent.projectId = 'other'; },
    f => { f.input.branch[2].parentCanonRevision = 1; },
    f => { f.input.branch[0].chapter = 2; },
    f => { f.history[1].source.candidateId = 'private-candidate'; },
    f => { f.history.pop(); },
    f => { f.history.push(clone(f.history[0])); },
    f => { f.history.reverse(); },
    f => { f.history[1].temporal = []; },
    f => { f.history[1].network = []; },
    f => { f.input.canonRevision++; },
  ]) { const f = fixture(); mutate(f); error(() => buildClosureInventory(f.input)); }
});

test('current and reread old evidence must match actual source text/hash and may not cite a future chapter', () => {
  const changed = fixture(); changed.history[0].source.text = '错误正文'; error(() => buildClosureInventory(changed.input));
  const old = fixture();
  const row = old.history[4].network[0]; const body = { ...row, evidence: [...row.evidence, ...old.evidence(1)] }; delete body.hash;
  old.history[4].network[0] = { ...body, hash: networkRecordHash(body) };
  let reads = 0; const original = old.input.resolveSource;
  old.input.resolveSource = id => { reads++; return original(id); };
  buildClosureInventory(old.input); assert.ok(reads >= 1, 'old source is reread after two-chapter cache eviction');
  old.input.resolveSource = id => ({ ...original(id), text: '自报 hash 相同，但原文已变。' });
  error(() => buildClosureInventory(old.input));
  const future = fixture(); const first = future.history[0].network[0]; const futureBody = { ...first, evidence: [...first.evidence, ...future.evidence(6)] }; delete futureBody.hash;
  future.history[0].network[0] = { ...futureBody, hash: networkRecordHash(futureBody) };
  error(() => buildClosureInventory(future.input), 'INVALID_EVIDENCE');
});

test('streaming history consumes one chapter at a time and million-character sources are never copied into inventory', () => {
  const { input } = fixture(false); const count = 500, text = '𠮷渡口的旧信。'.repeat(300);
  const source = chapter => ({ projectId: project.id, chapter, candidateId: `large-${chapter}`, canonRevision: chapter,
    parentCanonRevision: chapter - 1, textHash: hashText(text), text });
  input.branch = Array.from({ length: count }, (_, index) => metadata(source(index + 1))); input.canonRevision = count;
  let produced = 0;
  input.history = (function* () { for (let chapter = 1; chapter <= count; chapter++) { produced++; yield { source: source(chapter), network: [], temporal: [], legacy: null }; } })();
  input.resolveSource = () => { throw new Error('No historical evidence needs resolution.'); };
  const inventory = buildClosureInventory(input);
  assert.equal(produced, count); assert.equal(inventory.chapterCount, count); assert.ok([...text].length * count >= 1000000);
  assert.ok(JSON.stringify(inventory).length < 10000); assert.equal(inventory.items.length, 4);
});

test('legacy imported books need no approved design and inferred promises never become author requirements', () => {
  const inventory = buildClosureInventory(fixture(false).input);
  assert.equal(inventory.designRef, null); assert.ok(inventory.items.every(item => item.source.domain !== 'design'));
  assert.ok(inventory.items.filter(item => item.source.domain.endsWith('promise') || item.source.domain === 'network').every(item => item.origin === 'inferred-from-prose'));
  const summary = summarizeClosureInventory(inventory); assert.equal(summary.byOrigin['approved-design'], 0);
});

test('re-signing a shortened inventory cannot pass source re-extraction, and malformed inputs fail as domain errors', () => {
  const inventory = buildClosureInventory(fixture().input); const shortened = clone(inventory); shortened.items.pop();
  const { hash, ...body } = shortened; shortened.hash = hashNarrativeValue(body);
  error(() => validateClosureInventory(shortened, fixture().input), 'INVALID_CLOSURE_INVENTORY');
  const tampered = clone(inventory); tampered.items[0].content = '改写来源'; error(() => summarizeClosureInventory(tampered));
  const malformed = clone(inventory); malformed.items[0] = null; const { hash: oldHash, ...malformedBody } = malformed;
  malformed.hash = hashNarrativeValue(malformedBody); error(() => summarizeClosureInventory(malformed), 'INVALID_CLOSURE_INVENTORY');
  for (const change of [f => { f.history[0].network[0] = null; }, f => { f.input.design.review = null; },
    f => { f.input.intent.explicitExpectations.push(clone(f.input.intent.explicitExpectations[0])); }, f => { f.history[0].temporal[0].content.entry.evidence[0].quote = '𠮶'; }]) {
    const f = fixture(); change(f); error(() => buildClosureInventory(f.input));
  }
});
