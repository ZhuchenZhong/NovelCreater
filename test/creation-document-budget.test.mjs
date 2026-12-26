import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NovelStore } from '../dist/core/store.js';
import { initialCreationState, loadCreationState } from '../dist/creation/persistence.js';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { createLiteraryMaterialAccess } from '../dist/agent/material-tools.js';
import { prepareDocumentMaterial, preparedDocumentPreview } from '../dist/materials/document-admission.js';
import { makeDocx, docxParagraph, docxRun } from './helpers/docx-fixtures.mjs';
import { calls, call, fixtureModel, scriptedStream } from './helpers/pi-stream.mjs';

const expected = state => ({ revision: state.revision, hash: state.hash });
const stateOf = f => f.store.getJobCreation(f.project.id, f.job.id).state;
async function setup(t, paragraphs = 4000, textSources = 0) {
  const directory = await mkdtemp(join(tmpdir(), 'novel-document-budget-')), filename = join(directory, 'novel.sqlite');
  const store = new NovelStore(filename), project = store.createProject({ title: '密集短段落', genres: ['关系'], brief: '逐段整理全部提取文字，不声称看过文档图片。' });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const raw = await makeDocx(Array.from({ length: paragraphs }, () => docxParagraph(docxRun('甲'))).join(''));
  const prepared = await prepareDocumentMaterial(project.id, 0, raw, 'docx'), preview = preparedDocumentPreview(prepared);
  assert.equal(preview.extraction.status, 'ready');
  const material = store.savePreparedMaterial(project.id, { filename: '许多短段落.docx', title: '许多短段落', sourceNote: '', purpose: 'requirement',
    format: 'docx', encoding: 'binary', selected: true, hidden: false, rawBase64: raw.toString('base64'), acceptedTextOnly: { artifactHash: preview.extraction.artifactHash } }, prepared);
  for (let index = 0; index < textSources; index++) store.saveMaterial(project.id, { filename: `补充${index}.txt`, title: `补充${index}`, sourceNote: '', purpose: 'idea',
    format: 'txt', encoding: 'utf-8', selected: true, hidden: false, rawBase64: Buffer.from('𠮷"\\\n'.repeat(20)).toString('base64') });
  const job = store.createJob(project.id, 1), lease = store.claimJob(project.id, job.id, 300000);
  return { directory, filename, store, project, material, job, lease };
}
function submission(f, context) {
  const receipts = f.store.getMaterialReadManifest(f.project.id, context.materialScope.id).reads;
  return { workItemId: context.creation.workItem.id, disposition: 'use', summary: '已核对本批提取文字，图像等遗漏仍保留。', reason: '逐批读取用户材料。', facts: [], conflicts: [],
    sourceUses: context.creation.workItem.spans.map(span => {
      const receipt = receipts.find(read => read.result.kind === 'text' && read.result.source.hash === span.source.hash && read.result.start === span.start);
      assert.ok(receipt);
      return { readId: receipt.id, source: span.source, textHash: span.textHash, start: span.start, end: span.start + 1, quote: [...receipt.result.text][0], path: '/summary' };
    }) };
}

