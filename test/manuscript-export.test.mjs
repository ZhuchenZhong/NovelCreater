import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { writeManuscriptExport } from '../dist/manuscript/export.js';
import { hashText } from '../dist/core/domain.js';
import { readZip, proseFromXhtml } from '../experiments/manuscript-export/zip-reader.mjs';

const root = resolve('.test-runs/manuscript-export');
async function setup(t) {
  await mkdir(root, { recursive: true }); const directory = await mkdtemp(join(root, 'unit-'));
  t.after(async () => { const inside = relative(root, directory); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); await rm(directory, { recursive: true, force: true }); });
  return directory;
}
function snapshot(texts = ['首行\r\n　　带缩进的中文 😀𐀀。\n\n诗的第一行\n诗的第二行\r尾行\t  ', '# 不是可删除的标题\n<script>alert("正文")</script>\n& < > " \' **强调** [图片](file:///secret)\n末行']) {
  return { project: { id: 'novel-a', title: '渡口 <旧信> & "夜"' }, createdAt: Date.UTC(2026, 9, 11),
    chapters: texts.map((text, index) => ({ projectId: 'novel-a', chapter: index + 1, candidateId: `candidate-${index + 1}`,
      canonRevision: index + 1, text, textHash: hashText(text), committedAt: Date.UTC(2026, 9, 10), ...(index === 0 ? { title: '序章 <风> & 雨' } : {}) })) };
}
const code = value => error => error?.code === value;

