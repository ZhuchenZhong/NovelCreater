import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { prepareImage, imageRuntimeLaunch } from '../dist/materials/image-host.js';
import { imageArtifact, imageArtifactHash, imageHash, imageViewDimensions, unreadableImage, validateImageResult, validatePreparedPng } from '../dist/materials/image-contract.js';
import { IMAGE_LIMITS, IMAGE_RECIPE } from '../dist/materials/image-types.js';

const run = promisify(execFile);
const hasCode = code => error => error?.code === code;
const create = (width = 9, height = 5, channels = 3) => sharp({ create: { width, height, channels, background: { r: 31, g: 97, b: 173, alpha: 0.4 } } });
function pngChunks(bytes) {
  const result = [];
  for (let offset = 8; offset < bytes.length;) {
    const end = offset + 12 + bytes.readUInt32BE(offset);
    result.push({ type: bytes.toString('latin1', offset + 4, offset + 8), bytes: Buffer.from(bytes.subarray(offset, end)) });
    offset = end;
  }
  return result;
}
function chunk(type, payload = Buffer.alloc(0)) {
  const result = Buffer.alloc(12 + payload.length);
  result.writeUInt32BE(payload.length); Buffer.from(type, 'latin1').copy(result, 4); payload.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}
const pack = (bytes, chunks) => Buffer.concat([bytes.subarray(0, 8), ...chunks.map(value => value.bytes ?? value)]);
const pixelPng = async () => {
  const raw = await create(9, 5, 4).png().toBuffer();
  return pack(raw, pngChunks(raw).filter(value => ['IHDR', 'IDAT', 'IEND'].includes(value.type)));
};
function resultFor(raw) {
  return { version: 'image-preparation-v1', format: 'png', recipe: IMAGE_RECIPE,
    rawHash: imageHash(raw), rawBytes: raw.length, status: 'prepared',
    source: { width: 9, height: 5, orientation: 1, hasAlpha: true },
    view: { hash: imageHash(raw), bytes: raw.length, mimeType: 'image/png', width: 9, height: 5, colourSpace: 'srgb', bitDepth: 8 },
    dataBase64: raw.toString('base64') };
}

for (const format of ['png', 'jpeg', 'webp']) test(`restricted child prepares actual ${format.toUpperCase()} pixels with deterministic content hashes`, async () => {
  const raw = await create().toFormat(format).toBuffer();
  const result = await prepareImage(raw, format);
  assert.equal(result.status, 'prepared'); validateImageResult(result, format, raw);
  assert.deepEqual(result.source, { width: 9, height: 5, orientation: 1, hasAlpha: false });
  assert.equal(result.view.mimeType, 'image/png');
  const pixels = Buffer.from(result.dataBase64, 'base64'), metadata = await sharp(pixels).metadata();
  assert.deepEqual([metadata.width, metadata.height, metadata.hasAlpha], [9, 5, false]);
  assert.ok(pngChunks(pixels).every(value => ['IHDR', 'IDAT', 'IEND'].includes(value.type)));
  assert.equal(JSON.stringify(result).includes(process.cwd()), false);
  assert.deepEqual(await prepareImage(raw, format), result);
});

test('host owns the requested byte window before yielding and ignores later caller mutation', async () => {
  const original = await create().png().toBuffer(), storage = Buffer.concat([Buffer.from('prefix'), original, Buffer.from('suffix')]);
  const requested = new Uint8Array(storage.buffer, storage.byteOffset + 6, original.length);
  const pending = prepareImage(requested, 'png'); requested.fill(0);
  const result = await pending;
  assert.equal(result.status, 'prepared'); assert.equal(result.rawHash, imageHash(original));
  validateImageResult(result, 'png', original);
});

