import assert from 'node:assert/strict';
import test from 'node:test';
import { hashText } from '../dist/core/validation.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { compileBookRepairTargetCommitment, compileBookRepairTargetDocument, compileBookRepairTargetUniverse,
  validateBookRepairTargetCommitment, validateBookRepairTargetIdentity,
  verifyBookRepairTargetDocument, verifyBookRepairTargetUniverse } from '../dist/book-closure/repair-target-domain.js';
import { compileBookReviewDocument } from '../dist/book-closure/review-document-pages.js';

// Pure domain fixtures are not actual adoption, delivery or completeness proof.
const basis = () => ({ projectId: 'repair-project', taskId: 'repair-task', runId: 'repair-run',
  basisHash: hash('manuscript'), ledgerHash: hash('current-ledger') });
const raw = (key = 'one') => ({ requestId: `request-${key}`, outputId: `output-${key}`, outputHash: hash(`raw-${key}`),
  toolCallId: `call-${key}`, argumentsHash: hashText(`{\n "summary": "raw-${key}"\n}`) });
function issue(key = 'one', changes = {}) {
  const body = { issueId: `source-issue-${hash(key)}`, version: 1, previousHash: null, roundRevision: 1,
    origin: 'author-explicit', mandatory: true, inventoryItemIds: [`inventory-${key}`], title: '未兑现的承诺',
    question: `人物旧信中的秘密需要交代：${key}`, disposition: 'open', rationale: '本稿仍然未交代。',
    evidence: [{ grantId: `grant-${key}`, sourceId: `source-${key}`, textHash: hash(`text-${key}`), kind: 'prose', start: 0, end: 2, quote: '旧信' }],
    supersededBy: null, ...changes };
  return { kind: 'issue', issue: { ...body, hash: hash(body) }, ledgerHash: basis().ledgerHash, raw: raw(`issue-${key}`) };
}
function concern(key = 'one', changes = {}) {
  const body = { title: '人物动机未被展开', detail: '人物在关键选择之前缺少足够的内心和行动铺垫。', repair: 'revise', evidence: [], ...changes };
  return { kind: 'concern', scopeId: `scope-${key}`, resultId: `result-${key}`, requestId: `request-concern-${key}`, index: 0,
    concern: { ...body, hash: hash(body) }, raw: raw(`concern-${key}`) };
}
const invalid = error => error?.code === 'BOOK_REPAIR_TARGET_INVALID';
const changedDocument = error => error?.code === 'BOOK_REVIEW_DOCUMENT_INVALID';

test('canonical visual targets preserve the complete author/image requirement and bind it in the universe without altering legacy roots', () => {
  const old = issue(), body = { version: 'book-visual-requirement-v1', sourceId: old.issue.inventoryItemIds[0], sourceHash: hash('image-source'),
    image: { version: 'book-source-image-v1', source: { materialId: 'material', version: 1, hash: hash('material') }, artifactHash: hash('artifact'),
      view: { hash: hash('png'), bytes: 80, mimeType: 'image/png', width: 8, height: 8, colourSpace: 'srgb', bitDepth: 8 } },
    author: { purpose: 'requirement', reference: { target: 'character', description: '蓝衣银扣，不把模型观察写成作者要求。', focus: ['衣着'] } } };
  const requirement = { ...body, hash: hash(body) }, source = { ...old, visualRequirement: requirement };
  const legacy = compileBookRepairTargetUniverse(basis(), [old]), visual = compileBookRepairTargetUniverse(basis(), [source]);
  assert.equal(Object.hasOwn(legacy.targets[0], 'visualRequirement'), false);
  assert.deepEqual(visual.targets[0].visualRequirement, requirement); assert.notEqual(visual.commitment.hash, legacy.commitment.hash);
  const document = compileBookRepairTargetDocument(basis(), source), joined = JSON.parse(document.pages.map(page => page.text).join(''));
  assert.deepEqual(joined.visualRequirement, requirement); assert.deepEqual(joined.raw, old.raw);
  verifyBookRepairTargetDocument(basis(), source, document.manifest, document.pages);
  assert.throws(() => verifyBookRepairTargetUniverse(basis(), [old], visual.commitment));
  assert.throws(() => verifyBookRepairTargetDocument(basis(), old, document.manifest, document.pages));
  const changedBody = { ...body, author: { ...body.author, reference: { ...body.author.reference, description: '红衣。' } } };
  const changed = { ...source, visualRequirement: { ...changedBody, hash: hash(changedBody) } };
  assert.notEqual(compileBookRepairTargetCommitment(basis(), [changed]).hash, visual.commitment.hash);
  assert.throws(() => compileBookRepairTargetUniverse(basis(), [{ ...concern(), visualRequirement: requirement }]));
  const wrong = { ...body, sourceId: 'not-an-issue-member' };
  assert.throws(() => compileBookRepairTargetUniverse(basis(), [{ ...old, visualRequirement: { ...wrong, hash: hash(wrong) } }]));
});

