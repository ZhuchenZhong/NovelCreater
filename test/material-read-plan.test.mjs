import test from 'node:test';
import assert from 'node:assert/strict';
import { planMaterialReads, MATERIAL_READ_PLAN_LIMITS } from '../dist/materials/read-plan.js';
import { materialQueryResult } from '../dist/materials/query.js';
import { materialRef, validateMaterialVersion } from '../dist/materials/domain.js';
import { materialDigest, materialHash, decodeMaterial } from '../dist/materials/parser.js';
import { assembleDocument } from '../dist/materials/document-contract.js';
import { documentArtifact, documentMaterialExtraction } from '../dist/materials/document-artifact.js';
import { DOCUMENT_ISSUES } from '../dist/materials/document-types.js';

const size = value => [...JSON.stringify(value)].length;
function version(extraction, raw, format = 'txt') {
  const body = { materialId: '\\'.repeat(120), version: 1, projectId: 'p', previous: null, filename: `fixture.${format}`,
    title: '测试资料', sourceNote: '', format, encoding: format === 'txt' ? 'utf-8' : 'binary', purpose: 'research', selected: false, hidden: false,
    rawHash: materialHash(raw), rawBytes: raw.length, extraction, createdAt: Number.MAX_SAFE_INTEGER };
  const value = { ...body, hash: materialDigest(body) }; validateMaterialVersion(value); return value;
}
function textFixture(text) {
  const raw = Buffer.from(text), parsed = decodeMaterial(raw, 'utf-8');
  return { version: version(parsed.extraction, raw), text: parsed.text, artifact: undefined };
}
function documentFixture(parts, issues = []) {
  // This tests accounting over an exact synthetic artifact, not raw DOCX decoding.
  const raw = Buffer.from('read-plan-unit-fixture'), result = assembleDocument('docx', raw, parts, issues), artifact = documentArtifact(result);
  return { version: version(documentMaterialExtraction(artifact), raw, 'docx'), text: result.text, artifact };
}
function actualReceipt(fixture, window, envelope = {}) {
  const query = { kind: 'text', source: materialRef(fixture.version), offset: window.start, limit: window.end - window.start };
  const result = materialQueryResult([fixture.version], () => fixture.text, '', query, () => fixture.artifact);
  const receipt = { id: '\\'.repeat(120), scopeId: '\\'.repeat(120), toolCallId: '\\'.repeat(200), query, result,
    resultHash: materialDigest(result), units: 0, createdAt: Number.MAX_SAFE_INTEGER, ...envelope };
  for (;;) { const next = size(receipt); if (next === receipt.units) break; receipt.units = next; }
  return receipt;
}
function verifyPlan(fixture) {
  const plan = planMaterialReads(fixture.version, fixture.text, fixture.artifact);
  assert.equal(plan.version, 'material-read-plan-v1'); assert.ok(plan.windows.length <= MATERIAL_READ_PLAN_LIMITS.windows);
  let end = 0, text = '';
  for (const window of plan.windows) {
    assert.equal(window.start, end); assert.ok(window.end > window.start); assert.ok(window.end - window.start <= 12000);
    const receipt = actualReceipt(fixture, window);
    assert.equal(receipt.result.end, window.end); assert.equal(receipt.result.start, window.start);
    assert.ok(receipt.units <= 16000); assert.equal(receipt.units, size(receipt));
    assert.ok(Math.max(size(receipt), size(JSON.stringify(receipt))) <= window.units); assert.ok(window.units <= 32002);
    text += receipt.result.text; end = window.end;
  }
  assert.equal(end, [...fixture.text].length); assert.equal(text, fixture.text);
  return plan;
}

test('normal text uses real 12000-code-point reads and prices its exact normalized query', () => {
  const f = textFixture('甲'.repeat(24001)), plan = verifyPlan(f);
  assert.deepEqual(plan.windows.map(w => [w.start, w.end]), [[0, 12000], [12000, 24000], [24000, 24001]]);
  assert.deepEqual(planMaterialReads(f.version, f.text), plan);
});

test('dense 4000-paragraph DOCX needs multiple bounded calls despite fewer than 12000 text code points', () => {
  const f = documentFixture(Array.from({ length: 4000 }, () => ({ text: '甲' }))), plan = verifyPlan(f);
  assert.equal([...f.text].length, 11998); assert.ok(plan.windows.length > 8);
  assert.ok(plan.windows.reduce((sum, w) => sum + w.units, 0) > 96000);
  for (const window of plan.windows) {
    const page = actualReceipt(f, window).result;
    for (let i = 0; i < page.text.length; i++) if (page.text[i] === '甲') {
      assert.ok(page.document.segments.some(segment => segment.start <= window.start + i && segment.end > window.start + i));
    }
  }
});

