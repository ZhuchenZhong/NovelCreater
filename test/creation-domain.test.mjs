import test from 'node:test';
import assert from 'node:assert/strict';
import { Value } from 'typebox/value';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { CREATION_DIMENSIONS, CREATION_REVIEW_ASPECTS, CREATION_STAGES } from '../dist/creation/types.js';
import { creationSubmissionSchema, creationInstructions } from '../dist/creation/schema.js';
import { CREATION_LIMITS, creationInput, hashCreationInput, createCreationMaterial, creationMaterialRef, validateCreationContext,
  validateCreationSubmission, validateCreationMaterials, writerProjection, createAuthorProjection, creationRunProjections } from '../dist/creation/domain.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';

// Original mechanism fixtures; passing these tests says nothing about model or literary quality.
import { project, inputHash, copy, context, direction, foundation, architecture, materials, review, evidence, issue, rehash } from './helpers/creation-fixtures.mjs';
const throws = (fn, code) => assert.throws(fn, error => typeof error?.code === 'string' && (!code || error.code === code));

test('creation advertises one bounded strict stage at a time, with no external schema refs', t => {
  const sizes = {};
  for (const stage of CREATION_STAGES) {
    const schema = creationSubmissionSchema(stage);
    const serialized = JSON.stringify(schema);
    sizes[stage] = [...serialized].length;
    assert.ok(sizes[stage] < 18000);
    assert.equal(serialized.includes('"$ref"'), false);
    assert.equal(schema.properties.stage.const, stage);
    assert.match(creationInstructions(stage), /不是已发生事实/);
  }
  t.diagnostic(`Real advertised JSON schema code points: ${JSON.stringify(sizes)}`);
});

test('creation material pipeline preserves exact upstream refs and accepts a bound editorial recommendation', () => {
  const records = materials();
  assert.deepEqual(records.map(record => record.basedOn.length), [0, 1, 2]);
  assert.equal(validateCreationSubmission(review(records), context('review', records)).content.status, 'ready');
  assert.equal(records.some(record => Object.hasOwn(record, 'approved')), false);
  const projection = createAuthorProjection(records, inputHash);
  assert.deepEqual(projection.refs, records.map(creationMaterialRef));
  projection.guide.direction.selectionReason = 'changed';
  assert.notEqual(records[0].content.selectionReason, 'changed');
});

test('creation input hashing binds the full supported input, rejects pretend attachments, and ignores runtime policy changes', () => {
  const input = creationInput(project);
  assert.equal(hashCreationInput(creationInput({ ...project, policyHash: 'f'.repeat(64), acceptedChapterCount: 3 })), inputHash);
  for (const field of ['id', 'title', 'brief']) assert.notEqual(hashCreationInput({ ...input, project: { ...input.project, [field]: `${input.project[field]}更改` } }), inputHash);
  assert.notEqual(hashCreationInput({ ...input, project: { ...input.project, genres: ['实验'] } }), inputHash);
  throws(() => hashCreationInput({ ...input, sources: [{ kind: 'image', description: 'unread' }] }), 'INVALID_CREATION_INPUT');
  const changed = context('direction'); changed.project.brief += '另一个要求';
  throws(() => validateCreationContext(changed), 'CREATION_INPUT_CHANGED');
});

test('rewritten input or upstream material cannot reuse old descendants even with freshly recomputed outer hashes', () => {
  const records = materials();
  throws(() => writerProjection(records, 'f'.repeat(64)), 'CREATION_MATERIAL_CHANGED');
  const changed = copy(records);
  changed[0].content.selectionReason += '修改方向'; changed[0] = rehash(changed[0]);
  changed[1] = rehash(changed[1]);
  throws(() => validateCreationMaterials(changed, inputHash), 'CREATION_MATERIAL_CHANGED');
  const tampered = copy(records); tampered[2].content.book.throughline += '未重算';
  throws(() => validateCreationMaterials(tampered, inputHash), 'CREATION_MATERIAL_CHANGED');
});

test('six creative dimensions and a real selected alternative are required without a binary genre switch', () => {
  const submission = direction();
  assert.ok(Value.Check(creationSubmissionSchema('direction'), submission));
  submission.content.writerGuidance[5].dimension = 'voice';
  throws(() => validateCreationSubmission(submission, context('direction')));
  const unknown = direction(); unknown.content.selectedKey = 'invented';
  throws(() => validateCreationSubmission(unknown, context('direction')));
  const range = direction(); range.content.length.min = range.content.length.max + 1;
  throws(() => validateCreationSubmission(range, context('direction')));
});

