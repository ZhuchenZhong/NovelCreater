import assert from 'node:assert/strict';
import test from 'node:test';
import { digest, stable } from '../dist/canon/search.js';
import { spanInWindows } from '../dist/canon/types.js';
import { networkRecordHash } from '../dist/network/domain.js';
import {
  fixture, startJob, installPlan, candidate, scope, read, manifest, records, temporal, report, submit, accept, seed, revision,
  target, temporalTarget, ref, fresh, entity, envelope, span, create, amend, reject, frame,
} from './helpers/network-agent-fixture.mjs';

// Deterministic original narrative data, real Store reads and acceptance. These
// assertions prove authority and history mechanics, not model or literary quality.
const seal = archive => { const { hash: _hash, ...body } = archive; return JSON.stringify({ ...body, hash: digest(body) }); };
function rehashRead(row, page) {
  const { resultHash: _hash, ...body } = page; page.resultHash = digest(body);
  row.result = JSON.stringify(page); row.result_hash = page.resultHash; row.result_units = [...row.result].length;
}
const aliasDelta = (c, r, alias) => envelope([amend(c, r, { ...r.content, aliases: [alias] })]);
const listedIds = page => page.network.items.map(item => item.record.id);

test('network reads return separate homonyms, exact Unicode evidence and current belief ownership without merging canon layers', t => {
  const f = fixture(t), h = seed(f), c = candidate(f), s = scope(f);
  assert.equal(s.recipeVersion, 'canon-read-v5');
  const names = read(f, s, { query: '沈澄', kinds: ['entity'] });
  assert.deepEqual(new Set(listedIds(names)), new Set([h.doctor.id, h.courier.id])); assert.deepEqual(names.entries, []);
  assert.notEqual(names.network.items[0].record.id, names.network.items[1].record.id);
  const link = read(f, s, { objectIds: [h.link.id] }, 'belief').network.items[0];
  assert.equal(link.support.status, 'current'); assert.equal(link.support.interpretation.content.entry.layer, 'belief');
  assert.equal(link.support.interpretation.content.entry.holder, h.observer.id);
  assert.deepEqual(temporalTarget(link.support.interpretation), temporalTarget(h.assertion));
  const received = manifest(f, s);
  assert.deepEqual(new Set(received.networkRecords.map(r => r.id)), new Set([h.doctor.id, h.courier.id, h.link.id]));
  assert.ok(received.assertions.some(a => a.interpretationHash === h.assertion.interpretationHash));
  const evidence = span(h.c, h.quote); assert.ok(spanInWindows(evidence, received.windows));
  assert.notEqual(h.c.text.indexOf(h.quote), evidence.start, 'The astral character distinguishes UTF-16 offsets from code-point offsets.');
  const window = f.store.readCanonSource(f.lease, s.id, { callId: 'unicode', revisionId: h.c.id, start: evidence.start, limit: [...h.quote].length });
  assert.equal(window.text, h.quote);
  assert.equal(f.store.getChecks(f.p.id, c.id).length, 0, 'Reading is not accepting a review or mutating the network.');
});

test('first-chapter same-delta identities and cognitive holder resolve atomically without impossible prior reads', t => {
  const f = fixture(t), h = seed(f, true);
  assert.equal(manifest(f, h.scope).scope.sealed, true); assert.deepEqual(manifest(f, h.scope).networkRecords, []);
  assert.equal(h.rows.length, 8); assert.equal(h.assertion.content.entry.holder, h.observer.id);
  assert.equal(h.delta.state.operations[0].content.entry.holder, '@network:observer', 'Raw accepted authority keeps the explicit same-delta reference.');
  assert.deepEqual(records(f), h.rows); f.store.inspectProjectBackup(f.store.exportProjectBackup(f.p.id));
});

