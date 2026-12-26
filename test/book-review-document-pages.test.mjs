import test from 'node:test';
import assert from 'node:assert/strict';
import { hashText } from '../dist/core/validation.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { validateBookReviewLeafAssessment } from '../dist/book-closure/leaf-domain.js';
import { validateBookSourceReviewSubmission } from '../dist/book-closure/source-review-domain.js';
import { closureIssueHash } from '../dist/book-closure/ledger.js';
import { BOOK_REVIEW_DOCUMENT_LIMITS, compileBookReviewDocument, verifyBookReviewDocumentPages,
  compileBookReviewDocumentCatalog, verifyBookReviewDocumentCatalog } from '../dist/book-closure/review-document-pages.js';
import { sourceInput, submission as sourceSubmission } from './helpers/book-source-review-domain-fixture.mjs';
import { aggregateInput, currentIssue, storedConcern } from './helpers/book-aggregate-review-domain-fixture.mjs';

// These pure-domain tests prove exact pagination against caller-supplied authoritative
// originals. They create no model request, delivery, billing record or reading receipt,
// and therefore do not establish model reading or an integrated review pipeline.
const INVALID = 'BOOK_REVIEW_DOCUMENT_INVALID', LIMIT = 'BOOK_REVIEW_DOCUMENT_INPUT_LIMIT';
const code = expected => error => error?.code === expected;
const source = (extra = {}) => ({ projectId: 'document-project', taskId: 'document-task', runId: 'document-run',
  basisHash: hash('frozen-review-basis'), kind: 'leaf-assessment', sourceId: 'original-assessment',
  sourceHash: hash('authoritative-original-result'), ...extra });
const document = (kind, sourceId, value) => ({ source: source({ kind, sourceId, sourceHash: hash(value) }), text: JSON.stringify(value) });
const points = text => [...text].length;
function assertEnvelope(page) {
  const json = JSON.stringify(page);
  assert(points(json) <= 12000, `complete page envelope has ${points(json)} code points`);
  assert(Buffer.byteLength(json) <= 32000, `complete page envelope has ${Buffer.byteLength(json)} bytes`);
  assert(points(page.text) <= 8000);
  assert(!/[\uD800-\uDFFF]/u.test(page.text), 'pages must not split a surrogate pair');
}
function assertExact(original, compiled) {
  const originalPoints = [...original.text];
  assert.equal(compiled.manifest.pageCount, compiled.pages.length);
  assert.equal(compiled.manifest.totalCodePoints, originalPoints.length);
  assert.equal(compiled.manifest.totalBytes, Buffer.byteLength(original.text));
  assert.equal(compiled.pages.map(page => page.text).join(''), original.text);
  let end = 0;
  compiled.pages.forEach((page, index) => {
    assert.equal(page.index, index); assert.equal(page.start, end);
    assert.equal(page.end - page.start, points(page.text));
    assert.equal(page.text, originalPoints.slice(page.start, page.end).join(''));
    assert.deepEqual(page.source, original.source); assertEnvelope(page); end = page.end;
  });
  assert.equal(end, originalPoints.length);
  assert.doesNotThrow(() => verifyBookReviewDocumentPages(original.source, original.text, compiled.manifest, compiled.pages));
}
function resign(compiled) {
  compiled.pages = compiled.pages.map(page => {
    const { hash: _old, ...body } = page;
    return { ...body, hash: hash(body) };
  });
  compiled.manifest.pageCount = compiled.pages.length;
  compiled.manifest.pagesHash = hash(compiled.pages.map(page => page.hash));
  return compiled;
}
function assertSelfSigned(compiled) {
  for (const page of compiled.pages) { const { hash: digest, ...body } = page; assert.equal(digest, hash(body)); }
  assert.equal(compiled.manifest.pagesHash, hash(compiled.pages.map(page => page.hash)));
}
function largeLegalLeaf() {
  const prose = '𠮷宁推开门，旧信仍在桌上。', basisHash = hash('leaf-basis');
  const range = { chapter: 1, candidateId: 'formal-first', canonRevision: 1, textHash: hashText(prose), start: 0,
    end: points(prose), rangeHash: hashText(prose), text: prose };
  const payload = { version: 'book-reading-unit-v1', projectId: 'document-project', canonRevision: 1,
    manifestHash: hash('reading-manifest'), unitId: 'reading-first', ranges: [range] };
  const unit = { id: 'unit-first', ordinal: 0, kind: 'prose', hash: hash('reading-unit'), view: 'reader-sequential',
    readerPrefix: { chapter: 1, candidateId: range.candidateId, end: range.end }, prose: null, inventory: null };
  const input = { taskId: 'document-task', basisHash, unit, payload,
    read: { id: 'read-one', projectId: 'document-project', taskId: 'document-task', callId: 'read-call', unitId: unit.id,
      unitHash: unit.hash, basisHash, kind: 'host-retrieval', payloadHash: hash(payload),
      payloadCodePoints: points(JSON.stringify(payload)), payloadBytes: Buffer.byteLength(JSON.stringify(payload)),
      ownerFence: 1, restorationGeneration: 0, claimSequence: 1, createdAt: 1 } };
  const value = { version: 'book-review-leaf-v1', unitId: unit.id, unitHash: unit.hash, view: unit.view, status: 'assessed',
    summary: '完整保留原评审观察；这是域测试，不是模型审读证明。', sourceAssessments: [],
    findings: Array.from({ length: 32 }, (_, index) => ({ kind: 'continuity', severity: 'concern',
      statement: `${index}：${'原评审问题'.repeat(240)}`,
      evidence: [{ sourceId: range.candidateId, sourceHash: range.textHash, start: 0, end: 2, quote: [...prose].slice(0, 2).join('') }] })) };
  assert.deepEqual(validateBookReviewLeafAssessment(value, input), value);
  return document('leaf-assessment', 'large-legal-leaf', value);
}

