import { openProject, projectSection, openExport, globalPage } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { chromium, expect } from '@playwright/test';
import sharp from 'sharp';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { ImageConnectionStore } from '../../dist/app/image-connection-store.js';
import { startWorkbench } from '../../dist/app/server.js';
import { ChapterWorker } from '../../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { prepareGeneratedImage, prepareImageReviewDelivery } from '../../dist/images/admission.js';
import { imageBytesHash } from '../../dist/images/domain.js';
import { creationSubmission } from '../../test/helpers/creation-fixtures.mjs';

// Browser plugin not available. Real Edge, built React, local HTTP/SQLite and
// bundled native typesetter. Synthetic source images are seeded through the
// normal admission/review path; no external account or model is contacted.
// Flow: adopted background -> local recipe -> saved preview -> adoption ->
// exact PNG download and illustrated Markdown/EPUB -> stale source -> repair.
const output = await mkdtemp(join(tmpdir(), 'NovelCreater-cover-studio-ui-'));
const store = new NovelStore(join(output, 'novels.sqlite'));
const connections = new ConnectionStore(':memory:'), imageConnections = new ImageConnectionStore(':memory:');
const project = store.createProject({ title: '雨后的渡口与蓝窗', brief: '原创机制夹具：封面文字、底图与导出版本独立保存。', genres: ['悬疑'] });
const other = store.createProject({ title: '尚未开书的另一部小说', brief: '验证封面不会跨项目显示。', genres: ['现实'] });
class SeedProvider extends FixtureProvider { async design(context, signal) { signal.throwIfAborted(); return creationSubmission(context); } }
const writing = store.createJob(project.id, 1, { connectionId: 'fixture' });
await new ChapterWorker(store, new SeedProvider()).run(project.id, writing.id);
assert.equal(store.getJob(project.id, writing.id).status, 'completed');
const chapter = store.listAccepted(project.id)[0];
const policy = { maxBriefRequests: 2, maxGenerationRequests: 1, maxReviewRequests: 1, autoAdopt: false };
const metadata = stage => ({ connectionId: 'seed-only', modelId: 'seed-only', protocol: stage === 'generate' ? 'openai-images' : 'openai-completions', billing: { source: 'custom-api', mode: 'api', displayName: '离线封面机制夹具', revision: 1 } });
const success = { status: 'succeeded', usage: { status: 'unknown' }, errorCode: null };
async function seedImage(target, colour) {
  const task = store.createImageTask(project.id, { target, policy, intent: '原创蓝色静物机制夹具', references: [] });
  const lease = store.claimImageTask(project.id, task.id), a = store.beginImageRequest(lease, { stage: 'brief', metadata: metadata('brief') });
  store.settleImageRequest(a.ticket, success);
  const brief = store.saveImageBrief(lease, a.ticket.requestId, { version: 'image-brief-v1', purpose: target.kind === 'cover' ? '封面底图' : '正文插图', composition: '蓝色静物与留白', prompt: '蓝色静物，保留排字空间', required: task.context.requirements, excluded: [],
    sourceUses: task.context.sources.map(source => ({ id: source.id, hash: source.hash, rationale: '读取当前作品的确切资料。' })), references: [],
    scene: target.kind === 'cover' ? null : { candidateId: target.candidateId, textHash: target.textHash, start: 0, end: 2, quoteHash: imageBytesHash([...store.getCandidate(project.id, target.candidateId).text].slice(0, 2).join('')) }, output: { aspectRatio: '2:3', leaveTitleSpace: target.kind === 'cover' } });
  store.closeImageRequest(a.ticket);
  const b = store.beginImageRequest(lease, { stage: 'generate', metadata: metadata('generate'), briefId: brief.id });
  const raw = await sharp({ create: { width: 80, height: 120, channels: 3, background: colour } }).png().toBuffer();
  const image = store.recordReceivedImage(b.ticket, await prepareGeneratedImage(project.id, b.ticket.requestId, raw, 'png'));
  store.settleImageRequest(b.ticket, success); store.closeImageRequest(b.ticket);
  const c = store.beginImageRequest(lease, { stage: 'review', metadata: metadata('review'), briefId: brief.id, outputId: image.id });
  const view = store.getImageReviewBytes(c.ticket); store.settleImageRequest(c.ticket, success);
  store.recordImageReviewDelivery(c.ticket, prepareImageReviewDelivery({ projectId: project.id, requestId: c.ticket.requestId, outputId: image.id, viewHash: view.hash }, view.data, view.data));
  const review = store.saveImageReview(lease, c.ticket.requestId, { version: 'image-review-v1', status: 'pass', summary: '机制夹具，验证像素交付，不代表模型审美评估。', issues: [] });
  store.closeImageRequest(c.ticket);
  const binding = store.adoptImage(lease, { outputId: image.id, reviewId: review.id, expectedBindingRevision: store.getImageBinding(project.id, task.targetKey)?.revision ?? 0, mode: 'manual' });
  return { image, binding, raw, view };
}
const background = await seedImage(store.getImageTarget(project.id, { kind: 'cover' }).target, '#345976');
const illustration = await seedImage(store.getImageTarget(project.id, { kind: 'chapter', candidateId: chapter.candidateId }).target, '#516d4b');
const app = await startWorkbench({ store, connections, imageConnections, webRoot: fileURLToPath(new URL('../dist', import.meta.url)), port: 0, allowFixture: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce', acceptDownloads: true });
const errors = [], warnings = [], external = [], failedResponses = [], screenshots = [], checks = [], mutations = [], expectedFailures = [];
let lostSave = false;
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => {
  if (event.type() === 'error') {
    if (lostSave && /net::ERR_FAILED/u.test(event.text()) && event.location().url.includes('/covers/compositions')) expectedFailures.push(event.text());
    else errors.push(event.text());
  }
  if (event.type() === 'warning') warnings.push(event.text());
});
page.on('request', request => { const url = new URL(request.url()); if (['http:', 'https:'].includes(url.protocol) && url.hostname !== '127.0.0.1') external.push(request.url()); if (request.method() === 'POST') mutations.push({ path: url.pathname, body: request.postDataJSON() }); });
page.on('response', response => { if (response.status() >= 400) failedResponses.push({ status: response.status(), url: response.url() }); });
await page.addInitScript(() => {
  const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
  const blobs = new Map();
  window.__coverUrls = { created: [], revoked: [], blobs };
  URL.createObjectURL = blob => {
    const url = create(blob);
    window.__coverUrls.created.push(url);
    blobs.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = url => {
    window.__coverUrls.revoked.push(url);
    blobs.delete(url);
    revoke(url);
  };
});
const cover = () => page.getByRole('region', { name: '封面排版', exact: true });
const recipe = () => cover().getByRole('form', { name: '设置封面排版', exact: true });
const preview = () => cover().getByRole('region', { name: '封面成品预览', exact: true });
const history = () => cover().getByRole('region', { name: '封面成品历史', exact: true });
async function navigateProject(which = project) {
  await openProject(page, which.title, which.id === project.id ? 1 : 0);
  await projectSection(page, '封面与插图');
  await page.getByRole('navigation', { name: '图片工作区', exact: true }).getByRole('button', { name: '封面排版', exact: true }).click();
  await expect(cover()).toBeVisible(); await expect(cover().getByText('正在读取封面…', { exact: true })).toHaveCount(0);
}
async function shot(name) { const path = join(output, `${name}.png`), viewport = join(output, `${name}-viewport.png`); await page.screenshot({ path, fullPage: true }); await page.screenshot({ path: viewport }); screenshots.push(path, viewport); }
async function composed(expected) {
  await recipe().getByRole('button', { name: '生成并保存排版预览', exact: true }).click();
  await expect.poll(() => store.listCoverCompositions(project.id).items.length, { timeout: 20000 }).toBe(expected);
  await expect(preview().getByRole('img')).toBeVisible(); await expect(preview().getByRole('button', { name: '采用为当前封面', exact: true })).toBeEnabled();
  const value = store.listCoverCompositions(project.id).items[0]; await expect(preview().getByRole('img')).toHaveAttribute('alt', `封面成品：${value.manifest.recipe.title}`); return value;
}
async function adopted(value, revision) { const generation = store.getCoverWorkspace(project.id).restorationGeneration; await preview().getByRole('button', { name: '采用为当前封面', exact: true }).click(); await expect.poll(() => store.getCoverWorkspace(project.id).binding?.compositionId).toBe(value.id); await expect(cover()).toContainText(`当前采用封面 · 第 ${revision} 版`); assert.equal(mutations.filter(item => item.path.endsWith('/covers/adopt')).at(-1).body.expectedGeneration, generation); }
async function download(button, name) { const ready = page.waitForEvent('download'); await button.click(); const result = await ready, path = join(output, name); await result.saveAs(path); return { bytes: await readFile(path), name: result.suggestedFilename(), path }; }
function unzip(bytes) { let at = bytes.length - 22; while (at >= 0 && bytes.readUInt32LE(at) !== 0x06054b50) at--; assert.ok(at >= 0); let offset = bytes.readUInt32LE(at + 16); const entries = new Map(); for (let i = 0; i < bytes.readUInt16LE(at + 10); i++) { assert.equal(bytes.readUInt32LE(offset), 0x02014b50); const method = bytes.readUInt16LE(offset + 10), size = bytes.readUInt32LE(offset + 20), nameSize = bytes.readUInt16LE(offset + 28), extraSize = bytes.readUInt16LE(offset + 30), commentSize = bytes.readUInt16LE(offset + 32), local = bytes.readUInt32LE(offset + 42), name = bytes.subarray(offset + 46, offset + 46 + nameSize).toString(); const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28), data = bytes.subarray(start, start + size); entries.set(name, method === 0 ? data : inflateRawSync(data)); offset += 46 + nameSize + extraSize + commentSize; } return entries; }
try {
  await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台'); assert.equal(new URL(page.url()).origin, new URL(app.url).origin);
  await navigateProject();
  await expect(recipe().getByRole('textbox', { name: /^封面书名/u })).toHaveValue(project.title);
  await expect(recipe().getByRole('button', { name: '生成并保存排版预览', exact: true })).toBeEnabled();
  assert.equal(connections.list().length, 0); assert.equal(imageConnections.list().length, 0);
  await expect(recipe().getByRole('combobox', { name: '构图与审图模型', exact: true })).toHaveCount(0);
  await shot('01-desktop-cover-setup');
  await recipe().getByRole('textbox', { name: /^封面书名/u }).fill('山'.repeat(81));
  await recipe().getByRole('button', { name: '生成并保存排版预览', exact: true }).click();
  await expect(cover().getByRole('alert')).toContainText('最多 80 字'); assert.equal(store.listCoverCompositions(project.id).items.length, 0);
  await recipe().getByRole('textbox', { name: /^封面书名/u }).fill('雨后的渡口\n与蓝窗');
  await recipe().getByRole('textbox', { name: /^作者署名/u }).fill('林间客 著');
  await recipe().getByRole('combobox', { name: '排字位置', exact: true }).selectOption('center');
  await recipe().getByRole('combobox', { name: '成品尺寸', exact: true }).selectOption('1200');
  const first = await composed(1);
  assert.equal(store.getCoverWorkspace(project.id).binding, null); assert.equal(store.getProject(project.id).title, project.title);
  assert.equal(first.manifest.recipe.title, '雨后的渡口\n与蓝窗'); assert.equal(first.manifest.recipe.author, '林间客 著');
  assert.deepEqual(Buffer.from(store.getImageOutputBytes(project.id, background.image.id, 'raw').data), background.raw);
  const firstBytes = Buffer.from(store.getCoverCompositionBytes(project.id, first.id).data);
  const info = await sharp(firstBytes).metadata(); assert.equal(info.width, 1200); assert.equal(info.height, 1800); assert.notDeepEqual(firstBytes, background.raw);
  const original = await download(preview().getByRole('button', { name: '下载封面 PNG', exact: true }), 'first-cover.png'); assert.deepEqual(original.bytes, firstBytes);
  await adopted(first, 1); await preview().evaluate(element => element.scrollIntoView({ block: 'start' })); await shot('02-desktop-adopted-cover');
  checks.push('Without any model connection, local typography saves real Chinese text pixels, preserves the source/project title, downloads byte-exact PNG, and adopts only after an explicit author action. An 81-character title does not reach compose.');

  await openExport(page);
  const format = page.getByRole('combobox', { name: '正文导出格式', exact: true }), include = page.getByRole('checkbox', { name: '包含已采用封面与插图', exact: true });
  await expect(include).toBeDisabled(); await format.selectOption('md'); await include.check();
  const markdown = await download(page.getByRole('button', { name: '导出正文', exact: true }), 'illustrated-markdown.zip'); assert.match(markdown.name, /\.zip$/u);
  const mdEntries = unzip(markdown.bytes); assert.equal([...mdEntries.keys()].filter(name => name.endsWith('.png')).length, 2);
  assert.ok([...mdEntries.values()].some(bytes => bytes.equals(firstBytes))); assert.ok([...mdEntries.values()].some(bytes => bytes.equals(Buffer.from(illustration.view.data))));
  await format.selectOption('epub'); const epub = await download(page.getByRole('button', { name: '导出正文', exact: true }), 'illustrated.epub'); assert.match(epub.name, /\.epub$/u);
  const epubEntries = unzip(epub.bytes); assert.deepEqual(epubEntries.get('EPUB/assets/cover.png'), firstBytes); assert.deepEqual(epubEntries.get('EPUB/assets/chapter-000001.png'), Buffer.from(illustration.view.data));
  await include.uncheck(); const plain = await download(page.getByRole('button', { name: '导出正文', exact: true }), 'plain.epub'); assert.equal([...unzip(plain.bytes).keys()].some(name => name.endsWith('.png')), false);
  await format.selectOption('txt'); await expect(include).toBeDisabled();
  await page.locator('.export-menu > summary').click();
  checks.push('Export checkbox is disabled for TXT; Markdown downloads a portable ZIP and EPUB embeds the exact adopted cover and formal chapter PNG. Unchecking retains the text-only EPUB path.');

  await recipe().getByRole('textbox', { name: /^封面书名/u }).fill('渡口的新灯'); await recipe().getByRole('combobox', { name: '排字位置', exact: true }).selectOption('bottom'); await recipe().getByRole('combobox', { name: '文字颜色', exact: true }).selectOption('dark'); await recipe().getByRole('combobox', { name: '成品尺寸', exact: true }).selectOption('800');
  const second = await composed(2); assert.equal(store.getCoverWorkspace(project.id).binding.compositionId, first.id); await adopted(second, 2);
  await history().locator(`[data-cover-id="${first.id}"]`).click(); await expect(preview().getByRole('img')).toHaveAttribute('alt', `封面成品：${first.manifest.recipe.title}`);
  const replacement = await seedImage(store.getImageTarget(project.id, { kind: 'cover' }).target, '#cedad6');
  await cover().getByRole('button', { name: '刷新封面历史', exact: true }).click(); await expect(cover()).toContainText('之前采用的封面已不对应当前底图');
  await expect(preview().getByRole('button', { name: '采用为当前封面', exact: true })).toBeDisabled();
  const staleDownload = await download(preview().getByRole('button', { name: '下载封面 PNG', exact: true }), 'old-cover.png'); assert.deepEqual(staleDownload.bytes, firstBytes);
  await preview().evaluate(element => element.scrollIntoView({ block: 'start' })); await shot('03-desktop-old-cover');
  await preview().getByRole('button', { name: '复用排版设置', exact: true }).click(); await expect(recipe().getByRole('textbox', { name: /^封面书名/u })).toHaveValue(first.manifest.recipe.title);
  const third = await composed(3); assert.equal(third.source.outputId, replacement.image.id); await adopted(third, 3);
  checks.push('Multiple compositions preserve history and adoption revision. Replacing the adopted background makes old compositions visibly stale and non-adoptable, while download works; reusing their recipe creates a new composition against the current exact background.');

  lostSave = true;
  await page.route(`**/api/projects/${project.id}/covers/compositions`, async route => { if (route.request().method() !== 'POST') return route.continue(); const result = await route.fetch(); assert.equal(result.status(), 201); await route.abort('failed'); }, { times: 1 });
  await recipe().getByRole('textbox', { name: /^封面书名/u }).fill('保存结果待核对');
  await recipe().getByRole('button', { name: '生成并保存排版预览', exact: true }).click();
  await expect(cover()).toContainText('上次排版的保存结果尚未确认'); await expect(recipe().getByRole('button', { name: '生成并保存排版预览', exact: true })).toBeDisabled();
  assert.equal(store.listCoverCompositions(project.id).items.length, 4);
  await cover().getByRole('button', { name: '刷新封面历史', exact: true }).click(); const acknowledge = cover().getByRole('button', { name: '已核对封面历史，允许再次排版', exact: true }); await expect(acknowledge).toBeEnabled(); await acknowledge.click();
  assert.equal(store.listCoverCompositions(project.id).items.length, 4); await expect(recipe().getByRole('button', { name: '生成并保存排版预览', exact: true })).toBeEnabled();
  checks.push('A lost compose response leaves exactly one saved result, disables automatic/repeated compose, and requires refreshing and acknowledging history before another manual request.');

  await page.setViewportSize({ width: 390, height: 844 }); await history().locator(`[data-cover-id="${third.id}"]`).click(); await expect(preview().getByRole('img')).toBeVisible();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await preview().evaluate(element => element.scrollIntoView({ block: 'start' }));
  assert.equal(await page.locator('.skip-link').evaluate(element => { const bounds = element.getBoundingClientRect(); return bounds.bottom > 0 && bounds.top < innerHeight; }), false);
  await shot('04-mobile-cover');
  const currentBytes = Buffer.from(store.getCoverCompositionBytes(project.id, third.id).data);
  store.setProjectArchived(project.id, true); await expect(page.getByText('已归档 · 稿件可阅读与导出', { exact: true })).toBeVisible();
  await projectSection(page, '封面与插图');
  await page.getByRole('navigation', { name: '图片工作区', exact: true }).getByRole('button', { name: '封面排版', exact: true }).click();
  await expect(recipe().getByRole('button', { name: '生成并保存排版预览', exact: true })).toBeDisabled(); await expect(preview().getByRole('img')).toBeVisible();
  const archived = await download(preview().getByRole('button', { name: '下载封面 PNG', exact: true }), 'archived-current.png'); assert.deepEqual(archived.bytes, currentBytes);
  store.setProjectArchived(project.id, false);
  await expect(page.getByText('已归档 · 稿件可阅读与导出', { exact: true })).toHaveCount(0);
  await globalPage(page, '我的小说');
  const artwork = page.locator('.shelf-row').filter({ hasText: project.title }).locator('.book-jacket img');
  const expectedHash = createHash('sha256').update(currentBytes).digest('hex');
  for (const target of [artwork, page.locator('.recent-book .book-jacket img')]) {
    await expect(target).toBeVisible();
    const digest = await target.evaluate(async image => {
      await image.decode();
      // Use the original Blob. The app permits rendering Blob images, not fetch(blob:).
      const blob = window.__coverUrls.blobs.get(image.currentSrc);
      return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())));
    });
    assert.equal(Buffer.from(digest).toString('hex'), expectedHash);
  }
  checks.push('The shelf loads the current adopted cover, including after an archive round-trip.');
  await navigateProject(other); await expect(history().locator('[data-cover-id]')).toHaveCount(0); await expect(preview().getByRole('img')).toHaveCount(0); await expect(recipe().getByRole('button', { name: '生成并保存排版预览', exact: true })).toBeDisabled();
  await expect(cover()).toContainText('先完成创作设计审定');
  await expect.poll(async () => page.evaluate(() => window.__coverUrls.created.every(url => window.__coverUrls.revoked.includes(url)))).toBe(true);
  checks.push('390px viewport fits without horizontal overflow. Archived projects retain exact downloads but cannot compose/adopt; switching projects clears old previews and releases their Blob URLs.');
  assert.equal(store.listImageTasks(project.id).length, 3); assert.equal(connections.list().length, 0); assert.equal(imageConnections.list().length, 0);
  assert.equal(mutations.some(item => /\/image-tasks$/u.test(item.path)), false);
  await expect(page.locator('vite-error-overlay, nextjs-portal')).toHaveCount(0);
  assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []); assert.deepEqual(failedResponses, []); assert.equal(expectedFailures.length, 1);
  const result = { passed: true, browser: 'Edge', browserAvailability: 'Browser plugin not available', url: app.url, viewports: ['1536x1024', '390x844'], checks, errors, warnings, external, failedResponses, expectedFailures, screenshots, output };
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result, null, 2));
} catch (error) {
  await shot('failure').catch(() => {}); await writeFile(join(output, 'failure-dom.txt'), await page.locator('body').ariaSnapshot()).catch(() => {});
  await writeFile(join(output, 'failure-result.json'), JSON.stringify({ checks, errors, warnings, external, failedResponses }, null, 2)).catch(() => {});
  console.error(`UI evidence: ${output}`); throw error;
} finally { await browser.close(); await app.close(); imageConnections.close(); connections.close(); store.close(); }