test('author planning can read network while both legacy-author and scene writing scopes cannot widen into the browser', t => {
  const f = fixture(t), h = seed(f), plan = scope(f, 'plan');
  assert.ok(read(f, plan, { objectIds: [h.courier.id] }).network.items.length);
  const draft = scope(f, 'draft'); assert.equal(draft.audience.kind, 'author'); reject(() => read(f, draft));
  const c = candidate(f); f.store.setPhase(f.lease, 'revise'); const revise = scope(f, 'revise'); reject(() => read(f, revise));
  assert.equal(manifest(f, draft).reads.length, 0); assert.equal(manifest(f, revise).reads.length, 0);
  const g = fixture(t, 1); g.store.cancelJob(g.p.id, g.job.id); startJob(g, 1, 'required'); installPlan(g, 1);
  const context = g.store.compileChapterContext(g.lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } });
  assert.equal(context.ready, true); const scene = scope(g, 'draft', { contextId: context.id });
  assert.equal(scene.audience.kind, 'scenes'); reject(() => read(g, scene));
  assert.equal(f.store.getCandidate(f.p.id, c.id).text, c.text);
});

test('v5 state pass cannot silently omit network maintenance, but an explicitly empty v3 result is allowed', t => {
  const f = fixture(t), c = candidate(f), s = scope(f);
  for (const old of [{ upsert: [], remove: [] }, { version: 2, operations: [] }]) {
    reject(() => submit(f, c, old, s)); assert.equal(manifest(f, s).scope.sealed, false);
    assert.deepEqual(f.store.getChecks(f.p.id, c.id), []);
  }
  accept(f, c, envelope(), s); assert.equal(manifest(f, s).scope.sealed, true); assert.deepEqual(records(f), []);
});

test('a guessed but genuinely current CAS target remains unauthorized until that complete record has actually returned', t => {
  const f = fixture(t), h = seed(f), c = candidate(f, '邮差沈澄说：“小舟是我的旧称。”'), s = scope(f);
  const proposal = aliasDelta(c, h.courier, '小舟');
  reject(() => submit(f, c, proposal, s)); assert.equal(manifest(f, s).scope.sealed, false); assert.deepEqual(f.store.getChecks(f.p.id, c.id), []);
  read(f, s, { objectIds: [h.doctor.id] }, 'other-homonym'); reject(() => submit(f, c, proposal, s));
  read(f, s, { objectIds: [h.courier.id] }, 'correct-person'); accept(f, c, proposal, s);
  const changed = records(f).find(r => r.id === h.courier.id); assert.equal(changed.version, 2); assert.deepEqual(changed.content.aliases, ['小舟']);
  assert.equal(records(f, 1).find(r => r.id === h.courier.id).version, 1);
  const c3 = candidate(f, '小舟再次确认旧称。'), later = scope(f); read(f, later, { objectIds: [h.courier.id] });
  reject(() => submit(f, c3, aliasDelta(c3, h.courier, '舟哥'), later));
  assert.equal(records(f).find(r => r.id === h.courier.id).version, 2, 'Reading a later version never authorizes a stale target.');
});

test('relation endpoints, exact temporal support and third-party cognitive holder each require their own actual read authority', t => {
  const f = fixture(t), h = seed(f), c = candidate(f, '𠮷砂重述第一响的误信：医生仍拿着铜钥匙。'), s = scope(f);
  const proposal = envelope([create(c, 'recalled-belief', { kind: 'relation', from: ref(h.doctor), to: ref(h.key), predicate: '持有',
    support: { kind: 'existing', target: temporalTarget(h.assertion) } })]);
  read(f, s, { objectIds: [h.doctor.id, h.key.id] }); reject(() => submit(f, c, proposal, s));
  f.store.readCanon(f.lease, s.id, { callId: 'support-only', view: 'history', assertionIds: [h.assertion.assertionId] });
  reject(() => submit(f, c, proposal, s)); assert.ok(!manifest(f, s).networkRecords.some(r => r.id === h.observer.id));
  read(f, s, { objectIds: [h.observer.id] }, 'third-person'); accept(f, c, proposal, s);
  const link = records(f).find(r => r.candidateId === c.id && r.content.kind === 'relation'); assert.ok(link);
  assert.deepEqual(link.content.support, temporalTarget(h.assertion));
});

