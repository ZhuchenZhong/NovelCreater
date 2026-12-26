import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { normalizeImage } from '../dist/materials/image-normalize.js';
import { IMAGE_LIMITS, ImageParseError } from '../dist/materials/image-types.js';
import { validateImageResult } from '../dist/materials/image-contract.js';

const code = value => error => error instanceof ImageParseError && error.code === value;
const colour = { create: { width: 80, height: 40, channels: 4, background: { r: 30, g: 80, b: 140, alpha: 0.5 } } };
const fixture = format => sharp(colour)[format]().toBuffer();
function pngChunk(type, body) {
  const h = Buffer.alloc(8), t = Buffer.alloc(4); h.writeUInt32BE(body.length); h.write(type, 4);
  t.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), body]))); return Buffer.concat([h, body, t]);
}
function pngChunks(bytes) {
  const chunks = []; for (let p = 8; p < bytes.length;) { const end = p + 12 + bytes.readUInt32BE(p); chunks.push({ type: bytes.toString('ascii', p + 4, p + 8), bytes: bytes.subarray(p, end) }); p = end; } return chunks;
}
function webpChunk(type, body) { const h = Buffer.alloc(8); h.write(type); h.writeUInt32LE(body.length, 4); return Buffer.concat([h, body, Buffer.alloc(body.length % 2)]); }
function webpFile(chunks) { const h = Buffer.from('RIFF\0\0\0\0WEBP'); const body = Buffer.concat(chunks); h.writeUInt32LE(body.length + 4, 4); return Buffer.concat([h, body]); }
function exif(orientation) {
  const t = Buffer.alloc(26); t.write('II'); t.writeUInt16LE(42, 2); t.writeUInt32LE(8, 4); t.writeUInt16LE(1, 8);
  t.writeUInt16LE(0x112, 10); t.writeUInt16LE(3, 12); t.writeUInt32LE(1, 14); t.writeUInt16LE(orientation, 18);
  const data = Buffer.concat([Buffer.from('Exif\0\0'), t]), h = Buffer.alloc(4); h.writeUInt16BE(0xffe1); h.writeUInt16BE(data.length + 2, 2); return Buffer.concat([h, data]);
}

test('static PNG/JPEG/WebP prepare deterministic exact stored PNG bytes without metadata', async () => {
  for (const format of ['png', 'jpeg', 'webp']) {
    const raw = await fixture(format), result = await normalizeImage(raw, format); validateImageResult(result, format, raw);
    assert.equal(result.status, 'prepared'); assert.equal(result.view.width, 80); assert.equal(result.view.height, 40);
    assert.deepEqual(await normalizeImage(raw, format), result);
    assert.ok(pngChunks(Buffer.from(result.dataBase64, 'base64')).every(c => ['IHDR', 'IDAT', 'IEND'].includes(c.type)));
  }
});

test('all eight EXIF orientations rotate or mirror pixels exactly once', async () => {
  const w = 80, h = 40, raw = Buffer.alloc(w * h * 3), colours = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const c = colours[(x >= 40 ? 1 : 0) + (y >= 20 ? 2 : 0)]; for (let k = 0; k < 3; k++) raw[(y * w + x) * 3 + k] = c[k]; }
  const jpg = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 98, chromaSubsampling: '4:4:4' }).toBuffer();
  const expected = [[0, 1, 2, 3], [1, 0, 3, 2], [3, 2, 1, 0], [2, 3, 0, 1], [0, 2, 1, 3], [2, 0, 3, 1], [3, 1, 2, 0], [1, 3, 0, 2]];
  for (let orientation = 1; orientation <= 8; orientation++) {
    const bytes = Buffer.concat([jpg.subarray(0, 2), exif(orientation), jpg.subarray(2)]), result = await normalizeImage(bytes, 'jpeg');
    assert.equal(result.source.orientation, orientation); assert.equal(result.source.width, w); assert.equal(result.source.height, h);
    assert.equal(result.view.width, orientation >= 5 ? h : w); assert.equal(result.view.height, orientation >= 5 ? w : h);
    const { data, info } = await sharp(Buffer.from(result.dataBase64, 'base64')).raw().toBuffer({ resolveWithObject: true });
    const pixels = [[5, 5], [info.width - 6, 5], [5, info.height - 6], [info.width - 6, info.height - 6]].map(([x, y]) => {
      const p = (y * info.width + x) * info.channels; const errors = colours.map(c => c.reduce((n, v, i) => n + (v - data[p + i]) ** 2, 0)); return errors.indexOf(Math.min(...errors));
    });
    assert.deepEqual(pixels, expected[orientation - 1]);
  }
});