test('a domain-valid leaf larger than the aggregate input and a domain-valid source assessment preserve their complete originals', t => {
  const leaf = largeLegalLeaf(); assert(Buffer.byteLength(leaf.text) > 120000);
  const input = sourceInput(), output = sourceSubmission(input);
  assert.doesNotThrow(() => validateBookSourceReviewSubmission(output, input));
  for (const original of [leaf, document('source-assessment', 'valid-source-result', output)]) {
    const before = structuredClone(original), compiled = compileBookReviewDocument(original.source, original.text);
    assertExact(original, compiled); assert.deepEqual(original, before);
    assert.deepEqual(compileBookReviewDocument(original.source, original.text), compiled);
    assert.deepEqual(JSON.parse(compiled.pages.map(page => page.text).join('')), JSON.parse(original.text));
    t.diagnostic(`${original.source.kind}: ${points(original.text)} original code points, ${Buffer.byteLength(original.text)} bytes, ${compiled.pages.length} exact pages`);
  }
});

test('page limits measure the complete JSON envelope including hashes, Unicode bytes and escaping', () => {
  assert.deepEqual(BOOK_REVIEW_DOCUMENT_LIMITS, { pageCodePoints: 12000, pageBytes: 32000, textCodePoints: 8000 });
  const cases = [
    ['ascii', 'a'.repeat(17003)], ['chinese', '汉'.repeat(17003)], ['astral', '𠮷'.repeat(17003)],
    ['combining', 'e\u0301𠮷'.repeat(6001)], ['escaped-json', JSON.stringify({ text: '\u0000\n\t"\\'.repeat(5000) })],
  ];
  for (const [name, text] of cases) {
    const original = { source: source({ sourceId: name, sourceHash: hashText(text) }), text };
    const compiled = compileBookReviewDocument(original.source, text); assertExact(original, compiled);
    const first = compiled.pages[0], nextPoint = [...text][first.end];
    assert(nextPoint, 'each case must span more than one page');
    const extended = { ...first, text: first.text + nextPoint, end: first.end + 1 };
    const json = JSON.stringify(extended);
    assert(points(extended.text) > 8000 || points(json) > 12000 || Buffer.byteLength(json) > 32000,
      `${name} must use the longest prefix that fits the complete envelope`);
    if (name === 'ascii') assert.equal(points(first.text), 8000);
    if (name === 'astral' || name === 'escaped-json') assert(points(first.text) < 8000);
  }
});

