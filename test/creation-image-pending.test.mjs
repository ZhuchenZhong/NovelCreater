import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { NovelStore } from '../dist/core/store.js';
import { prepareImageMaterial } from '../dist/materials/image-admission.js';
import { prepareDocumentMaterial, preparedDocumentPreview } from '../dist/materials/document-admission.js';
import { materialRef } from '../dist/materials/domain.js';
import { creationSourceFromMaterial } from '../dist/creation/intake.js';
import { makeDocx } from './helpers/docx-fixtures.mjs';

const code = expected => error => error?.code === expected;
const imageInput = (format, raw, selected = true) => ({ filename: `角色参考.${format}`, title: '人物形象参考', sourceNote: '原创本地夹具',
  format, encoding: 'binary', purpose: 'idea', selected, hidden: false, rawBase64: raw.toString('base64'),
  imageReference: { target: 'character', description: '只参考外套配色，不指定人物身份。', focus: ['配色'] } });
const textInput = () => ({ filename: '设定.txt', title: '人物设定', sourceNote: '', format: 'txt', encoding: 'utf-8', purpose: 'requirement',
  selected: true, hidden: false, rawBase64: Buffer.from('角色拒绝成为继承人。').toString('base64') });
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'novelcreater-image-pending-')), path = join(directory, 'novel.sqlite');
  const store = new NovelStore(path), inspect = new DatabaseSync(path);
  t.after(async () => {
    inspect.close(); store.close();
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep)); await rm(directory, { recursive: true, force: true });
  });
  const project = () => store.createProject({ title: '参考图片边界', genres: ['奇幻'], brief: '使用明确选中的材料开书。' });
  const counts = () => Object.fromEntries(inspect.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
    .map(row => [row.name, inspect.prepare(`SELECT count(*) AS n FROM "${String(row.name).replaceAll('"', '""')}"`).get().n]));
  const image = async (p, format = 'png', selected = true) => {
    const raw = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#31577c' } }).toFormat(format).toBuffer();
    const cap = await prepareImageMaterial(p.id, store.getRestorationState(p.id).generation, raw, format), input = imageInput(format, raw, selected);
    return { input, value: store.savePreparedImageMaterial(p.id, input, cap) };
  };
  return { store, project, counts, image };
}

test('selected PNG, JPEG and WebP enter v4 without silently omitting either image or text sources', async t => {
  const f = await fixture(t);
  for (const format of ['png', 'jpeg', 'webp']) {
    const p = f.project(), text = f.store.saveMaterial(p.id, textInput()), image = await f.image(p, format);
    assert.equal(image.value.extraction.status, 'prepared'); assert.equal(f.store.getSelectedMaterials(p.id).length, 2);
    const job = f.store.createJob(p.id, 1), state = f.store.getJobCreation(p.id, job.id).state;
    assert.equal(state.input.version, 'creation-input-v4');
    assert.deepEqual(state.input.sources.find(value => value.kind === 'text').source, materialRef(text));
    assert.deepEqual(state.input.sources.find(value => value.kind === 'image').source, materialRef(image.value));
    assert.equal(state.intake.workItems[0].kind, undefined); assert.equal(state.intake.workItems[1].kind, 'image');
    assert.equal(f.store.getMaterialVersion(p.id, materialRef(image.value)).selected, true);
    assert.deepEqual(f.store.getMaterialImage(p.id, materialRef(image.value)).artifact.view, image.value.extraction.view);
    const { rawBase64: _raw, ...metadata } = image.input;
    f.store.saveMaterial(p.id, { ...metadata, materialId: image.value.materialId, expected: materialRef(image.value), selected: false });
    assert.deepEqual(f.store.getJobCreation(p.id, job.id).state, state, 'live selection changes must not rewrite fixed v4 sources');
    f.store.cancelJob(p.id, job.id);
  }
});

test('images added after existing v2/v3 text snapshots do not rewrite or block their fixed source contracts', async t => {
  const f = await fixture(t);
  for (const document of [false, true]) {
  const p = f.project(); let text;
  if (document) {
    const raw = await makeDocx(), prepared = await prepareDocumentMaterial(p.id, 0, raw, 'docx'), preview = preparedDocumentPreview(prepared);
    text = f.store.savePreparedMaterial(p.id, { ...textInput(), filename: '设定.docx', format: 'docx', encoding: 'binary',
      rawBase64: raw.toString('base64'), acceptedTextOnly: { artifactHash: preview.extraction.artifactHash } }, prepared);
  } else text = f.store.saveMaterial(p.id, textInput());
  const originalJob = f.store.createJob(p.id, 1), original = f.store.getJobCreation(p.id, originalJob.id).state;
  assert.equal(original.input.version, document ? 'creation-input-v3' : 'creation-input-v2');
  f.store.cancelJob(p.id, originalJob.id);
  const image = await f.image(p); assert.equal(image.value.selected, true);
  const laterJob = f.store.createJob(p.id, 1), pinned = f.store.getJobCreation(p.id, laterJob.id).state;
  assert.deepEqual(pinned, original); assert.deepEqual(pinned.input.sources.map(value => value.source), [materialRef(text)]);
  const lease = f.store.claimJob(p.id, laterJob.id, 300_000);
  f.store.beginMaterialIntake(lease, { revision: pinned.revision, hash: pinned.hash });
  const context = f.store.getMaterialIntakeContext(lease);
  assert.deepEqual(context.materialScope.sources, [materialRef(text)]);
  const read = f.store.readCreationMaterial(lease, context.materialScope.id, 'list-fixed-sources', { kind: 'list' });
  assert.deepEqual(read.result.items.map(materialRef), [materialRef(text)]);
  assert.equal(f.store.getSelectedMaterials(p.id).length, 2, 'the live library can differ from an already pinned workflow');
  }
});

test('an existing empty v1 design remains usable after images are saved and selected', async t => {
  const f = await fixture(t), p = f.project(), first = f.store.createJob(p.id, 1), original = f.store.getJobCreation(p.id, first.id).state;
  assert.equal(original.input.version, 'creation-input-v1'); f.store.cancelJob(p.id, first.id);
  await f.image(p);
  const next = f.store.createJob(p.id, 1); assert.deepEqual(f.store.getJobCreation(p.id, next.id).state, original);
});

test('the source projection never pretends an image has text, even when a caller supplies text-shaped fields', () => {
  for (const format of ['png', 'jpeg', 'webp']) assert.throws(() => creationSourceFromMaterial({ format,
    extraction: { status: 'ready', textHash: 'a'.repeat(64), codePoints: 12 } }), code('MATERIAL_NOT_TEXT'));
});
test('prepared images above the separate visual-input budget reject creation atomically without changing selection',async t=>{
  const f=await fixture(t),p=f.project(),pixels=Buffer.alloc(720*720*3);let seed=123456789;
  for(let index=0;index<pixels.length;index++){seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;pixels[index]=seed&255;}
  const raw=await sharp(pixels,{raw:{width:720,height:720,channels:3}}).png().toBuffer(),cap=await prepareImageMaterial(p.id,0,raw,'png');
  const saved=f.store.savePreparedImageMaterial(p.id,imageInput('png',raw),cap);assert.ok(saved.extraction.view.bytes>1048576);
  const before=f.counts();assert.throws(()=>f.store.createJob(p.id,1),code('MATERIAL_IMAGE_INPUT_LIMIT'));assert.deepEqual(f.counts(),before);
  assert.equal(f.store.getProjectCreation(p.id),null);assert.equal(f.store.getMaterialVersion(p.id,materialRef(saved)).selected,true);
});
