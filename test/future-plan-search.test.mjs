import assert from 'node:assert/strict';
import test from 'node:test';
import { futurePlanSearchPage, completeFuturePlanFragments } from '../dist/canon/future-plan-search.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';

function plan() {
  const nodes = [{ id: 'book', parentId: null, kind: 'book', order: 0, title: '全书', intent: '跨卷变化。' },
    { id: 'volume', parentId: 'book', kind: 'volume', order: 0, title: '卷', intent: '登船。' },
    ...[1, 2, 3, 4, 5].flatMap(chapter => [{ id: `chapter-${chapter}`, parentId: 'volume', kind: 'chapter', chapter, order: chapter - 1,
      title: `第${chapter}章`, intent: '找到河口。', targetCharacters: 2500 }, { id: `scene-${chapter}`, parentId: `chapter-${chapter}`, kind: 'scene', order: 0,
      title: `寻信${chapter}`, intent: '向邮差打听消息。', storyTime: chapter, actors: [{ id: 'courier', desire: '找到船', identity: { kind: 'unbound', reason: 'new' } }],
      viewpoint: 'courier', intendedChange: '登上船。', requiredMemoryIds: [] }])];
  return { id: 'plan', projectId: 'book', revision: 2, createdAgainstCanonRevision: 1, nodes,
    links: [1, 2, 3, 4].map(chapter => ({ from: `scene-${chapter}`, to: `scene-${chapter + 1}`, relation: 'causes' })) };
}
const query = (part, extra = {}) => ({ callId: 'call', view: 'plan-edit', part, ...extra });
const read = (p, request, protection = []) => futurePlanSearchPage('scope-one', 3, p, protection, request);
function fragments(p, nodeId, limit = 130) {
  const result = []; let start = 0;
  do {
    const page = read(p, query('node-source', { nodeId, start, limit })); result.push(page.futurePlan); start = page.futurePlan.fragment.end;
    if (!page.truncated) break;
  } while (true);
  return result;
}

test('nodes and links have independent exact pagination, with no implicit node or edge authority', () => {
  const p = plan();
  for (const part of ['nodes', 'links']) {
    let cursor, calls = 0; const items = [], other = part === 'nodes' ? 'links' : 'nodes';
    do {
      const page = read(p, query(part, { limit: 2, ...(cursor ? { cursor } : {}) }));
      assert.equal(page.futurePlan[other].length, 0); assert.equal(page.futurePlan.revision, p.revision);
      assert.ok(page.futurePlan[part].length <= 2); items.push(...page.futurePlan[part]);
      assert.equal(page.incomplete, false); cursor = page.nextCursor; calls++;
      assert.equal(page.truncated, cursor !== null);
    } while (cursor);
    assert.ok(calls > 1); assert.equal(items.length, p[part].length);
    assert.equal(new Set(items.map(item => item.hash)).size, p[part].length);
    for (const item of items) assert.equal(item.hash, hashNarrativeValue(item.node ?? item.link));
  }
});

test('query filters, stable scope and part are cursor-bound; a changed callId may continue', () => {
  const p = plan(), original = query('nodes', { chapterFrom: 3, chapterTo: 5, limit: 1 }), first = read(p, original);
  assert.ok(first.nextCursor);
  assert.doesNotThrow(() => read(p, { ...original, callId: 'next-call', cursor: first.nextCursor }));
  for (const changed of [{ chapterFrom: 4 }, { chapterTo: 4 }, { query: '寻信' }, { nodeIds: ['scene-3'] }, { part: 'links' }, { limit: 2 }]) {
    assert.throws(() => read(p, { ...original, ...changed, cursor: first.nextCursor }), error => error.code === 'CANON_CURSOR');
  }
  assert.throws(() => futurePlanSearchPage('scope-two', 3, p, [], { ...original, cursor: first.nextCursor }), error => error.code === 'CANON_CURSOR');
  const ids = read(p, query('nodes', { nodeIds: ['scene-3', 'scene-5'] })).futurePlan.nodes.map(item => item.node.id);
  assert.deepEqual(ids, ['scene-3', 'scene-5']);
  const edges = read(p, query('links', { nodeIds: ['scene-3'] })).futurePlan.links.map(item => item.link);
  assert.deepEqual(edges, p.links.filter(link => link.from === 'scene-3' || link.to === 'scene-3'));
});

test('large node omissions remain incomplete until all Unicode source fragments are read and verified', () => {
  const p = plan(), node = p.nodes.find(item => item.id === 'scene-3'); node.intent = '𠮷'.repeat(9000);
  const page = read(p, query('nodes', { nodeIds: [node.id] }));
  assert.equal(page.futurePlan.nodes.length, 0); assert.equal(page.incomplete, true); assert.equal(page.truncated, false);
  assert.equal(page.skipped[0].id, node.id); assert.deepEqual(completeFuturePlanFragments([page.futurePlan]), []);
  const pieces = fragments(p, node.id, 4000), raw = pieces.map(item => item.fragment.text).join('');
  assert.deepEqual(JSON.parse(raw), node); assert.ok(pieces.length >= 3);
  for (const piece of pieces) {
    const fragment = piece.fragment; assert.equal([...fragment.text].length, fragment.end - fragment.start);
    assert.ok(fragment.end - fragment.start <= 4000); assert.equal(fragment.hash, hashNarrativeValue(node));
    assert.equal(piece.nodes.length, 0);
  }
  assert.deepEqual(completeFuturePlanFragments(pieces.slice(0, -1)), []);
  assert.deepEqual(completeFuturePlanFragments(pieces), [node]);
});

