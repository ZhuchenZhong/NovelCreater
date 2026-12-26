import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { extractDocument, documentRuntimeLaunch } from '../dist/materials/document-host.js';
import { assembleDocument, documentHash, validateDocumentResult } from '../dist/materials/document-contract.js';
import { DOCUMENT_LIMITS } from '../dist/materials/document-types.js';
import { textPdf, unicodePdf } from './helpers/pdf-fixtures.mjs';
import { makeDocx } from './helpers/docx-fixtures.mjs';

const run = promisify(execFile);
const hasCode = code => error => error?.code === code;

test('isolated PDF extraction owns raw bytes, preserves Unicode offsets and returns no source path', async () => {
  const raw = unicodePdf(), expected = Buffer.from(raw);
  const pending = extractDocument(raw, 'pdf'); raw.fill(0);
  const parsed = await pending;
  assert.equal(parsed.status, 'extracted'); assert.equal(parsed.rawHash, documentHash(expected));
  assert.equal(parsed.text, '中文设定🌊é');
  validateDocumentResult(parsed, 'pdf', expected);
  assert.equal(parsed.codePoints, [...parsed.text].length);
  assert.equal(parsed.coverage, 'text-only');
  assert.equal(JSON.stringify(parsed).includes(process.cwd()), false);
});

test('isolated content failures are results; malformed or oversized host input is an error', async () => {
  const parsed = await extractDocument(Buffer.from('not a PDF'), 'pdf');
  assert.equal(parsed.status, 'unreadable'); assert.equal(parsed.reason, 'invalid-document');
  await assert.rejects(extractDocument(Buffer.alloc(DOCUMENT_LIMITS.rawBytes + 1), 'pdf'), hasCode('DOCUMENT_TOO_LARGE'));
  for (const [bytes, format, options] of [[{}, 'pdf', {}], [Buffer.alloc(0), 'html', {}], [Buffer.alloc(0), 'pdf', { timeoutMs: 0 }],
    [Buffer.alloc(0), 'pdf', { timeoutMs: 30_001 }], [Buffer.alloc(0), 'pdf', { signal: {} }], [Buffer.alloc(0), 'pdf', { workerPath: 'anywhere' }],
    [Buffer.alloc(0), 'pdf', []], [Buffer.alloc(0), 'pdf', null]]) {
    await assert.rejects(extractDocument(bytes, format, options), hasCode('DOCUMENT_INVALID_INPUT'));
  }
});

test('the restricted child loads DOCX and bundled Chinese CMaps without ambient filesystem access', async () => {
  const docx = await extractDocument(await makeDocx(), 'docx');
  assert.equal(docx.status, 'extracted'); assert.equal(docx.text, '甲𠮷乙。');
  assert.equal(docx.segments[0].kind, 'extracted-paragraph');
  const pdf = await extractDocument(unicodePdf('中文设定', { builtInCMap: true }), 'pdf');
  assert.equal(pdf.status, 'extracted'); assert.equal(pdf.text, '中文设定');
});

test('timeout and cancel drain the child and release capacity without creating a failed artifact', async () => {
  const stop = new AbortController(); stop.abort();
  await assert.rejects(extractDocument(textPdf(), 'pdf', { signal: stop.signal }), hasCode('DOCUMENT_CANCELLED'));
  await assert.rejects(extractDocument(textPdf(), 'pdf', { timeoutMs: 1 }), hasCode('DOCUMENT_TIMEOUT'));
  const during = new AbortController(), pending = extractDocument(textPdf(), 'pdf', { signal: during.signal }); during.abort();
  await assert.rejects(pending, hasCode('DOCUMENT_CANCELLED'));
  assert.equal((await extractDocument(textPdf(), 'pdf')).status, 'extracted');
});

test('only two children can be admitted at once and all exit paths release their slots', async () => {
  const first = extractDocument(textPdf(), 'pdf', { timeoutMs: 1 });
  const second = extractDocument(textPdf(), 'pdf', { timeoutMs: 1 });
  await assert.rejects(extractDocument(textPdf(), 'pdf'), hasCode('DOCUMENT_BUSY'));
  const ended = await Promise.allSettled([first, second]);
  assert.ok(ended.every(value => value.status === 'rejected' && value.reason.code === 'DOCUMENT_TIMEOUT'));
  assert.equal((await extractDocument(textPdf(), 'pdf')).status, 'extracted');
});