test('65 distinct concern producers and 129 real-format issue references produce one bounded commitment without losing a target', () => {
  const sources = [...Array.from({ length: 129 }, (_, index) => issue(String(index))), ...Array.from({ length: 65 }, (_, index) => concern(String(index)))];
  const compiled = compileBookRepairTargetUniverse(basis(), sources);
  assert.equal(compiled.targets.length, 194); assert.equal(compiled.commitment.count, 194);
  assert.equal(compiled.commitment.issueCount, 129); assert.equal(compiled.commitment.concernCount, 65);
  assert.equal(new Set(compiled.targets.slice(129).map(target => target.identity.hash)).size, 1, 'identical content from distinct producers is retained');
  assert(Buffer.byteLength(JSON.stringify(compiled.commitment)) < 1000);
  assert.deepEqual(compileBookRepairTargetCommitment(basis(), sources), compiled.commitment);
  verifyBookRepairTargetUniverse(basis(), sources, compiled.commitment);
  assert.throws(() => verifyBookRepairTargetUniverse(basis(), sources, compileBookRepairTargetCommitment(basis(), sources.slice(0, -1))), invalid);
});

test('empty and mixed universes have fixed ordering independent of caller order and object insertion order', () => {
  const empty = compileBookRepairTargetCommitment(basis(), []); assert.equal(empty.count, 0);
  validateBookRepairTargetCommitment(empty); verifyBookRepairTargetUniverse(basis(), [], empty);
  const a = concern('z'); const b = { ...concern('z'), index: 2 }; const c = { ...concern('z'), index: 10 };
  const sources = [c, concern('a'), issue('z'), b, issue('a'), a];
  const expected = compileBookRepairTargetUniverse(basis(), sources);
  const permuted = sources.toReversed().map(source => Object.fromEntries(Object.entries(source).toReversed()));
  assert.deepEqual(compileBookRepairTargetUniverse(basis(), permuted), expected);
  assert.deepEqual(expected.targets.slice(2).map(target => [target.identity.scopeId, target.identity.index]),
    [['scope-a', 0], ['scope-z', 0], ['scope-z', 2], ['scope-z', 10]]);
  assert(expected.targets[0].identity.issueId < expected.targets[1].identity.issueId);
});

test('same producer duplicate, conflicting result/request, and multiple current versions cannot silently collapse', () => {
  const item = concern(); const current = issue();
  const conflicts = [
    [item, structuredClone(item)],
    [item, { ...item, resultId: 'different-result' }],
    [item, { ...item, index: 1, resultId: 'different-result' }],
    [item, { ...item, index: 1, requestId: 'different-request', raw: { ...item.raw, requestId: 'different-request' } }],
    [item, { ...item, scopeId: 'different-scope' }],
    [current, structuredClone(current)],
    [current, issue('one', { version: 2, previousHash: current.issue.hash, roundRevision: 2 })],
  ];
  for (const sources of conflicts) assert.throws(() => compileBookRepairTargetUniverse(basis(), sources), invalid);
});

