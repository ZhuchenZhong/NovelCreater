import { openProject, projectSection } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { startWorkbench } from '../../dist/app/server.js';

// Browser plugin not available: real Edge with production HTTP, parser and SQLite.
// No real account, model request, vision call or literary-quality measurement.
const output = await mkdtemp(join(tmpdir(), 'NovelCreater-materials-ui-'));
const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
const project = store.createProject({ title: '材料中的两位沈澄', brief: '逐步整理来源，保留各自身份。', genres: ['关系'] });
const app = await startWorkbench({ store, connections, webRoot: resolve('dist'), port: 0, allowFixture: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce', acceptDownloads: true });
const page = await context.newPage(), errors = [], warnings = [], external = [], checks = [], expectedHTTPFailures = [], materialPosts = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => { if (event.type() === 'error') {
  if (event.location().url.endsWith('/materials/update') && /status of (400|409)/u.test(event.text())) expectedHTTPFailures.push(event.text());
  else errors.push({ text: event.text(), url: event.location().url });
} else if (event.type() === 'warning') warnings.push(event.text()); });
page.on('request', request => { const url = new URL(request.url()); if (url.hostname && url.hostname !== '127.0.0.1') external.push(request.url());
  if (request.method() === 'POST' && /\/materials\/(inspect|save)/u.test(url.pathname)) materialPosts.push(url.pathname.split('/').at(-1)); });
const library = () => page.locator('.creation-material-library'), detail = () => page.getByRole('region', { name: '材料详情', exact: true });
const heads = () => store.listMaterials(project.id, { includeHidden: true, limit: 20 }).items;
const sourceRef = material => ({ materialId: material.materialId, version: material.version, hash: material.hash });
const input = (name, text, extra = {}) => ({ filename: name, title: name, sourceNote: '本机浏览器机制夹具', format: 'txt', encoding: 'utf-8', purpose: 'idea', selected: false, hidden: false, rawBase64: Buffer.from(text).toString('base64'), ...extra });
async function shot(name) { await page.screenshot({ path: join(output, `${name}.png`), fullPage: true }); }
async function choose(id) { await library().locator(`[data-material-id="${id}"]`).click(); }
async function batchDone(count) { await expect(library().getByRole('status').filter({ hasText: `本批已保存 ${count} 份材料` })).toBeVisible(); }
async function metadata() { const node = detail().locator('.materials-metadata'); if (!await node.evaluate(element => element.open)) await node.locator('summary').click(); return node; }
try {
  await page.goto(app.url); await openProject(page, project.title); await expect(page).toHaveTitle('NovelCreater · 小说工作台');
  await expect(page.getByRole('heading', { name: project.title, exact: true })).toBeVisible();
  await projectSection(page, '创作材料');
  await expect(library().getByRole('heading', { name: '创作材料', exact: true })).toBeVisible();
  await expect(library().getByText('保存材料时不会调用模型', { exact: true })).toBeVisible();
  const raw = Buffer.from('\ufeff𠮷是医生。\r\n同名邮差只看见蓝信。\r\n');
  await library().getByLabel('选择材料文件', { exact: true }).setInputFiles([
    { name: '人物设定.txt', mimeType: 'text/plain', buffer: raw },
    { name: '人物设定.txt', mimeType: 'text/plain', buffer: Buffer.from('另一份同名文件不与医生合并。') },
    { name: '损坏文本.md', mimeType: 'text/markdown', buffer: Buffer.from([255, 254, 0]) },
  ]); await batchDone(3);
  assert.equal(heads().length, 3); assert.equal(new Set(heads().map(item => item.materialId)).size, 3);
  assert.deepEqual(materialPosts, ['inspect', 'save', 'inspect', 'save', 'inspect', 'save']);
  const first = heads().find(item => item.rawBytes === raw.length), failed = heads().find(item => item.extraction.status === 'failed');
  assert.ok(first); assert.ok(failed); assert.equal(failed.selected, false);
  await choose(first.materialId); await expect(detail().getByLabel('材料原文')).toHaveText('𠮷是医生。\n同名邮差只看见蓝信。\n');
  const downloadWait = page.waitForEvent('download'); await detail().getByRole('button', { name: '下载原件', exact: true }).click();
  const download = await downloadWait, path = join(output, 'original.txt'); await download.saveAs(path); assert.deepEqual(await readFile(path), raw);
  await shot('01-upload-and-original'); checks.push('Sequential inspect/save, independent equal filenames, failed extraction retained unselected, Unicode normalization and byte-exact original download');

  let form = await metadata(); await form.getByLabel('标题', { exact: true }).fill('渡口人物（补充）'); await form.getByLabel(/^用途/).selectOption('requirement');
  await form.getByLabel('用于后续开书', { exact: true }).uncheck(); await form.getByRole('button', { name: '保存为新版本', exact: true }).click();
  await expect(detail()).toContainText('版本 2（当前）');
  await detail().getByRole('button', { name: '查看上一版本', exact: true }).click(); await expect(detail()).toContainText('版本 1（历史，只读）');
  await expect(detail().getByRole('button', { name: '保存为新版本', exact: true })).toHaveCount(0);
  await detail().getByRole('button', { name: '返回当前版本', exact: true }).click();
  form = await metadata(); await form.getByLabel('从默认列表隐藏', { exact: true }).check(); await form.getByRole('button', { name: '保存为新版本', exact: true }).click();
  await expect(detail()).toContainText('版本 3（当前）'); await expect(library().locator(`[data-material-id="${first.materialId}"]`)).toHaveCount(0);
  await library().getByLabel('包含已隐藏材料', { exact: true }).check(); await expect(library().locator(`[data-material-id="${first.materialId}"]`)).toBeVisible();
  await detail().getByLabel('替换材料原件', { exact: true }).setInputFiles({ name: '修正原件.txt', mimeType: 'text/plain', buffer: Buffer.from('医生仍不知道蓝信内容。') }); await batchDone(1);
  await expect(detail()).toContainText('版本 4（当前）'); await expect(detail().getByLabel('材料原文')).toHaveText('医生仍不知道蓝信内容。');
  const fourth = heads().find(item => item.materialId === first.materialId);
  const { rawBase64: _raw, ...metadataInput } = input(fourth.filename, '', { title: '另一窗口的修改', sourceNote: fourth.sourceNote, purpose: fourth.purpose, selected: fourth.selected, hidden: fourth.hidden });
  store.saveMaterial(project.id, { ...metadataInput, materialId: fourth.materialId, expected: sourceRef(fourth) });
  form = await metadata(); await form.getByLabel('标题', { exact: true }).fill('旧窗口不应覆盖'); await form.getByRole('button', { name: '保存为新版本', exact: true }).click();
  await expect(form.getByRole('alert')).toBeVisible(); assert.equal(heads().find(item => item.materialId === first.materialId).title, '另一窗口的修改');
  await library().getByRole('button', { name: '刷新列表', exact: true }).click(); await choose(first.materialId); await expect(detail()).toContainText('版本 5（当前）');
  await shot('02-history-and-version-conflict'); checks.push('Metadata CAS creates versions, hidden list filter, recursive old versions, replacement bytes and concurrent stale update refusal');

  await library().getByLabel(/^文本编码/).selectOption('gb18030');
  const pasteMode = library().getByRole('button', { name: '粘贴想法', exact: true });
  const fileMode = library().getByRole('button', { name: '添加文件', exact: true });
  await library().getByLabel('将本批 DOCX / PDF 的提取文字用于后续开书', { exact: true }).check();
  await pasteMode.click();
  await library().getByLabel('材料标题', { exact: true }).fill('粘贴想法');
  const pasteContent = library().getByRole('textbox', { name: '设定或想法', exact: true });
  await pasteContent.fill('𠮷决定先问门牌，再交信。');
  await fileMode.click();
  await expect(library().getByLabel(/^文本编码/)).toHaveValue('gb18030');
  await expect(library().getByLabel('将本批 DOCX / PDF 的提取文字用于后续开书', { exact: true })).not.toBeChecked();
  await pasteMode.click();
  await expect(pasteContent).toHaveValue('𠮷决定先问门牌，再交信。');
  await library().getByRole('button', { name: '保存这份想法', exact: true }).click(); await batchDone(1);
  const pasted = heads().find(item => item.title === '粘贴想法'); assert.equal(pasted.encoding, 'utf-8');
  assert.equal(store.readMaterialText(project.id, sourceRef(pasted), 0).text, '𠮷决定先问门牌，再交信。');
  await expect(pasteContent).toHaveValue('');
  await pasteContent.fill('这是还没保存的下一份想法。');
  await fileMode.click();
  for (let i = 0; i < 22; i++) store.saveMaterial(project.id, input(`便笺${i}.txt`, `第${i}份零散想法。`));
  await library().getByRole('button', { name: '刷新列表', exact: true }).click(); await expect(library().locator('[data-material-id]')).toHaveCount(20);
  await library().getByRole('button', { name: '更多材料', exact: true }).click(); await expect(library().locator('[data-material-id]')).toHaveCount(26);
  await library().getByLabel('查找材料', { exact: true }).fill('粘贴想法'); await library().getByRole('button', { name: '搜索', exact: true }).click(); await expect(library().locator('[data-material-id]')).toHaveCount(1);
  await choose(pasted.materialId); checks.push('Pasted text remains UTF-8 independent of file setting, server-backed list pagination and search');

  let inspected, resume; const seen = new Promise(done => { inspected = done; }), gate = new Promise(done => { resume = done; });
  await page.route('**/materials/inspect?**', async route => {
    if (new URL(route.request().url()).searchParams.get('filename') !== '取消.txt') return route.continue();
    const response = await route.fetch(); inspected(); await gate; await route.fulfill({ response }).catch(() => {});
  });
  const totalBefore = store.listMaterials(project.id, { includeHidden: true }).total;
  await library().getByLabel('选择材料文件', { exact: true }).setInputFiles([{ name: '取消.txt', mimeType: 'text/plain', buffer: Buffer.from('应在检查后取消') }, { name: '不应处理.txt', mimeType: 'text/plain', buffer: Buffer.from('尚未开始') }]);
  await seen; await library().getByRole('button', { name: '停止后续处理', exact: true }).click(); resume(); await page.unrouteAll({ behavior: 'wait' });
  await expect(library().getByText('未处理', { exact: true })).toBeVisible(); assert.equal(store.listMaterials(project.id, { includeHidden: true }).total, totalBefore);
  await library().getByLabel('选择材料文件', { exact: true }).setInputFiles({ name: '取消后仍可上传.txt', mimeType: 'text/plain', buffer: Buffer.from('恢复正常。') }); await batchDone(1);
  await pasteMode.click(); await expect(pasteContent).toHaveValue('这是还没保存的下一份想法。');
  assert.equal(store.listMaterials(project.id, { includeHidden: true }).total, totalBefore + 1);
  await fileMode.click();
  checks.push('Cancel after real server inspection releases its ticket, skips queued files and permits a later upload');

  const backup = store.exportProjectBackup(project.id); store.saveMaterial(project.id, input('晚添加.txt', '恢复后不应保留这一条。'));
  store.restoreProjectBackup(backup, { mode: 'replace', expectedProjectFingerprint: store.getRestoration(project.id).fingerprint });
  await expect(page.getByText('已从备份恢复 · 继续任务前请确认模型连接', { exact: true })).toBeVisible({ timeout: 10000 });
  await projectSection(page, '创作材料');
  await expect(library().getByLabel('查找材料', { exact: true })).toHaveValue('', { timeout: 10000 });
  assert.equal(store.listMaterials(project.id, { query: '晚添加', includeHidden: true }).total, 0);
  await expect(library().getByLabel('设定或想法', { exact: true })).not.toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 }); await library().getByRole('heading', { name: '创作材料', exact: true }).scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await shot('03-mobile-materials');
  checks.push('Backup generation remount clears old selection/forms; 390px view has no horizontal overflow');
  const other = store.createProject({ title: '另一部无材料小说', brief: '不继承前书材料。', genres: ['日常'] });
  await page.setViewportSize({ width: 1536, height: 1024 }); await page.reload(); await openProject(page, other.title, 0);
  await projectSection(page, '创作材料');
  await expect(library().locator('[data-material-id]')).toHaveCount(0);
  await expect(library().locator('.materials-detail')).toHaveCount(0);
  await expect(library().getByText('暂无可显示的材料', { exact: true })).toBeVisible();
  assert.equal(store.listJobs(project.id).length, 0); assert.equal(store.listBillingRequests({ projectId: project.id }).summary.totalRequests, 0);
  checks.push('Project switch isolates material identity; material saves never create manuscript jobs or model usage');

  await page.getByRole('button', { name: '新建小说', exact: true }).click();
  const create = page.getByRole('dialog', { name: '新建小说', exact: true });
  await expect(create.getByLabel('小说名称', { exact: true })).toBeFocused();
  await create.getByLabel('小说名称', { exact: true }).fill('从材料开始的新书'); await create.getByLabel('题材', { exact: true }).fill('悬疑、日常');
  const draft = create.getByLabel('创作简述', { exact: true });
  const startWithFiles = create.getByRole('button', { name: '从材料开始' });
  await draft.fill('切换起点不丢失临时构思，也不把它提交到材料新书。');
  await startWithFiles.click();
  await expect(startWithFiles).toHaveAttribute('aria-pressed', 'true');
  await expect(draft).toBeDisabled(); await expect(draft).toBeHidden();
  await startWithFiles.press('ArrowLeft');
  await expect(draft).toBeVisible(); await expect(draft).toHaveValue('切换起点不丢失临时构思，也不把它提交到材料新书。');
  await draft.fill('');
  await startWithFiles.click(); await expect(draft).toBeDisabled(); await expect(draft).toHaveValue('');
  await expect(create.getByRole('status')).toHaveText('建好后，直接添加笔记、文档或参考图。');
  await shot('03b-start-with-materials');
  await create.getByRole('button', { name: '创建小说', exact: true }).click();
  await expect(page.getByRole('heading', { name: '从材料开始的新书', exact: true })).toBeVisible();
  await expect(library()).toBeVisible();
  const fromMaterials = store.listProjects().find(item => item.title === '从材料开始的新书');
  assert.equal(fromMaterials.brief, '根据我稍后添加的创作材料提出故事方向、人物世界与全书结构；保留未定事项，按材料用途区分明确要求、想法和参考。');
  assert.equal(store.listJobs(fromMaterials.id).length, 0); assert.equal(store.listBillingRequests({ projectId: fromMaterials.id }).summary.totalRequests, 0);
  await shot('04-create-from-materials'); checks.push('Actual empty-brief material-first creation shows its explicit default request, creates no model call and offers an overview library entry');

  const conflictProject = store.createProject({ title: '需要取舍的红信', brief: '保留冲突来源，先取舍再构思。', genres: ['悬疑'] });
  const conflictText = '𠮷必须携带红信，也绝不能持有红信。';
  const conflictMaterial = store.saveMaterial(conflictProject.id, input('矛盾要求.txt', conflictText, { purpose: 'requirement', selected: true }));
  const job = store.createJob(conflictProject.id, 1), lease = store.claimJob(conflictProject.id, job.id), before = store.getJobCreation(conflictProject.id, job.id).state;
  const attempted = store.beginMaterialIntake(lease, { revision: before.revision, hash: before.hash }).state, intakeContext = store.getMaterialIntakeContext(lease);
  const span = intakeContext.creation.workItem.spans[0], read = store.readCreationMaterial(lease, intakeContext.materialScope.id, 'all-original', { kind: 'text', source: span.source, offset: span.start, limit: span.end - span.start });
  store.submitMaterialIntake(lease, { revision: attempted.revision, hash: attempted.hash }, intakeContext.materialScope.id, {
    workItemId: intakeContext.creation.workItem.id, disposition: 'use', summary: '携带与禁止持有相互矛盾，需要本人取舍。', reason: '保留原始要求，不自行覆盖。', facts: [],
    conflicts: [{ key: 'red-letter', description: '必须持信与禁止持信无法同时满足。', hard: true }],
    sourceUses: [{ readId: read.id, source: read.result.source, textHash: read.result.textHash, start: read.result.start, end: read.result.end, quote: read.result.text, path: '/conflicts/0/description' }],
  });
  store.pauseJob(conflictProject.id, job.id);
  store.saveMaterial(conflictProject.id, input('矛盾要求.txt', '后来的材料已经换成蓝信。', { materialId: conflictMaterial.materialId, expected: sourceRef(conflictMaterial), selected: true, purpose: 'requirement' }));
  await page.reload(); await openProject(page, conflictProject.title, 0);
  await projectSection(page, '规划');
  const intake = page.getByRole('region', { name: '材料整理与来源', exact: true });
  await expect(intake.getByRole('heading', { name: '材料整理 · 1/1 批已保存', exact: true })).toBeVisible();
  await intake.getByText('第 1 批 · 整理为设计参考', { exact: true }).click(); await intake.getByText('核对原材料引用 · 1 处', { exact: true }).click();
  await intake.getByRole('button', { name: '查看原文', exact: true }).click();
  await expect(intake.locator('pre.creation-sample')).toHaveText(conflictText); await expect(intake.locator('blockquote footer')).toContainText('版本 1');
  await expect(intake.locator('pre.creation-sample')).not.toContainText('蓝信');
  await intake.getByRole('button', { name: '处理这项冲突', exact: true }).click();
  await intake.getByLabel('冲突处理决定', { exact: true }).fill('开篇携带红信，交付后不得再次持有。'); await intake.getByLabel('冲突处理理由', { exact: true }).fill('把两项要求限定到不同阶段，并保留原文供核对。');
  await intake.getByRole('button', { name: '保存取舍', exact: true }).click();
  await expect(intake.getByText('已决定：开篇携带红信，交付后不得再次持有。（把两项要求限定到不同阶段，并保留原文供核对。）', { exact: true })).toBeVisible();
  assert.equal(store.getJobCreation(conflictProject.id, job.id).state.intake.conflicts[0].resolution.decision, '开篇携带红信，交付后不得再次持有。');
  assert.equal(store.getJob(conflictProject.id, job.id).status, 'paused'); assert.equal(store.listBillingRequests({ projectId: conflictProject.id }).summary.totalRequests, 0);
  await shot('05-intake-reference-and-resolution'); checks.push('Planning reads an exact historical Unicode source despite a newer head; paused hard conflict resolution persists through real HTTP without starting the writer');

  assert.equal(await page.locator('vite-error-overlay, nextjs-portal').count(), 0); assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []); assert.equal(expectedHTTPFailures.length, 1);
  const result = { date: new Date().toISOString(), baseURL: app.url, browser: 'Microsoft Edge / Playwright; Browser plugin not available', viewports: ['1536x1024', '390x844'], checks, errors, warnings, external, expectedHTTPFailures, output,
    boundary: 'Real local HTTP, parser and SQLite with original synthetic text; no user files, live credentials, model extraction or image capability tested.' };
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result, null, 2));
} catch (error) { await shot('failure').catch(() => {}); console.error(`UI evidence: ${output}`); throw error; }
finally { await browser.close(); await app.close(); connections.close(); store.close(); }