test('same-name characters remain distinct and design references cannot silently invent or merge actors', () => {
  const records = materials();
  assert.equal(records[1].content.characters[0].name, records[1].content.characters[1].name);
  assert.notEqual(records[1].content.characters[0].key, records[1].content.characters[1].key);
  for (const mutate of [draft => { draft.content.characters[1].key = 'doctor'; },
    draft => { draft.content.relationships[0].to = 'unknown'; }, draft => { draft.content.secrets[0].knowerKeys = ['unknown']; },
    draft => { draft.content.relationships[0].to = 'doctor'; }]) {
    const draft = foundation(); mutate(draft);
    throws(() => validateCreationSubmission(draft, context('foundation', [records[0]])));
  }
});

test('architecture references exact design characters, lines and phases while allowing quiet scenes and one phase', () => {
  const records = materials();
  assert.equal(records[2].content.phases.length, 1);
  for (const mutate of [draft => { draft.content.storylines[0].characterKeys = ['invented']; },
    draft => { draft.content.currentArc.phaseKey = 'missing'; }, draft => { draft.content.currentArc.beats[0].storylineKeys = ['missing']; },
    draft => { draft.content.setups[0].neededBeforePhaseKey = 'missing'; }, draft => { draft.content.phases[0].key = 'trust'; }]) {
    const draft = architecture(); mutate(draft);
    throws(() => validateCreationSubmission(draft, context('architecture', records.slice(0, 2))));
  }
});

test('strict submission schemas reject unknown fields, canon evidence, and cross-stage content', () => {
  const extra = direction(); extra.content.writerGuidance[0].toolPermission = 'all';
  throws(() => validateCreationSubmission(extra, context('direction')));
  const canon = foundation(); canon.content.samples[0].evidence = [{ revisionId: 'fake', start: 0, end: 1, quote: '字' }];
  const records = materials();
  throws(() => validateCreationSubmission(canon, context('foundation', records.slice(0, 1))));
  throws(() => validateCreationSubmission(architecture(), context('foundation', records.slice(0, 1))), 'CREATION_STAGE_MISMATCH');
  const host = direction(); host.inputHash = inputHash;
  throws(() => validateCreationSubmission(host, context('direction')));
});

test('review must bind exactly the current three material hashes with no duplicates or stale versions', () => {
  const records = materials();
  for (const mutate of [draft => { draft.content.materials.pop(); }, draft => { draft.content.materials[1] = draft.content.materials[0]; },
    draft => { draft.content.materials[0].hash = 'f'.repeat(64); }]) {
    const draft = review(records); mutate(draft);
    throws(() => validateCreationSubmission(draft, context('review', records)));
  }
  const reordered = review(records); reordered.content.materials.reverse();
  assert.equal(validateCreationSubmission(reordered, context('review', records)).content.status, 'ready');
});

test('review evidence locates immutable field strings with Unicode code points, not UTF16 or whole-JSON offsets', () => {
  const records = materials();
  const draft = review(records, 'revise'); draft.content.issues.push(issue(records));
  assert.equal(validateCreationSubmission(draft, context('review', records)).content.issues[0].evidence[0].quote, '𠮷');
  for (const change of [{ end: 2 }, { path: '/samples/00/text' }, { path: '/samples/0' }, { path: '/samples/0/toString' },
    { path: '/samples/~2/text' }, { quote: '吉' }, { start: 1, end: 1 }, { material: { stage: 'foundation', hash: 'f'.repeat(64) } }]) {
    const invalid = copy(draft); Object.assign(invalid.content.issues[0].evidence[0], change);
    throws(() => validateCreationSubmission(invalid, context('review', records)));
  }
});

test('blocking unresolved design decisions cannot be waved through by ready; deferred questions remain possible', () => {
  const records = materials(items => { items[0].content.unresolved.push({ key: 'unsure', question: '选择何种结尾？', blocking: true, revisitWhen: '正式起稿前' }); });
  throws(() => validateCreationSubmission(review(records), context('review', records)), 'CREATION_REVIEW_CONFLICT');
  const deferred = materials(items => { items[2].content.unresolved.push({ key: 'open-ending', question: '守门人是否离开？', blocking: false, revisitWhen: '进入收束阶段时' }); });
  assert.equal(validateCreationSubmission(review(deferred), context('review', deferred)).content.status, 'ready');
});

test('review results distinguish ready, revise, and inability; completeness is not an implicit pass', () => {
  const records = materials();
  const bad = review(records); bad.content.issues.push(issue(records));
  throws(() => validateCreationSubmission(bad, context('review', records)), 'CREATION_REVIEW_CONFLICT');
  throws(() => validateCreationSubmission(review(records, 'revise'), context('review', records)), 'CREATION_REVIEW_CONFLICT');
  for (const assessment of ['needs-revision', 'uncertain']) {
    const draft = review(records); draft.content.checks[0].assessment = assessment;
    throws(() => validateCreationSubmission(draft, context('review', records)), 'CREATION_REVIEW_CONFLICT');
  }
  const incomplete = review(records); incomplete.content.checks.pop();
  throws(() => validateCreationSubmission(incomplete, context('review', records)));
  const unavailable = review(records, 'unavailable'); unavailable.content.checks = [];
  assert.equal(validateCreationSubmission(unavailable, context('review', records)).content.status, 'unavailable');
});

