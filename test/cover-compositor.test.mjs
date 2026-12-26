import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { composeCover, coverRuntimeLaunch } from '../dist/images/cover-host.js';
import { normalizeCoverRecipe, coverManifestHash, validateCoverResult, escapeCoverText } from '../dist/images/cover-contract.js';
import { COVER_FONT, COVER_LIMITS } from '../dist/images/cover-types.js';
import { assertCoverGlyphs } from '../dist/images/cover-font.js';
import { imageHash, validatePreparedPng } from '../dist/materials/image-contract.js';

const run = promisify(execFile), hasCode = code => error => error?.code === code;
const recipe = (extra = {}) => ({ title: '星河里的旧书店', author: '林间客 著', layout: 'top', ink: 'light', width: 800, height: 1200, ...extra });
const background = (format = 'png', width = 48, height = 72) => sharp({ create: { width, height, channels: 4,
  background: { r: 48, g: 93, b: 130, alpha: 0.6 } } }).toFormat(format).toBuffer();

test('bundled official font has exact bytes and actual coverage; uncommon unsupported glyphs fail before render', async () => {
  const bytes = await readFile('assets/fonts/noto-sans-cjk-sc/NotoSansCJKsc-Regular.otf');
  assert.equal(bytes.length, COVER_FONT.bytes); assert.equal(imageHash(bytes), COVER_FONT.sha256);
  assert.match(await readFile('assets/fonts/noto-sans-cjk-sc/OFL.txt', 'utf8'), /SIL OPEN FONT LICENSE Version 1.1/u);
  await assertCoverGlyphs('星河里的旧书店 龘 龍 繁體 𠮷 A&B <光> “海”');
  await assert.rejects(assertCoverGlyphs('𠀀'), hasCode('COVER_MISSING_GLYPH'));
  const raw = await background();
  await assert.rejects(composeCover(raw, 'png', recipe({ title: '𠀀' })), hasCode('COVER_MISSING_GLYPH'));
});

test('restricted process renders Chinese in fixed local font, preserves input and replays byte-identically', async () => {
  const raw = await background(), before = Buffer.from(raw), settings = recipe();
  const first = await composeCover(raw, 'png', settings), second = await composeCover(raw, 'png', settings);
  assert.deepEqual(raw, before); assert.deepEqual(first, second); validateCoverResult(first, raw, 'png', settings);
  assert.equal(first.manifest.background.hash, imageHash(raw)); assert.equal(first.manifest.font.sha256, COVER_FONT.sha256);
  assert.equal(first.manifest.runtime.sharp, '0.35.5'); assert.equal(first.manifest.runtime.pango, sharp.versions.pango);
  const png = Buffer.from(first.dataBase64, 'base64'); validatePreparedPng(png, 800, 1200);
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [800, 1200]);
  const colours = new Set(); for (let at = 0; at < data.length; at += info.channels) colours.add(data.subarray(at, at + 3).toString('hex'));
  assert.ok(colours.size > 30, 'Chinese glyph antialiasing produces actual pixels');
  assert.equal(JSON.stringify(first).includes(process.cwd()), false);
  const changed = await composeCover(raw, 'png', recipe({ title: '星河里的新书店' }));
  assert.equal(changed.manifest.background.hash, first.manifest.background.hash);
  assert.notEqual(changed.manifest.view.hash, first.manifest.view.hash);
});

test('canonical recipe supports literal markup and long Chinese titles across explicit layouts', async () => {
  assert.equal(escapeCoverText('<span> & "书"'), '&lt;span&gt; &amp; &quot;书&quot;');
  const raw = await background();
  for (const settings of [recipe({ title: '<b>山与海</b> & "旧梦"', author: "A&B '林'", layout: 'center', ink: 'dark' }),
    recipe({ title: '星河里的旧书店与失落的远行者'.repeat(5), author: '作者名字'.repeat(10), layout: 'bottom', width: 1280, height: 1920 }),
    recipe({ title: '龘与𠮷\n繁體之書', author: '', width: 1200, height: 1800 })]) {
    const result = await composeCover(raw, 'png', settings); validateCoverResult(result, raw, 'png', settings);
    assert.equal(result.manifest.recipe.title, settings.title); assert.ok(result.manifest.typography.titleHeight <= settings.height * 0.29);
  }
});