test('operation-result support still requires reading an old permanent holder rather than treating that ID as a new-key exception', t => {
  const f = fixture(t), h = seed(f), c = candidate(f, '第二响时，𠮷砂又误以为医生已经取回铜钥匙。'), s = scope(f);
  const evidence = [span(c)], state = { version: 2, operations: [{ op: 'assert', key: 'second-belief', activate: false, evidence, content: {
    entry: { id: 'second-custody-belief', layer: 'belief', holder: h.observer.id, subject: '铜钥匙的保管人', value: '医生已取回铜钥匙。', evidence },
    nature: 'state', time: { kind: 'point', frame, at: 2, expression: '第二响', evidence },
  } }] };
  const proposal = envelope([create(c, 'second-link', { kind: 'relation', from: ref(h.doctor), to: ref(h.key), predicate: '持有', support: { kind: 'operation-result', index: 0 } })], state);
  read(f, s, { objectIds: [h.doctor.id, h.key.id] }); reject(() => submit(f, c, proposal, s));
  read(f, s, { objectIds: [h.observer.id] }, 'old-holder'); accept(f, c, proposal, s);
  const current = temporal(f).assertions.find(a => a.candidateId === c.id);
  assert.equal(current.content.entry.holder, h.observer.id); assert.equal(current.content.time.at, 2);
});

test('network relation and relatedTo results do not silently grant read authority to unreturned endpoint records', t => {
  const f = fixture(t), h = seed(f), c = candidate(f, '医生沈澄又补充了自己的称呼。'), s = scope(f);
  const page = read(f, s, { objectIds: [h.link.id] }); assert.deepEqual(listedIds(page), [h.link.id]);
  assert.deepEqual(manifest(f, s).networkRecords.map(r => r.id), [h.link.id]);
  reject(() => submit(f, c, aliasDelta(c, h.doctor, '老沈'), s));
  const related = read(f, s, { relatedTo: h.observer.id, kinds: ['relation'] }, 'holder-neighborhood');
  assert.ok(listedIds(related).includes(h.link.id), 'A belief holder is related even when not from/to.');
  reject(() => submit(f, c, aliasDelta(c, h.observer, '砂子'), s));
});

test('an empty network section does not bypass temporal CAS read proof, while a returned link can supply its exact support', t => {
  const f = fixture(t), h = seed(f), c = candidate(f, '𠮷砂说明，他在第一响只是怀疑医生还持有钥匙，并未确信。'), s = scope(f);
  const content = structuredClone(h.assertion.content);
  content.entry.value = '只是怀疑医生仍持有钥匙。'; content.entry.evidence = [span(c)];
  content.time.evidence = [span(c)]; content.about.evidence = [span(c)];
  const proposal = envelope([], { version: 2, operations: [{ op: 'amend', target: temporalTarget(h.assertion), content,
    reason: '依据本章说明收窄确信程度。', evidence: [span(c)] }] });
  reject(() => submit(f, c, proposal, s));
  read(f, s, { objectIds: [h.link.id] }); assert.ok(manifest(f, s).assertions.some(a => a.interpretationHash === h.assertion.interpretationHash));
  accept(f, c, proposal, s);
  assert.equal(temporal(f).assertions.find(a => a.assertionId === h.assertion.assertionId).interpretationVersion, 2);
  assert.deepEqual(records(f).find(r => r.id === h.link.id), h.link, 'Changing support must not silently rewrite the network relation.');
});