test('orientation is applied once and original EXIF/ICC metadata is absent from the normalized view', async () => {
  const raw = await create(11, 7).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const original = await sharp(raw).metadata(); assert.equal(original.orientation, 6); assert.ok(original.exif);
  const result = await prepareImage(raw, 'jpeg'); assert.equal(result.status, 'prepared');
  assert.deepEqual(result.source, { width: 11, height: 7, orientation: 6, hasAlpha: false });
  assert.deepEqual([result.view.width, result.view.height], [7, 11]);
  const metadata = await sharp(Buffer.from(result.dataBase64, 'base64')).metadata();
  assert.equal(metadata.orientation, undefined); assert.equal(metadata.exif, undefined); assert.equal(metadata.icc, undefined);
  assert.deepEqual([metadata.width, metadata.height], [7, 11]);
});

test('normalization retains transparency rather than flattening the source against a background', async () => {
  const raw = await create(4, 3, 4).png().toBuffer();
  const result = await prepareImage(raw, 'png'); assert.equal(result.status, 'prepared');
  assert.equal(result.source.hasAlpha, true);
  const { data, info } = await sharp(Buffer.from(result.dataBase64, 'base64')).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.channels, 4); assert.ok(data[3] > 0 && data[3] < 255);
});

test('content failures are immutable results while malformed host arguments are runtime errors', async () => {
  const raw = Buffer.from('not a raster image'), result = await prepareImage(raw, 'png');
  assert.equal(result.status, 'unreadable'); assert.equal(result.reason, 'unsupported-image'); validateImageResult(result, 'png', raw);
  const broken = (await create().png().toBuffer()).subarray(0, -1), malformed = await prepareImage(broken, 'png');
  assert.equal(malformed.status, 'unreadable'); assert.equal(malformed.reason, 'invalid-image'); validateImageResult(malformed, 'png', broken);
  const jpeg = await create().jpeg().toBuffer();
  const mismatch = await prepareImage(jpeg, 'png'); assert.equal(mismatch.status, 'unreadable'); assert.equal(mismatch.reason, 'format-mismatch');
  await assert.rejects(prepareImage(Buffer.alloc(IMAGE_LIMITS.rawBytes + 1), 'png'), hasCode('IMAGE_TOO_LARGE'));
  for (const [bytes, format, options] of [[{}, 'png', {}], [new Uint8Array(), 'svg', {}], [raw, 'png', { timeoutMs: 0 }],
    [raw, 'png', { timeoutMs: IMAGE_LIMITS.timeoutMs + 1 }], [raw, 'png', { timeoutMs: 1.5 }], [raw, 'png', { signal: {} }],
    [raw, 'png', { workerPath: 'anywhere' }], [raw, 'png', { rawUrl: 'https://example.invalid/image.png' }], [raw, 'png', []], [raw, 'png', null]]) {
    await assert.rejects(prepareImage(bytes, format, options), hasCode('IMAGE_INVALID_INPUT'));
  }
});

test('cancel and timeout settle only after their children drain and release capacity', async () => {
  const raw = await create().png().toBuffer(), pre = new AbortController(); pre.abort();
  await assert.rejects(prepareImage(raw, 'png', { signal: pre.signal }), hasCode('IMAGE_CANCELLED'));
  await assert.rejects(prepareImage(raw, 'png', { timeoutMs: 1 }), hasCode('IMAGE_TIMEOUT'));
  const stop = new AbortController(), pending = prepareImage(raw, 'png', { signal: stop.signal }); stop.abort();
  await assert.rejects(pending, hasCode('IMAGE_CANCELLED'));
  assert.equal((await prepareImage(raw, 'png')).status, 'prepared');
});

test('concurrency is bounded and both timeout and cancellation release their exact slots', async () => {
  const raw = await create().png().toBuffer(), stop = new AbortController();
  const first = prepareImage(raw, 'png', { timeoutMs: 1 }), second = prepareImage(raw, 'png', { signal: stop.signal });
  const settled = Promise.allSettled([first, second]);
  await assert.rejects(prepareImage(raw, 'png'), hasCode('IMAGE_BUSY')); stop.abort();
  const outcomes = await settled;
  assert.deepEqual(outcomes.map(value => value.status === 'rejected' ? value.reason.code : value.status), ['IMAGE_TIMEOUT', 'IMAGE_CANCELLED']);
  assert.equal((await prepareImage(raw, 'png')).status, 'prepared');
});