test('JSON whitespace and key order remain exact original text rather than normalized equivalent data', () => {
  const original = { source: source(), text: '{\n  "z": "末",\n  "a" : ["𠮷", "\\n"]\n}\n' };
  const compiled = compileBookReviewDocument(original.source, original.text); assertExact(original, compiled);
  const normalized = JSON.stringify(JSON.parse(original.text)); assert.notEqual(normalized, original.text);
  const replacement = compileBookReviewDocument(original.source, normalized);
  assert.deepEqual(JSON.parse(normalized), JSON.parse(original.text));
  assert.throws(() => verifyBookReviewDocumentPages(original.source, original.text, replacement.manifest, replacement.pages), code(INVALID));
});

test('the exact 12000-codepoint and 32000-byte empty-page envelopes fit, but one extra metadata character cannot', () => {
  const base = source({ sourceId: 'x' }), baseline = compileBookReviewDocument(base, '').pages[0];
  const pointFill = 12000 - points(JSON.stringify(baseline));
  const atPoints = { ...base, sourceId: 'x' + 'a'.repeat(pointFill) };
  const pointResult = compileBookReviewDocument(atPoints, '');
  assert.equal(points(JSON.stringify(pointResult.pages[0])), 12000); assertExact({ source: atPoints, text: '' }, pointResult);
  assert.throws(() => compileBookReviewDocument({ ...atPoints, sourceId: atPoints.sourceId + 'a' }, ''), code(LIMIT));
  assert.throws(() => compileBookReviewDocument(atPoints, 'a'), code(LIMIT));
  const byteFill = 32000 - Buffer.byteLength(JSON.stringify(baseline));
  const atBytes = { ...base, sourceId: 'x' + '𠮷'.repeat(Math.floor(byteFill / 4)) + 'a'.repeat(byteFill % 4) };
  const byteResult = compileBookReviewDocument(atBytes, '');
  assert.equal(Buffer.byteLength(JSON.stringify(byteResult.pages[0])), 32000); assertExact({ source: atBytes, text: '' }, byteResult);
  assert.throws(() => compileBookReviewDocument({ ...atBytes, sourceId: atBytes.sourceId + 'a' }, ''), code(LIMIT));
  assert.throws(() => compileBookReviewDocument(atBytes, 'a'), code(LIMIT));
});

test('one original can span more than 64 exact pages without a page-count truncation', t => {
  const original = { source: source(), text: '0123456789abcdef'.repeat(32769) };
  const compiled = compileBookReviewDocument(original.source, original.text);
  assert(compiled.pages.length > 64); assertExact(original, compiled);
  assert.equal(new Set(compiled.pages.map(page => page.hash)).size, compiled.pages.length);
  t.diagnostic(`${points(original.text)} original code points retained across ${compiled.pages.length} pages`);
});

test('deletion, order changes, overlaps, duplicates and modified text fail even after every page and manifest digest is resigned', () => {
  const original = { source: source(), text: '首段"\\𠮷中尾段'.repeat(4000) };
  const valid = compileBookReviewDocument(original.source, original.text); assert(valid.pages.length >= 3);
  const attacks = [
    value => { value.pages.pop(); },
    value => { [value.pages[0], value.pages[1]] = [value.pages[1], value.pages[0]]; },
    value => { value.pages[1].start = value.pages[0].start; value.pages[1].end = value.pages[1].start + points(value.pages[1].text); },
    value => { value.pages[1] = structuredClone(value.pages[0]); },
    value => { value.pages[1].text = '改' + [...value.pages[1].text].slice(1).join(''); },
    value => { value.pages[1].index += 1; },
  ];
  for (const mutate of attacks) {
    const forged = structuredClone(valid); mutate(forged); resign(forged); assertSelfSigned(forged);
    assert.throws(() => verifyBookReviewDocumentPages(original.source, original.text, forged.manifest, forged.pages), code(INVALID));
  }
  const replacement = compileBookReviewDocument(original.source, original.text.replace('首段', '伪造'));
  assertSelfSigned(replacement);
  assert.doesNotThrow(() => verifyBookReviewDocumentPages(original.source, original.text.replace('首段', '伪造'), replacement.manifest, replacement.pages));
  assert.throws(() => verifyBookReviewDocumentPages(original.source, original.text, replacement.manifest, replacement.pages), code(INVALID));
});

