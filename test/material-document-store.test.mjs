import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MaterialPersistence, MATERIAL_SCHEMA, storedDocumentExtraction, validateMaterialArchive } from '../dist/materials/persistence.js';
import { prepareDocumentMaterial, preparedDocumentPreview, preparedDocumentPage } from '../dist/materials/document-admission.js';
import { materialRef } from '../dist/materials/domain.js';
import { materialHash, materialDigest, materialUnits } from '../dist/materials/parser.js';
import { makeDocx, docxParagraph as p, docxRun as r } from './helpers/docx-fixtures.mjs';
import { unicodePdf } from './helpers/pdf-fixtures.mjs';

const code = expected => error => error?.code === expected;
function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON; CREATE TABLE projects(id TEXT PRIMARY KEY) STRICT; CREATE TABLE jobs(id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE events(sequence INTEGER PRIMARY KEY,project_id TEXT NOT NULL,job_id TEXT NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL,created_at INTEGER NOT NULL) STRICT; ${MATERIAL_SCHEMA}`);
  for (const id of ['p', 'q']) db.prepare('INSERT INTO projects VALUES (?)').run(id);
  db.exec("INSERT INTO jobs VALUES ('j')");
  const state = { generation: 0, sources: [] }, lease = { projectId: 'p', jobId: 'j', token: 'worker', fence: 1 };
  const binding = { inputHash: materialHash('input'), creationRevision: 1, creationHash: materialHash('admission'), attemptKey: 'intake:item:1' };
  const store = new MaterialPersistence(db, { now: () => 1000, project: id => ({ id }), assertAvailable: () => {}, assertLease: () => ({ id: 'j' }),
    assertCreationScope: () => state.sources, restorationGeneration: () => state.generation });
  const tx = run => { db.exec('BEGIN'); try { const result = run(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } };
  const input = (raw, format = 'docx', extra = {}) => ({ filename: `材料.${format}`, title: '资料', sourceNote: '', format, encoding: 'binary',
    purpose: 'research', selected: false, hidden: false, ...(raw ? { rawBase64: raw.toString('base64') } : {}), ...extra });
  const prepare = (raw, format = 'docx') => prepareDocumentMaterial('p', state.generation, raw, format);
  const save = (raw, cap, extra = {}) => tx(() => store.savePrepared('p', input(raw, preparedDocumentPreview(cap).format, extra), cap));
  const metadata = (value, extra = {}) => tx(() => store.save('p', input(undefined, value.format, { materialId: value.materialId, expected: materialRef(value), ...extra })));
  return { db, store, state, tx, input, prepare, save, metadata, lease, binding };
}

test('real DOCX/PDF admission persists raw, one text blob and a text-free artifact with exact locations', async t => {
  const f = fixture(t);
  for (const [format, raw, expected, kind] of [['docx', await makeDocx(p(r('甲𠮷é')) + p(r('末段'))), '甲𠮷é\n\n末段', 'extracted-paragraph'],
    ['pdf', unicodePdf(), '中文设定🌊é', 'pdf-page']]) {
    const cap = await f.prepare(raw, format), preview = preparedDocumentPreview(cap);
    assert.equal(preview.extraction.status, 'ready');
    const before = preparedDocumentPage(cap, 0); assert.equal(before.text, expected);
    const value = f.save(raw, cap, { selected: true, acceptedTextOnly: { artifactHash: preview.extraction.artifactHash } });
    assert.deepEqual(Buffer.from(f.store.original('p', materialRef(value))), raw);
    const { artifact, text } = storedDocumentExtraction(f.db, 'p', value.extraction.artifactHash);
    assert.equal(Object.hasOwn(artifact, 'text'), false); assert.equal(text, expected);
    const page = f.store.text('p', materialRef(value), 1, 3);
    assert.equal(page.text, [...expected].slice(1, 4).join('')); assert.equal(page.document.segments[0].kind, kind);
    assert.equal(page.document.artifactHash, value.acceptedTextOnly.artifactHash);
    assert.deepEqual(page.document.issues, value.extraction.issues);
    assert.throws(() => preparedDocumentPreview(cap), code('MATERIAL_PREPARATION_REQUIRED'));
  }
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_extractions').get().n, 2);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM material_blobs WHERE kind='text'").get().n, 2);
  assert.throws(() => validateMaterialArchive(f.db, 'p'), code('BACKUP_FILE_REQUIRED'));
});

test('document JSON/hash cannot replace capability; capabilities bind immutable bytes, project and restoration generation', async t => {
  const f = fixture(t), raw = await makeDocx(), original = Buffer.from(raw), pending = f.prepare(raw); raw.fill(0);
  const cap = await pending, preview = preparedDocumentPreview(cap);
  assert.equal(preview.rawHash, materialHash(original));
  assert.throws(() => f.tx(() => f.store.save('p', f.input(original))), code('MATERIAL_PREPARATION_REQUIRED'));
  assert.throws(() => f.tx(() => f.store.savePrepared('p', f.input(original), JSON.parse(JSON.stringify(preview)))), code('MATERIAL_PREPARATION_REQUIRED'));
  assert.throws(() => f.tx(() => f.store.savePrepared('q', f.input(original), cap)), code('MATERIAL_PREPARATION_CHANGED'));
  assert.throws(() => f.tx(() => f.store.savePrepared('p', f.input(raw), cap)), code('MATERIAL_PREPARATION_CHANGED'));
  f.state.generation++;
  assert.throws(() => f.tx(() => f.store.savePrepared('p', f.input(original), cap)), code('MATERIAL_PREPARATION_CHANGED'));
  f.state.generation--;
  preview.extraction.textHash = '0'.repeat(64); preview.extraction.issues.length = 0;
  const value = f.save(original, cap); assert.notEqual(value.extraction.textHash, preview.extraction.textHash); assert.ok(value.extraction.issues.length);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_versions').get().n, 1);
});

test('selected documents require exact acknowledgment; metadata inherits or explicitly clears it without reparsing', async t => {
  const f = fixture(t), raw = await makeDocx();
  const cap = await f.prepare(raw);
  assert.throws(() => f.save(raw, cap, { selected: true }), code('MATERIAL_TEXT_ONLY_REQUIRED'));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_blobs').get().n, 0);
  const first = f.save(raw, await f.prepare(raw));
  assert.throws(() => f.metadata(first, { selected: true, acceptedTextOnly: { artifactHash: '0'.repeat(64) } }), code('MATERIAL_TEXT_ONLY_REQUIRED'));
  const accepted = f.metadata(first, { selected: true, acceptedTextOnly: { artifactHash: first.extraction.artifactHash } });
  const renamed = f.metadata(accepted, { title: '新标题', selected: true });
  assert.deepEqual(renamed.extraction, first.extraction); assert.deepEqual(renamed.acceptedTextOnly, accepted.acceptedTextOnly);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_extractions').get().n, 1);
  assert.throws(() => f.metadata(renamed, { format: 'pdf' }), code('INVALID_MATERIAL'));
  assert.throws(() => f.metadata(renamed, { encoding: 'utf-8' }), code('INVALID_MATERIAL'));
  const cleared = f.metadata(renamed, { acceptedTextOnly: null, selected: false });
  assert.equal(Object.hasOwn(cleared, 'acceptedTextOnly'), false);
  assert.throws(() => f.metadata(cleared, { selected: true }), code('MATERIAL_TEXT_ONLY_REQUIRED'));
});

test('new bytes never inherit acknowledgment, even if bytes match; equal files remain distinct materials', async t => {
  const f = fixture(t), raw = await makeDocx(), firstCap = await f.prepare(raw), artifactHash = preparedDocumentPreview(firstCap).extraction.artifactHash;
  const first = f.save(raw, firstCap, { selected: true, acceptedTextOnly: { artifactHash } });
  const replacement = await f.prepare(raw);
  assert.throws(() => f.save(raw, replacement, { materialId: first.materialId, expected: materialRef(first), selected: true }), code('MATERIAL_TEXT_ONLY_REQUIRED'));
  assert.equal(f.store.get('p', materialRef(first)).version, 1);
  const second = f.save(raw, await f.prepare(raw)); assert.notEqual(first.materialId, second.materialId);
  assert.equal(first.extraction.artifactHash, second.extraction.artifactHash);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_extractions').get().n, 1);
});

test('deterministic unreadable documents retain original bytes and artifacts, without selected/ack/text', async t => {
  const f = fixture(t), raw = Buffer.from('not an office zip'), cap = await f.prepare(raw);
  const preview = preparedDocumentPreview(cap); assert.equal(preview.extraction.status, 'failed'); assert.equal(preview.extraction.error, 'unsupported-document');
  const value = f.save(raw, cap); assert.deepEqual(Buffer.from(f.store.original('p', materialRef(value))), raw);
  assert.equal(storedDocumentExtraction(f.db, 'p', value.extraction.artifactHash).text, null);
  assert.throws(() => f.metadata(value, { selected: true }), code('MATERIAL_EXTRACTION_FAILED'));
  assert.throws(() => f.metadata(value, { acceptedTextOnly: { artifactHash: value.extraction.artifactHash } }), code('MATERIAL_EXTRACTION_FAILED'));
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM material_blobs WHERE kind='text'").get().n, 0);
});

test('many DOCX segments shrink actual text windows, retain all locators, and authorize only actual receipt spans', async t => {
  const f = fixture(t), raw = await makeDocx(Array.from({ length: 500 }, (_, n) => p(r(`段${n}𠮷`))).join(''));
  const cap = await f.prepare(raw), value = f.save(raw, cap), source = materialRef(value), original = storedDocumentExtraction(f.db, 'p', value.extraction.artifactHash).text;
  f.state.sources = [source]; const scope = f.tx(() => f.store.begin(f.lease, f.binding));
  let offset = 0, joined = '', pages = 0;
  do {
    const receipt = f.tx(() => f.store.read(f.lease, scope.id, `page-${pages++}`, { kind: 'text', source, offset, limit: 12000 }));
    const page = receipt.result; assert.ok(receipt.units <= 16000); assert.equal(receipt.units, materialUnits(receipt));
    assert.equal(page.start, offset); assert.ok(page.end > offset); joined += page.text;
    for (const [i, char] of [...page.text].entries()) if (char !== '\n') assert.ok(page.document.segments.some(s => s.start <= offset + i && s.end > offset + i));
    if (page.nextOffset === null) break; offset = page.nextOffset;
  } while (pages < 64);
  assert.ok(pages > 1); assert.equal(joined, original);
  const found = f.tx(() => f.store.read(f.lease, scope.id, 'search', { kind: 'search', query: '段200𠮷', source, limit: 1 }));
  assert.equal(found.result.items[0].document.artifactHash, value.extraction.artifactHash);
  assert.ok(found.result.items[0].document.segments.some(s => s.index === 201));
});

test('stored document summaries and artifact bindings reject self-rehashed inconsistent metadata', async t => {
  const f = fixture(t), raw = await makeDocx(), value = f.save(raw, await f.prepare(raw));
  const { hash: _hash, ...body } = structuredClone(value); body.extraction.issues = [];
  const forged = { ...body, hash: materialDigest(body) };
  f.db.prepare('UPDATE material_versions SET hash=?,payload=? WHERE material_id=?').run(forged.hash, JSON.stringify(forged), value.materialId);
  assert.throws(() => f.store.get('p', materialRef(forged)), code('INVALID_MATERIAL'));
});

test('admission propagates cancellation/oversize/invalid input rather than creating raw-only tickets', async () => {
  const stop = new AbortController(); stop.abort();
  await assert.rejects(prepareDocumentMaterial('p', 0, Buffer.from('x'), 'docx', { signal: stop.signal }), code('DOCUMENT_CANCELLED'));
  await assert.rejects(prepareDocumentMaterial('p', 0, Buffer.alloc(16 * 1024 * 1024 + 1), 'docx'), code('DOCUMENT_TOO_LARGE'));
  await assert.rejects(prepareDocumentMaterial('p', 0, Buffer.from('x'), 'unknown'), code('DOCUMENT_INVALID_INPUT'));
  await assert.rejects(prepareDocumentMaterial('p', 0, Buffer.from('x'), 'docx', { timeoutMs: 1 }), code('DOCUMENT_INVALID_INPUT'));
});

test('runtime failures are raw-only observations, not deterministic unreadable artifacts (mocked transport boundary)', async () => {
  const script = `
    import {registerHooks} from 'node:module'; import assert from 'node:assert/strict';
    let current='DOCUMENT_TIMEOUT';
    globalThis.runtimeCode=()=>current;
    registerHooks({load(url,context,next){if(url.endsWith('/materials/document-host.js'))return{format:'module',shortCircuit:true,source:"export class DocumentRuntimeError extends Error {constructor(code){super(code);this.code=code}} export async function extractDocument(){throw new DocumentRuntimeError(globalThis.runtimeCode())}"};return next(url,context)}});
    const {prepareDocumentMaterial,preparedDocumentPreview}=await import('./dist/materials/document-admission.js');
    const {DatabaseSync}=await import('node:sqlite');const {MaterialPersistence,MATERIAL_SCHEMA}=await import('./dist/materials/persistence.js');
    const db=new DatabaseSync(':memory:');db.exec("CREATE TABLE projects(id TEXT PRIMARY KEY); CREATE TABLE jobs(id TEXT PRIMARY KEY); INSERT INTO projects VALUES('p');"+MATERIAL_SCHEMA);
    const store=new MaterialPersistence(db,{now:()=>1000,project:id=>({id}),assertAvailable:()=>{},restorationGeneration:()=>0});
    for(const code of ['DOCUMENT_TIMEOUT','DOCUMENT_OUTPUT_LIMIT','DOCUMENT_RUNTIME_FAILED']){current=code;const cap=await prepareDocumentMaterial('p',0,Buffer.from('original'),'docx');const p=preparedDocumentPreview(cap);assert.deepEqual(p.extraction,{recipe:'docx-mammoth-1.13.0-raw-v1',status:'unprocessed',error:code});assert.equal(p.document,undefined);
        db.exec('BEGIN');const v=store.savePrepared('p',{filename:'raw.docx',title:'runtime failure',sourceNote:'',format:'docx',encoding:'binary',purpose:'research',selected:false,hidden:false,rawBase64:Buffer.from('original').toString('base64')},cap);db.exec('COMMIT');assert.deepEqual(v.extraction,p.extraction);assert.equal(Buffer.from(store.original('p',{materialId:v.materialId,version:v.version,hash:v.hash})).toString(),'original');assert.equal(v.acceptedTextOnly,undefined);}
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM material_extractions').get().n,0);assert.equal(db.prepare("SELECT COUNT(*) AS n FROM material_blobs WHERE kind='text'").get().n,0);db.close();
    for(const code of ['DOCUMENT_BUSY','DOCUMENT_CANCELLED','DOCUMENT_INVALID_INPUT','DOCUMENT_TOO_LARGE']){current=code;await assert.rejects(prepareDocumentMaterial('p',0,Buffer.from('original'),'docx'),e=>e.code===code)}
    console.log('runtime boundary passed');`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { cwd: process.cwd(), windowsHide: true, timeout: 10000 });
  assert.match(stdout, /runtime boundary passed/u);
});