test('fixed launch excludes ambient secrets and denies outside files, network, workers and child processes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'novelcreater-image-probe-'));
  const path = join(directory, 'secret.txt'); await writeFile(path, 'fixture-canary');
  const secretName = 'NOVELCREATER_IMAGE_PROBE_SECRET', previous = process.env[secretName]; process.env[secretName] = 'must-not-reach-child';
  try {
    const launch = imageRuntimeLaunch();
    assert.equal(launch.executable, process.execPath); assert.equal(resolve(launch.cwd), resolve(process.cwd()));
    assert.ok(Object.keys(launch.env).every(key => ['SystemRoot', 'WINDIR'].includes(key)));
    assert.ok(launch.args.includes('--permission')); assert.ok(launch.args.includes('--allow-addons'));
    assert.ok(launch.args.at(-1).endsWith('image-worker.js'));
    const script = `
      import fs from 'node:fs'; import net from 'node:net'; import {spawn} from 'node:child_process'; import {Worker} from 'node:worker_threads';
      const result={secret:process.env.${secretName}??null,addons:process.permission.has('addon')};
      for(const[key,action]of[
        ['read',()=>fs.readFileSync(${JSON.stringify(path)})],['write',()=>fs.writeFileSync(${JSON.stringify(path)},'changed')],
        ['child',()=>spawn(process.execPath,['-e','process.exit()'])],['worker',()=>new Worker('0',{eval:true})]]){
        try{action();result[key]='allowed';}catch(error){result[key]=error.code;}
      }
      result.network=await new Promise(resolve=>{try{const socket=net.createConnection({host:'127.0.0.1',port:9});socket.once('error',e=>resolve(e.code));socket.once('connect',()=>{socket.destroy();resolve('allowed');});}catch(error){resolve(error.code);}});
      console.log(JSON.stringify(result));`;
    const { stdout } = await run(launch.executable, [...launch.args.slice(0, -1), '--input-type=module', '-e', script], { cwd: launch.cwd, env: launch.env, windowsHide: true, timeout: 5000 });
    const result = JSON.parse(stdout); assert.equal(result.secret, null); assert.equal(result.addons, true);
    for (const key of ['read', 'write', 'network', 'child', 'worker']) assert.equal(result[key], 'ERR_ACCESS_DENIED', key);
    assert.equal(await readFile(path, 'utf8'), 'fixture-canary');
    launch.args.push('--allow-fs-read=*'); launch.env[secretName] = 'injected';
    const next = imageRuntimeLaunch(); assert.equal(next.args.includes('--allow-fs-read=*'), false); assert.equal(next.env[secretName], undefined);
  } finally {
    if (previous === undefined) delete process.env[secretName]; else process.env[secretName] = previous;
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
    await rm(directory, { recursive: true, force: true });
  }
});

test('artifact is detached from result bytes and has canonical deterministic identity', async () => {
  const raw = await pixelPng(), result = resultFor(raw); validateImageResult(result, 'png', raw);
  const artifact = imageArtifact(result), hash = imageArtifactHash(artifact);
  assert.equal('dataBase64' in artifact, false); assert.equal(hash, imageArtifactHash(imageArtifact(structuredClone(result))));
  const reordered = Object.fromEntries(Object.entries(artifact).reverse());
  reordered.source = Object.fromEntries(Object.entries(reordered.source).reverse());
  reordered.view = Object.fromEntries(Object.entries(reordered.view).reverse());
  assert.equal(imageArtifactHash(reordered), hash); assert.equal(imageArtifactHash(result), hash);
  result.source.width++; result.view.hash = '0'.repeat(64); result.dataBase64 = '';
  assert.equal(artifact.source.width, 9); assert.equal(artifact.view.hash, imageHash(raw)); assert.equal(imageArtifactHash(artifact), hash);
  const failed = unreadableImage('png', Buffer.from('bad'), 'invalid-image');
  validateImageResult(failed, 'png', Buffer.from('bad')); assert.equal('view' in imageArtifact(failed), false);
});

