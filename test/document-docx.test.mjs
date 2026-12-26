import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import mammoth from 'mammoth';
import { extractDocx } from '../dist/materials/docx-extract.js';
import { DOCUMENT_LIMITS, DocumentParseError } from '../dist/materials/document-types.js';
import { validateDocumentResult } from '../dist/materials/document-contract.js';
import { WORD_NS, OFFICE_REL_NS, PACKAGE_REL_NS, docxDocument, docxParagraph as p, docxRun as r, docxParts, docxZip, makeDocx, mutateZip } from './helpers/docx-fixtures.mjs';

const code = expected => error => error instanceof DocumentParseError && error.code === expected;
const issues = result => new Set(result.issues.map(issue => issue.code));

test('DOCX produces deterministic exact Unicode text and extracted-paragraph positions, not Word pages', async () => {
  const bytes = await makeDocx(p(r('甲𠮷é') + r('乙')) + p('') + p(r('末段')));
  const result = await extractDocx(bytes); validateDocumentResult(result, 'docx', bytes);
  assert.equal(result.text, '甲𠮷é乙\n\n\n\n末段'); assert.equal(result.coverage, 'text-only');
  assert.deepEqual(result.segments.map(({ kind, index, start, end }) => ({ kind, index, start, end })), [
    { kind: 'extracted-paragraph', index: 1, start: 0, end: 5 },
    { kind: 'extracted-paragraph', index: 2, start: 7, end: 7 },
    { kind: 'extracted-paragraph', index: 3, start: 9, end: 11 },
  ]);
  assert.ok(issues(result).has('empty-segments')); assert.deepEqual(await extractDocx(bytes), result);
});

test('DOCX line breaks, current revision view, tables, fields and checkboxes expose their losses', async () => {
  const body = p(r('上行') + '<w:r><w:br/><w:tab/></w:r>' + r('下行'))
    + p(r('保留') + `<w:del>${r('删除')}</w:del><w:ins>${r('新增')}</w:ins><w:moveFrom>${r('移出')}</w:moveFrom><w:moveTo>${r('移入')}</w:moveTo>`)
    + '<w:tbl><w:tr><w:tc>' + p(r('甲格')) + '</w:tc><w:tc>' + p(r('乙格')) + '</w:tc></w:tr></w:tbl>'
    + p(`<w:fldSimple w:instr="DATE">${r('字段文本')}</w:fldSimple><w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:checkBox><w:checked/></w:checkBox></w:ffData></w:fldChar><w:instrText>FORMCHECKBOX</w:instrText><w:fldChar w:fldCharType="end"/></w:r>`);
  const result = await extractDocx(await makeDocx(body));
  assert.match(result.text, /上行\t下行/u); assert.match(result.text, /保留新增移入/u); assert.match(result.text, /甲格\n\n乙格/u);
  assert.doesNotMatch(result.text, /删除|移出|字段文本/u);
  for (const issue of ['line-breaks-omitted', 'revisions-current-view', 'tables-linearized', 'fields-not-read', 'checkboxes-not-read', 'unrecognized-content']) assert.ok(issues(result).has(issue), issue);
});

test('notes, comments, headers and images stay explicitly outside the raw-text coverage', async () => {
  const result = await extractDocx(await makeDocx(p(r('正文') + '<w:r><w:footnoteReference w:id="1"/><w:commentReference w:id="2"/></w:r>'), {
    'word/footnotes.xml': `<w:footnotes xmlns:w="${WORD_NS}"><w:footnote w:id="1">${p(r('脚注秘密'))}</w:footnote></w:footnotes>`,
    'word/comments.xml': `<w:comments xmlns:w="${WORD_NS}"><w:comment w:id="2">${p(r('批注要求'))}</w:comment></w:comments>`,
    'word/header1.xml': `<w:hdr xmlns:w="${WORD_NS}">${p(r('页眉要求'))}</w:hdr>`,
    'word/media/photo.png': Buffer.from('fixture only'), 'word/embeddings/object.bin': Buffer.from('fixture only'),
  }));
  assert.equal(result.text, '正文');
  for (const issue of ['notes-not-read', 'annotations-not-read', 'headers-footers-not-read', 'images-not-read', 'embedded-files-not-read']) assert.ok(issues(result).has(issue));
});