test('self-consistent documents from another project, task, run, basis or source cannot replace the authoritative document', () => {
  const original = { source: source(), text: JSON.stringify({ observation: '原件未变' }) };
  for (const [key, value] of Object.entries({ projectId: 'other-project', taskId: 'other-task', runId: 'other-run',
    basisHash: hash('other-basis'), kind: 'source-assessment', sourceId: 'other-result', sourceHash: hash('other-result') })) {
    const foreign = { ...original.source, [key]: value }, compiled = compileBookReviewDocument(foreign, original.text);
    assert.doesNotThrow(() => verifyBookReviewDocumentPages(foreign, original.text, compiled.manifest, compiled.pages));
    assert.throws(() => verifyBookReviewDocumentPages(original.source, original.text, compiled.manifest, compiled.pages), code(INVALID), key);
  }
});

function catalogOriginals() {
  const issue = currentIssue(aggregateInput());
  const issues = Array.from({ length: 128 }, (_, index) => {
    const { hash: _old, ...body } = { ...issue, issueId: `issue-${index}`, title: `作者要求${index}`, question: `是否落实第${index}项要求？` };
    return document('issue', body.issueId, { ...body, hash: closureIssueHash(body) });
  });
  const concerns = Array.from({ length: 65 }, (_, index) => {
    const concern = storedConcern({ title: `整体问题${index}`, detail: `第${index}项人物动机需要修订。`, repair: 'revise', evidence: [] });
    return document('concern', `concern-${index}`, concern);
  });
  return [...issues, ...concerns];
}

test('128 issues and 65 concerns form a constant-shape commitment without copying all source IDs into it', t => {
  const originals = catalogOriginals(), documents = originals.map(value => compileBookReviewDocument(value.source, value.text));
  documents.forEach((value, index) => assertExact(originals[index], value));
  const manifests = documents.map(value => value.manifest), catalog = compileBookReviewDocumentCatalog(manifests);
  assert.deepEqual(Object.keys(catalog).sort(), ['count', 'hash', 'version']); assert.equal(catalog.count, 193);
  assert(Buffer.byteLength(JSON.stringify(catalog)) < 160);
  for (const original of originals) assert(!JSON.stringify(catalog).includes(original.source.sourceId));
  assert.doesNotThrow(() => verifyBookReviewDocumentCatalog(originals, manifests, catalog));
  assert.deepEqual(compileBookReviewDocumentCatalog(manifests), catalog);
  t.diagnostic(`128 issues + 65 concerns: ${catalog.count} authoritative originals, ${Buffer.byteLength(JSON.stringify(catalog))}-byte catalog commitment`);
});

test('a freshly rehashed catalog cannot hide an omitted, reordered, foreign or replaced authoritative original', () => {
  const originals = catalogOriginals(), manifests = originals.map(value => compileBookReviewDocument(value.source, value.text).manifest);
  const attacks = [manifests.slice(0, -1), [...manifests].reverse(), [],
    [compileBookReviewDocument(originals[0].source, originals[0].text.replace('作者要求', '篡改要求')).manifest, ...manifests.slice(1)]];
  for (const key of ['projectId', 'taskId', 'runId', 'basisHash']) {
    const replacementSource = { ...originals[0].source, [key]: key === 'basisHash' ? hash('other-basis') : `other-${key}` };
    attacks.push([compileBookReviewDocument(replacementSource, originals[0].text).manifest, ...manifests.slice(1)]);
  }
  for (const forged of attacks) {
    let catalog;
    try { catalog = compileBookReviewDocumentCatalog(forged); }
    catch (error) { assert.equal(error.code, INVALID); continue; }
    assert.throws(() => verifyBookReviewDocumentCatalog(originals, forged, catalog), code(INVALID));
  }
});