test('independent raw identity is committed and contradictory output/call identities are rejected', () => {
  const a = issue('a'), b = issue('b');
  const valid = [a, { ...b, raw: structuredClone(a.raw) }];
  assert.equal(compileBookRepairTargetCommitment(basis(), valid).count, 2, 'one adopted raw may produce multiple issues');
  const old = compileBookRepairTargetCommitment(basis(), [a]);
  for (const field of ['outputHash', 'argumentsHash']) {
    const changed = { ...a, raw: { ...a.raw, [field]: hash(`changed-${field}`) } };
    assert.notEqual(compileBookRepairTargetCommitment(basis(), [changed]).hash, old.hash);
    assert.throws(() => verifyBookRepairTargetUniverse(basis(), [a], compileBookRepairTargetCommitment(basis(), [changed])), invalid);
    assert.throws(() => compileBookRepairTargetCommitment(basis(), [a, { ...b, raw: changed.raw }]), invalid);
  }
  assert.throws(() => compileBookRepairTargetCommitment(basis(), [a, { ...b, raw: { ...a.raw, outputId: 'other-output' } }]), invalid);
  assert.throws(() => compileBookRepairTargetCommitment(basis(), [a, { ...b, raw: { ...a.raw, requestId: 'other-request' } }]), invalid);
  const badConcern = concern(); badConcern.raw.requestId = 'unrelated';
  assert.throws(() => compileBookRepairTargetCommitment(basis(), [badConcern]), invalid);
});

test('every epoch field, ledger identity and host source body affects verification', () => {
  const sources = [issue(), concern()], commitment = compileBookRepairTargetCommitment(basis(), sources);
  for (const field of ['projectId', 'taskId', 'runId', 'basisHash']) {
    const changed = { ...basis(), [field]: field === 'basisHash' ? hash('changed') : `other-${field}` };
    assert.throws(() => verifyBookRepairTargetUniverse(changed, sources, commitment), invalid);
  }
  assert.throws(() => compileBookRepairTargetCommitment({ ...basis(), ledgerHash: hash('other-ledger') }, sources), invalid);
  const mutated = structuredClone(sources); mutated[0].issue.question += '偷偷改写';
  assert.throws(() => compileBookRepairTargetCommitment(basis(), mutated), invalid);
  const mutatedConcern = structuredClone(sources); mutatedConcern[1].concern.detail += '偷偷改写';
  assert.throws(() => compileBookRepairTargetCommitment(basis(), mutatedConcern), invalid);
  assert.throws(() => compileBookRepairTargetCommitment(basis(), [issue('resolved', { disposition: 'resolved' })]), invalid);
  assert.throws(() => compileBookRepairTargetCommitment(basis(), [concern('bad', { repair: 'ignore' })]), invalid);
});

test('canonical target pages preserve all Unicode/whitespace and clearly distinguish structured content from raw provenance', () => {
  const question = '\n  首段𠮷\\"' + '中文场景𠮷\\"\n'.repeat(2800) + '\n  第129项最后的标记  \n';
  const source = issue('long', { question });
  const compiled = compileBookRepairTargetDocument(basis(), source);
  assert(compiled.pages.length > 2);
  const text = compiled.pages.map(page => page.text).join(''), canonical = JSON.parse(text);
  assert.equal(canonical.version, 'book-repair-target-document-v1'); assert.equal(canonical.representation, 'canonical-target-json');
  assert.equal(canonical.value.question, question); assert.deepEqual(canonical.raw, source.raw);
  assert.equal(compiled.manifest.source.kind, 'issue'); assert.match(compiled.manifest.source.sourceId, /^repair-target-[a-f0-9]{64}$/u);
  assert.notEqual(compiled.manifest.textHash, source.raw.argumentsHash);
  assert.equal(compiled.manifest.textHash, hashText(text));
  for (const page of compiled.pages) {
    assert([...page.text].length <= 8000); assert([...JSON.stringify(page)].length <= 12000);
    assert(Buffer.byteLength(JSON.stringify(page)) <= 32000);
  }
  verifyBookRepairTargetDocument(basis(), source, compiled.manifest, compiled.pages);
  const reinserted = { ...source, issue: Object.fromEntries(Object.entries(source.issue).toReversed()) };
  assert.deepEqual(compileBookRepairTargetDocument(basis(), reinserted), compiled);
});