test('TXT preserves every source character and Markdown escapes literal markup and preserves poetic lines', async t => {
  const directory = await setup(t), input = snapshot();
  const txt = await writeManuscriptExport(input, 'txt', join(directory, 'book.txt'));
  assert.equal(await readFile(join(directory, 'book.txt'), 'utf8'), `${input.project.title}\n\n${input.chapters.map(c => `${c.title ?? `第 ${c.chapter} 章`}\n\n${c.text}\n\n`).join('')}`);
  assert.equal(txt.bytes, (await readFile(join(directory, 'book.txt'))).length); assert.equal(txt.contentType, 'text/plain; charset=utf-8');
  assert.ok(!/[<>:"/\\|?*\r\n]/u.test(txt.filename));
  await writeManuscriptExport(input, 'md', join(directory, 'book.md'));
  const md = await readFile(join(directory, 'book.md'), 'utf8');
  assert.ok(md.includes('诗的第一行  \n诗的第二行')); assert.ok(md.includes('\\<script\\>')); assert.ok(md.includes('\\# 不是可删除的标题'));
  assert.ok(!md.includes('<script>')); assert.ok(!md.includes('**强调**')); assert.ok(md.includes('😀𐀀'));
});

test('EPUB independently validates ZIP headers, CRC, spine/navigation and exact decoded Unicode text', async t => {
  const directory = await setup(t), input = snapshot(), path = join(directory, 'book.epub');
  const result = await writeManuscriptExport(input, 'epub', path), bytes = await readFile(path), entries = readZip(bytes);
  assert.equal(result.bytes, bytes.length); assert.equal(result.contentType, 'application/epub+zip');
  assert.equal(entries.size, input.chapters.length + 5);
  const opf = entries.get('EPUB/package.opf').data.toString('utf8'), nav = entries.get('EPUB/nav.xhtml').data.toString('utf8');
  assert.ok(opf.includes('version="3.0"')); assert.ok(opf.includes('<dc:language>zh-CN</dc:language>')); assert.ok(opf.includes('2026-10-11T00:00:00Z'));
  assert.equal((opf.match(/properties="nav"/gu) ?? []).length, 1);
  assert.deepEqual([...opf.matchAll(/<itemref idref="c(\d+)"\/>/gu)].map(m => Number(m[1])), [1, 2]);
  assert.ok(nav.includes('序章 &lt;风&gt; &amp; 雨')); assert.ok(nav.includes('第 2 章'));
  for (const chapter of input.chapters) {
    const member = `chapter-${String(chapter.chapter).padStart(6, '0')}.xhtml`;
    assert.ok(opf.includes(`href="${member}"`)); assert.ok(nav.includes(`href="${member}"`));
    const xhtml = entries.get(`EPUB/${member}`).data.toString('utf8');
    assert.equal(proseFromXhtml(xhtml), chapter.text); assert.ok(!xhtml.includes('<script>'));
  }
  const corrupt = Buffer.from(bytes), first = entries.get('EPUB/chapter-000001.xhtml'), offset = first.offset + 30 + Buffer.byteLength('EPUB/chapter-000001.xhtml');
  corrupt[offset] ^= 1; assert.throws(() => readZip(corrupt));
});

test('export captures caller values before awaiting and does not overwrite an existing destination', async t => {
  const directory = await setup(t), input = snapshot(['原稿。']), expected = input.chapters[0].text;
  const writing = writeManuscriptExport(input, 'epub', join(directory, 'snapshot.epub'));
  input.project.title = '迟到更名'; input.chapters[0].text = '迟到修改'; input.chapters.push(input.chapters[0]);
  await writing;
  assert.equal(proseFromXhtml(readZip(await readFile(join(directory, 'snapshot.epub'))).get('EPUB/chapter-000001.xhtml').data.toString()), expected);
  await writeFile(join(directory, 'existing'), '保留');
  await assert.rejects(writeManuscriptExport(snapshot(), 'txt', join(directory, 'existing')), code('MANUSCRIPT_EXPORT_IO'));
  assert.equal(await readFile(join(directory, 'existing'), 'utf8'), '保留');
});

test('stream chunk boundaries preserve surrogate pairs and CRLF in all export formats', async t => {
  const directory = await setup(t), text = '甲'.repeat(16_383) + '😀' + '乙'.repeat(16_382) + '\r\n最后一行';
  const input = snapshot([text]);
  await writeManuscriptExport(input, 'epub', join(directory, 'boundary.epub'));
  const entries = readZip(await readFile(join(directory, 'boundary.epub')));
  assert.equal(proseFromXhtml(entries.get('EPUB/chapter-000001.xhtml').data.toString()), text);
  await writeManuscriptExport(input, 'md', join(directory, 'boundary.md'));
  const result = await readFile(join(directory, 'boundary.md'), 'utf8');
  assert.ok(result.includes('😀')); assert.ok(!result.includes('\ufffd')); assert.ok(result.includes('  \r\n最后一行'));
});

test('invalid, empty, cross-project, reordered and unsupported snapshots fail without leaving files', async t => {
  const directory = await setup(t), cases = [snapshot([]), snapshot(['坏\u0000稿']), snapshot()];
  cases[2].chapters[0].textHash = '0'.repeat(64);
  const foreign = snapshot(); foreign.chapters[1].projectId = 'another'; cases.push(foreign);
  const reordered = snapshot(); reordered.chapters.reverse(); cases.push(reordered);
  const lone = snapshot(); lone.chapters[0].text = '\ud800'; cases.push(lone);
  for (const [i, input] of cases.entries()) {
    const path = join(directory, `bad-${i}`);
    await assert.rejects(writeManuscriptExport(input, 'epub', path), code(i === 0 ? 'MANUSCRIPT_EXPORT_EMPTY' : 'MANUSCRIPT_EXPORT_INVALID'));
    await assert.rejects(access(path));
  }
  await assert.rejects(writeManuscriptExport(snapshot(), 'html', join(directory, 'format')), code('MANUSCRIPT_EXPORT_INVALID'));
  const large = snapshot(['中'.repeat(Math.floor(64 * 1024 * 1024 / 3) + 1)]);
  await assert.rejects(writeManuscriptExport(large, 'txt', join(directory, 'large')), code('MANUSCRIPT_EXPORT_TOO_LARGE'));
});

test('abort during real EPUB output drains the file and removes only the unfinished export', async t => {
  const directory = await setup(t), path = join(directory, 'cancel.epub'), controller = new AbortController();
  const writing = writeManuscriptExport(snapshot(['中文😀\n'.repeat(500_000)]), 'epub', path, controller.signal);
  const rejection = assert.rejects(writing, code('MANUSCRIPT_EXPORT_CANCELLED'));
  for (let attempt = 0; attempt < 100; attempt++) { if (await access(path).then(() => true, () => false)) break; await setImmediate(); }
  await setImmediate(); controller.abort(); await rejection; await assert.rejects(access(path));
  await writeFile(path, '可以立即重用同一路径'); assert.equal(await readFile(path, 'utf8'), '可以立即重用同一路径');
  await assert.rejects(writeManuscriptExport(snapshot(), 'txt', join(directory, 'pre-cancelled'), controller.signal), code('MANUSCRIPT_EXPORT_CANCELLED'));
});