test('duplicate source identity is rejected even when content and source hashes are different', () => {
  const first = document('issue', 'same-source-id', { question: '原要求' });
  const second = document('issue', 'same-source-id', { question: '被改写要求' });
  assert.notEqual(first.source.sourceHash, second.source.sourceHash);
  const manifests = [first, second].map(value => compileBookReviewDocument(value.source, value.text).manifest);
  assert.throws(() => compileBookReviewDocumentCatalog([manifests[0], manifests[0]]), code(INVALID));
  assert.throws(() => compileBookReviewDocumentCatalog(manifests), code(INVALID));
  const forged = { version: 'book-review-document-catalog-v1', count: 2,
    hash: hash({ version: 'book-review-document-catalog-v1', count: 2, manifestHashes: manifests.map(hash) }) };
  assert.throws(() => verifyBookReviewDocumentCatalog([first, second], manifests, forged), code(INVALID));
});

test('empty originals and an empty catalog are explicit and cannot stand in for nonempty authority', () => {
  const original = { source: source(), text: '' }, compiled = compileBookReviewDocument(original.source, '');
  assert.equal(compiled.pages.length, 1); assert.equal(compiled.pages[0].start, 0); assert.equal(compiled.pages[0].end, 0);
  assertExact(original, compiled);
  const empty = compileBookReviewDocumentCatalog([]);
  assert.deepEqual(Object.keys(empty).sort(), ['count', 'hash', 'version']); assert.equal(empty.count, 0);
  assert.doesNotThrow(() => verifyBookReviewDocumentCatalog([], [], empty));
  assert.throws(() => verifyBookReviewDocumentCatalog([original], [], empty), code(INVALID));
  assert.throws(() => verifyBookReviewDocumentPages(original.source, '', compiled.manifest, []), code(INVALID));
});

test('hidden fields, accessors, sparse arrays and invalid Unicode cannot become signed document authority', () => {
  let getters = 0;
  for (const mutate of [value => { value.unknown = true; }, value => { Object.defineProperty(value, 'hidden', { value: true }); },
    value => { Object.defineProperty(value, 'sourceId', { get() { getters++; return 'getter-source'; }, enumerable: true }); },
    value => { value[Symbol('hidden')] = true; }, value => { value.sourceId = 'space separated'; }]) {
    const invalid = source(); mutate(invalid);
    assert.throws(() => compileBookReviewDocument(invalid, '原件'), code(INVALID));
  }
  assert.equal(getters, 0, 'reject descriptors without evaluating accessor code');
  for (const text of ['\ud800', '\udc00']) assert.throws(() => compileBookReviewDocument(source(), text), code(INVALID));
  const valid = compileBookReviewDocument(source(), '原件');
  const sparsePages = new Array(valid.pages.length);
  assert.throws(() => verifyBookReviewDocumentPages(source(), '原件', valid.manifest, sparsePages), code(INVALID));
  assert.throws(() => compileBookReviewDocumentCatalog(new Array(1)), code(INVALID));
  const extraManifest = structuredClone(valid.manifest); Object.defineProperty(extraManifest, 'hidden', { value: 'ignored by JSON' });
  assert.throws(() => verifyBookReviewDocumentPages(source(), '原件', extraManifest, valid.pages), code(INVALID));
  const extraPage = structuredClone(valid.pages); extraPage[0].extra = true;
  assert.throws(() => verifyBookReviewDocumentPages(source(), '原件', valid.manifest, extraPage), code(INVALID));
});
