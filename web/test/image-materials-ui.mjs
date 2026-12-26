import { chooseCatalogModel, openProject, projectSection, globalPage } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import sharp from 'sharp';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { startWorkbench } from '../../dist/app/server.js';
import { OpenRouterClient } from '../../dist/agent/openrouter.js';

// Deliberately generated local fixture pixels, not an external reference image.
async function picture(format, width, height, orientation = 1) {
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const n = (y * width + x) * 3;
    pixels[n] = x < width / 2 ? 42 : 221;
    pixels[n + 1] = Math.round(65 + 120 * y / height);
    pixels[n + 2] = x < width / 2 ? 160 : 75;
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).withMetadata({ orientation, density: 300 })[format]().toBuffer();
}

const output = await mkdtemp(join(tmpdir(), 'NovelCreater-image-materials-ui-'));
const store = new NovelStore(':memory:'), secrets = new Map(), catalogRequests = [];
const dummyKey = 'synthetic-ui-capability-key';
const connections = new ConnectionStore(':memory:', { vault: {
  async protect(value, scope) { const id = randomUUID(); secrets.set(id, { value, scope }); return id; },
  async unprotect(id, scope) { const item = secrets.get(id); assert.equal(item.scope, scope); return item.value; },
}, openrouter: new OpenRouterClient({ fetch: async (input, options) => {
  const url = new URL(input); assert.equal(url.origin, 'https://openrouter.ai'); assert.equal(url.pathname, '/api/v1/models/user');
  assert.equal(new Headers(options.headers).get('Authorization'), `Bearer ${dummyKey}`); catalogRequests.push(url.pathname);
  return new Response(JSON.stringify({ data: [true, false].map(vision => ({ id: vision ? 'fixture/image' : 'fixture/text', name: vision ? '图片目录夹具' : '文字目录夹具',
    context_length: 100000, architecture: { input_modalities: vision ? ['text', 'image'] : ['text'], output_modalities: ['text'] }, supported_parameters: ['tools'],
    top_provider: { context_length: 100000, max_completion_tokens: 8192 }, pricing: { prompt: '0.000001', completion: '0.000002' } })) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
} }) });
const project = store.createProject({ title: '渡口的参考图', brief: '图片材料库的确定性浏览测试。', genres: ['悬疑'] });
const app = await startWorkbench({ store, connections, webRoot: fileURLToPath(new URL('../dist', import.meta.url)), port: 0, allowFixture: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce', acceptDownloads: true });
const errors = [], external = [], checks = [], imageRequests = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => { if (['error', 'warning'].includes(event.type())) errors.push(event.text()); });
page.on('request', request => {
  const url = new URL(request.url());
  if (['http:', 'https:'].includes(url.protocol) && url.hostname !== '127.0.0.1') external.push(request.url());
  if (url.pathname.endsWith('/materials/image')) imageRequests.push(request.url());
});
await page.addInitScript(() => {
  const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
  window.__imageUrls = { created: [], revoked: [] };
  URL.createObjectURL = value => { const url = create(value); window.__imageUrls.created.push(url); return url; };
  URL.revokeObjectURL = url => { window.__imageUrls.revoked.push(url); revoke(url); };
});
const library = () => page.locator('.creation-material-library');
const detail = () => page.getByRole('region', { name: '材料详情', exact: true });
const heads = () => store.listMaterials(project.id).items;
const ref = value => ({ materialId: value.materialId, version: value.version, hash: value.hash });
async function done(n) { await expect(library().getByRole('status').filter({ hasText: `本批已保存 ${n} 份材料` })).toBeVisible(); }
async function choose(title) {
  const value = heads().find(row => row.title === title); assert.ok(value);
  await library().locator(`[data-material-id="${value.materialId}"]`).click(); return value;
}
async function metadata() {
  const form = detail().locator('.materials-metadata');
  if (!await form.evaluate(node => node.open)) await form.locator('summary').click();
  return form;
}
async function decoded(value) {
  const img = detail().getByRole('img', { name: `${value.title}的参考图`, exact: true });
  await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate(node => node.complete && node.naturalWidth > 0)).toBe(true);
  assert.deepEqual(await img.evaluate(node => [node.naturalWidth, node.naturalHeight]), [value.extraction.view.width, value.extraction.view.height]);
  return img.getAttribute('src');
}
async function download(expected, filename) {
  const pending = page.waitForEvent('download');
  await detail().getByRole('button', { name: '下载原件', exact: true }).click();
  const event = await pending, path = join(output, filename); await event.saveAs(path);
  assert.deepEqual(await readFile(path), expected);
}
async function shot(name) { await page.screenshot({ path: join(output, `${name}.png`), fullPage: true }); }
try {
  await page.goto(app.url); await openProject(page, project.title);
  assert.equal(new URL(page.url()).origin, new URL(app.url).origin);
  assert.ok(await page.title());
  await projectSection(page, '创作材料');
  await expect(library().getByRole('heading', { name: '创作材料', exact: true })).toBeVisible();
  const png = await picture('png', 4096, 1600), jpeg = await picture('jpeg', 240, 160, 6), webp = await picture('webp', 260, 180);
  const bad = Buffer.from('This is a deliberately invalid PNG original.');
  await library().getByLabel('选择材料文件', { exact: true }).setInputFiles([
    { name: '渡口全景.png', mimeType: 'image/png', buffer: png },
    { name: '人物方向.jpg', mimeType: 'image/jpeg', buffer: jpeg },
    { name: '道具参考.webp', mimeType: 'image/webp', buffer: webp },
    { name: '损坏原件.png', mimeType: 'image/png', buffer: bad },
  ]); await done(4);
  assert.equal(heads().length, 4); assert.ok(heads().every(value => !value.selected));
  assert.equal(imageRequests.length, 0, 'The index must not eagerly fetch full image views.');
  assert.equal(await library().getByRole('img').count(), 0);
  checks.push('A real four-file batch stores PNG/JPEG/WebP plus an unreadable original; no image views are fetched before selection and none are advertised as read by the Agent.');

  const first = await choose('渡口全景'), firstUrl = await decoded(first);
  assert.deepEqual([first.extraction.view.width, first.extraction.view.height], [2048, 800]);
  await expect(detail()).toContainText('保存或预览图片不代表 Agent 已读取');
  let form = await metadata();
  await expect(form.getByLabel('用于后续开书', { exact: false })).toBeEnabled();
  await form.getByLabel('图片参考对象', { exact: false }).selectOption('scene');
  await form.getByLabel('图片创作说明（可选）', { exact: false }).fill('雨后的渡口𠮷，只参考建筑与光线。');
  await form.getByLabel('关注点（可选，每行一项，最多 8 项）', { exact: false }).fill('屋顶的反光\n黄昏光线');
  await form.getByRole('button', { name: '保存为新版本', exact: true }).click();
  await expect(detail()).toContainText('版本 2（当前）');
  const edited = heads().find(value => value.materialId === first.materialId); await decoded(edited);
  assert.deepEqual(edited.imageReference, { target: 'scene', description: '雨后的渡口𠮷，只参考建筑与光线。', focus: ['屋顶的反光', '黄昏光线'] });
  assert.equal(edited.extraction.artifactHash, first.extraction.artifactHash);
  await expect.poll(() => page.evaluate(url => window.__imageUrls.revoked.includes(url), firstUrl)).toBe(true);
  await download(png, 'original.png');
  await detail().getByRole('button', { name: '查看上一版本', exact: true }).click();
  await expect(detail()).toContainText('版本 1（历史，只读）'); await decoded(first);
  await expect(detail()).toContainText('尚未填写创作说明');
  await expect(detail().locator('.materials-metadata')).toHaveCount(0);
  assert.deepEqual(store.getMaterialVersion(project.id, ref(first)).imageReference, { target: 'other', description: '', focus: [] });
  checks.push('Decoded PNG dimensions show actual downscaling; reference editing creates version 2 while exact version 1 keeps its old reference, and original PNG download is byte-exact.');

  for (const [title, raw, filename, expected] of [['人物方向', jpeg, 'original.jpg', [160, 240]], ['道具参考', webp, 'original.webp', [260, 180]]]) {
    const value = await choose(title); await decoded(value);
    assert.deepEqual([value.extraction.view.width, value.extraction.view.height], expected); await download(raw, filename);
  }
  await choose('损坏原件'); await expect(detail()).toContainText('无法准备图片预览');
  await expect(detail().getByRole('img')).toHaveCount(0); form = await metadata();
  await expect(form.getByLabel('用于后续开书', { exact: false })).toBeDisabled(); await download(bad, 'invalid-original.png');
  await form.getByLabel('图片创作说明（可选）', { exact: false }).fill('破损原件：只保留旧建筑参考的来源说明。');
  await form.getByLabel('关注点（可选，每行一项，最多 8 项）', { exact: false }).fill('尚未核对屋顶');
  await form.getByRole('button', { name: '保存为新版本', exact: true }).click(); await expect(detail()).toContainText('版本 2（当前）');
  form = await metadata(); await form.getByLabel('图片创作说明（可选）', { exact: false }).fill('后来补充的来源说明。');
  await form.getByRole('button', { name: '保存为新版本', exact: true }).click(); await expect(detail()).toContainText('版本 3（当前）');
  await detail().getByRole('button', { name: '查看上一版本', exact: true }).click();
  await expect(detail()).toContainText('版本 2（历史，只读）');
  await expect(detail()).toContainText('破损原件：只保留旧建筑参考的来源说明。');
  await expect(detail()).toContainText('尚未核对屋顶'); await expect(detail()).not.toContainText('后来补充的来源说明。');
  checks.push('JPEG orientation and WebP preview decode correctly; all three original formats and failed original download byte-for-byte; unreadable image has no fake preview or text.');
  checks.push('An unreadable image retains its original reference description and focus in read-only history after a later metadata update.');

  await choose('渡口全景'); await decoded(edited);
  const replacementBytes = await picture('png', 300, 140);
  await detail().getByLabel('替换材料原件', { exact: true }).setInputFiles({ name: '渡口近景.png', mimeType: 'image/png', buffer: replacementBytes }); await done(1);
  await expect(detail()).toContainText('版本 3（当前）');
  const replacement = heads().find(value => value.materialId === first.materialId); await decoded(replacement);
  assert.notEqual(replacement.extraction.artifactHash, first.extraction.artifactHash);
  assert.deepEqual(replacement.imageReference, { target: 'other', description: '', focus: [] }, 'Replacing raw image bytes must reset reference claims about the old picture.');
  await download(replacementBytes, 'replacement.png');
  await detail().getByRole('button', { name: '查看上一版本', exact: true }).click();
  await expect(detail()).toContainText('版本 2（历史，只读）'); await decoded(edited); await download(png, 'previous-original.png');
  await shot('01-desktop-image-history');
  checks.push('Source replacement creates a distinct immutable artifact; history still renders the earlier 2048×800 PNG and downloads the earlier exact original.');

  let inspected, resume, cancelledId;
  const seen = new Promise(resolve => { inspected = resolve; }), gate = new Promise(resolve => { resume = resolve; });
  await page.route('**/materials/inspect?**', async route => {
    if (new URL(route.request().url()).searchParams.get('filename') !== '取消图片.png') return route.continue();
    cancelledId = route.request().headers()['x-novel-inspection'];
    const response = await route.fetch(); inspected(); await gate; await route.fulfill({ response }).catch(() => {});
  });
  await library().getByLabel('选择材料文件', { exact: true }).setInputFiles({ name: '取消图片.png', mimeType: 'image/png', buffer: png });
  await seen;
  const deleted = page.waitForResponse(response => response.request().method() === 'DELETE' && response.url().endsWith(`/materials/inspections/${cancelledId}`));
  await library().getByRole('button', { name: '停止后续处理', exact: true }).click(); await deleted;
  resume(); await page.unrouteAll({ behavior: 'wait' });
  assert.equal(heads().some(value => value.title === '取消图片'), false);
  await library().getByLabel('选择材料文件', { exact: true }).setInputFiles({ name: '取消后重传.png', mimeType: 'image/png', buffer: png }); await done(1);
  assert.equal(heads().some(value => value.title === '取消后重传'), true);
  checks.push('Cancellation after real image preparation but before its response reaches the UI releases the inspection, creates no material, and a fresh subsequent upload succeeds.');

  await choose('渡口全景'); await decoded(replacement);
  await page.setViewportSize({ width: 390, height: 844 });
  await detail().scrollIntoViewIfNeeded(); await shot('02-mobile-image');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  const imageBounds = await detail().getByRole('img').boundingBox(); assert.ok(imageBounds.x >= 0 && imageBounds.x + imageBounds.width <= 390);
  assert.equal(await page.locator('vite-error-overlay, nextjs-portal').count(), 0);
  await projectSection(page, '规划');
  await expect(library()).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__imageUrls.created.filter(url => !window.__imageUrls.revoked.includes(url)).length)).toBe(0);
  assert.equal(store.listJobs(project.id).length, 0); assert.equal(store.listBillingRequests({ projectId: project.id }).summary.totalRequests, 0);
  assert.deepEqual(errors, []); assert.deepEqual(external, []);
  checks.push('390px layout and decoded preview stay within viewport; switching views releases every created blob URL; no console errors, external HTTP requests, jobs or billing rows.');

  // A deterministic host fixture verifies the rendered sealed records. It does not
  // stand in for provider wire tests or claim that a real model saw these pixels.
  await page.setViewportSize({ width: 1536, height: 1024 });
  await projectSection(page, '创作材料'); await choose('渡口全景');
  form = await metadata(); await form.getByLabel('用途', { exact: false }).selectOption('requirement');
  const description = '必须保留暖色屋顶𠮷。';
  await form.getByLabel('图片创作说明（可选）', { exact: false }).fill(description);
  await form.getByLabel('用于后续开书', { exact: true }).check();
  await form.getByRole('button', { name: '保存为新版本', exact: true }).click(); await expect(detail()).toContainText('版本 4（当前）');
  const pinned = heads().find(value => value.materialId === first.materialId); assert.equal(pinned.selected, true);
  const job = store.createJob(project.id, 1), lease = store.claimJob(project.id, job.id, 300000);
  const before = store.getJobCreation(project.id, job.id).state;
  const admitted = store.beginMaterialIntake(lease, { revision: before.revision, hash: before.hash }).state;
  const context = store.getMaterialIntakeContext(lease); assert.equal(context.creation.input.version, 'creation-input-v4');
  const metadataRequest = { connectionId: 'ui-host-fixture', modelId: 'deterministic-fixture', protocol: 'openai-responses' };
  const outcome = { status: 'succeeded', errorCode: null, usage: { status: 'known', inputTokens: 1, outputTokens: 1, cachedInputTokens: null, reasoningTokens: null } };
  const firstRequest = store.beginModelRequest(lease, metadataRequest); store.finishModelRequest(lease, firstRequest.id, outcome);
  const read = store.readCreationMaterial(lease, context.materialScope.id, 'ui-image-read', { kind: 'image', source: context.creation.workItem.image.source });
  store.closeModelRequestAccounting(lease, firstRequest.id);
  // The following model turn must reserve the exact pending image delivery,
  // as production transport does before exposing these pixels to a provider.
  const secondRequest = store.beginModelRequest(lease, metadataRequest, { image: { scopeId: context.materialScope.id, readId: read.id, viewHash: read.result.view.hash } });
  store.finishModelRequest(lease, secondRequest.id, outcome);
  store.recordMaterialImageDelivery(lease, context.materialScope.id, { readId: read.id, requestId: secondRequest.id, viewHash: read.result.view.hash, wireHash: read.result.view.hash });
  store.closeModelRequestAccounting(lease, secondRequest.id);
  const visual = path => ({ kind: 'image', basis: 'visual', readId: read.id, source: read.result.source, artifactHash: read.result.artifactHash, viewHash: read.result.view.hash, path });
  store.submitMaterialIntake(lease, { revision: admitted.revision, hash: admitted.hash }, context.materialScope.id, {
    kind: 'image', workItemId: context.creation.workItem.id, disposition: 'use', summary: '冷暖配色参考。', reason: '区分图片观察和用户要求。',
    observations: [{ key: 'colour', text: '有冷暖两种颜色。', certainty: 'clear' }], proposals: [{ key: 'setting', text: '可用作渡口配色。', basedOn: ['colour'] }],
    requirements: [{ key: 'roof', text: '保留暖色屋顶𠮷。' }], uncertainties: [{ key: 'identity', text: '人物身份不能确认。' }], conflicts: [],
    sourceUses: [visual('/observations/0/text'), visual('/proposals/0/text'), visual('/uncertainties/0/text'),
      { ...visual('/requirements/0/text'), basis: 'user-description', start: 0, end: [...description].length, quote: description }],
  }); store.pauseJob(project.id, job.id);
  const laterBytes = await picture('png', 180, 300);
  await detail().getByLabel('替换材料原件', { exact: true }).setInputFiles({ name: '后来的新图.png', mimeType: 'image/png', buffer: laterBytes }); await done(1);
  assert.notEqual(heads().find(value => value.materialId === pinned.materialId).extraction.artifactHash, pinned.extraction.artifactHash);
  await page.reload(); await projectSection(page, '规划');
  const intake = page.getByRole('region', { name: '材料整理与来源', exact: true });
  await expect(intake).toContainText('1/1 批已保存');
  const imageRequestsBefore = imageRequests.length;
  await intake.getByText('第 1 批 · 整理为设计参考', { exact: true }).click();
  for (const title of ['图片观察', '创作提案', '用户明确要求', '待确认内容']) await expect(intake.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(intake).toContainText('保留暖色屋顶𠮷。'); await expect(intake).toContainText('人物身份不能确认。');
  await intake.getByText('核对原材料引用 · 4 处', { exact: true }).click();
  assert.equal(imageRequests.length, imageRequestsBefore, 'Opening evidence text must not load image bytes until requested.');
  const descriptionQuote = intake.locator('blockquote').filter({ hasText: `用户说明：“${description}”` });
  await expect(descriptionQuote).toContainText(`用户说明第 1–${[...description].length} 字符`);
  await expect(descriptionQuote).toContainText('用于第 1 条明确要求');
  for (const label of ['第 1 条图片观察', '第 1 条创作提案', '第 1 条待确认内容']) await expect(intake).toContainText(label);
  assert.equal(await intake.innerText().then(value => /\/(?:observations|proposals|requirements|uncertainties)\/0\/text/u.test(value)), false);
  await descriptionQuote.getByRole('button', { name: '查看参考图', exact: true }).click();
  const referencedImage = descriptionQuote.getByRole('img'); await expect(referencedImage).toBeVisible();
  await expect.poll(() => referencedImage.evaluate(node => node.complete && node.naturalWidth)).toBe(300);
  assert.deepEqual(await referencedImage.evaluate(node => [node.naturalWidth, node.naturalHeight]), [300, 140]);
  await expect(descriptionQuote).toContainText('版本 4');
  await expect(descriptionQuote).toContainText('整理通过不代表每个视觉判断都正确');
  await shot('03-v4-image-intake');
  await page.setViewportSize({ width: 390, height: 844 }); await descriptionQuote.scrollIntoViewIfNeeded(); await shot('04-mobile-v4-image-intake');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await descriptionQuote.getByRole('button', { name: '收起参考图', exact: true }).click();
  assert.deepEqual(errors, []); assert.deepEqual(external, []);
  assert.equal(store.listBillingRequests({ projectId: project.id }).summary.totalRequests, 2);
  checks.push('V4 selection requires explicit user action; a deterministic two-request host fixture seals four distinct categories. User-description Unicode evidence opens the exact old 300×140 view after its current source changed to 180×300, with no eager image load or mobile overflow.');
  await page.setViewportSize({ width: 1536, height: 1024 });
  await globalPage(page, '模型连接');
  await page.getByRole('button', { name: '添加连接', exact: true }).click();
  await page.getByRole('combobox', { name: '连接类型', exact: true }).selectOption('custom');
  let connectionForm = page.locator('.connection-form');
  await connectionForm.getByLabel('名称', { exact: true }).fill('自定义图片声明');
  await connectionForm.getByLabel('接口地址', { exact: true }).fill('https://example.invalid/v1');
  await connectionForm.getByLabel('模型名称', { exact: true }).fill('declared-vision');
  await connectionForm.getByLabel('API key', { exact: true }).fill(dummyKey);
  await connectionForm.getByLabel('此模型支持图片输入', { exact: true }).check();
  await connectionForm.getByRole('button', { name: '保存连接', exact: true }).click();
  await expect(page.locator('.connection-list')).toContainText('自定义图片声明'); assert.equal(connections.list()[0].profile.imageInput, true);
  await page.getByRole('button', { name: '编辑自定义图片声明', exact: true }).click(); connectionForm = page.locator('.connection-form');
  await expect(connectionForm.getByLabel('API key', { exact: true })).toHaveValue('');
  await expect(connectionForm.getByLabel('此模型支持图片输入', { exact: true })).toBeChecked();
  await connectionForm.getByLabel('此模型支持图片输入', { exact: true }).uncheck();
  await connectionForm.getByRole('button', { name: '保存连接', exact: true }).click();
  await expect(connectionForm).toHaveCount(0); assert.equal(connections.list()[0].profile.imageInput, false);
  assert.equal(JSON.stringify(connections.list()).includes(dummyKey), false);
  await page.getByRole('button', { name: '添加连接', exact: true }).click();
  const keyInput = page.getByLabel('OpenRouter API key', { exact: true }); await keyInput.fill(dummyKey); await keyInput.press('Tab');
  const catalog = page.getByRole('combobox', { name: 'OpenRouter 模型', exact: true }); await expect(catalog).toBeEnabled();
  await chooseCatalogModel(page, 'OpenRouter 模型', 'fixture/image'); await expect(page.locator('.openrouter-model-info')).toContainText('目录声明支持图片输入');
  await chooseCatalogModel(page, 'OpenRouter 模型', 'fixture/text'); await expect(page.locator('.openrouter-model-info')).toContainText('目录未声明支持图片输入');
  await expect(page.locator('.openrouter-model-info')).toContainText('尚未验证实际读图');
  await page.getByRole('form', { name: 'OpenRouter 连接设置' }).getByRole('button', { name: '取消', exact: true }).click();
  assert.ok(catalogRequests.length > 0); assert.equal(await page.locator('body').innerText().then(value => value.includes(dummyKey)), false);
  assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }).includes('synthetic-ui-capability-key')), false);
  assert.deepEqual(errors, []); assert.deepEqual(external, []);
  checks.push('Custom API image-input declaration survives save/edit and can be cleared without exposing the synthetic key; a deterministic OpenRouter catalog distinguishes declared image support from text-only and unverified actual vision. No live catalog or credential used.');
  const result = { date: new Date().toISOString(), output, checks, errors, external, imageRequests: imageRequests.length,
    browser: { engine: 'Microsoft Edge via the existing Playwright dependency', viewports: ['1536×1024', '390×844'], routing: 'The frontend skill’s named Browser plugin/browser skill is not listed in this session; this task explicitly uses the repository’s existing Edge + Playwright path.' },
    boundary: 'Actual local Edge, HTTP, isolated Sharp preparation and SQLite with generated fixture pixels. Library operations create zero jobs or billing rows; the V4 rendering fixture explicitly creates one paused job and two deterministic host request records, not external model calls or actual charged usage. Connection UI uses an in-memory test vault, synthetic key and injected catalog response, not real accounts/DPAPI. No real visual understanding, OCR, image generation, user pictures or literary evaluation.' };
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result, null, 2));
} catch (error) { await shot('failure').catch(() => {}); await writeFile(join(output, 'failure.json'), JSON.stringify({ errors, external, checks, message: String(error) }, null, 2)); console.error(`UI evidence: ${output}`); console.error(JSON.stringify({ errors, external }, null, 2)); throw error; }
finally { await browser.close(); await app.close(); connections.close(); store.close(); }
