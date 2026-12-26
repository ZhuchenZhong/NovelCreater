import { openProject, projectSection, openExport, globalPage } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { chromium, expect } from '@playwright/test';
import { startWorkbench } from '../../dist/app/server.js';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';

// Browser plugin not available. Production same-origin host/store/parser/worker;
// only literary review/revision uses the explicitly selected offline FixtureProvider.
const output = resolve(process.env.NOVEL_UI_OUTPUT ?? '../.test-runs/manuscript-browser');
await mkdir(output, { recursive: true }); const scratch = await mkdtemp(join(output, 'input-'));
const store = new NovelStore(join(scratch, 'novels.sqlite')), connections = new ConnectionStore(':memory:');
const app = await startWorkbench({ store, connections, webRoot: resolve('dist'), port: 0, allowFixture: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, acceptDownloads: true, reducedMotion: 'reduce' });
const page = await context.newPage(), errors = [], warnings = [], external = [], failedResponses = [], expectedRejections = [], screenshots = [], checks = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => { if (event.type() === 'error') { if (event.text().startsWith('Failed to load resource:') && /\/manuscripts\/inspect\?/u.test(event.location().url)) expectedRejections.push({ console: event.text() }); else errors.push(event.text()); } if (event.type() === 'warning') warnings.push(event.text()); });
page.on('response', response => { if (response.status() >= 400) { const record = { status: response.status(), url: response.url() }; if (response.status() === 400 && /\/manuscripts\/inspect\?/u.test(record.url)) expectedRejections.push(record); else failedResponses.push(record); } });
context.on('request', request => { const url = new URL(request.url()); if (['http:', 'https:'].includes(url.protocol) && url.hostname !== '127.0.0.1') external.push(request.url()); });
async function shot(name) { const path = resolve(output, `${name}.png`); await page.screenshot({ path, fullPage: !(await page.getByRole('dialog').count()) }); screenshots.push(path); }
async function fits(dialog) { assert.equal(await dialog.evaluate(element => { const r = element.getBoundingClientRect(); return element.matches(':modal') && r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 && element.scrollWidth <= element.clientWidth + 1; }), true); }
async function openNavigator() {
  await expect(page.locator('.document-workspace')).toBeVisible();
  if (!await page.locator('.navigator-footer').isVisible()) await page.getByRole('button', { name: '展开章节目录', exact: true }).click();
  await expect(page.locator('.navigator-footer')).toBeVisible();
}
async function createProject(title) { await globalPage(page, '我的小说'); await page.locator('.shelf-actions').getByRole('button', { name: '新建小说', exact: true }).click(); await page.getByLabel('小说名称', { exact: true }).fill(title); await page.getByLabel('题材', { exact: true }).fill('中文多题材'); await page.getByLabel('创作简述', { exact: true }).fill('本机稿件导入验证，保留作者原始文字，不调用真实模型。'); await page.getByRole('button', { name: '创建小说', exact: true }).click(); await expect(page.locator('.breadcrumb').getByText(title, { exact: true })).toBeVisible(); return store.listProjects().find(item => item.title === title); }
async function selectProject(project) { await openProject(page, project.title); await expect(page.locator('.breadcrumb').getByText(project.title, { exact: true })).toBeVisible(); }
async function importDialog() { await openNavigator(); await page.locator('.navigator-footer').getByRole('button', { name: '导入稿件', exact: true }).click(); return page.getByRole('dialog', { name: '导入稿件', exact: true }); }
async function preview(dialog, name, buffer) { await dialog.getByLabel('选择原始稿件', { exact: true }).setInputFiles({ name, mimeType: 'application/octet-stream', buffer }); await expect(dialog.getByRole('region', { name: '拆章预览' })).toBeVisible(); }
async function saved(dialog, project) { await dialog.getByRole('button', { name: '保存来源稿，暂不审查', exact: true }).click(); await expect(dialog).toHaveCount(0); await expect(page.getByRole('heading', { name: '来源稿', exact: true })).toBeVisible(); return store.listJobs(project.id)[0]; }
async function sourceTab() { await projectSection(page, '来源稿'); }
async function configure(rewrite = false) { const edit = page.getByRole('button', { name: '修改审查设置', exact: true }); if (await edit.isVisible()) await edit.click(); const form = page.getByRole('form', { name: '配置来源稿审查' }); await expect(form.getByLabel('审查模型', { exact: true })).toHaveValue(''); await form.getByLabel('审查模型', { exact: true }).selectOption('fixture'); await form.getByLabel('允许 Agent 根据审稿意见改写来源稿', { exact: true }).setChecked(rewrite); await form.getByLabel('请求次数上限', { exact: true }).fill('1000'); await form.getByRole('button', { name: '保存审查设置，不立即启动', exact: true }).click(); }
async function startReview(project, job, status) { await page.getByRole('button', { name: /^(开始审查|继续审查)$/u }).click(); await page.getByRole('button', { name: '按此预算开始审查', exact: true }).click(); await expect.poll(() => store.getJob(project.id, job.id).status, { timeout: 15000 }).toBe(status); await expect(page.locator('.current-task')).toContainText(status === 'completed' ? '已完成' : '需要处理'); }
async function download(button, name) { const pending = page.waitForEvent('download'); await button.click(); const result = await pending, path = join(scratch, name ?? result.suggestedFilename()); await result.saveAs(path); return { path, bytes: await readFile(path), filename: result.suggestedFilename() }; }
async function delayInspection() {
  let ready, fail, release, done; const responseReady = new Promise((resolve, reject) => { ready = resolve; fail = reject; }), gate = new Promise(resolve => { release = resolve; }), completed = new Promise(resolve => { done = resolve; });
  await page.route('**/manuscripts/inspect?*', async route => { try { const response = await route.fetch(), id = route.request().headers()['x-novel-inspection']; assert.equal(response.status(), 200); assert.equal((await response.json()).inspectionId, id); ready(id); await gate; await route.fulfill({ response }); } catch (error) { fail(error); throw error; } finally { done(); } }, { times: 1 });
  return { responseReady, finish: async () => { release(); await completed; } };
}
function zipEntries(bytes) { let eocd = bytes.length - 22; while (eocd >= 0 && bytes.readUInt32LE(eocd) !== 0x06054b50) eocd--; assert.ok(eocd >= 0); let at = bytes.readUInt32LE(eocd + 16); const entries = new Map(); for (let i = 0; i < bytes.readUInt16LE(eocd + 10); i++) { assert.equal(bytes.readUInt32LE(at), 0x02014b50); const method = bytes.readUInt16LE(at + 10), size = bytes.readUInt32LE(at + 20), nameLength = bytes.readUInt16LE(at + 28), extraLength = bytes.readUInt16LE(at + 30), commentLength = bytes.readUInt16LE(at + 32), local = bytes.readUInt32LE(at + 42); const name = bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8'), start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28), data = bytes.subarray(start, start + size); assert.ok(!entries.has(name)); entries.set(name, method === 0 ? data : inflateRawSync(data)); at += 46 + nameLength + extraLength + commentLength; } return entries; }

const raw = Buffer.from('\uFEFF短前言😀。\r\n\r\n第一章 雨\r\n林青把账本留在书房。\r\n\r\n第二章 空章\r\n\r\n第三章 冲突\r\n【待修复】她随手翻开一直拿在手里的账本。\r\n');
const normalized = raw.toString('utf8').replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
try {
  await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台');
  const project = await createProject('来稿里的雨与旧账本');
  let dialog;
  for (const action of ['cancel', 'close', 'settings']) {
    dialog = await importDialog(); const delayed = await delayInspection(); await dialog.getByLabel('选择原始稿件', { exact: true }).setInputFiles({ name: '取消检查.txt', mimeType: 'text/plain', buffer: raw }); const id = await delayed.responseReady;
    const deleted = page.waitForResponse(response => response.request().method() === 'DELETE' && response.url().endsWith(`/manuscripts/inspections/${id}`));
    if (action === 'cancel') await dialog.getByRole('button', { name: '取消检查', exact: true }).click();
    else if (action === 'close') await dialog.getByRole('button', { name: '关闭导入稿件', exact: true }).click();
    else await dialog.getByLabel('拆章方式', { exact: true }).selectOption('single');
    assert.equal((await deleted).status(), 200); await delayed.finish(); if (action !== 'close') await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(dialog).toHaveCount(0); assert.equal(store.listManuscriptSources(project.id).length, 0); assert.equal(store.listJobs(project.id).length, 0);
  }
  checks.push('cancel, close and parser-setting changes release known inspection IDs even after server validation but before response delivery, without saving a source or exhausting preview slots');
  dialog = await importDialog(); await preview(dialog, '来稿.txt', raw); await fits(dialog);
  await expect(dialog.locator('.source-sections>button')).toHaveCount(4);
  await expect(dialog.getByLabel('拆章原文预览', { exact: true })).toHaveValue('短前言😀。\n\n');
  assert.equal(store.listJobs(project.id).length, 0); assert.equal(store.getProject(project.id).acceptedChapterCount, 0);
  await dialog.getByRole('button', { name: '与下一章合并', exact: true }).click(); await expect(dialog.locator('.source-sections>button')).toHaveCount(3);
  await expect(dialog.getByLabel('拆章原文预览', { exact: true })).toHaveValue(/第一章 雨/u);
  await dialog.getByLabel('拆章原文预览', { exact: true }).evaluate(element => { element.focus(); const point = element.value.indexOf('第一章'); element.setSelectionRange(point, point); element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); document.dispatchEvent(new Event('selectionchange')); });
  await dialog.getByRole('button', { name: '在光标处拆分', exact: true }).click(); await expect(dialog.locator('.source-sections>button')).toHaveCount(4);
  await dialog.getByLabel('来源章节名称', { exact: true }).fill('开场札记'); await shot('desktop-split-preview');
  const job = await saved(dialog, project), sourceSummary = store.listManuscriptSources(project.id)[0], source = store.getManuscriptSource(project.id, sourceSummary.id);
  assert.equal(source.text, normalized); assert.equal(source.sections[0].title, '开场札记');
  assert.equal(source.sections.map(item => [...source.text].slice(item.start, item.end).join('')).join(''), normalized);
  assert.equal(source.sections.length, 4); assert.equal(store.getJob(project.id, job.id).status, 'paused'); assert.equal(store.getJob(project.id, job.id).candidateId, null);
  assert.equal(store.getProject(project.id).acceptedChapterCount, 0); assert.equal(store.getProject(project.id).canonRevision, 0); assert.equal(store.getJobImport(project.id, job.id).configured, false);
  await expect(page.getByRole('button', { name: /^(开始审查|继续审查)$/u })).toHaveCount(0);
  await expect(page.getByLabel('允许 Agent 根据审稿意见改写来源稿', { exact: true })).not.toBeChecked();
  await openExport(page);
  await expect(page.getByRole('button', { name: '导出正文', exact: true })).toBeDisabled();
  await page.locator('.export-menu > summary').click();
  const original = await download(page.getByRole('button', { name: '下载原始文件', exact: true })); assert.deepEqual(original.bytes, raw);
  await page.getByLabel('查看来源章节', { exact: true }).selectOption('2'); await expect(page.locator('.source-reading .prose')).toHaveText('第二章 空章\n\n');
  checks.push('new project imports all original bytes and contiguous Unicode text, preserves short preface and heading-only chapter, supports merge/split/rename, and saves paused without accepting text or calling a model');

  await configure(false); await expect(page.getByRole('button', { name: '开始审查', exact: true })).toBeVisible();
  assert.equal(store.getJob(project.id, job.id).status, 'paused'); assert.equal(store.getJob(project.id, job.id).candidateId, null);
  await startReview(project, job, 'blocked'); assert.equal(store.getJob(project.id, job.id).completedChapters, 3); assert.equal(store.getProject(project.id).acceptedChapterCount, 3);
  const blockedCandidate = store.getCandidate(project.id, store.getJob(project.id, job.id).candidateId); assert.match(blockedCandidate.text, /【待修复】/u); assert.equal(blockedCandidate.parentId, null);
  await projectSection(page, '稿件'); await page.getByRole('button', { name: '当前候选', exact: true }).click();
  await expect(page.locator('.candidate-prose .prose')).toContainText('【待修复】'); await expect(page.locator('.check-issue')).toContainText('人物在码头不能直接翻开'); await shot('desktop-source-review-blocked');
  checks.push('explicit model and budget save does not start; source-preserving review accepts only the valid prefix and stops on a failed chapter without generating a rewrite');

  await openExport(page);
  for (const format of ['txt', 'md', 'epub']) {
    await page.getByLabel('正文导出格式', { exact: true }).selectOption(format);
    const artifact = await download(page.getByRole('button', { name: '导出正文', exact: true }), `accepted-prefix.${format}`);
    assert.match(artifact.filename, new RegExp(`\\.${format}$`, 'u'));
    if (format !== 'epub') { const text = artifact.bytes.toString('utf8'); assert.match(text, /短前言😀/u); assert.match(text, /林青把账本留在书房/u); assert.doesNotMatch(text, /【待修复】/u); }
    else { const entries = zipEntries(artifact.bytes); assert.equal(entries.get('mimetype').toString(), 'application/epub+zip'); const content = [...entries.entries()].filter(([name]) => name.endsWith('.xhtml')).map(([, bytes]) => bytes.toString('utf8')).join('\n'); assert.match(content, /短前言😀/u); assert.match(content, /林青把账本留在书房/u); assert.doesNotMatch(content, /【待修复】/u); }
  }
  await page.locator('.export-menu > summary').click();
  checks.push('TXT, Markdown and EPUB downloads contain only the accepted prefix; original text and the rejected candidate remain separate');

  await configure(true); assert.equal(store.getJob(project.id, job.id).status, 'paused'); await startReview(project, job, 'completed');
  assert.equal(store.getProject(project.id).acceptedChapterCount, 4); assert.doesNotMatch(store.getAcceptedChapter(project.id, 4).text, /【待修复】/u); assert.equal(store.getManuscriptSource(project.id, source.id).text, normalized);
  checks.push('explicit opt-in permits a parent-linked Agent rewrite and completes review while immutable original source stays unchanged');
  await openNavigator(); await page.locator('.navigator-footer').getByRole('button', { name: '备份与归档', exact: true }).click(); let backupModal = page.getByRole('dialog', { name: '备份与归档', exact: true });
  const backup = await download(backupModal.getByRole('button', { name: '下载完整备份', exact: true }), 'before-new-source.novelbackup.json'); await backupModal.getByRole('button', { name: '关闭备份与归档', exact: true }).click();
  dialog = await importDialog(); await preview(dialog, '另一份来源.txt', Buffer.from('第一章 后来的材料\n这份材料尚未审查。')); await saved(dialog, project); assert.equal(store.listManuscriptSources(project.id).length, 2);
  await globalPage(page, '我的小说'); await page.locator('.shelf-actions').getByRole('button', { name: '导入备份', exact: true }).click(); backupModal = page.getByRole('dialog', { name: '导入小说备份', exact: true });
  await backupModal.getByLabel('选择小说备份', { exact: true }).setInputFiles(backup.path); await expect(backupModal.getByRole('region', { name: '备份预览' })).toBeVisible();
  await backupModal.getByLabel('替换本机同一部小说，并保留撤回副本').check(); await backupModal.getByRole('button', { name: '替换并保留撤回副本', exact: true }).click(); await expect(backupModal).toHaveCount(0);
  await sourceTab(); await expect(page.getByLabel('查看来源稿', { exact: true }).locator('option')).toHaveCount(1); await expect(page.locator('.source-reading .prose')).toHaveText('短前言😀。\n\n');
  assert.equal(store.listManuscriptSources(project.id).length, 1); checks.push('project backup includes immutable source bytes and split plan; same-ID restoration clears the newer source selection and rendered text');

  await page.setViewportSize({ width: 390, height: 844 }); await openNavigator(); await page.locator('.navigator-footer').getByRole('button', { name: '备份与归档', exact: true }).click(); backupModal = page.getByRole('dialog', { name: '备份与归档', exact: true }); await backupModal.getByRole('button', { name: '暂停并归档', exact: true }).click(); await expect(backupModal).toHaveCount(0); await sourceTab();
  await openNavigator(); await expect(page.locator('.navigator-footer').getByRole('button', { name: '导入稿件', exact: true })).toBeDisabled(); await page.getByRole('button', { name: '收起章节与资料', exact: true }).click(); await expect(page.getByRole('button', { name: '下载原始文件', exact: true })).toBeEnabled();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await shot('mobile-archived-source');
  checks.push('archived sources remain readable/downloadable on mobile, import is disabled and no horizontal overflow appears');

  const markdownProject = await createProject('纸灯与围栏中的伪章');
  const markdown = '短序𠀀。\n# 书名\n\n## 第一章 纸灯\n```txt\n## 不是章节\n```\n<img src="https://example.invalid/private.png">\n\n## 第二章 空章\n\n## 第三章 尾声\n纸灯浮过桥洞。\n';
  dialog = await importDialog(); await preview(dialog, '纸灯.md', Buffer.from(markdown)); await fits(dialog); await expect(dialog.getByLabel('文本格式', { exact: true })).toHaveValue('md');
  await expect(dialog.locator('.source-sections>button')).toHaveCount(4); await expect(dialog.locator('.source-sections')).not.toContainText('不是章节'); await shot('mobile-markdown-preview');
  await saved(dialog, markdownProject); assert.equal(store.getManuscriptSource(markdownProject.id, store.listManuscriptSources(markdownProject.id)[0].id).text, markdown);
  checks.push('Markdown preview preserves markers and supplementary-plane characters, ignores fenced pseudo-headings, keeps empty chapters and never loads embedded HTML resources');

  const encodingProject = await createProject('旧编码中文稿'); dialog = await importDialog(); const gbBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x90, 0x30, 0x81, 0x30]);
  await dialog.getByLabel('选择原始稿件', { exact: true }).setInputFiles({ name: '中文.txt', mimeType: 'text/plain', buffer: gbBytes }); await expect(dialog.getByRole('alert')).toBeVisible(); await expect(dialog.getByRole('button', { name: '保存来源稿，暂不审查', exact: true })).toBeDisabled();
  assert.equal(store.listManuscriptSources(encodingProject.id).length, 0);
  await dialog.getByLabel('文件编码', { exact: true }).selectOption('gb18030'); await dialog.getByRole('button', { name: '重新检查稿件', exact: true }).click(); await expect(dialog.getByRole('region', { name: '拆章预览' })).toBeVisible(); await expect(dialog.getByLabel('拆章原文预览', { exact: true })).toHaveValue('中文𐀀'); await saved(dialog, encodingProject);
  const gbSource = store.listManuscriptSources(encodingProject.id)[0]; assert.equal(gbSource.encoding, 'gb18030'); const gbDownload = await download(page.getByRole('button', { name: '下载原始文件', exact: true })); assert.deepEqual(gbDownload.bytes, gbBytes);
  await selectProject(markdownProject); await sourceTab(); await expect(page.getByLabel('查看来源稿', { exact: true })).toContainText('纸灯.md'); await expect(page.locator('.source-reading .prose')).toContainText('短序𠀀'); await shot('mobile-source-reader');
  checks.push('invalid UTF-8 is rejected without data loss; explicit GB18030 retry preserves original bytes and text; switching novels clears prior source content');

  const longProject = await createProject('长章的分页边界'), longText = '😀'.repeat(12001) + '最后一行'; dialog = await importDialog(); await preview(dialog, '长章.txt', Buffer.from(longText));
  await expect(dialog.getByLabel('拆章原文预览', { exact: true })).toHaveValue('😀'.repeat(12000)); await dialog.getByRole('button', { name: '下一段原文', exact: true }).click(); await expect(dialog.getByLabel('拆章原文预览', { exact: true })).toHaveValue('😀最后一行');
  await dialog.getByLabel('拆章原文预览', { exact: true }).evaluate(element => { element.focus(); element.setSelectionRange(2, 2); element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); document.dispatchEvent(new Event('selectionchange')); });
  await dialog.getByRole('button', { name: '在光标处拆分', exact: true }).click(); await expect(dialog.locator('.source-sections>button')).toHaveCount(2); await saved(dialog, longProject);
  const longSource = store.getManuscriptSource(longProject.id, store.listManuscriptSources(longProject.id)[0].id); assert.equal(longSource.text, longText); assert.equal(longSource.sections[0].end, 12001); assert.equal(longSource.sections[1].start, 12001);
  await page.getByLabel('查看来源章节', { exact: true }).selectOption('1'); await expect(page.locator('.source-reading .prose')).toHaveText('最后一行'); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  checks.push('long chapter pagination and split cursor use Unicode code points across a 12000-character page boundary without splitting supplementary characters or dropping the tail');
  assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []); assert.deepEqual(failedResponses, []); assert.equal(expectedRejections.filter(item => item.status === 400).length, 1);
  const report = { passed: true, browser: browser.version(), browserFallback: 'Browser plugin not available', url: app.url, viewports: [{ width: 1536, height: 1024 }, { width: 390, height: 844 }], checks, errors, warnings, external, failedResponses, expectedRejections, screenshots, realModelRequests: 0, literaryProvider: 'scripted FixtureProvider', createdAt: new Date().toISOString() };
  await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
} catch (error) { await shot('failure'); throw error; }
finally { await context.close(); await browser.close(); await app.close(); connections.close(); store.close(); }