test('host owns bytes and normalized recipe before yielding', async () => {
  const original = await background(), storage = Buffer.concat([Buffer.from('prefix'), original, Buffer.from('suffix')]);
  const bytes = new Uint8Array(storage.buffer, storage.byteOffset + 6, original.length), settings = recipe();
  const pending = composeCover(bytes, 'png', settings); bytes.fill(0); settings.title = '改了'; settings.width = 1;
  const result = await pending;
  assert.equal(result.manifest.background.hash, imageHash(original)); assert.equal(result.manifest.recipe.title, '星河里的旧书店');
  assert.equal(normalizeCoverRecipe(recipe({ title: '  山  ', author: '  ' })).title, '山');
});

test('PNG/JPEG/WebP backgrounds are oriented and decoded, not treated as caller paths or SVG', async () => {
  for (const format of ['png', 'jpeg', 'webp']) {
    const raw = await background(format), result = await composeCover(raw, format, recipe());
    validateCoverResult(result, raw, format, recipe());
    assert.equal(result.manifest.background.format, format);
  }
  await assert.rejects(composeCover(Buffer.from('<svg>no</svg>'), 'png', recipe()), hasCode('COVER_INVALID_BACKGROUND'));
  await assert.rejects(composeCover(await background('jpeg'), 'png', recipe()), hasCode('COVER_INVALID_BACKGROUND'));
  const tooWide = await background('png', 8193, 1);
  await assert.rejects(composeCover(tooWide, 'png', recipe()), hasCode('COVER_INVALID_BACKGROUND'));
});

test('input/options/layout/text bounds reject ambiguous or executable settings', async () => {
  const raw = await background();
  for (const settings of [null, [], recipe({ title: '' }), recipe({ title: '山'.repeat(81) }), recipe({ author: '甲'.repeat(41) }),
    recipe({ title: 'a\u0000b' }), recipe({ title: '\ud800' }), recipe({ title: 'a\u202eb' }), recipe({ author: 'a\nb' }),
    recipe({ title: '一\n二\n三\n四\n五' }), recipe({ width: 800, height: 1800 }), recipe({ width: 1 }),
    recipe({ fontfile: '../secret' }), recipe({ layout: '<svg/>' }), recipe({ ink: 'url(secret)' })])
    await assert.rejects(composeCover(raw, 'png', settings), hasCode('COVER_INVALID_INPUT'));
  for (const options of [null, [], { timeoutMs: 0 }, { timeoutMs: 30_001 }, { signal: {} }, { env: {} }])
    await assert.rejects(composeCover(raw, 'png', recipe(), options), hasCode('COVER_INVALID_INPUT'));
  await assert.rejects(composeCover({}, 'png', recipe()), hasCode('COVER_INVALID_INPUT'));
  await assert.rejects(composeCover(raw, 'svg', recipe()), hasCode('COVER_INVALID_INPUT'));
  await assert.rejects(composeCover(Buffer.alloc(COVER_LIMITS.rawBytes + 1), 'png', recipe()), hasCode('COVER_TOO_LARGE'));
});

test('cancellation/timeout join native children and release bounded slots', async () => {
  const privateCaches = async () => (await readdir(tmpdir())).filter(name => name.startsWith(`NovelCreater-cover-${process.pid}-`)).sort();
  const before = await privateCaches();
  const raw = await background(), pre = new AbortController(); pre.abort();
  await assert.rejects(composeCover(raw, 'png', recipe(), { signal: pre.signal }), hasCode('COVER_CANCELLED'));
  const stop = new AbortController();
  const first = composeCover(raw, 'png', recipe(), { timeoutMs: 1 }), second = composeCover(raw, 'png', recipe(), { signal: stop.signal });
  const settled = Promise.allSettled([first, second]);
  await assert.rejects(composeCover(raw, 'png', recipe()), hasCode('COVER_BUSY')); stop.abort();
  const outcomes = await settled;
  assert.deepEqual(outcomes.map(v => v.status === 'rejected' ? v.reason.code : v.status), ['COVER_TIMEOUT', 'COVER_CANCELLED']);
  assert.equal((await composeCover(raw, 'png', recipe())).manifest.view.width, 800);
  assert.deepEqual(await privateCaches(), before, 'native temporary caches are removed after success, cancellation and timeout');
});

test('manifest is canonical/detached and tampered source/font/recipe/output claims fail', async () => {
  const raw = await background(), settings = recipe(), original = await composeCover(raw, 'png', settings);
  const reordered = Object.fromEntries(Object.entries(original.manifest).reverse());
  reordered.recipe = Object.fromEntries(Object.entries(reordered.recipe).reverse());
  assert.equal(coverManifestHash(reordered), original.manifestHash);
  for (const edit of [v => { v.manifest.font.sha256 = '0'.repeat(64); }, v => { v.manifest.background.hash = '0'.repeat(64); },
    v => { v.manifest.recipe.title = '别的书'; }, v => { v.manifest.view.width = 1; }, v => { v.manifest.extra = true; },
    v => { v.dataBase64 = v.dataBase64.slice(0, -4); }, v => { v.manifestHash = '0'.repeat(64); }]) {
    const bad = structuredClone(original); edit(bad); assert.throws(() => validateCoverResult(bad, raw, 'png', settings));
  }
});

