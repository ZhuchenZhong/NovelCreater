import { openProject, projectSection } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { startWorkbench } from '../../dist/app/server.js';
import { makeDocx, docxParagraph, docxRun } from '../../test/helpers/docx-fixtures.mjs';
import { textPdf } from '../../test/helpers/pdf-fixtures.mjs';

const output = await mkdtemp(join(tmpdir(), 'NovelCreater-document-materials-ui-'));
const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
const project = store.createProject({ title: '渡口文档中的故事', brief: '核对导入文档中的设定。', genres: ['悬疑'] });
const app = await startWorkbench({ store, connections, webRoot: resolve('dist'), port: 0, allowFixture: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce', acceptDownloads: true });
const errors = [], external = [], checks = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => { if (['error', 'warning'].includes(event.type())) errors.push(event.text()); });
page.on('request', request => { if (new URL(request.url()).hostname !== '127.0.0.1') external.push(request.url()); });
const library = () => page.locator('.creation-material-library'), detail = () => page.getByRole('region', { name: '材料详情', exact: true });
const heads = () => store.listMaterials(project.id).items;
async function done(n) { await expect(library().getByRole('status').filter({ hasText: `本批已保存 ${n} 份材料` })).toBeVisible(); }
async function choose(title) { const value = heads().find(row => row.title === title); assert.ok(value); await library().locator(`[data-material-id="${value.materialId}"]`).click(); return value; }
async function metadata() { const form = detail().locator('.materials-metadata'); if (!await form.evaluate(node => node.open)) await form.locator('summary').click(); return form; }
async function shot(name) { await page.screenshot({ path: join(output, `${name}.png`), fullPage: true }); }
try {
  await page.goto(app.url); await openProject(page, project.title); await projectSection(page, '创作材料');
  const docx = await makeDocx(Array.from({ length: 650 }, (_, n) => docxParagraph(docxRun(`第${n + 1}段：甲𠮷在渡口收下两封信。`))).join(''));
  const pdf = textPdf([{ text: 'River ferry', image: true }, { text: 'Two letters' }]);
  await library().getByLabel('选择材料文件', { exact: true }).setInputFiles([
    { name: '人物设定.docx', mimeType: 'application/octet-stream', buffer: docx },
    { name: '渡口参考.pdf', mimeType: 'application/pdf', buffer: pdf },
    { name: '扫描页.pdf', mimeType: 'application/pdf', buffer: textPdf([{ image: true }]) },
  ]); await done(3);
  assert.equal(heads().length, 3); assert.ok(heads().every(value => !value.selected));
  const first = await choose('人物设定');
  await expect(detail().getByLabel('文档提取文字')).toContainText('甲𠮷');
  await expect(detail().getByLabel('文档提取范围')).toContainText('提取段落');
  let form = await metadata(); await expect(form.getByLabel('用于后续开书', { exact: true })).toBeDisabled();
  await form.getByLabel('接受仅使用这个版本的提取文字', { exact: true }).check();
  await form.getByLabel('用于后续开书', { exact: true }).check(); await form.getByRole('button', { name: '保存为新版本', exact: true }).click();
  await expect(detail()).toContainText('版本 2（当前）');
  const selected = heads().find(row => row.materialId === first.materialId); assert.equal(selected.selected, true); assert.equal(selected.acceptedTextOnly.artifactHash, first.extraction.artifactHash);
  const window = detail().getByLabel('文档提取文字'); await expect(window).toContainText('第1段'); const firstPage = await window.textContent();
  await detail().getByRole('button', { name: '下一段', exact: true }).click(); await expect(window).not.toHaveText(firstPage);
  await detail().getByRole('button', { name: '上一段', exact: true }).click(); await expect(window).toHaveText(firstPage);
  await detail().getByRole('button', { name: '查看上一版本', exact: true }).click(); await expect(detail()).toContainText('版本 1（历史，只读）');
  assert.equal(store.getMaterialVersion(project.id, { materialId: first.materialId, version: first.version, hash: first.hash }).selected, false);
  await shot('01-docx-coverage-history'); checks.push('Real DOCX extraction, Unicode windows with bounded locators, explicit text-only selection, exact previous page and immutable unaccepted history');

  await choose('渡口参考'); await expect(detail().getByLabel('文档提取范围')).toContainText('图片未读取');
  await expect(detail().getByLabel('文档提取范围')).toContainText('PDF 第1 页');
  await expect(detail().getByLabel('文档提取文字')).toContainText('River ferry');
  const pending = page.waitForEvent('download'); await detail().getByRole('button', { name: '下载原件', exact: true }).click();
  const download = await pending, path = join(output, 'original.pdf'); await download.saveAs(path); assert.deepEqual(await readFile(path), pdf);
  await shot('02-mixed-pdf');
  await choose('扫描页'); await expect(detail()).toContainText('扫描件和图片目前不做文字识别');
  form = await metadata(); await expect(form.getByLabel('用于后续开书', { exact: true })).toBeDisabled();
  checks.push('Mixed PDF shows unread-image warning and PDF page locations; original download is byte-exact; image-only PDF retains original and cannot be selected');

  await library().getByLabel('将本批 DOCX / PDF 的提取文字用于后续开书', { exact: true }).check();
  await library().getByLabel('选择材料文件', { exact: true }).setInputFiles({ name: '获准资料.pdf', mimeType: 'application/pdf', buffer: textPdf([{ text: 'Approved text' }]) }); await done(1);
  const approved = await choose('获准资料'); assert.equal(approved.selected, true);
  await expect(library().getByLabel('将本批 DOCX / PDF 的提取文字用于后续开书', { exact: true })).not.toBeChecked();
  await detail().getByLabel('替换材料原件', { exact: true }).setInputFiles({ name: '新资料.pdf', mimeType: 'application/pdf', buffer: textPdf([{ text: 'Changed source' }]) }); await done(1);
  await expect(detail()).toContainText('版本 2（当前）');
  const replacement = heads().find(row => row.materialId === approved.materialId); assert.equal(replacement.selected, false); assert.equal(replacement.acceptedTextOnly, undefined);
  assert.notEqual(replacement.extraction.artifactHash, approved.extraction.artifactHash);
  checks.push('Explicit batch selection binds the actual artifact, resets after batch and is not inherited when source bytes change');

  let inspected, resume;
  const seen = new Promise(resolve => { inspected = resolve; }), gate = new Promise(resolve => { resume = resolve; });
  await page.route('**/materials/inspect?**', async route => {
    if (new URL(route.request().url()).searchParams.get('filename') !== '取消文档.pdf') return route.continue();
    const response = await route.fetch(); inspected(); await gate; await route.fulfill({ response }).catch(() => {});
  });
  await library().getByLabel('将本批 DOCX / PDF 的提取文字用于后续开书', { exact: true }).check();
  await library().getByLabel('选择材料文件', { exact: true }).setInputFiles({ name: '取消文档.pdf', mimeType: 'application/pdf', buffer: pdf });
  await seen; await library().getByRole('button', { name: '停止后续处理', exact: true }).click(); resume(); await page.unrouteAll({ behavior: 'wait' });
  await expect(library().getByLabel('将本批 DOCX / PDF 的提取文字用于后续开书', { exact: true })).not.toBeChecked();
  assert.equal(heads().some(row => row.title === '取消文档'), false);
  await library().getByLabel('选择材料文件', { exact: true }).setInputFiles({ name: '下一批.pdf', mimeType: 'application/pdf', buffer: pdf }); await done(1);
  assert.equal(heads().find(row => row.title === '下一批').selected, false);
  checks.push('Cancelling a batch releases its real document inspection and clears batch-only acceptance before the next upload');

  await page.setViewportSize({ width: 390, height: 844 }); await shot('03-mobile-document');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.equal(store.listJobs(project.id).length, 0); assert.equal(store.listBillingRequests({ projectId: project.id }).summary.totalRequests, 0);
  assert.deepEqual(errors, []); assert.deepEqual(external, []);
  checks.push('390px view has no horizontal overflow; document imports cause no model calls, writing jobs or billing rows');

  const materialRef = value => ({ materialId: value.materialId, version: value.version, hash: value.hash });
  for (const value of heads().filter(value => value.selected || value.title === '渡口参考')) {
    const selected = value.title === '渡口参考';
    store.saveMaterial(project.id, { materialId: value.materialId, expected: materialRef(value), title: value.title, filename: value.filename,
      sourceNote: value.sourceNote, format: value.format, encoding: value.encoding, purpose: value.purpose, selected, hidden: value.hidden,
      ...(selected ? { acceptedTextOnly: { artifactHash: value.extraction.artifactHash } } : {}) });
  }
  const job = store.createJob(project.id, 1), lease = store.claimJob(project.id, job.id), before = store.getJobCreation(project.id, job.id).state;
  const attempted = store.beginMaterialIntake(lease, { revision: before.revision, hash: before.hash }).state, context = store.getMaterialIntakeContext(lease);
  assert.equal(context.creation.input.version, 'creation-input-v3');
  const receipts = [];
  for (const span of context.creation.workItem.spans) for (const window of span.plannedReads) {
    receipts.push(store.readCreationMaterial(lease, context.materialScope.id, `document-ui-${receipts.length}`, { kind: 'text', source: span.source, offset: window.start, limit: window.end - window.start }));
  }
  const read = receipts[0];
  store.submitMaterialIntake(lease, { revision: attempted.revision, hash: attempted.hash }, context.materialScope.id, {
    workItemId: context.creation.workItem.id, disposition: 'use', summary: '渡口文字可作参考，图片尚未读取。', reason: '按声明的文字范围整理。', facts: [], conflicts: [],
    sourceUses: [{ readId: read.id, source: read.result.source, textHash: read.result.textHash, start: read.result.start, end: read.result.end, quote: read.result.text, path: '/summary' }],
  }); store.pauseJob(project.id, job.id);
  await page.setViewportSize({ width: 1536, height: 1024 }); await page.reload(); await projectSection(page, '规划');
  const intake = page.getByRole('region', { name: '材料整理与来源', exact: true });
  await intake.getByText('开书时选中的材料 · 1 份', { exact: true }).click(); await expect(intake.getByLabel('文档提取范围')).toContainText('图片未读取');
  await intake.getByText('第 1 批 · 整理为设计参考', { exact: true }).click(); await intake.getByText('核对原材料引用 · 1 处', { exact: true }).click();
  await intake.getByRole('button', { name: '查看原文', exact: true }).click();
  await expect(intake.locator('blockquote').getByLabel('文档提取范围')).toContainText('PDF 第1 页');
  await expect(intake.locator('pre.creation-sample')).toContainText('River ferry'); await shot('04-v3-intake-source');
  assert.deepEqual(errors, []); assert.deepEqual(external, []);
  checks.push('The planning page renders v3 pinned document omissions, a sealed real read and its exact PDF source locations without starting a model');
  const result = { date: new Date().toISOString(), output, checks, errors, external, boundary: 'Real Edge, HTTP, isolated document processes and SQLite using generated original fixtures. No user files, OCR, external model, visual understanding or literary quality tested.' };
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result, null, 2));
} catch (error) { await shot('failure').catch(() => {}); console.error(`UI evidence: ${output}`); throw error; }
finally { await browser.close(); await app.close(); connections.close(); store.close(); }