test('launch excludes inherited secrets and denies outside reads, writes, networking, subprocesses and workers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'novelcreater-document-probe-'));
  const path = join(directory, 'secret.txt'); await writeFile(path, 'fixture-canary');
  process.env.DOCUMENT_TEST_SECRET = 'must-not-reach-child';
  try {
    for (const format of ['docx', 'pdf']) {
      const launch = documentRuntimeLaunch(format), script = `
        import fs from 'node:fs'; import net from 'node:net'; import {spawn} from 'node:child_process'; import {Worker} from 'node:worker_threads';
        const result={secret:process.env.DOCUMENT_TEST_SECRET??null,addons:process.permission.has('addon')};
        for (const [key,action] of [
          ['read',()=>fs.readFileSync(${JSON.stringify(path)})], ['write',()=>fs.writeFileSync(${JSON.stringify(path)},'changed')],
          ['child',()=>spawn(process.execPath,['-e','process.exit()'])], ['worker',()=>new Worker('0',{eval:true})]]) {
          try {action();result[key]='allowed';} catch(error){result[key]=error.code;}
        }
        result.network=await new Promise(resolve=>{const socket=net.createConnection({host:'127.0.0.1',port:9});socket.once('error',e=>resolve(e.code));socket.once('connect',()=>{socket.destroy();resolve('allowed');});});
        console.log(JSON.stringify(result));`;
      const { stdout } = await run(launch.executable, [...launch.args.slice(0, -1), '--input-type=module', '-e', script], {
        cwd: launch.cwd, env: launch.env, windowsHide: true, timeout: 5000,
      });
      const result = JSON.parse(stdout);
      assert.equal(result.secret, null); assert.equal(result.addons, format === 'pdf');
      for (const key of ['read', 'write', 'network', 'child', 'worker']) assert.equal(result[key], 'ERR_ACCESS_DENIED', `${format} ${key}`);
    }
    assert.equal(await readFile(path, 'utf8'), 'fixture-canary');
  } finally { delete process.env.DOCUMENT_TEST_SECRET; await rm(directory, { recursive: true, force: true }); }
});

test('document reply validation checks byte binding, strict shape, recipe, Unicode offsets and separators', () => {
  const raw = Buffer.from('fixture');
  const parsed = assembleDocument('pdf', raw, [{ text: '中🌊' }, { text: '' }, { text: '尾页' }], [{ code: 'reading-order-unverified', count: 1 }]);
  validateDocumentResult(parsed, 'pdf', raw);
  assert.deepEqual(parsed.segments.map(v => [v.start, v.end]), [[0, 2], [4, 4], [6, 8]]);
  for (const edit of [
    value => { value.rawHash = '0'.repeat(64); }, value => { value.recipe = 'a-new-recipe'; },
    value => { value.textHash = '0'.repeat(64); }, value => { value.codePoints = value.text.length; },
    value => { value.extra = true; }, value => { value.segments[1].start++; },
    value => { value.segments[2].end--; }, value => { value.segments[0].index = 2; },
    value => { value.issues.push(value.issues[0]); }, value => { value.segments[0].issues.push('images-not-read'); },
    value => { value.segments[0].issues.push('images-not-read'); value.segments[1].issues.push('images-not-read'); value.issues.push({ code: 'images-not-read', count: 1 }); },
    value => { value.text = value.text.replace('\n', 'x'); value.textHash = documentHash(value.text); },
  ]) {
    const invalid = structuredClone(parsed); edit(invalid);
    assert.throws(() => validateDocumentResult(invalid, 'pdf', raw));
  }
  assert.throws(() => validateDocumentResult(parsed, 'pdf', Buffer.from('other')));
  assert.throws(() => assembleDocument('pdf', raw, [{ text: 'bad\ud800' }]));
});
