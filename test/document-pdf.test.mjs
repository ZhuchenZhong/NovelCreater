import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { extractPdf } from '../dist/materials/pdf-extract.js';
import { validateDocumentResult } from '../dist/materials/document-contract.js';
import { DOCUMENT_LIMITS, DocumentParseError } from '../dist/materials/document-types.js';
import { attachedPdf, encryptedPdf, pdfText, textPdf, unicodePdf } from './helpers/pdf-fixtures.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const codes = result => result.issues.map(issue => issue.code);
async function extract(bytes) {
  const original = Buffer.from(bytes), result = await extractPdf(bytes);
  assert.deepEqual(bytes, original, 'PDF.js must not detach or change bytes used for the source hash');
  validateDocumentResult(result, 'pdf', bytes);
  assert.equal(result.rawHash, hash(bytes));
  assert.equal(result.coverage, 'text-only');
  return result;
}

test('PDF text extraction has deterministic page code-point spans, including a genuinely blank middle page', async () => {
  const bytes = textPdf([{ text: 'First page' }, {}, { text: 'Third page' }]);
  const result = await extract(bytes);
  assert.equal(result.status, 'extracted');
  assert.equal(result.text, 'First page\n\n\n\nThird page');
  assert.deepEqual(result.segments.map(({ index, start, end }) => ({ index, start, end })), [
    { index: 1, start: 0, end: 10 }, { index: 2, start: 12, end: 12 }, { index: 3, start: 14, end: 24 },
  ]);
  assert.deepEqual(result.segments[1].issues, ['empty-segments']);
  assert.ok(codes(result).includes('layout-not-preserved'));
  assert.ok(codes(result).includes('reading-order-unverified'));
  assert.ok(!codes(result).includes('images-not-read'));
  assert.deepEqual(await extract(bytes), result, 'recipe output is independent of repeated parser initialization');
});

test('PDF supports Chinese ToUnicode, astral code points and combining marks without UTF-16 offsets', async () => {
  const result = await extract(unicodePdf());
  assert.equal(result.status, 'extracted');
  assert.equal(result.text, '中文设定\u{1F30A}e\u0301');
  assert.equal(result.codePoints, 7);
  assert.equal(result.segments[0].end, 7);
  assert.equal(result.text.length, 8);
});

test('PDF Chinese built-in CMaps are resolved from bundled package assets', async () => {
  const result = await extract(unicodePdf('中文设定', { builtInCMap: true }));
  assert.equal(result.status, 'extracted');
  assert.equal(result.text, '中文设定');
});

test('PDF preserves content stream order and explicitly discloses that reading order is unverified', async () => {
  const bytes = textPdf([{ content: pdfText('Bottom first', { y: 50 }) + '\n' + pdfText('Top second', { y: 700 }) }]);
  const result = await extract(bytes);
  assert.equal(result.status, 'extracted');
  assert.ok(result.text.indexOf('Bottom first') < result.text.indexOf('Top second'));
  assert.ok(codes(result).includes('reading-order-unverified'));
});

test('PDF mixed image and text cannot silently claim that an image-only requirement was read', async () => {
  const result = await extract(textPdf([{ text: 'The hero enters the city.', image: true }, { image: true }]));
  assert.equal(result.status, 'extracted');
  assert.ok(result.text.includes('The hero enters the city.'));
  assert.ok(!result.text.includes('NO DEATH'), 'the image requirement is not a PDF text-layer object');
  assert.ok(codes(result).includes('images-not-read'));
  assert.ok(result.segments[0].issues.includes('images-not-read'));
  assert.ok(result.segments[1].issues.includes('images-not-read'));
  assert.ok(result.segments[1].issues.includes('empty-segments'));
});

test('PDF image-only, vector-only and fully blank documents are unreadable, with distinct omission evidence', async () => {
  for (const [page, present, absent] of [
    [{ image: true }, 'images-not-read', 'vector-graphics-not-read'],
    [{ vector: true }, 'vector-graphics-not-read', 'images-not-read'],
    [{}, 'empty-segments', 'images-not-read'],
  ]) {
    const result = await extract(textPdf([page]));
    assert.equal(result.status, 'unreadable'); assert.equal(result.reason, 'empty-text');
    assert.ok(codes(result).includes(present)); assert.ok(!codes(result).includes(absent));
  }
});

test('PDF annotations are disclosed separately from the extracted text layer', async () => {
  const result = await extract(textPdf([{ text: 'Visible story setting', annotation: true }]));
  assert.equal(result.status, 'extracted');
  assert.ok(codes(result).includes('annotations-not-read'));
  assert.ok(!result.text.includes('ANNOTATION_REQUIREMENT_CANARY'));
});

test('PDF attachment inventory and FileAttachment annotations never decode embedded compressed content', async () => {
  for (const annotation of [false, true]) {
    const result = await extract(attachedPdf({ annotation }));
    assert.equal(result.status, 'extracted');
    assert.equal(result.text, 'Page text beside an unread attachment');
    assert.ok(codes(result).includes('embedded-files-not-read'));
    assert.equal(codes(result).includes('annotations-not-read'), annotation);
    assert.ok(!codes(result).includes('parser-warning'), 'malformed attachment bytes were never handed to a decoder');
  }
});

test('PDF repaired cross-reference data remains visibly qualified by a parser warning', async () => {
  const result = await extract(textPdf([{ text: 'Recovered text' }], { brokenXref: true }));
  assert.equal(result.status, 'extracted'); assert.ok(codes(result).includes('parser-warning'));
});

test('PDF recovered missing fonts and malformed XObjects never lose the parser-warning qualifier', async () => {
  for (const content of [
    'BT /Missing 12 Tf 50 700 Td (Recovered with missing font) Tj ET',
    pdfText('Recovered before malformed object') + '\n/Missing Do',
  ]) {
    const result = await extract(textPdf([{ content }]));
    assert.equal(result.status, 'extracted');
    assert.ok(result.text.includes('Recovered'));
    assert.ok(codes(result).includes('parser-warning'));
    assert.ok(result.segments[0].issues.includes('parser-warning'));
  }
});

test('PDF known encrypted and malformed inputs produce fixed content errors', async () => {
  await assert.rejects(() => extractPdf(encryptedPdf()), error => error instanceof DocumentParseError && error.code === 'encrypted-document');
  await assert.rejects(() => extractPdf(Buffer.from('%PDF-1.7\nnot a document')), error => error instanceof DocumentParseError && error.code === 'invalid-document');
});

test('PDF page and image limits reject instead of silently clipping the accepted material', async () => {
  await assert.rejects(() => extractPdf(textPdf(Array.from({ length: DOCUMENT_LIMITS.pdfPages + 1 }, () => ({})))), error => error instanceof DocumentParseError && error.code === 'page-limit');
  await assert.rejects(() => extractPdf(textPdf([{ text: 'Before large image', image: true, imageWidth: 5000, imageHeight: 5000 }])), error => error instanceof DocumentParseError && error.code === 'image-limit');
});

test('PDF JavaScript actions are not executed by the text parser', async () => {
  globalThis.__pdfActionCanary = 0;
  try {
    const result = await extract(textPdf([{ text: 'Safe visible text' }], {
      catalog: '/OpenAction << /S /JavaScript /JS (globalThis.__pdfActionCanary = 1) >>',
    }));
    assert.equal(result.status, 'extracted'); assert.equal(globalThis.__pdfActionCanary, 0);
  } finally { delete globalThis.__pdfActionCanary; }
});