test('transparent pixels retain alpha, colour is sRGB8 and density/EXIF/XMP/text tags are stripped', async () => {
  const base = await sharp(colour).withMetadata({ density: 300 }).withExif({ IFD0: { Artist: 'IMAGE_PRIVATE_CANARY' } }).png().toBuffer();
  const bytes = Buffer.concat([base.subarray(0, 33), pngChunk('tEXt', Buffer.from('Comment\0IMAGE_PRIVATE_CANARY')), base.subarray(33)]);
  const result = await normalizeImage(bytes, 'png'), output = Buffer.from(result.dataBase64, 'base64');
  assert.equal(result.source.hasAlpha, true); assert.equal(output.includes(Buffer.from('IMAGE_PRIVATE_CANARY')), false);
  const metadata = await sharp(output).metadata(); assert.equal(metadata.hasAlpha, true); assert.equal(metadata.space, 'srgb'); assert.equal(metadata.depth, 'uchar');
  for (const field of ['exif', 'xmp', 'icc', 'iptc']) assert.equal(metadata[field], undefined);
  assert.deepEqual(pngChunks(output).map(c => c.type), ['IHDR', 'IDAT', 'IEND']);
  const pixel = await sharp(output).raw().toBuffer(); assert.ok(pixel[3] >= 127 && pixel[3] <= 129);
});

test('fit respects both long edge and four-megapixel budget, without upscaling or cropping', async () => {
  for (const [width, height, outW, outH] of [[4000, 1000, 2048, 512], [3000, 3000, 2000, 2000], [10, 7, 10, 7]]) {
    const raw = await sharp({ create: { width, height, channels: 3, background: 'red' } }).png().toBuffer();
    const result = await normalizeImage(raw, 'png'); assert.equal(result.view.width, outW); assert.equal(result.view.height, outH);
    assert.ok(result.view.width * result.view.height <= IMAGE_LIMITS.viewPixels);
  }
});

test('progressive and CMYK JPEG plus indexed and 16-bit PNG normalize to sRGB8', async () => {
  for (const [format, raw] of [
    ['jpeg', await sharp(colour).jpeg({ progressive: true }).toBuffer()],
    ['jpeg', await sharp(colour).removeAlpha().toColourspace('cmyk').jpeg().toBuffer()],
    ['png', await sharp(colour).png({ palette: true }).toBuffer()],
    ['png', await sharp(colour).toColourspace('rgb16').png().toBuffer()],
  ]) {
    const result = await normalizeImage(raw, format); const m = await sharp(Buffer.from(result.dataBase64, 'base64')).metadata();
    assert.equal(m.space, 'srgb'); assert.equal(m.depth, 'uchar');
  }
});

test('signature mismatches and other formats never reach the image decoder', async t => {
  const bytes = await fixture('png'); let called = 0;
  t.mock.method(sharp.prototype, 'metadata', async () => { called++; throw Error('Decoder must not run'); });
  await assert.rejects(normalizeImage(bytes, 'jpeg'), code('format-mismatch'));
  for (const raw of [Buffer.from('<svg><image href="file:///secret"/></svg>'), Buffer.from('GIF89a'), Buffer.from('https://invalid.invalid/p.png'), Buffer.from('file:///secret')]) await assert.rejects(normalizeImage(raw, 'png'), code('unsupported-image'));
  assert.equal(called, 0);
});

