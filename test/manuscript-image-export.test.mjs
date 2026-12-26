import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';
import sharp from 'sharp';
import { writeIllustratedManuscriptExport, selectAcceptedIllustrationBindings } from '../dist/manuscript/image-export.js';
import { writeManuscriptExport } from '../dist/manuscript/export.js';
import { hashText } from '../dist/core/domain.js';
import { readZip, proseFromXhtml } from '../experiments/manuscript-export/zip-reader.mjs';

const root = resolve('.test-runs/manuscript-image-export');
const code = expected => error => error?.code === expected;
const digest = data => createHash('sha256').update(data).digest('hex');
async function setup(t) {
  await mkdir(root, { recursive: true }); const directory = await mkdtemp(join(root, 'unit-'));
  t.after(async () => { const inside = relative(root, directory); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); await rm(directory, { recursive: true, force: true }); });
  return directory;
}
function snapshot(texts = ['雨过街口。\r\n诗的第二行\r　　末行😀', '# 字面标题\n<script>正文</script>\n[不是链接](https://example.invalid/)']) {
  return { project: { id: 'novel-a', title: '长街 <微雨>' }, createdAt: Date.UTC(2026, 9, 12), chapters: texts.map((text, i) => ({
    projectId: 'novel-a', chapter: i + 1, candidateId: `accepted-${i + 1}`, text, textHash: hashText(text), canonRevision: i + 1,
    committedAt: Date.UTC(2026, 9, 11), ...(i === 0 ? { title: '序章 <雨>' } : {}) })) };
}
const pixels = colour => sharp({ create: { width: 12, height: 18, channels: 3, background: colour } }).png().toBuffer();
function png(data, load = () => data) { return { hash: digest(data), bytes: data.length, mimeType: 'image/png', load }; }
function illustration(book, chapter, data, extra = {}) {
  const accepted = book.chapters[chapter - 1];
  return { projectId: book.project.id, chapter, candidateId: accepted.candidateId, textHash: accepted.textHash,
    outputId: `output-${chapter}`, png: png(data), ...extra };
}
function binding(book, chapter, extraTarget = {}, extra = {}) {
  const accepted = book.chapters[chapter - 1];
  return { id: `binding-${chapter}`, projectId: book.project.id, targetKey: `chapter:${chapter}`, outputId: `image-${chapter}`, reviewId: `review-${chapter}`,
    revision: 1, adoptedAt: book.createdAt, target: { kind: 'chapter', projectId: book.project.id, visibility: 'official', chapter,
      candidateId: accepted.candidateId, textHash: accepted.textHash, contextId: null, contextHash: null, revisionJobId: null, ...extraTarget }, ...extra };
}
async function zipEntries(path) {
  const bytes = await readFile(path);
  return new Promise((resolveResult, reject) => yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
    if (error) { reject(error); return; }
    const entries = new Map();
    zip.on('error', reject); zip.on('end', () => resolveResult(entries));
    zip.on('entry', entry => {
      assert.ok(!entries.has(entry.fileName)); assert.ok(!entry.fileName.startsWith('/') && !entry.fileName.includes('..') && !entry.fileName.includes('\\'));
      zip.openReadStream(entry, (error, stream) => {
        if (error) { reject(error); return; }
        const chunks = []; stream.on('error', reject); stream.on('data', chunk => chunks.push(chunk));
        stream.on('end', () => {
          const data = Buffer.concat(chunks); assert.equal(data.length, entry.uncompressedSize); assert.equal(crc32(data), entry.crc32);
          entries.set(entry.fileName, data); zip.readEntry();
        });
      });
    });
    zip.readEntry();
  }));
}