test('external image/file and hyperlink relationships never cause external reads or leak target strings', async t => {
  const original = fs.readFile, accesses = [];
  t.mock.method(fs, 'readFile', function (path, ...rest) { accesses.push(path); return original.call(this, path, ...rest); });
  const body = p(`<w:hyperlink r:id="link">${r('链接文字')}</w:hyperlink>`)
    + p('<w:pict xmlns:v="urn:schemas-microsoft-com:vml"><v:imagedata r:id="picture"/></w:pict>');
  const result = await extractDocx(await makeDocx(body, {
    'word/_rels/document.xml.rels': `<Relationships xmlns="${PACKAGE_REL_NS}"><Relationship Id="link" Type="${OFFICE_REL_NS}/hyperlink" Target="https://invalid.invalid/secret-target" TargetMode="External"/><Relationship Id="picture" Type="${OFFICE_REL_NS}/image" Target="file:///DO_NOT_READ_CANARY.png" TargetMode="External"/></Relationships>`,
  }));
  assert.match(result.text, /链接文字/u); assert.ok(issues(result).has('external-resources-not-read')); assert.deepEqual(accesses, []);
  assert.ok(issues(result).has('images-not-read')); assert.ok(issues(result).has('vector-graphics-not-read'));
  assert.doesNotMatch(JSON.stringify(result), /secret-target|DO_NOT_READ/u);
});

test('XML issue detection resolves arbitrary prefixes and does not mistake comment/CDATA text for declarations', async () => {
  const body = `<a:document xmlns:a="${WORD_NS}"><a:body><a:p><a:r><a:t>甲</a:t><a:br/><a:t>乙</a:t></a:r></a:p></a:body></a:document>`;
  const result = await extractDocx(await makeDocx('', { 'word/document.xml': body, 'customXml/item1.xml': '<root><!-- &lt;!DOCTYPE harmless --><![CDATA[<!DOCTYPE literal>]]></root>' }));
  assert.equal(result.text, '甲乙'); assert.ok(issues(result).has('line-breaks-omitted'));
});

test('DTD/entity declarations, malformed XML, excessive depth and node count fail before Mammoth', async () => {
  const normal = p(r('正文'));
  for (const part of ['<!DOCTYPE root [<!ENTITY x SYSTEM "file:///never">]><root>&x;</root>', '<!ENTITY x "expansion"><root/>']) {
    await assert.rejects(extractDocx(await makeDocx(normal, { 'customXml/item.xml': part })), code('unsupported-document'));
  }
  await assert.rejects(extractDocx(await makeDocx(normal, { 'customXml/item.xml': '<root><nested></root>' })), code('invalid-document'));
  await assert.rejects(extractDocx(await makeDocx(normal, { 'customXml/item.xml': '<x>'.repeat(DOCUMENT_LIMITS.xmlDepth + 1) + '</x>'.repeat(DOCUMENT_LIMITS.xmlDepth + 1) })), code('xml-limit'));
  await assert.rejects(extractDocx(await makeDocx(normal, { 'customXml/item.xml': '<x>' + '<e/>'.repeat(DOCUMENT_LIMITS.xmlNodes) + '</x>' })), code('xml-limit'));
});

test('missing OOXML roots, invalid bytes and empty body have distinct stable outcomes', async () => {
  await assert.rejects(extractDocx(Buffer.from('plain text')), code('unsupported-document'));
  await assert.rejects(extractDocx(await docxZip([['unrelated.xml', '<root/>']])), code('invalid-document'));
  await assert.rejects(extractDocx(await makeDocx('', { 'word/document.xml': '<not-docx/>' })), code('invalid-document'));
  await assert.rejects(extractDocx(await makeDocx('', { 'word/document.xml': Buffer.from([0xff]) })), code('invalid-document'));
  await assert.rejects(extractDocx(await makeDocx('', { 'word/document.xml': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(docxDocument(p(r('UTF16内容'))), 'utf16le')]) })), code('unsupported-document'));
  const bytes = await makeDocx(p('')), empty = await extractDocx(bytes); assert.equal(empty.status, 'unreadable'); assert.equal(empty.reason, 'empty-text'); validateDocumentResult(empty, 'docx', bytes);
});