test('stale network support is returned with its exact old body and cannot authorize a new link to that outdated explanation', t => {
  const f = fixture(t), h = seed(f), c2 = candidate(f, '录音证实，𠮷砂在第一响并不确定医生是否仍持有钥匙。');
  const content = structuredClone(h.assertion.content); content.entry.value = '不确定医生是否持有钥匙。';
  content.entry.evidence = [span(c2)]; content.time.evidence = [span(c2)]; content.about.evidence = [span(c2)];
  accept(f, c2, envelope([], { version: 2, operations: [{ op: 'amend', target: temporalTarget(h.assertion), content,
    reason: '旧解释把犹疑写成了确信。', evidence: [span(c2)] }] }));
  const c = candidate(f, '记录员核对了两种解释。'), s = scope(f);
  read(f, s, { objectIds: [h.doctor.id, h.key.id, h.observer.id] });
  const fragments = []; let start = 0;
  do {
    const page = read(f, s, { part: 'record-source', objectId: h.link.id, start, limit: 800 }, `support-${start}`);
    const fragment = page.network.fragment; fragments.push(fragment.text); start = fragment.end;
    if (start === fragment.total) break;
    assert.deepEqual(manifest(f, s).assertions, [], 'A partial supported record grants neither its assertion nor its evidence.');
  } while (fragments.length < 20);
  const returned = JSON.parse(fragments.join(''));
  assert.equal(returned.support.status, 'stale'); assert.equal(returned.support.interpretation.content.entry.value, '医生仍拿着铜钥匙。');
  assert.deepEqual(temporalTarget(returned.support.interpretation), temporalTarget(h.assertion));
  assert.deepEqual(manifest(f, s).assertions, [h.assertion]);
  const proposal = envelope([create(c, 'new-link', { kind: 'relation', from: ref(h.doctor), to: ref(h.key), predicate: '持有', support: { kind: 'existing', target: temporalTarget(h.assertion) } })]);
  // Read authority is necessary, never sufficient to turn stale support into a current assertion.
  reject(() => { submit(f, c, proposal, s); f.store.validateStateProposal(f.lease, c.id, proposal); f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: 'stale-link' }); });
  assert.equal(f.store.getProject(f.p.id).acceptedChapterCount, 2); assert.equal(records(f).length, h.rows.length);
});

test('oversized hints are not delivered records and cannot authorize a destructive edit while smaller results remain reachable', t => {
  const f = fixture(t), c1 = candidate(f, '𠮷砂翻过厚厚的名录，看见一枚铜铃。');
  accept(f, c1, envelope([create(c1, 'large', entity('厚名录', 'item', { description: '一'.repeat(7900) })), create(c1, 'small', entity('铜铃', 'item'))]));
  const large = records(f).find(r => r.content.name === '厚名录'), c = candidate(f, '记录员决定缩短厚名录的说明。'), s = scope(f);
  const oversized = read(f, s, { objectIds: [large.id] }); assert.deepEqual(oversized.network.items, []); assert.ok(oversized.skipped.length);
  assert.equal(oversized.incomplete, true); assert.deepEqual(manifest(f, s).networkRecords, []);
  reject(() => submit(f, c, envelope([amend(c, large, { ...large.content, description: '简短说明。' })]), s));
  const ids = new Set(); let cursor; let pages = 0;
  do {
    const page = read(f, s, { kinds: ['entity'], limit: 1, ...(cursor ? { cursor } : {}) }, `page-${pages++}`);
    page.network.items.forEach(item => ids.add(item.record.id)); cursor = page.nextCursor; assert.ok(pages <= 3);
  } while (cursor);
  assert.ok(ids.has(records(f).find(r => r.content.name === '铜铃').id)); assert.ok(!ids.has(large.id));
  const fragments = []; let start = 0;
  do {
    const page = read(f, s, { part: 'record-source', objectId: large.id, start, limit: 4000 }, `fragment-${start}`);
    assert.equal(page.network.version, 2); assert.deepEqual(page.network.items, []);
    const fragment = page.network.fragment; fragments.push(fragment); start = fragment.end;
    assert.deepEqual(fragment.target, target(large)); assert.ok([...JSON.stringify(page)].length <= s.limits.maxPageUnits);
    if (start < fragment.total) {
      assert.equal(manifest(f, s).networkRecords.some(item => item.id === large.id), false);
      reject(() => submit(f, c, aliasDelta(c, large, '已读？'), s));
    } else break;
  } while (fragments.length < s.limits.maxCalls);
  assert.ok(fragments.length >= 3);
  assert.deepEqual(JSON.parse(fragments.map(item => item.text).join('')).record, large);
  assert.ok(manifest(f, s).networkRecords.some(item => item.id === large.id));
  assert.equal(f.store.listCanonReadScopes(f.p.id, f.job.id).find(item => item.id === s.id).providedNetworkRecordCount, 2);
  accept(f, c, envelope([amend(c, large, { ...large.content, description: '完整读取后根据本章缩短说明。' })]), s);
  assert.equal(records(f).find(item => item.id === large.id).version, 2);
  const archive = f.store.exportProjectBackup(f.p.id), restored = f.open('large-restored.sqlite');
  restored.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(restored.getCanonReadManifest(f.p.id, s.id).networkRecords, manifest(f, s).networkRecords);
  assert.deepEqual(restored.getStoryNetwork(f.p.id), f.store.getStoryNetwork(f.p.id));
  const saved = JSON.parse(archive);
  for (const change of [
    value => { const index = value.rows.canon_reads.findIndex(row => JSON.parse(row.query).part === 'record-source'); value.rows.canon_reads.splice(index, 1); },
    value => { const row = value.rows.canon_reads.find(row => JSON.parse(row.query).part === 'record-source'); const page = JSON.parse(row.result); page.network.fragment.text = page.network.fragment.text.replace('一', '二'); rehashRead(row, page); },
    value => { value.schema = 36; },
  ]) {
    const bad = structuredClone(saved); change(bad);
    assert.throws(() => restored.inspectProjectBackup(seal(bad)), error => error.code === 'INVALID_BACKUP');
  }
});