test('illustrated EPUB contains exact PNG assets, plain prose, cover metadata and local navigable references', async t => {
  const directory = await setup(t), book = snapshot(), first = await pixels('navy'), cover = await pixels('gold');
  const artwork = { chapters: [illustration(book, 1, first, { alt: '街口 <雨> & 灯' })], cover: { png: png(cover), alt: '书名 "长街" 的封面' }, author: '作者 <甲>' };
  const path = join(directory, 'book.epub'), result = await writeIllustratedManuscriptExport(book, artwork, 'epub', path);
  const bytes = await readFile(path), entries = readZip(bytes), opf = entries.get('EPUB/package.opf').data.toString();
  assert.equal(result.bytes, bytes.length); assert.equal(result.contentType, 'application/epub+zip');
  assert.deepEqual(entries.get('EPUB/assets/chapter-000001.png').data, first); assert.deepEqual(entries.get('EPUB/assets/cover.png').data, cover);
  assert.equal((opf.match(/properties="cover-image"/gu) ?? []).length, 1); assert.ok(opf.includes('<dc:creator>作者 &lt;甲&gt;</dc:creator>'));
  assert.ok(opf.includes('<itemref idref="cover-page"/><itemref idref="c1"/><itemref idref="c2"/>'));
  assert.ok(entries.get('EPUB/nav.xhtml').data.toString().includes('href="cover.xhtml"'));
  for (const chapter of book.chapters) {
    const xhtml = entries.get(`EPUB/chapter-${String(chapter.chapter).padStart(6, '0')}.xhtml`).data.toString();
    assert.equal(proseFromXhtml(xhtml), chapter.text);
    const sources = [...xhtml.matchAll(/<img src="([^"]+)"/gu)].map(match => match[1]);
    assert.equal(sources.length, chapter.chapter === 1 ? 1 : 0);
    for (const source of sources) { assert.ok(!source.includes(':')); assert.ok(entries.has(`EPUB/${source}`)); assert.ok(opf.includes(`href="${source}" media-type="image/png"`)); }
  }
  assert.ok(entries.get('EPUB/chapter-000001.xhtml').data.toString().includes('alt="街口 &lt;雨&gt; &amp; 灯"'));
});

test('Markdown ZIP is portable with escaped prose, chapter art and an optional cover, while TXT and MD keep their old format', async t => {
  const directory = await setup(t), book = snapshot(), data = await pixels('red');
  const artwork = { chapters: [illustration(book, 2, data)], cover: { png: png(data) } };
  const path = join(directory, 'book.zip'), result = await writeIllustratedManuscriptExport(book, artwork, 'md-zip', path), entries = await zipEntries(path);
  assert.equal(result.contentType, 'application/zip'); assert.ok(result.filename.endsWith('.markdown.zip')); assert.equal(entries.size, 3);
  const md = entries.get('正文.md').toString();
  assert.ok(md.includes('![封面](assets/cover.png)')); assert.ok(md.includes('![第 2 章插图](assets/chapter-000002.png)'));
  assert.ok(md.includes('\n\\# 字面标题')); assert.ok(md.includes('\\<script\\>')); assert.ok(md.includes('  \r\n诗的第二行  \r'));
  for (const source of [...md.matchAll(/!\[[^\]]+\]\(([^)]+)\)/gu)].map(match => match[1])) assert.deepEqual(entries.get(source), data);
  const txtPath = join(directory, 'book.txt'), plainPath = join(directory, 'book.md');
  await writeManuscriptExport(book, 'txt', txtPath); await writeManuscriptExport(book, 'md', plainPath);
  assert.equal(await readFile(txtPath, 'utf8'), `${book.project.title}\n\n${book.chapters.map(c => `${c.title ?? `第 ${c.chapter} 章`}\n\n${c.text}\n\n`).join('')}`);
  assert.ok(!(await readFile(plainPath, 'utf8')).includes('assets/'));
});