test('ZIP preflight rejects duplicate names and central/local filename disagreement', async () => {
  const parts = Object.entries(docxParts(p(r('正文'))));
  await assert.rejects(extractDocx(await docxZip([...parts, ['word/document.xml', docxDocument(p(r('另一正文')))]])), code('invalid-document'));
  const source = await makeDocx();
  const mismatched = mutateZip(source, 'word/document.xml', (bytes, { local }) => { bytes[local + 30] = 'W'.charCodeAt(0); });
  await assert.rejects(extractDocx(mismatched), code('invalid-document'));
  const unsafe = mutateZip(source, 'word/document.xml', (bytes, { central, local }) => { Buffer.from('../x/document.xml').copy(bytes, central + 46); Buffer.from('../x/document.xml').copy(bytes, local + 30); });
  await assert.rejects(extractDocx(unsafe), code('invalid-document'));
});

test('CRC corruption and false unpacked sizes are rejected even when XML remains readable', async () => {
  const source = await makeDocx(p(r('甲正文')), {}, { compress: false });
  const corrupt = mutateZip(source, 'word/document.xml', (bytes, { central }) => bytes.writeUInt32LE((bytes.readUInt32LE(central + 16) ^ 1) >>> 0, central + 16));
  await assert.rejects(extractDocx(corrupt), code('invalid-document'));
  const compressed = await makeDocx(p(r('重复'.repeat(100))));
  const wrongSize = mutateZip(compressed, 'word/document.xml', (bytes, { central }) => bytes.writeUInt32LE(5, central + 24));
  await assert.rejects(extractDocx(wrongSize), code('invalid-document'));
});

test('ZIP entry/XML/entry-count limits and encrypted entries are checked without expanding unbounded data', async () => {
  const source = await makeDocx();
  const oversized = mutateZip(source, 'word/document.xml', (bytes, { central }) => bytes.writeUInt32LE(DOCUMENT_LIMITS.zipEntryBytes + 1, central + 24));
  await assert.rejects(extractDocx(oversized), code('zip-limit'));
  const xmlOversized = mutateZip(source, 'word/document.xml', (bytes, { central }) => bytes.writeUInt32LE(DOCUMENT_LIMITS.xmlBytes + 1, central + 24));
  await assert.rejects(extractDocx(xmlOversized), code('xml-limit'));
  const encrypted = mutateZip(source, 'word/document.xml', (bytes, { central, local }) => { bytes.writeUInt16LE(bytes.readUInt16LE(central + 8) | 1, central + 8); bytes.writeUInt16LE(bytes.readUInt16LE(local + 6) | 1, local + 6); });
  await assert.rejects(extractDocx(encrypted), code('encrypted-document'));
  const many = await docxZip([...Object.entries(docxParts(p(r('正文')))), ...Array.from({ length: DOCUMENT_LIMITS.zipEntries }, (_, i) => [`extras/${i}.bin`, ''])]);
  await assert.rejects(extractDocx(many), code('zip-limit'));
});

test('XML relationship targets cannot bypass XML preflight using another extension', async () => {
  const bytes = await makeDocx(p(r('正文')), {
    'word/_rels/document.xml.rels': `<Relationships xmlns="${PACKAGE_REL_NS}"><Relationship Id="styles" Type="${OFFICE_REL_NS}/styles" Target="styles.bin"/></Relationships>`,
    'word/styles.bin': '<!DOCTYPE root><root/>',
  });
  await assert.rejects(extractDocx(bytes), code('unsupported-document'));
});

test('segment and text budgets fail instead of silently truncating material evidence', async () => {
  await assert.rejects(extractDocx(await makeDocx(p(r('章')).repeat(DOCUMENT_LIMITS.segments + 1))), code('segment-limit'));
  await assert.rejects(extractDocx(await makeDocx(p(r('甲'.repeat(DOCUMENT_LIMITS.codePoints + 1))))), code('text-limit'));
});

test('unknown parser failures remain runtime errors instead of stable unreadable artifacts', async t => {
  const failure = new Error('deliberate unexpected parser failure');
  t.mock.method(mammoth, 'extractRawText', async () => { throw failure; });
  await assert.rejects(extractDocx(await makeDocx()), error => error === failure && !(error instanceof DocumentParseError));
});