test('out-of-order and duplicate partial fragments never fill unread holes; complete coverage may arrive out of order', () => {
  const p = plan(), node = p.nodes.find(item => item.id === 'scene-3'), pieces = fragments(p, node.id, 70);
  assert.ok(pieces.length > 3);
  assert.deepEqual(completeFuturePlanFragments(pieces.slice(1).reverse()), [], 'suffix lacks the start');
  assert.deepEqual(completeFuturePlanFragments([pieces[0], pieces[0], ...pieces.slice(2)]), [], 'duplicate start cannot replace omitted middle');
  assert.deepEqual(completeFuturePlanFragments([pieces[0], pieces[0]]), []);
  assert.deepEqual(completeFuturePlanFragments([...pieces].reverse()), [node]);
  assert.deepEqual(completeFuturePlanFragments([pieces[0], ...pieces]), [node], 'an identical retry does not invalidate full actual coverage');
});

test('conflicting overlaps, forged totals/hashes/IDs and mixed revisions do not grant authority', () => {
  const p = plan(), node = p.nodes.find(item => item.id === 'scene-3'), pieces = fragments(p, node.id, 70);
  const overlap = structuredClone(pieces[0]); overlap.fragment.text = 'X' + overlap.fragment.text.slice(1);
  assert.throws(() => completeFuturePlanFragments([pieces[0], overlap, ...pieces.slice(1)]), error => error.code === 'CORRUPT_DATA');
  for (const mutate of [items => { items[0].fragment.total++; }, items => { items[0].fragment.end++; },
    items => { for (const item of items) item.fragment.hash = '0'.repeat(64); }, items => { for (const item of items) item.fragment.nodeId = 'forged-id'; },
    items => { items[0].fragment.start = -1; }, items => { items[0].fragment.total = 200001; },
    items => { items[0].fragment.text = 'X' + items[0].fragment.text.slice(1); }]) {
    const altered = structuredClone(pieces); mutate(altered);
    assert.throws(() => completeFuturePlanFragments(altered), error => error.code === 'CORRUPT_DATA');
  }
  const mixed = structuredClone(pieces); mixed[0].revision++;
  assert.deepEqual(completeFuturePlanFragments(mixed), [], 'different revision parts must not assemble together');
  const changedHash = structuredClone(pieces); changedHash[0].fragment.hash = '0'.repeat(64);
  assert.deepEqual(completeFuturePlanFragments(changedHash), [], 'different hash parts must not assemble together');
});

test('malformed limits, source positions, part combinations and cursors fail explicitly', () => {
  const p = plan();
  for (const part of ['nodes', 'links']) for (const limit of [0, -1, 17, 1.5, NaN, Infinity, '2', null]) {
    assert.throws(() => read(p, query(part, { limit })), error => error.code === 'INVALID_CANON_READ');
  }
  for (const limit of [undefined, 0, 4001, 1.5, '2', null]) assert.throws(() => read(p, query('node-source', { nodeId: 'scene-3', start: 0, limit })), error => error.code === 'INVALID_CANON_READ');
  for (const start of [undefined, -1, 1.5, Infinity, '0', 99999]) assert.throws(() => read(p, query('node-source', { nodeId: 'scene-3', start, limit: 100 })), error => error.code === 'INVALID_CANON_READ');
  for (const extra of [{ nodeId: 'scene-3' }, { start: 0 }, { chapterFrom: 4, chapterTo: 3 }]) assert.throws(() => read(p, query('nodes', extra)), error => error.code === 'INVALID_CANON_READ');
  for (const extra of [{ cursor: 'x' }, { query: '信' }, { nodeIds: ['scene-3'] }, { chapterFrom: 3 }]) {
    assert.throws(() => read(p, query('node-source', { nodeId: 'scene-3', start: 0, limit: 100, ...extra })), error => error.code === 'INVALID_CANON_READ');
  }
  assert.throws(() => read(p, query('node-source', { nodeId: 'unknown', start: 0, limit: 100 })), error => error.code === 'CANON_PLAN_NOT_PROVIDED');
  assert.throws(() => read(p, query('nodes', { cursor: 'not-json' })), error => error.code === 'CANON_CURSOR');
});

test('protection metadata distinguishes official history, dependent future nodes and incoming edges', () => {
  const p = plan(), reasons = Array.from({ length: 5 }, (_, index) => ({ chapter: 1, candidateId: `accepted-${index}`, contextId: `context-${index}` }));
  const protection = [{ nodeId: 'scene-4', reasons }];
  const page = read(p, query('nodes', { nodeIds: ['book', 'volume', 'chapter-1', 'scene-1', 'scene-3', 'scene-4'], limit: 16 }), protection);
  const nodes = new Map(page.futurePlan.nodes.map(item => [item.node.id, item]));
  for (const id of ['book', 'volume', 'chapter-1', 'scene-1', 'scene-4']) assert.equal(nodes.get(id).protected, true);
  assert.equal(nodes.get('scene-3').protected, false); assert.equal(nodes.get('scene-4').protectionCount, 5); assert.equal(nodes.get('scene-4').protection.length, 3);
  const edgePage = read(p, query('links', { nodeIds: ['scene-4'] }), protection);
  assert.equal(edgePage.futurePlan.links.find(item => item.link.to === 'scene-4').protected, true);
  assert.equal(edgePage.futurePlan.links.find(item => item.link.to === 'scene-5').protected, false);
});