test('escaped Unicode record fragments adapt to the unchanged page budget and a missing code point grants no authority after restore', t => {
  const f = fixture(t), original = candidate(f, '𠮷砂打开记录册。');
  accept(f, original, envelope([create(original, 'escaped', entity('记录册', 'item', { description: '𠮷"\\'.repeat(2400) }))]));
  const record = records(f)[0]; candidate(f); const s = scope(f), pages = [];
  let start = 0, missing;
  do {
    const page = read(f, s, { part: 'record-source', objectId: record.id, start, limit: 4000 }, `escaped-${start}`);
    pages.push(page); const fragment = page.network.fragment;
    assert.ok([...JSON.stringify(page)].length <= s.limits.maxPageUnits);
    if (missing === undefined) { missing = fragment.end; start = fragment.end + 1; }
    else start = fragment.end;
    if (start >= fragment.total) break;
  } while (pages.length < 20);
  assert.ok(pages.some(page => page.network.fragment.end - page.network.fragment.start < 4000 && page.truncated));
  assert.deepEqual(manifest(f, s).networkRecords, []); assert.deepEqual(manifest(f, s).assertions, []);
  const partial = f.store.exportProjectBackup(f.p.id), restored = f.open('partial-fragments.sqlite');
  restored.restoreProjectBackup(partial, { mode: 'import' });
  assert.deepEqual(restored.getCanonReadManifest(f.p.id, s.id).networkRecords, []);
  assert.throws(() => restored.readCanon(f.lease, s.id, { callId: 'late', view: 'network', part: 'record-source', objectId: record.id, start: missing, limit: 1 }), error => error.code === 'LEASE_LOST');
  const gap = read(f, s, { part: 'record-source', objectId: record.id, start: missing, limit: 1 }, 'fill-exact-gap');
  assert.equal(gap.network.fragment.end, missing + 1);
  assert.deepEqual(manifest(f, s).networkRecords, [record]);
  assert.ok(manifest(f, s).reads.reduce((sum, item) => sum + item.resultUnits, 0) <= s.limits.maxTotalUnits);
  assert.deepEqual(read(f, s, { part: 'record-source', objectId: record.id, start: missing, limit: 1 }, 'fill-exact-gap'), gap);
  assert.equal(manifest(f, s).reads.length, pages.length + 1);
  const other = scope(f); read(f, other, { part: 'record-source', objectId: record.id, start: missing, limit: 1 }, 'one-point');
  assert.deepEqual(manifest(f, other).networkRecords, [], 'A sibling scope cannot borrow this scope\'s complete fragments.');
});

