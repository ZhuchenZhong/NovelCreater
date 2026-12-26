import test from 'node:test';
import assert from 'node:assert/strict';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { BookReadingPlan, DEFAULT_BOOK_READING_LIMITS, makeBookReadingManifest, validateBookReadingManifest } from '../dist/book-closure/reading-manifest.js';

const code = expected => error => error?.code === expected;
const chapter = (number, text, extra = {}) => ({ projectId: 'novel', chapter: number, candidateId: `candidate-${number}`,
  canonRevision: number, textHash: hashText(text), text, ...extra });
function resign(manifest) {
  for (const unit of manifest.units) {
    const { hash, ...description } = unit; unit.hash = hashNarrativeValue({ projectId: manifest.projectId, canonRevision: manifest.canonRevision, unit: description });
  }
  const { hash, ...description } = manifest; manifest.hash = hashNarrativeValue(description); return manifest;
}
function textOf(manifest, sources) {
  const plan = new BookReadingPlan(manifest), byId = new Map(sources.map(source => [source.candidateId, source]));
  const result = new Map();
  for (const unit of manifest.units) {
    const delivery = plan.read(unit.id, id => byId.get(id));
    assert.equal(delivery.payloadCodePoints, [...JSON.stringify(delivery.payload)].length);
    assert.equal(delivery.payloadBytes, Buffer.byteLength(JSON.stringify(delivery.payload)));
    assert.equal(delivery.payloadHash, hashNarrativeValue(delivery.payload));
    for (const range of delivery.payload.ranges) result.set(range.chapter, (result.get(range.chapter) ?? '') + range.text);
  }
  return result;
}

test('whole-book ranges cross chapters, split long chapters and preserve exact Unicode and paragraph text', () => {
  const sources = [chapter(1, '𠮷雨😀é\n甲乙\n'), chapter(2, '她说："等船\\回港"。\t\n'.repeat(350)), chapter(3, '终章留下一个未回答的问题。')];
  const manifest = makeBookReadingManifest('novel', 3, sources, { maxTextCodePoints: 800, maxPayloadCodePoints: 1600, maxPayloadBytes: 3600, maxRanges: 3 });
  assert(manifest.units.length > 3); assert.equal(manifest.chapters[0].codePoints, [...sources[0].text].length);
  assert.equal(manifest.chapters[0].hanCharacters, 4);
  assert(manifest.units.some(unit => new Set(unit.ranges.map(range => range.chapter)).size > 1));
  assert.deepEqual([...textOf(manifest, sources).values()], sources.map(source => source.text));
  assert.equal(Object.hasOwn(manifest.chapters[0], 'text'), false);
  assert.equal(Object.hasOwn(manifest.units[0].ranges[0], 'text'), false);
  assert.deepEqual(makeBookReadingManifest('novel', 3, sources, manifest.limits), manifest);
});

test('one million code points from 400 generated chapters are covered without a whole-book text payload', () => {
  let yielded = 0;
  const make = number => chapter(number, '𠮷雨😀甲乙\n'.repeat(416) + '结尾留白');
  function* input() { for (let number = 1; number <= 400; number++) { yielded++; yield make(number); } }
  const manifest = makeBookReadingManifest('novel', 400, input());
  assert.equal(yielded, 400); assert.equal(manifest.codePoints, 1_000_000); assert.equal(manifest.chapterCount, 400);
  assert(manifest.units.length > 80 && manifest.units.length < 200);
  const plan = new BookReadingPlan(manifest); let count = 0, bytes = 0;
  for (const unit of manifest.units) {
    const delivery = plan.read(unit.id, id => make(Number(id.split('-').at(-1))));
    count += delivery.payload.ranges.reduce((n, range) => n + [...range.text].length, 0); bytes += delivery.payloadBytes;
    assert(delivery.payloadBytes <= manifest.limits.maxPayloadBytes);
    assert(delivery.payloadCodePoints <= manifest.limits.maxPayloadCodePoints);
  }
  assert.equal(count, 1_000_000); assert(bytes > 2_000_000);
  assert(Buffer.byteLength(JSON.stringify(manifest)) < 500_000);
});

test('byte limits and serialized escaping are charged as actual payload, not plain text length', () => {
  const sources = [chapter(1, '\u0001\t\\"𠮷\n'.repeat(300))];
  const limits = { maxTextCodePoints: 2000, maxPayloadCodePoints: 2000, maxPayloadBytes: 1100, maxRanges: 1 };
  const manifest = makeBookReadingManifest('novel', 1, sources, limits);
  assert(manifest.units.length > 5); assert.deepEqual([...textOf(manifest, sources).values()], sources.map(source => source.text));
  assert.throws(() => makeBookReadingManifest('x'.repeat(1000), 1, [chapter(1, '字', { projectId: 'x'.repeat(1000) })],
    { ...limits, maxPayloadCodePoints: 512, maxPayloadBytes: 512 }), code('BOOK_READING_BUDGET_TOO_SMALL'));
});

test('re-signed gaps, overlap, reordered ranges, missing last units and inflated totals fail structural coverage', () => {
  const manifest = makeBookReadingManifest('novel', 2, [chapter(1, '第一章。'.repeat(20)), chapter(2, '最后。'.repeat(30))],
    { ...DEFAULT_BOOK_READING_LIMITS, maxTextCodePoints: 25 });
  for (const change of [
    m => m.units[1].ranges[0].start++, m => m.units[1].ranges[0].start--,
    m => m.units.pop(), m => m.units.reverse(), m => m.chapters[0].codePoints++,
    m => m.units[0].ranges[0].candidateId = 'not-this-book', m => m.units[0].codePoints++,
  ]) {
    const changed = structuredClone(manifest); change(changed);
    assert.throws(() => validateBookReadingManifest(resign(changed)), code('INVALID_BOOK_READING_MANIFEST'));
  }
});

test('range hashes and actual source budget remain checked even after a forged manifest is re-signed', () => {
  const sources = [chapter(1, '𠮷雨中的渡口。')], manifest = makeBookReadingManifest('novel', 1, sources);
  for (const change of [m => m.units[0].ranges[0].rangeHash = '0'.repeat(64), m => m.units[0].payloadBytes++, m => m.units[0].payloadCodePoints++]) {
    const changed = structuredClone(manifest); change(changed); resign(changed);
    assert.throws(() => new BookReadingPlan(changed).read('prose-1', () => sources[0]), code('BOOK_READING_SOURCE_MISMATCH'));
  }
});

test('empty, missing, duplicate, foreign or corrupt source chapters cannot produce coverage', () => {
  for (const sources of [[], [chapter(2, '缺第一章')], [chapter(1, '甲'), chapter(1, '乙')],
    [chapter(1, '甲', { projectId: 'elsewhere' })], [chapter(1, '甲', { textHash: hashText('乙') })]]) {
    assert.throws(() => makeBookReadingManifest('novel', 1, sources));
  }
  assert.throws(() => makeBookReadingManifest('novel', 2, [chapter(1, '甲')]));
  const original = chapter(1, '原稿'), manifest = makeBookReadingManifest('novel', 1, [original]), plan = new BookReadingPlan(manifest);
  for (const replacement of [{ ...original, projectId: 'other' }, { ...original, canonRevision: 2 }, chapter(1, '新稿')]) {
    assert.throws(() => plan.read('prose-1', () => replacement));
  }
  assert.throws(() => plan.read('prose-2', () => original), code('BOOK_READING_UNIT_NOT_FOUND'));
  manifest.units[0].ranges[0].start = 1;
  assert.equal(plan.read('prose-1', () => original).payload.ranges[0].text, '原稿');
});