test('combined projections validate the whole prefix and detach both views from the source', () => {
  const records = materials();
  const original = structuredClone(records);
  const views = creationRunProjections(records, inputHash);
  assert.deepEqual(views, { writing: writerProjection(records, inputHash), author: createAuthorProjection(records, inputHash) });
  views.writing.writerGuidance[0].instruction = 'mutated';
  views.author.guide.direction.selected.key = 'mutated';
  assert.deepEqual(records, original);
  records.at(-1).hash = '0'.repeat(64);
  throws(() => creationRunProjections(records, inputHash), 'CREATION_MATERIAL_CHANGED');
});

test('writer projection carries only guidance; author guide retains secrets but omits trials and rejected choices', () => {
  const records = materials();
  const writer = writerProjection(records, inputHash);
  assert.deepEqual(writer.materials, [creationMaterialRef(records[0])]);
  const text = JSON.stringify(writer);
  for (const forbidden of ['AUTHOR_SECRET_', 'FUTURE_ENDING_', '𠮷把钥匙', 'selectedKey', 'selectionReason', 'knowerKeys', project.brief]) assert.equal(text.includes(forbidden), false);
  assert.equal(JSON.stringify(createAuthorProjection(records, inputHash)).includes('AUTHOR_SECRET_'), true);
  const author = createAuthorProjection(records, inputHash);
  assert.equal(JSON.stringify(author).includes('𠮷把钥匙'), false);
  assert.equal(JSON.stringify(author).includes('investigation'), false);
  assert.equal(JSON.stringify(author).includes('writerGuidance'), false);
  assert.equal(author.guide.direction.selected.key, 'quiet');
  writer.writerGuidance[0].instruction = 'mutated';
  assert.notEqual(records[0].content.writerGuidance[0].instruction, 'mutated');
});

test('context is a fixed inception scope and rejects phase skipping, nonempty canon, and cycle resets outside bounds', () => {
  for (const mutate of [ctx => { ctx.chapter = 2; }, ctx => { ctx.canon.entries.push({ id: 'fake' }); }, ctx => { ctx.canon.revision = 1; },
    ctx => { ctx.previousChapters.push({ text: 'future' }); }, ctx => { ctx.creation.cycle = 0; }, ctx => { ctx.creation.cycle = 4; }]) {
    const ctx = context('direction'); mutate(ctx); throws(() => validateCreationContext(ctx));
  }
  throws(() => validateCreationContext(context('review', [])), 'CREATION_STAGE_MISMATCH');
  throws(() => validateCreationContext(context('direction', materials())), 'CREATION_STAGE_MISMATCH');
});

test('a new revision cycle may retain historical review guidance without treating its refs as current authority', () => {
  const records = materials(); const historical = review(records, 'revise').content; historical.issues.push(issue(records));
  assert.equal(validateCreationContext(context('direction', [], { cycle: 2, previousReview: historical })).creation.cycle, 2);
  throws(() => validateCreationContext(context('direction', [], { previousReview: historical })));
  const fresh = materials(items => { items[0].content.selectionReason += '第二轮重新选择'; });
  throws(() => validateCreationSubmission({ stage: 'review', content: historical }, context('review', fresh, { cycle: 2, previousReview: historical })), 'CREATION_MATERIAL_CHANGED');
});

test('serialized material limits fail before model use without silently trimming content or evidence', () => {
  const records = materials(); const big = foundation();
  big.content.world = Array.from({ length: 24 }, (_, i) => ({ key: `place-${i}`, kind: 'place', name: `地点${i}`, description: '甲'.repeat(1500), limits: [], storyUse: '乙'.repeat(500) }));
  assert.ok(Value.Check(creationSubmissionSchema('foundation'), big));
  throws(() => validateCreationSubmission(big, context('foundation', records.slice(0, 1))), 'CREATION_BUDGET_EXCEEDED');
  const ctx = context('review', records); ctx.project.brief = '长'.repeat(100000); ctx.creation.inputHash = hashCreationInput(creationInput(ctx.project));
  ctx.creation.previousReview = { ...review(records).content, summary: '字'.repeat(20000) }; ctx.creation.cycle = 2;
  throws(() => validateCreationContext(ctx), 'CREATION_BUDGET_EXCEEDED');
  assert.ok(CREATION_LIMITS.context < 200000);
});