test('re-signed target page omission, text change or raw-source replacement cannot pass host-based verification', () => {
  const source = issue('long', { question: '场景𠮷'.repeat(9000) + '尾标记' });
  const valid = compileBookRepairTargetDocument(basis(), source);
  assert.throws(() => verifyBookRepairTargetDocument(basis(), source, valid.manifest, valid.pages.slice(0, -1)), changedDocument);
  const text = valid.pages.map(page => page.text).join('');
  const forged = compileBookReviewDocument(valid.manifest.source, text.replace('尾标记', '伪尾标'));
  assert.throws(() => verifyBookRepairTargetDocument(basis(), source, forged.manifest, forged.pages), changedDocument);
  const replaced = compileBookRepairTargetDocument(basis(), { ...source, raw: raw('unrelated-source') });
  assert.throws(() => verifyBookRepairTargetDocument(basis(), source, replaced.manifest, replaced.pages), changedDocument);
});

test('returned host documents are detached snapshots and identities are strict structural contracts', () => {
  const source = issue(), selectedBasis = basis();
  const compiled = compileBookRepairTargetUniverse(selectedBasis, [source]);
  const saved = structuredClone(compiled); source.issue.question = '外部修改'; source.raw.outputId = 'changed'; selectedBasis.projectId = 'changed';
  assert.deepEqual(compiled, saved);
  for (const target of compileBookRepairTargetUniverse(basis(), [issue(), concern()]).targets) validateBookRepairTargetIdentity(target.identity);
  const valid = saved.commitment;
  for (const change of [value => { value.count++; }, value => { value.issueCount = -0; }, value => { value.extra = true; },
    value => { value.order = 'caller-order'; }, value => { value.hash = 'bad'; }, value => { value.basis.ledgerHash = 'bad'; }]) {
    const mutated = structuredClone(valid); change(mutated); assert.throws(() => validateBookRepairTargetCommitment(mutated), invalid);
  }
  assert.throws(() => validateBookRepairTargetIdentity({ ...concernIdentity(), index: 16 }), invalid);
  assert.throws(() => validateBookRepairTargetIdentity({ ...concernIdentity(), extra: true }), invalid);
});
function concernIdentity() { return compileBookRepairTargetUniverse(basis(), [concern()]).targets[0].identity; }

test('accessors, hidden fields, sparse arrays and malformed Unicode are rejected without executing getters', () => {
  let invoked = false;
  const getter = { ...concern() }; Object.defineProperty(getter, 'kind', { enumerable: true, get() { invoked = true; throw Error('must not invoke'); } });
  assert.throws(() => compileBookRepairTargetUniverse(basis(), [getter]), invalid); assert.equal(invoked, false);
  const hidden = issue(); Object.defineProperty(hidden.issue, 'hidden', { value: 1 });
  assert.throws(() => compileBookRepairTargetUniverse(basis(), [hidden]), invalid);
  const symbol = concern(); symbol[Symbol('hidden')] = true;
  assert.throws(() => compileBookRepairTargetUniverse(basis(), [symbol]), invalid);
  const sparse = [issue()]; sparse.length = 2;
  assert.throws(() => compileBookRepairTargetUniverse(basis(), sparse), invalid);
  const malformed = issue(); malformed.issue.question = '\ud800';
  assert.throws(() => compileBookRepairTargetUniverse(basis(), [malformed]), invalid);
  assert.throws(() => validateBookRepairTargetIdentity(Object.defineProperty({}, 'kind', { get() { invoked = true; return 'issue'; } })), invalid);
  assert.equal(invoked, false);
});