test('read receipts are idempotent and cursors cannot cross another query, project or scope', t => {
  const f = fixture(t), h = seed(f), c = candidate(f), s = scope(f);
  const query = { kinds: ['entity'], limit: 1 }, page = read(f, s, query, 'first'); assert.ok(page.nextCursor);
  assert.deepEqual(read(f, s, query, 'first'), page); assert.equal(manifest(f, s).reads.length, 1);
  reject(() => read(f, s, { ...query, query: '𠮷砂' }, 'first'));
  reject(() => read(f, s, { ...query, query: '沈澄', cursor: page.nextCursor }, 'changed-query'));
  const second = scope(f); reject(() => read(f, second, { ...query, cursor: page.nextCursor }));
  const g = fixture(t); candidate(g); const other = scope(g); reject(() => read(g, other, { ...query, cursor: page.nextCursor }));
  reject(() => read(f, s, { ...query, cursor: `${page.nextCursor}bad` }, 'tampered'));
  assert.equal(manifest(f, s).reads.length, 1); assert.equal(f.store.getChecks(f.p.id, c.id).length, 0); assert.equal(records(f).length, h.rows.length);
});

test('network query rejects cross-view fields and malformed selectors without writing a read receipt', t => {
  const f = fixture(t), h = seed(f); candidate(f); const s = scope(f);
  const badNetwork = [
    { point: { frame, at: 1 } }, { sceneId: 'scene-1' }, { entryIds: ['believed-custody'] }, { assertionIds: [h.assertion.assertionId] },
    { nodeIds: ['scene-1'] }, { chapterFrom: 1 }, { projectId: f.p.id }, { canonRevision: 0 },
    { objectIds: [] }, { objectIds: [h.doctor.id, 7] }, { kinds: ['entity', 'entity'] }, { kinds: ['person'] },
    { relatedTo: [h.observer.id] }, { status: 'asserted' }, { limit: 17 }, { limit: 1.5 },
    { part: 'record-source', objectId: h.doctor.id, start: 0 },
    { part: 'record-source', objectId: h.doctor.id, start: 0, limit: 4001 },
    { part: 'record-source', objectId: h.doctor.id, start: 0, limit: 1, objectIds: [h.doctor.id] },
    { part: 'record-source', objectId: h.doctor.id, start: -1, limit: 1 },
  ];
  for (const [index, query] of badNetwork.entries()) assert.throws(() => read(f, s, query, `bad-${index}`), error => error?.code === 'INVALID_CANON_READ');
  for (const query of [{ view: 'history', objectIds: [h.doctor.id] }, { view: 'plan', relatedTo: h.line.id }, { kinds: ['entity'] }]) {
    assert.throws(() => f.store.readCanon(f.lease, s.id, { callId: 'cross-view', ...query }), error => error?.code === 'INVALID_CANON_READ');
  }
  assert.deepEqual(manifest(f, s).reads, []); assert.deepEqual(manifest(f, s).networkRecords, []);
  assert.equal(read(f, s, { objectIds: [h.doctor.id] }, 'valid').network.items[0].record.id, h.doctor.id);
});

test('network, temporal and source reads share the call limit, including empty searches and replay receipts', t => {
  const f = fixture(t), h = seed(f); candidate(f); const s = scope(f);
  for (let i = 0; i < 8; i++) {
    read(f, s, { query: '未被记载的天文台' }, `network-${i}`);
    f.store.readCanon(f.lease, s.id, { callId: `history-${i}`, view: 'history', query: '未被记载的天文台' });
    f.store.readCanonSource(f.lease, s.id, { callId: `source-${i}`, revisionId: h.c.id, start: 0, limit: 1 });
  }
  assert.equal(manifest(f, s).reads.length, s.limits.maxCalls);
  assert.throws(() => read(f, s, { part: 'record-source', objectId: h.courier.id, start: 0, limit: 4000 }, 'over-shared-limit'), error => error?.code === 'CANON_READ_BUDGET');
  assert.deepEqual(manifest(f, s).networkRecords, [], 'A rejected page cannot grant authority even though the target exists.');
  assert.deepEqual(read(f, s, { query: '未被记载的天文台' }, 'network-0').network.items, []);
  assert.equal(manifest(f, s).reads.length, s.limits.maxCalls, 'Replay returns the receipt without spending a second call.');
});