test('binding selection excludes old manuscript images, private revisions and other projects even when chapter slots match', () => {
  const book = snapshot(), current = binding(book, 1);
  const input = [current, binding(book, 2, { candidateId: 'superseded' }), binding(book, 2, { textHash: '0'.repeat(64) }),
    binding(book, 2, { visibility: 'private', revisionJobId: 'draft' }, { targetKey: 'private:accepted-2' }),
    binding(book, 2, { projectId: 'novel-b' }), binding(book, 2, {}, { projectId: 'novel-b' })];
  const selected = selectAcceptedIllustrationBindings(book, input); assert.deepEqual(selected, [current]);
  current.target.candidateId = 'mutated'; assert.equal(selected[0].target.candidateId, book.chapters[0].candidateId);
  assert.throws(() => selectAcceptedIllustrationBindings(book, [binding(book, 1), binding(book, 1)]), code('MANUSCRIPT_EXPORT_INVALID'));
});

test('mismatched or duplicate artwork fails before reading pixels or creating a file', async t => {
  const directory = await setup(t), book = snapshot(), data = await pixels('green'); let reads = 0;
  const valid = illustration(book, 1, data, { png: png(data, () => { reads++; return data; }) });
  const cases = [
    [{ ...valid, candidateId: 'old-manuscript' }], [{ ...valid, projectId: 'foreign' }], [{ ...valid, textHash: '0'.repeat(64) }],
    [{ ...valid, chapter: 3 }], [valid, valid], [{ ...valid, alt: 'bad\u0000label' }], [{ ...valid, png: { ...valid.png, mimeType: 'image/svg+xml' } }],
  ];
  for (const [i, chapters] of cases.entries()) {
    const path = join(directory, `bad-${i}`); await assert.rejects(writeIllustratedManuscriptExport(book, { chapters }, 'epub', path), code('MANUSCRIPT_EXPORT_INVALID'));
    await assert.rejects(access(path));
  }
  assert.equal(reads, 0);
});

