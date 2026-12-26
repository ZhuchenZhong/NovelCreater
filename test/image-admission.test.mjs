import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { prepareImageMaterial, preparedImagePreview, preparedImageBytes, consumePreparedImageMaterial } from '../dist/materials/image-admission.js';
import { imageArtifactHash, imageHash } from '../dist/materials/image-contract.js';
import { IMAGE_LIMITS } from '../dist/materials/image-types.js';

const hasCode = code => error => error?.code === code;
const png = () => sharp({ create: { width: 7, height: 3, channels: 4, background: { r: 51, g: 71, b: 91, alpha: 0.5 } } }).png().toBuffer();

test('image admission owns input bytes before yielding and binds the original caller window', async () => {
  const raw = await png(), expected = Buffer.from(raw);
  const preparing = prepareImageMaterial('project-image', 3, raw, 'png'); raw.fill(0);
  const cap = await preparing, preview = preparedImagePreview(cap);
  assert.equal(Object.isFrozen(cap), true); assert.deepEqual(Object.keys(cap), []);
  assert.equal(preview.artifact.status, 'prepared'); assert.equal(preview.artifact.rawHash, imageHash(expected));
  assert.equal(preview.artifactHash, imageArtifactHash(preview.artifact));
  assert.throws(() => consumePreparedImageMaterial(cap, 'project-image', 3, raw, 'png'), hasCode('IMAGE_PREPARATION_CHANGED'));
  const data = consumePreparedImageMaterial(cap, 'project-image', 3, new Uint8Array(expected), 'png');
  assert.deepEqual(data.raw, expected); assert.equal(data.projectId, 'project-image'); assert.equal(data.generation, 3);
  assert.equal(data.format, 'png'); assert.equal(imageHash(data.view), data.artifact.view.hash);
});

test('hashes, preview JSON, cloned capabilities, prototypes and proxies cannot mint preparation authority', async () => {
  const raw = await png(), cap = await prepareImageMaterial('project-image', 0, raw, 'png'), preview = preparedImagePreview(cap);
  for (const forged of [null, undefined, 1, 'capability', {}, Object.freeze({}), structuredClone(cap), JSON.parse(JSON.stringify(cap)),
    preview, preview.artifact, { ...preview, raw, view: preparedImageBytes(cap) }, Object.create(cap), new Proxy(cap, {})]) {
    assert.throws(() => preparedImagePreview(forged), hasCode('IMAGE_PREPARATION_REQUIRED'));
    assert.throws(() => preparedImageBytes(forged), hasCode('IMAGE_PREPARATION_REQUIRED'));
    assert.throws(() => consumePreparedImageMaterial(forged, 'project-image', 0, raw, 'png'), hasCode('IMAGE_PREPARATION_REQUIRED'));
  }
  assert.equal(consumePreparedImageMaterial(cap, 'project-image', 0, raw, 'png').artifactHash, preview.artifactHash);
});

test('cross-project, generation, format and raw mismatches do not burn the rightful capability', async () => {
  const raw = await png(), cap = await prepareImageMaterial('project-a', 12, raw, 'png');
  const changed = Buffer.from(raw); changed[changed.length - 1] ^= 1;
  for (const [project, generation, bytes, format] of [
    ['project-b', 12, raw, 'png'], ['project-a', 11, raw, 'png'], ['project-a', 13, raw, 'png'],
    ['project-a', 12, raw, 'jpeg'], ['project-a', 12, changed, 'png'], ['project-a', 12, raw.subarray(1), 'png'], ['project-a', 12, {}, 'png'],
  ]) {
    assert.throws(() => consumePreparedImageMaterial(cap, project, generation, bytes, format), hasCode('IMAGE_PREPARATION_CHANGED'));
    assert.equal(preparedImagePreview(cap).artifact.rawHash, imageHash(raw));
  }
  const data = consumePreparedImageMaterial(cap, 'project-a', 12, Buffer.from(raw), 'png'); assert.deepEqual(data.raw, raw);
});