test('network and prose share total result units, and an expired or replaced lease cannot replay a cached network page', t => {
  const f = fixture(t), c1 = candidate(f, `名录。${'𠮷'.repeat(3000)}`);
  accept(f, c1, envelope([create(c1, 'register', entity('名录', 'item', { description: '册'.repeat(3000) }), '名录。')]));
  candidate(f); const s = scope(f), object = records(f)[0];
  const firstQuery = { objectIds: [object.id] }, first = read(f, s, firstQuery, 'network-first');
  let exhausted = false;
  for (let i = 1; i < s.limits.maxCalls; i++) {
    const before = manifest(f, s).reads;
    try {
      if (i % 2) f.store.readCanonSource(f.lease, s.id, { callId: `source-${i}`, revisionId: c1.id, start: 0, limit: 3000 });
      else read(f, s, firstQuery, `network-${i}`);
    } catch (error) {
      assert.equal(error.code, 'CANON_READ_BUDGET'); assert.deepEqual(manifest(f, s).reads, before); exhausted = true; break;
    }
  }
  const receipt = manifest(f, s); assert.equal(exhausted, true); assert.ok(receipt.reads.length < s.limits.maxCalls);
  const networkUnits = receipt.reads.filter(r => r.kind === 'search').reduce((n, r) => n + r.resultUnits, 0);
  const sourceUnits = receipt.reads.filter(r => r.kind === 'source').reduce((n, r) => n + r.resultUnits, 0);
  assert.ok(networkUnits > 0 && sourceUnits > 0 && networkUnits + sourceUnits <= s.limits.maxTotalUnits);
  assert.deepEqual(read(f, s, firstQuery, 'network-first'), first);
  const oldLease = f.lease; f.now += 1_000_000;
  const other = f.open(); f.lease = other.claimJob(f.p.id, f.job.id);
  assert.throws(() => f.store.readCanon(oldLease, s.id, { callId: 'network-first', view: 'network', ...firstQuery }), error => error?.code === 'LEASE_LOST');
  assert.throws(() => read(f, s, firstQuery, 'network-first'), error => error?.code === 'CANON_SCOPE_OWNER');
});

test('private revision reads follow the actual old prefix and cancellation never grants access to the abandoned branch', t => {
  const f = fixture(t, 3); installPlan(f, 3); const h = seed(f);
  const c2 = candidate(f, '邮差沈澄说明：“小舟是我的旧称。”'); accept(f, c2, aliasDelta(c2, h.courier, '小舟'));
  accept(f, candidate(f, '小舟离开渡口。'));
  const work = revision(f), early = scope(work, 'plan');
  assert.equal(early.canonRevision, 1); assert.deepEqual(read(work, early, { query: '小舟' }).network.items, []);
  const old = read(work, early, { objectIds: [h.courier.id] }, 'old-id').network.items[0].record; assert.equal(old.version, 1);
  const privateCandidate = candidate(work, '邮差澄清：“渡鸦才是我的旧称，小舟不是。”'), s = scope(work);
  read(work, s, { objectIds: [h.courier.id] }); accept(work, privateCandidate, aliasDelta(privateCandidate, old, '渡鸦'), s);
  const privateScope = scope(work, 'plan'); const privatePage = read(work, privateScope, { query: '渡鸦' }); assert.equal(privatePage.network.items.length, 1);
  assert.deepEqual(records(f).find(r => r.id === h.courier.id).content.aliases, ['小舟']);
  reject(() => f.store.readCanonSource(work.lease, privateScope.id, { callId: 'old-suffix', revisionId: c2.id, start: 0, limit: 4 }));
  f.store.cancelJob(f.p.id, work.job.id); reject(() => read(work, privateScope, { query: '渡鸦' }, 'after-cancel'));
  const retry = revision(f), retryScope = scope(retry, 'plan');
  assert.deepEqual(read(retry, retryScope, { query: '渡鸦' }).network.items, []);
  reject(() => retry.store.readCanonSource(retry.lease, retryScope.id, { callId: 'abandoned-source', revisionId: privateCandidate.id, start: 0, limit: 4 }));
  reject(() => read(retry, privateScope, { objectIds: [h.courier.id] }, 'stolen-scope'));
  const replacement = candidate(retry, '邮差澄清：“白鹭才是我的旧称。”'), replacementScope = scope(retry);
  read(retry, replacementScope, { objectIds: [h.courier.id] }); accept(retry, replacement, aliasDelta(replacement, old, '白鹭'), replacementScope);
  accept(retry, candidate(retry, '白鹭离开渡口。'));
  assert.equal(f.store.getJob(f.p.id, retry.job.id).revision.status, 'published');
  startJob(f); const published = scope(f, 'plan');
  assert.equal(read(f, published, { query: '白鹭' }).network.items[0].record.candidateId, replacement.id);
  assert.deepEqual(read(f, published, { query: '小舟' }, 'old-official').network.items, []);
  assert.deepEqual(read(f, published, { query: '渡鸦' }, 'cancelled-private').network.items, []);
});