test('metadata and loader identities freeze before awaiting, and lazy PNG loads run one at a time', async t => {
  const directory = await setup(t), book = snapshot(Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 稿。`)), data = await pixels('blue');
  let running = 0, peak = 0; const seen = [];
  const artwork = { chapters: book.chapters.map(chapter => illustration(book, chapter.chapter, data, { png: png(data, async () => {
    running++; peak = Math.max(peak, running); seen.push(chapter.chapter); await setImmediate(); running--; return data;
  }) })) };
  const path = join(directory, 'book.epub'), writing = writeIllustratedManuscriptExport(book, artwork, 'epub', path);
  assert.equal(seen.length, 0); book.project.title = '后改标题'; book.chapters[0].text = '后改稿';
  artwork.chapters[0].png.load = () => { throw new Error('later loader'); }; artwork.chapters[0].candidateId = 'wrong'; artwork.chapters.splice(1);
  await writing; assert.equal(peak, 1); assert.deepEqual(seen, Array.from({ length: 30 }, (_, i) => i + 1));
  const entries = readZip(await readFile(path)); assert.equal(proseFromXhtml(entries.get('EPUB/chapter-000001.xhtml').data.toString()), '第 1 稿。');
  assert.ok(!entries.get('EPUB/package.opf').data.toString().includes('后改标题'));
});

test('missing, corrupted or replaced pixels fail the whole archive and remove unfinished output', async t => {
  const directory = await setup(t), book = snapshot(), data = await pixels('purple'), changed = await pixels('white');
  const failures = [() => { throw new Error('host output no longer available'); }, () => changed, () => data.subarray(1), () => Buffer.alloc(data.length)];
  for (const [i, load] of failures.entries()) {
    const path = join(directory, `failed-${i}`);
    await assert.rejects(writeIllustratedManuscriptExport(book, { chapters: [illustration(book, 1, data, { png: png(data, load) })] }, 'epub', path), code(i === 0 ? 'MANUSCRIPT_EXPORT_IO' : 'MANUSCRIPT_EXPORT_INVALID'));
    await assert.rejects(access(path)); await writeFile(path, '立即复用'); assert.equal(await readFile(path, 'utf8'), '立即复用');
  }
});

test('declared image budgets refuse oversize single images and cumulative books without loading assets', async t => {
  const directory = await setup(t), book = snapshot(Array.from({ length: 17 }, () => '章节')), data = await pixels('black'); let loads = 0;
  const oversized = bytes => ({ ...png(data), bytes, load: () => { loads++; return data; } });
  await assert.rejects(writeIllustratedManuscriptExport(book, { chapters: [illustration(book, 1, data, { png: oversized(16 * 1024 * 1024 + 1) })] }, 'epub', join(directory, 'single')), code('MANUSCRIPT_EXPORT_TOO_LARGE'));
  await assert.rejects(writeIllustratedManuscriptExport(book, { chapters: book.chapters.map(chapter => illustration(book, chapter.chapter, data, { png: oversized(16 * 1024 * 1024) })) }, 'epub', join(directory, 'total')), code('MANUSCRIPT_EXPORT_TOO_LARGE'));
  assert.equal(loads, 0); await assert.rejects(access(join(directory, 'single'))); await assert.rejects(access(join(directory, 'total')));
});

test('publication identity follows image content and author, not download time or runtime output IDs', async t => {
  const directory = await setup(t), book = snapshot(), one = await pixels('orange'), two = await pixels('pink');
  const ids = [];
  for (const [i, settings] of [{ data: one }, { data: one, outputId: 'another-run', time: 1000 }, { data: two }, { data: one, author: '乙' }].entries()) {
    const path = join(directory, `id-${i}.epub`), input = structuredClone(book); input.createdAt += settings.time ?? 0;
    await writeIllustratedManuscriptExport(input, { chapters: [illustration(input, 1, settings.data, settings.outputId ? { outputId: settings.outputId } : {})], author: settings.author }, 'epub', path);
    ids.push(readZip(await readFile(path)).get('EPUB/package.opf').data.toString().match(/<dc:identifier[^>]*>([^<]+)<\/dc:identifier>/u)[1]);
  }
  assert.equal(ids[0], ids[1]); assert.notEqual(ids[0], ids[2]); assert.notEqual(ids[0], ids[3]);
});

test('cancel during illustrated archive output releases the file and never loads queued image pixels', async t => {
  const directory = await setup(t), book = snapshot(['中文😀\n'.repeat(300_000)]), data = await pixels('cyan'), path = join(directory, 'cancel.epub');
  const controller = new AbortController(); let reads = 0;
  const writing = writeIllustratedManuscriptExport(book, { chapters: [illustration(book, 1, data, { png: png(data, () => { reads++; return data; }) })] }, 'epub', path, controller.signal);
  const rejection = assert.rejects(writing, code('MANUSCRIPT_EXPORT_CANCELLED'));
  for (let attempt = 0; attempt < 100 && !await access(path).then(() => true, () => false); attempt++) await setImmediate();
  await setImmediate(); controller.abort(); await rejection; assert.equal(reads, 0); await assert.rejects(access(path));
  await writeFile(path, '重用成功'); assert.equal(await readFile(path, 'utf8'), '重用成功');
  await assert.rejects(writeIllustratedManuscriptExport(snapshot(), { chapters: [] }, 'epub', join(directory, 'precancel'), controller.signal), code('MANUSCRIPT_EXPORT_CANCELLED'));
});

test('an existing destination is never overwritten and invalid empty books never become archives', async t => {
  const directory = await setup(t), path = join(directory, 'existing'); await writeFile(path, '保留文件');
  await assert.rejects(writeIllustratedManuscriptExport(snapshot(), { chapters: [] }, 'epub', path), code('MANUSCRIPT_EXPORT_IO'));
  assert.equal(await readFile(path, 'utf8'), '保留文件');
  await assert.rejects(writeIllustratedManuscriptExport(snapshot([]), { chapters: [] }, 'md-zip', join(directory, 'empty')), code('MANUSCRIPT_EXPORT_EMPTY'));
  await assert.rejects(writeIllustratedManuscriptExport(snapshot(), { chapters: [] }, 'txt', join(directory, 'txt')), code('MANUSCRIPT_EXPORT_INVALID'));
});