test('reply validation rejects changed raw binding, shape, recipe, orientation, view geometry and pixel declarations', async () => {
  const raw = await pixelPng(), valid = resultFor(raw); validateImageResult(valid, 'png', raw);
  for (const edit of [
    value => { value.rawHash = '0'.repeat(64); }, value => { value.rawBytes++; }, value => { value.format = 'webp'; },
    value => { value.recipe = 'another-recipe'; }, value => { value.version = 'image-preparation-v2'; }, value => { value.extra = true; },
    value => { value.source.orientation = 0; }, value => { value.source.orientation = 9; }, value => { value.source.orientation = 6; },
    value => { value.source.width = 0; }, value => { value.source.width = IMAGE_LIMITS.sourceEdge + 1; }, value => { value.source.hasAlpha = false; },
    value => { value.source.extra = true; }, value => { value.view.width++; }, value => { value.view.height--; },
    value => { value.view.hash = '0'.repeat(64); }, value => { value.view.bytes++; }, value => { value.view.mimeType = 'image/jpeg'; },
    value => { value.view.bitDepth = 16; }, value => { value.view.colourSpace = 'cmyk'; }, value => { value.view.extra = true; },
    value => { value.dataBase64 = value.dataBase64.slice(0, -1) + '!'; }, value => { value.dataBase64 += '\n'; },
  ]) { const invalid = structuredClone(valid); edit(invalid); assert.throws(() => validateImageResult(invalid, 'png', raw)); }
  assert.throws(() => validateImageResult(valid, 'jpeg', raw)); assert.throws(() => validateImageResult(valid, 'png', Buffer.from('other')));
  const failed = unreadableImage('png', raw, 'invalid-image'); failed.reason = 'runtime-crash';
  assert.throws(() => validateImageResult(failed, 'png', raw));
  assert.deepEqual(imageViewDimensions(11, 7, 6), { width: 7, height: 11 });
  assert.deepEqual(imageViewDimensions(4000, 4000, 1), { width: 2000, height: 2000 });
  assert.deepEqual(imageViewDimensions(8192, 1, 8), { width: 1, height: 2048 });
  assert.throws(() => imageViewDimensions(4001, 4000, 1)); assert.throws(() => imageViewDimensions(1, 1, 1.5));
});

test('normalized PNG validator rejects metadata, bad CRC, trailing data and high-bit chunk type aliases', async () => {
  const raw = await pixelPng(); validatePreparedPng(raw, 9, 5);
  const chunks = pngChunks(raw), ihdr = chunks[0], tail = chunks.slice(1);
  for (const type of ['tEXt', 'eXIf', 'iCCP', 'pHYs', 'acTL']) {
    assert.throws(() => validatePreparedPng(pack(raw, [ihdr, chunk(type, Buffer.from('private-original-metadata')), ...tail]), 9, 5), type);
  }
  for (const type of ['IHDR', 'IDAT', 'IEND']) {
    const edited = chunks.map(value => ({ type: value.type, bytes: Buffer.from(value.bytes) }));
    const target = edited.find(value => value.type === type).bytes; target[4] |= 0x80;
    target.writeUInt32BE(crc32(target.subarray(4, -4)), target.length - 4);
    assert.throws(() => validatePreparedPng(pack(raw, edited), 9, 5), `high-bit ${type} must not alias ASCII`);
  }
  const corrupt = Buffer.from(raw); corrupt[corrupt.length - 1] ^= 1;
  assert.throws(() => validatePreparedPng(corrupt, 9, 5));
  assert.throws(() => validatePreparedPng(Buffer.concat([raw, Buffer.from('hidden')]), 9, 5));
  assert.throws(() => validatePreparedPng(raw.subarray(0, raw.length - 1), 9, 5));
  assert.throws(() => validatePreparedPng(pack(raw, [ihdr, chunks.at(-1)]), 9, 5));
  assert.throws(() => validatePreparedPng(pack(raw, [ihdr, ihdr, ...tail]), 9, 5));
  assert.throws(() => validatePreparedPng(raw, 5, 9));
});