test('APNG including one frame and WebP animation flags/chunks are explicitly rejected', async () => {
  const base = await fixture('png'); const actl = Buffer.alloc(8); actl.writeUInt32BE(1);
  for (const kind of ['acTL', 'fcTL', 'fdAT']) await assert.rejects(normalizeImage(Buffer.concat([base.subarray(0, 33), pngChunk(kind, kind === 'acTL' ? actl : Buffer.alloc(4)), base.subarray(33)]), 'png'), code('animated-image'));
  const normal = await fixture('webp'), x = Buffer.alloc(10); x[0] = 2; x.writeUIntLE(79, 4, 3); x.writeUIntLE(39, 7, 3);
  await assert.rejects(normalizeImage(webpFile([webpChunk('VP8X', x), normal.subarray(12)]), 'webp'), code('animated-image'));
  for (const kind of ['ANIM', 'ANMF']) await assert.rejects(normalizeImage(webpFile([webpChunk(kind, Buffer.alloc(6)), normal.subarray(12)]), 'webp'), code('animated-image'));
});

test('truncated containers, appended data and invalid PNG CRC never produce a prepared view', async () => {
  for (const format of ['png', 'jpeg', 'webp']) {
    const raw = await fixture(format);
    await assert.rejects(normalizeImage(raw.subarray(0, raw.length - 1), format), code('invalid-image'));
    await assert.rejects(normalizeImage(Buffer.concat([raw, Buffer.from('tail')]), format), code('invalid-image'));
  }
  const raw = await fixture('png'), bad = Buffer.from(raw); bad[29] ^= 1;
  await assert.rejects(normalizeImage(bad, 'png'), code('invalid-image'));
  const highBit = Buffer.from(raw); highBit[12] |= 0x80; highBit.writeUInt32BE(crc32(highBit.subarray(12, 29)), 29);
  await assert.rejects(normalizeImage(highBit, 'png'), code('invalid-image'));
});

test('preflight rejects excessive dimensions and chunks before native allocation', async t => {
  const base = await fixture('png'); let called = 0;
  t.mock.method(sharp.prototype, 'metadata', async () => { called++; throw Error('Decoder must not run'); });
  for (const [w, h] of [[8193, 1], [4001, 4001]]) {
    const ihdr = Buffer.from(base.subarray(16, 29)); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4);
    await assert.rejects(normalizeImage(Buffer.concat([base.subarray(0, 8), pngChunk('IHDR', ihdr), base.subarray(33)]), 'png'), code('pixel-limit'));
  }
  const padding = pngChunk('tEXt', Buffer.from('x\0'));
  await assert.rejects(normalizeImage(Buffer.concat([base.subarray(0, 33), ...Array(IMAGE_LIMITS.chunks).fill(padding), base.subarray(33)]), 'png'), code('invalid-image'));
  assert.equal(called, 0);
});

test('valid framing with malformed pixel data is a content failure, unknown library errors are runtime failures', async t => {
  const raw = await fixture('png'); const bad = Buffer.concat([raw.subarray(0, 33), pngChunk('IDAT', Buffer.from('not-deflate')), pngChunk('IEND', Buffer.alloc(0))]);
  await assert.rejects(normalizeImage(bad, 'png'), code('invalid-image'));
  const losslessHeader = Buffer.alloc(5); losslessHeader[0] = 0x2f; losslessHeader.writeUInt32LE(79 + (39 << 14), 1);
  await assert.rejects(normalizeImage(webpFile([webpChunk('VP8L', losslessHeader)]), 'webp'), code('invalid-image'));
  const jpg = await fixture('jpeg');
  await assert.rejects(normalizeImage(Buffer.concat([jpg.subarray(0, jpg.length - 30), jpg.subarray(-2)]), 'jpeg'), code('invalid-image'));
  const unexpected = Error('unexpected native runtime failure'); t.mock.method(sharp.prototype, 'metadata', async () => { throw unexpected; });
  await assert.rejects(normalizeImage(raw, 'png'), error => error === unexpected);
});