test('maximum issue metadata and escaped envelopes remain covered through the second JSON encoding', () => {
  const f = documentFixture(Array.from({ length: 120 }, () => ({ text: '𠮷\\\n\t"甲', issues: [...DOCUMENT_ISSUES] }))), plan = verifyPlan(f);
  const variations = [
    { id: '"'.repeat(120), scopeId: '\\'.repeat(120), toolCallId: '"'.repeat(200) },
    { id: '\\'.repeat(120), scopeId: '"'.repeat(120), toolCallId: 'x' + '\n'.repeat(199) },
    { id: '𠮷'.repeat(60), scopeId: '甲'.repeat(120), toolCallId: '𠮷'.repeat(100) },
    { id: '00000000-0000-0000-0000-000000000001', scopeId: '00000000-0000-0000-0000-000000000002', toolCallId: '\\'.repeat(200), createdAt: 1000 },
  ];
  for (const window of plan.windows) for (const variation of variations) {
    const receipt = actualReceipt(f, window, variation);
    assert.ok(receipt.units <= 16000); assert.ok(size(JSON.stringify(receipt)) <= window.units);
    assert.equal(receipt.result.document.issues.length, DOCUMENT_ISSUES.length);
  }
});

test('escaped TXT and non-BMP text shrink using serialized units without dropping or splitting characters', () => {
  const f = textFixture('𠮷\\\n\t"甲'.repeat(2000)), plan = verifyPlan(f);
  assert.ok(plan.windows.length > 1);
  assert.ok(plan.windows.some(w => w.end - w.start < 12000));
});

test('read-plan rejects changed text/artifact instead of pricing unbound metadata', () => {
  const f = documentFixture([{ text: '材料' }]);
  assert.throws(() => planMaterialReads(f.version, '篡改', f.artifact), error => error?.code === 'INVALID_MATERIAL');
  assert.throws(() => planMaterialReads(f.version, f.text), error => error?.code === 'INVALID_MATERIAL');
  assert.throws(() => planMaterialReads(f.version, f.text, { ...f.artifact, hash: '0'.repeat(64) }), error => error?.code === 'INVALID_MATERIAL');
  const txt = textFixture('材料');
  assert.throws(() => planMaterialReads(txt.version, txt.text, f.artifact), error => error?.code === 'INVALID_MATERIAL');
});

test('the finite source plan rejects more than 192 windows rather than truncating the input', () => {
  const f = textFixture('甲'.repeat(12000 * 192 + 1));
  assert.throws(() => planMaterialReads(f.version, f.text), error => error?.code === 'MATERIAL_INPUT_LIMIT');
});

test('repeated plans return independent deep copies, including after caller changes the original result', () => {
  const f = documentFixture([{ text: '缓存副本甲' }, { text: '缓存副本乙' }]);
  const first = planMaterialReads(f.version, f.text, f.artifact), expected = structuredClone(first);
  first.windows[0].end = -1; first.windows[0].units = 0;
  first.windows.push({ start: -10, end: -1, units: 0 }); first.version = 'caller-change';
  const second = planMaterialReads(f.version, f.text, f.artifact);
  assert.deepEqual(second, expected); assert.notEqual(second.windows, first.windows);
  second.windows[0].start = 1000; second.windows.length = 0;
  assert.deepEqual(planMaterialReads(f.version, f.text, f.artifact), expected);
});

test('a cached version never permits changed text with matching lengths and the unchanged version hash', () => {
  const f = textFixture('缓存文字甲𠮷\n\\'), expected = planMaterialReads(f.version, f.text);
  const changed = f.text.replace('甲', '乙');
  assert.equal(changed.length, f.text.length); assert.equal(Buffer.byteLength(changed), Buffer.byteLength(f.text));
  assert.throws(() => planMaterialReads(f.version, changed), error => error?.code === 'INVALID_MATERIAL');
  assert.deepEqual(planMaterialReads(f.version, f.text), expected);
});

test('a cached document never permits changed artifact segments or version metadata under unchanged hashes', () => {
  const f = documentFixture([{ text: '缓存来源甲' }, { text: '缓存来源乙' }]);
  const expected = planMaterialReads(f.version, f.text, f.artifact);
  const corruptedArtifact = structuredClone(f.artifact); corruptedArtifact.segments[0].index = 900;
  assert.equal(corruptedArtifact.hash, f.artifact.hash);
  assert.throws(() => planMaterialReads(f.version, f.text, corruptedArtifact), error => error?.code === 'INVALID_MATERIAL');
  const corruptedVersion = { ...f.version, title: 'caller-modified-title' };
  assert.equal(corruptedVersion.hash, f.version.hash);
  assert.throws(() => planMaterialReads(corruptedVersion, f.text, f.artifact), error => error?.code === 'INVALID_MATERIAL');
  assert.deepEqual(planMaterialReads(f.version, f.text, f.artifact), expected);
});