test('backup preserves exact network read receipts but neither restore nor rehashed payloads can invent read authority', t => {
  const f = fixture(t), h = seed(f), c = candidate(f, '邮差沈澄说明：“小舟是我的旧称。”'), s = scope(f);
  read(f, s, { objectIds: [h.courier.id] }); accept(f, c, aliasDelta(c, h.courier, '小舟'), s);
  const idleScope = scope(f, 'plan'); read(f, idleScope, { objectIds: [h.link.id] });
  f.store.pauseJob(f.p.id, f.job.id); const encoded = f.store.exportProjectBackup(f.p.id), archive = JSON.parse(encoded);
  const restored = f.open('restored.sqlite'); restored.restoreProjectBackup(encoded, { mode: 'import' });
  assert.deepEqual(restored.getCanonReadManifest(f.p.id, s.id), manifest(f, s)); assert.deepEqual(restored.getStoryNetwork(f.p.id), f.store.getStoryNetwork(f.p.id));
  restored.configureRestoredJob(f.p.id, f.job.id, { expectedFence: restored.getJob(f.p.id, f.job.id).fence, connectionId: 'reconnected', mcpBindings: [] });
  restored.resumeJob(f.p.id, f.job.id); const lease = restored.claimJob(f.p.id, f.job.id);
  reject(() => restored.readCanon(lease, idleScope.id, { callId: 'old-capability', view: 'network' }));
  const mutations = [
    a => { const row = a.rows.canon_reads.find(r => r.scope_id === s.id), q = JSON.parse(row.query); q.objectIds = [h.doctor.id]; row.query = stable(q); },
    a => { const row = a.rows.canon_reads.find(r => r.scope_id === s.id), page = JSON.parse(row.result), record = page.network.items[0].record;
      record.content.aliases = ['未曾揭示的暗号']; const { hash: _hash, ...body } = record; record.hash = networkRecordHash(body); rehashRead(row, page); },
    a => { const row = a.rows.canon_reads.find(r => r.scope_id === s.id), page = JSON.parse(row.result); page.network.items = []; rehashRead(row, page); },
    a => { a.rows.canon_reads = a.rows.canon_reads.filter(r => r.scope_id !== s.id); },
    a => { a.rows.canon_reads = a.rows.canon_reads.filter(r => r.scope_id !== s.id);
      const row = a.rows.canon_read_scopes.find(r => r.id === s.id), downgraded = JSON.parse(row.payload); downgraded.recipeVersion = 'canon-read-v2';
      const { basisHash: _basis, sealed: _sealed, ...body } = downgraded; downgraded.basisHash = digest(body); row.payload = JSON.stringify(downgraded); },
    a => { const row = a.rows.canon_reads.find(r => r.scope_id === idleScope.id), page = JSON.parse(row.result); page.network.items[0].support.status = 'retracted'; rehashRead(row, page); },
  ];
  for (const mutate of mutations) {
    const bad = structuredClone(archive); mutate(bad);
    assert.throws(() => restored.inspectProjectBackup(seal(bad)), error => error?.code === 'INVALID_BACKUP', 'Recomputing all local hashes cannot authorize an unread state amendment.');
  }
});