test('dense DOCX locators are split into replayable work items that the real Pi loop can fully read and seal', async t => {
  const f = await setup(t), original = stateOf(f), windows = [], received = [];
  assert.equal(original.input.sources[0].codePoints, 11998);
  assert.ok(original.intake.workItems.length > 1, '12k extracted characters with 4000 paragraph locators must not be admitted as one unfinishable scope');
  const access = createLiteraryMaterialAccess(f.store, f.lease);
  for (const work of original.intake.workItems) {
    f.store.beginMaterialIntake(f.lease, expected(stateOf(f)));
    const context = f.store.getMaterialIntakeContext(f.lease);
    assert.equal(context.creation.workItem.id, work.id);
    const planned = work.spans.flatMap(span => span.plannedReads.map(read => ({ ...read, source: span.source })));
    assert.ok(planned.length <= 8); assert.ok(planned.reduce((sum, read) => sum + read.units, 0) <= 64000);
    const steps = [calls(call('context', 'read_context', {})), ...planned.map((read, index) => calls(call(`read-${index}`, 'read_material', {
      source: read.source, offset: read.start, limit: read.end - read.start,
    }))), () => calls(call('submit', 'submit_material_intake', submission(f, context)))];
    const script = scriptedStream(steps), provider = new PiLiteraryProvider({ model: fixtureModel, streamFn: script.streamFn, materials: access, maxInputChars: 120000 });
    const value = await provider.organize(context, new AbortController().signal); script.verify();
    assert.ok(script.requests.length <= 10, 'sequential planned reads leave two default model turns for correction');
    assert.ok(script.requests.every(request => [...JSON.stringify(request)].length <= 120000));
    const reads = f.store.getMaterialReadManifest(f.project.id, context.materialScope.id).reads;
    assert.equal(reads.length, planned.length);
    for (let index = 0; index < reads.length; index++) {
      const receipt = reads[index], plan = planned[index];
      assert.equal(receipt.result.start, plan.start); assert.equal(receipt.result.end, plan.end);
      assert.ok(receipt.units <= plan.units); assert.ok([...JSON.stringify(JSON.stringify(receipt))].length <= plan.units);
      assert.ok(receipt.result.document.segments.length);
      received.push(receipt.result.text); windows.push({ start: plan.start, end: plan.end });
    }
    assert.ok(reads.reduce((sum, read) => sum + read.units, 0) < 96000);
    f.store.submitMaterialIntake(f.lease, expected(stateOf(f)), context.materialScope.id, value);
    assert.equal(f.store.getMaterialReadScope(f.project.id, context.materialScope.id).sealed, true);
  }
  assert.equal(windows[0].start, 0);
  windows.forEach((window, index) => { if (index) assert.equal(window.start, windows[index - 1].end); });
  assert.equal(windows.at(-1).end, 11998); assert.equal(received.join(''), Array.from({ length: 4000 }, () => '甲').join('\n\n'));
  const finished = stateOf(f); assert.equal(finished.intake.completed.length, original.intake.workItems.length);
  assert.deepEqual(finished.intake.workItems, original.intake.workItems);
  const replayDb = new DatabaseSync(f.filename);
  try { assert.deepEqual(loadCreationState(replayDb, f.project), finished); } finally { replayDb.close(); }
});

test('even a rehashed v3 input cannot forge cheaper read plans for immutable document locators', async t => {
  const f = await setup(t, 30), original = stateOf(f), forged = structuredClone(original.input);
  forged.sources[0].readPlan.windows[0].units--;
  const rebuilt = initialCreationState(forged), db = new DatabaseSync(f.filename);
  try {
    db.prepare('UPDATE creation_projects SET input=?,hash=? WHERE project_id=?').run(JSON.stringify(forged), rebuilt.hash, f.project.id);
    assert.throws(() => loadCreationState(db, f.project), error => error.code === 'CREATION_INPUT_CHANGED');
  } finally { db.close(); }
});

test('mixed document and escaped-text sources split at eight real reads without dropping any source', async t => {
  const f = await setup(t, 30, 15), original = stateOf(f), seen = new Set();
  assert.equal(original.input.sources.length, 16); assert.equal(original.intake.workItems.length, 2);
  for (const work of original.intake.workItems) {
    f.store.beginMaterialIntake(f.lease, expected(stateOf(f)));
    const context = f.store.getMaterialIntakeContext(f.lease);
    const planned = work.spans.flatMap(span => span.plannedReads.map(read => ({ ...read, source: span.source })));
    assert.equal(planned.length, 8);
    for (const [index, read] of planned.entries()) {
      const receipt = f.store.readCreationMaterial(f.lease, context.materialScope.id, '\\'.repeat(199) + index, { kind: 'text', source: read.source, offset: read.start, limit: read.end - read.start });
      assert.equal(receipt.result.end, read.end); assert.ok([...JSON.stringify(JSON.stringify(receipt))].length <= read.units);
      seen.add(read.source.materialId);
    }
    f.store.submitMaterialIntake(f.lease, expected(stateOf(f)), context.materialScope.id, submission(f, context));
  }
  assert.equal(seen.size, 16); assert.equal(stateOf(f).intake.completed.length, 2);
});