test('preview and image bytes are detached copies and successful consumption revokes every access path', async () => {
  const raw = await png(), cap = await prepareImageMaterial('project-a', 0, raw, 'png');
  const original = preparedImagePreview(cap), preview = preparedImagePreview(cap), bytes = preparedImageBytes(cap), expected = Buffer.from(bytes);
  preview.artifact.view.hash = '0'.repeat(64); preview.artifact.source.width = 100; preview.artifact.rawHash = 'f'.repeat(64); preview.artifactHash = 'forged'; bytes.fill(0);
  assert.deepEqual(preparedImagePreview(cap), original); assert.deepEqual(preparedImageBytes(cap), expected);
  const data = consumePreparedImageMaterial(cap, 'project-a', 0, raw, 'png');
  assert.deepEqual(data.artifact, original.artifact); assert.equal(data.artifactHash, original.artifactHash); assert.deepEqual(data.view, expected);
  assert.throws(() => consumePreparedImageMaterial(cap, 'project-a', 0, raw, 'png'), hasCode('IMAGE_PREPARATION_REQUIRED'));
  assert.throws(() => preparedImagePreview(cap), hasCode('IMAGE_PREPARATION_REQUIRED'));
  assert.throws(() => preparedImageBytes(cap), hasCode('IMAGE_PREPARATION_REQUIRED'));
});

test('deterministic unreadable preparation is inspectable but never supplies fabricated pixel bytes', async () => {
  const raw = (await png()).subarray(0, -1), cap = await prepareImageMaterial('project-a', 2, raw, 'png');
  const preview = preparedImagePreview(cap); assert.equal(preview.artifact.status, 'unreadable'); assert.equal(preview.artifact.reason, 'invalid-image');
  assert.equal('view' in preview.artifact, false); assert.equal('dataBase64' in preview.artifact, false);
  assert.throws(() => preparedImageBytes(cap), hasCode('IMAGE_NOT_PREPARED'));
  const data = consumePreparedImageMaterial(cap, 'project-a', 2, raw, 'png');
  assert.equal(data.view, null); assert.deepEqual(data.raw, raw); assert.equal(data.artifactHash, imageArtifactHash(data.artifact));
});

test('preparation refuses invalid identities, parser options and oversized inputs before capability creation', async () => {
  const raw = await png();
  for (const [project, generation, bytes, format, options] of [
    ['', 0, raw, 'png', {}], [' '.repeat(2), 0, raw, 'png', {}], ['x'.repeat(121), 0, raw, 'png', {}],
    ['project-a', -1, raw, 'png', {}], ['project-a', 0.5, raw, 'png', {}], ['project-a', NaN, raw, 'png', {}], ['project-a', Number.MAX_SAFE_INTEGER + 1, raw, 'png', {}],
    ['project-a', 0, {}, 'png', {}], ['project-a', 0, raw, 'gif', {}], ['project-a', 0, raw, 'png', { signal: {} }],
    ['project-a', 0, raw, 'png', { timeoutMs: 1 }], ['project-a', 0, raw, 'png', { workerPath: 'elsewhere' }],
    ['project-a', 0, raw, 'png', null], ['project-a', 0, raw, 'png', []],
  ]) await assert.rejects(prepareImageMaterial(project, generation, bytes, format, options), hasCode('IMAGE_INVALID_INPUT'));
  await assert.rejects(prepareImageMaterial('project-a', 0, Buffer.alloc(IMAGE_LIMITS.rawBytes + 1), 'png'), hasCode('IMAGE_TOO_LARGE'));
});

test('cancelled preparations reject without a reusable capability and leave later preparations operable', async () => {
  const raw = await png(), before = new AbortController(); before.abort();
  await assert.rejects(prepareImageMaterial('project-a', 0, raw, 'png', { signal: before.signal }), hasCode('IMAGE_CANCELLED'));
  const during = new AbortController(), preparing = prepareImageMaterial('project-a', 0, raw, 'png', { signal: during.signal }); during.abort();
  await assert.rejects(preparing, hasCode('IMAGE_CANCELLED'));
  const cap = await prepareImageMaterial('project-a', 0, raw, 'png');
  assert.equal(preparedImagePreview(cap).artifact.status, 'prepared'); consumePreparedImageMaterial(cap, 'project-a', 0, raw, 'png');
});