test('launch uses only fixed fonts and denies ambient secrets/files/network/processes', async () => {
  const launch = coverRuntimeLaunch();
  assert.equal(launch.executable, process.execPath); assert.equal(resolve(launch.cwd), resolve(process.cwd()));
  assert.ok(Object.keys(launch.env).every(key => ['SystemRoot', 'WINDIR', 'FONTCONFIG_FILE', 'FONTCONFIG_PATH'].includes(key)));
  assert.equal(launch.env.FONTCONFIG_FILE, resolve('assets/fonts/noto-sans-cjk-sc/fonts.conf'));
  assert.equal(launch.env.FONTCONFIG_PATH, resolve('assets/fonts/noto-sans-cjk-sc'));
  assert.ok(launch.args.includes('--permission')); assert.ok(launch.args.at(-1).endsWith('cover-worker.js'));
  const script = `import fs from 'node:fs';import net from 'node:net';import{spawn}from'node:child_process';
    const r={};for(const[k,f]of[['read',()=>fs.readFileSync('C:/Windows/win.ini')],['write',()=>fs.writeFileSync('denied.txt','x')],['child',()=>spawn(process.execPath,['-e','0'])]]){try{f();r[k]='allowed'}catch(e){r[k]=e.code}}
    r.network=await new Promise(resolve=>{try{const s=net.createConnection({host:'127.0.0.1',port:9});s.once('error',e=>resolve(e.code));s.once('connect',()=>{s.destroy();resolve('allowed')})}catch(e){resolve(e.code)}});console.log(JSON.stringify(r));`;
  const { stdout } = await run(launch.executable, [...launch.args.slice(0, -1), '--input-type=module', '-e', script],
    { cwd: launch.cwd, env: launch.env, windowsHide: true, timeout: 5000 });
  assert.deepEqual(JSON.parse(stdout), { read: 'ERR_ACCESS_DENIED', write: 'ERR_ACCESS_DENIED', child: 'ERR_ACCESS_DENIED', network: 'ERR_ACCESS_DENIED' });
  launch.env.FONTCONFIG_FILE = 'injected'; launch.args.push('--allow-fs-read=*');
  const next = coverRuntimeLaunch(); assert.notEqual(next.env.FONTCONFIG_FILE, 'injected'); assert.equal(next.args.includes('--allow-fs-read=*'), false);
});

test('a portable-style copy with missing/changed font fails explicitly instead of using system fonts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'novelcreater-cover-package-'));
  try {
    await mkdir(join(directory, 'dist/images'), { recursive: true }); await mkdir(join(directory, 'dist/materials'));
    await writeFile(join(directory, 'package.json'), '{"type":"module"}');
    for (const file of ['cover-host.js', 'cover-contract.js', 'cover-types.js', 'cover-font.js', 'cover-worker.js'])
      await copyFile(join('dist/images', file), join(directory, 'dist/images', file));
    for (const file of ['image-contract.js', 'image-types.js'])
      await copyFile(join('dist/materials', file), join(directory, 'dist/materials', file));
    const isolated = await import(pathToFileURL(join(directory, 'dist/images/cover-host.js')).href), raw = await background();
    await assert.rejects(isolated.composeCover(raw, 'png', recipe()), hasCode('COVER_FONT_UNAVAILABLE'));
    const fonts = join(directory, 'assets/fonts/noto-sans-cjk-sc'); await mkdir(fonts, { recursive: true });
    await copyFile('assets/fonts/noto-sans-cjk-sc/fonts.conf', join(fonts, 'fonts.conf'));
    // Configuration validation passes; the worker checks the font before any
    // native module import, so an incomplete package cannot silently fall back.
    await assert.rejects(isolated.composeCover(raw, 'png', recipe()), hasCode('COVER_FONT_UNAVAILABLE'));
    await writeFile(join(fonts, COVER_FONT.file), 'not the verified font');
    await assert.rejects(isolated.composeCover(raw, 'png', recipe()), hasCode('COVER_FONT_UNAVAILABLE'));
  } finally {
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep)); await rm(directory, { recursive: true, force: true });
  }
});
