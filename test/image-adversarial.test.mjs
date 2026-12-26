import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { prepareImage } from '../dist/materials/image-host.js';
import { validateImageResult } from '../dist/materials/image-contract.js';

const colours = [[240, 15, 15], [15, 240, 15], [15, 15, 240], [240, 240, 15]];
function quadrants(width, height) {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const c = colours[(x >= width / 2 ? 1 : 0) + (y >= height / 2 ? 2 : 0)];
    data.set(c, (y * width + x) * 3);
  }
  return sharp(data, { raw: { width, height, channels: 3 } });
}
async function decoded(result) {
  assert.equal(result.status, 'prepared');
  return sharp(Buffer.from(result.dataBase64, 'base64')).raw().toBuffer({ resolveWithObject: true });
}
function pixel(image, x, y) {
  const p = (y * image.info.width + x) * image.info.channels;
  return [...image.data.subarray(p, p + image.info.channels)];
}
function cornerColours(image) {
  const { width, height } = image.info;
  return [[0.1, 0.1], [0.9, 0.1], [0.1, 0.9], [0.9, 0.9]].map(([x, y]) => {
    const rgb = pixel(image, Math.floor(x * width), Math.floor(y * height));
    const errors = colours.map(c => c.reduce((n, v, i) => n + (v - rgb[i]) ** 2, 0));
    assert.ok(Math.min(...errors) < 2500, `Unexpected corner pixel ${rgb}`);
    return errors.indexOf(Math.min(...errors));
  });
}

test('resizing translucent edges preserves alpha and does not bleed hidden blue pixels into visible red', async () => {
  const width = 4096, height = 8, data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const alpha = x < 2040 ? 255 : x < 2056 ? 255 - (x - 2040) * 16 : 0;
    data.set(alpha ? [255, 0, 0, alpha] : [0, 0, 255, 0], (y * width + x) * 4);
  }
  for (const format of ['png', 'webp']) {
    const source = sharp(data, { raw: { width, height, channels: 4 } });
    const raw = await (format === 'png' ? source.png() : source.webp({ lossless: true })).toBuffer();
    const result = await prepareImage(raw, format); validateImageResult(result, format, raw);
    assert.equal(result.source.hasAlpha, true); assert.equal(result.view.width, 2048); assert.equal(result.view.height, 4);
    const out = await decoded(result); assert.equal(out.info.channels, 4);
    assert.deepEqual(pixel(out, 100, 2), [255, 0, 0, 255]);
    assert.equal(pixel(out, 2000, 2)[3], 0);
    let transitional = 0;
    for (let x = 1016; x < 1032; x++) {
      const p = pixel(out, x, 2);
      if (p[3] > 0 && p[3] < 255) {
        transitional++;
        assert.ok(p[0] >= 245 && p[1] <= 5 && p[2] <= 5, `${format} transparent fringe ${p}`);
      }
    }
    assert.ok(transitional >= 3, `${format} must retain the visible alpha gradient`);
  }
});

test('a large nonuniform EXIF portrait rotates before fitting and keeps all four regions', async () => {
  const raw = await quadrants(3000, 1000).withMetadata({ orientation: 6 })
    .jpeg({ quality: 98, chromaSubsampling: '4:4:4' }).toBuffer();
  const result = await prepareImage(raw, 'jpeg'); validateImageResult(result, 'jpeg', raw);
  assert.deepEqual(result.source, { width: 3000, height: 1000, orientation: 6, hasAlpha: false });
  assert.equal(result.view.width, 682); assert.equal(result.view.height, 2048);
  assert.deepEqual(cornerColours(await decoded(result)), [2, 0, 3, 1]);
});

test('EXIF orientation in PNG and WebP is applied and privacy metadata is absent from the delivered PNG', async () => {
  for (const format of ['png', 'webp']) {
    const source = quadrants(80, 40).withMetadata({ orientation: 6, density: 300 })
      .withExif({ IFD0: { Artist: 'PRIVATE_IMAGE_AUTHOR', Copyright: 'PRIVATE_IMAGE_RIGHTS' } });
    const raw = await (format === 'png' ? source.png() : source.webp({ lossless: true })).toBuffer();
    assert.equal((await sharp(raw).metadata()).orientation, 6);
    const result = await prepareImage(raw, format); validateImageResult(result, format, raw);
    assert.equal(result.source.orientation, 6); assert.equal(result.view.width, 40); assert.equal(result.view.height, 80);
    assert.deepEqual(cornerColours(await decoded(result)), [2, 0, 3, 1]);
    const bytes = Buffer.from(result.dataBase64, 'base64'), meta = await sharp(bytes).metadata();
    for (const name of ['orientation', 'exif', 'xmp', 'icc', 'iptc']) assert.equal(meta[name], undefined);
    assert.equal(bytes.includes(Buffer.from('PRIVATE_IMAGE_')), false);
  }
});

test('CMYK JPEG conversion keeps black, white and primary colour identity instead of only relabelling colour space', async () => {
  const bands = [[0, 0, 0], [255, 255, 255], [255, 0, 0], [0, 0, 255]], width = 160, height = 40;
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(bands[Math.floor(x / 40)], (y * width + x) * 3);
  const raw = await sharp(data, { raw: { width, height, channels: 3 } }).toColourspace('cmyk').jpeg({ quality: 100 }).toBuffer();
  assert.equal((await sharp(raw).metadata()).space, 'cmyk');
  const result = await prepareImage(raw, 'jpeg'), out = await decoded(result);
  assert.equal(out.info.channels, 3);
  const black = pixel(out, 20, 20), white = pixel(out, 60, 20), red = pixel(out, 100, 20), blue = pixel(out, 140, 20);
  assert.ok(black.every(v => v < 45), `black became ${black}`);
  assert.ok(white.every(v => v > 230), `white became ${white}`);
  assert.ok(red[0] > 190 && red[0] > red[1] + 100 && red[0] > red[2] + 100, `red became ${red}`);
  assert.ok(blue[2] > 130 && blue[2] > blue[0] + 60 && blue[2] > blue[1] + 60, `blue became ${blue}`);
});

test('JPEG and WebP real over-edge sources are unreadable rather than silently resized into admission', async () => {
  for (const format of ['jpeg', 'webp']) {
    const source = sharp({ create: { width: 8193, height: 1, channels: 3, background: '#ffffff' } });
    const raw = await source[format]().toBuffer(), result = await prepareImage(raw, format);
    assert.equal(result.status, 'unreadable'); assert.equal(result.reason, 'pixel-limit');
    assert.equal(Object.hasOwn(result, 'view'), false); assert.equal(Object.hasOwn(result, 'dataBase64'), false);
  }
});