test('hashes are insensitive to object key order but preserve array order and reject malformed Unicode', () => {
  const input = creationInput(project);
  assert.equal(hashCreationInput({ sources: [], project: { brief: project.brief, genres: [...project.genres], title: project.title, id: project.id }, version: 'creation-input-v1' }), inputHash);
  assert.notEqual(hashCreationInput({ ...input, project: { ...input.project, genres: [...input.project.genres].reverse() } }), inputHash);
  const bad = direction(); bad.content.selectionReason = '\ud800';
  throws(() => validateCreationSubmission(bad, context('direction')));
});

test('cumulative next-stage packet is checked before saving legal individual materials; shorter retry remains valid', () => {
  const largeProject = { ...project, brief: '原始构思'.repeat(15500) };
  const hash = hashCreationInput(creationInput(largeProject));
  const records = [];
  const ctx = stage => ({ ...context(stage, records), project: largeProject,
    creation: { stage, cycle: 1, inputHash: hash, materials: records } });
  const d = direction();
  d.content.alternatives = [d.content.alternatives[0], ...Array.from({ length: 3 }, (_, i) => ({ key: `rejected-${i}`,
    concept: '备'.repeat(1500), appeal: '案'.repeat(1500), tradeoff: '舍'.repeat(1000) }))];
  records.push(createCreationMaterial(d, ctx('direction')));
  const f = foundation();
  f.content.samples = Array.from({ length: 4 }, (_, i) => ({ key: `trial-${i}`, purpose: '探索声音', text: '试'.repeat(5900), characterKeys: ['doctor'] }));
  records.push(createCreationMaterial(f, ctx('foundation')));
  const a = architecture();
  a.content.book.deliberatelyOpen = Array.from({ length: 15 }, () => '悬'.repeat(1500));
  assert.ok(Value.Check(creationSubmissionSchema('architecture'), a));
  assert.ok([...JSON.stringify(a.content)].length < CREATION_LIMITS.architecture);
  throws(() => createCreationMaterial(a, ctx('architecture')), 'CREATION_BUDGET_EXCEEDED');
  // The previously accepted prefix and exact refs survive the failed submission.
  assert.equal(records.length, 2);
  const shortened = createCreationMaterial(architecture(), ctx('architecture'));
  const full = [...records, shortened];
  assert.ok([...JSON.stringify(full)].length > 35000);
  assert.ok([...JSON.stringify(creationRunProjections(full, hash))].length < 5000);
});

test('retained runtime guide has a cumulative bound independent of trials and stage-local allowances', () => {
  const records = [createCreationMaterial(direction(), context('direction'))];
  const f = foundation();
  f.content.world = Array.from({ length: 10 }, (_, i) => ({ key: `world-${i}`, kind: 'rule', name: `规则${i}`,
    description: '设'.repeat(1500), limits: [], storyUse: '定'.repeat(800) }));
  records.push(createCreationMaterial(f, context('foundation', records)));
  const a = architecture();
  a.content.book.deliberatelyOpen = Array.from({ length: 7 }, () => '问'.repeat(1500));
  assert.ok(Value.Check(creationSubmissionSchema('architecture'), a));
  assert.ok([...JSON.stringify(a.content)].length < CREATION_LIMITS.architecture);
  assert.ok([...JSON.stringify({ operation: 'design', context: context('architecture', records), submission: a })].length < CREATION_LIMITS.context);
  throws(() => createCreationMaterial(a, context('architecture', records)), 'CREATION_BUDGET_EXCEEDED');
  records.push(createCreationMaterial(architecture(), context('architecture', records)));
  const projections = creationRunProjections(records, inputHash);
  assert.ok([...JSON.stringify(projections)].length <= CREATION_LIMITS.runtime);
  assert.equal(projections.author.guide.foundation.world.length, 10);
});

test('production offline fixture completes all design stages while explicitly declining literary or user-intent claims', async () => {
  const provider = new FixtureProvider();
  const records = [];
  for (const stage of CREATION_STAGES) {
    const ctx = context(stage, records);
    const draft = await provider.design(ctx, new AbortController().signal);
    validateCreationSubmission(draft, ctx);
    if (stage !== 'review') records.push(createCreationMaterial(draft, ctx));
    else {
      assert.equal(draft.content.status, 'ready');
      assert.match(draft.content.summary, /静态演示/);
      assert.match(draft.content.summary, /没有核验是否符合用户构思/);
      assert.ok(draft.content.checks.every(check => check.assessment === 'not-applicable'));
    }
  }
  assert.match(records[0].content.alternatives[0].concept, /林青/);
  assert.match(records[1].content.world[0].description, /账本/);
  await assert.rejects(provider.design(context('direction'), AbortSignal.abort()));
});
