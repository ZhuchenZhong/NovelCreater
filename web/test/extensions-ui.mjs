import { openProject, projectSection, globalPage as switchGlobal } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chromium, expect } from '@playwright/test';
import { startWorkbench } from '../../dist/app/server.js';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { ExtensionHost } from '../../dist/app/extension-host.js';
import { ExtensionSecretStore } from '../../dist/app/extension-secrets.js';
import { hashText } from '../../dist/core/domain.js';

// Browser plugin not available. Compiled React, real same-origin API, production broker and actual stdio MCP.
// Flow: import/inspect -> discover/select -> bind novel -> inspect actual calls and pinned older versions.
const output = resolve(process.env.NOVEL_UI_OUTPUT ?? '../.test-runs/extensions-browser');
await mkdir(output, { recursive: true });
const scratch = await mkdtemp(join(output, 'input-')), skillDirectory = join(scratch, 'ui-method');
await mkdir(join(skillDirectory, 'references'), { recursive: true });
const markdown = version => `---\nname: ui-fiction-method\ndescription: 界面验证用原创场景方法。\nmetadata:\n  version: "${version}"\n---\n# 第${version}版方法\n先核对人物的选择。[参考](references/example.md)\n`;
await writeFile(join(skillDirectory, 'SKILL.md'), markdown('一'));
await writeFile(join(skillDirectory, 'references', 'example.md'), '参考材料：甲😀乙。此文件须按需读取。');
const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:'), secrets = new ExtensionSecretStore(':memory:');
const extensions = new ExtensionHost(store, secrets); extensions.initializeBuiltins();
const project = store.createProject({ title: '雨后书店与旧路牌', brief: '方法与资料界面验证。所有素材来自本机测试，不调用真实模型。', genres: ['悬疑', '现实'] });
const secondProject = store.createProject({ title: '山海之外', brief: '切换小说应显示其自己的方法选择。', genres: ['奇幻'] });
const app = await startWorkbench({ store, connections, extensions, webRoot: resolve('dist'), port: 0, allowFixture: true });
let hangingRequests = 0; const hangingSockets = new Set();
const hanging = createServer(request => { hangingRequests++; request.resume(); });
hanging.on('connection', socket => { hangingSockets.add(socket); socket.on('close', () => hangingSockets.delete(socket)); });
await new Promise(resolve => hanging.listen(0, '127.0.0.1', resolve));
const hangingUrl = `http://127.0.0.1:${hanging.address().port}/mcp`;
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, acceptDownloads: true, reducedMotion: 'reduce' });
const page = await context.newPage(), errors = [], warnings = [], external = [], failedResponses = [], screenshots = [], checks = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => { if (event.type() === 'error') errors.push(event.text()); if (event.type() === 'warning') warnings.push(event.text()); });
context.on('request', request => { const url = new URL(request.url()); if (['http:', 'https:'].includes(url.protocol) && url.hostname !== '127.0.0.1') external.push(request.url()); });
page.on('response', response => { if (response.status() >= 400) failedResponses.push({ status: response.status(), url: response.url() }); });
async function shot(name) { const path = resolve(output, `${name}.png`); await page.screenshot({ path, fullPage: !(await page.getByRole('dialog').count()) }); screenshots.push(path); }
async function modalFits(dialog) {
  assert.equal(await dialog.evaluate(element => { const box = element.getBoundingClientRect(); return element.matches(':modal') && box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight + 1 && box.right <= innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1; }), true, 'native modal blocks background and stays within the viewport');
}
async function globalPage() {
  await switchGlobal(page, '方法与资料');
  await expect(page.getByRole('heading', { name: '方法与资料', exact: true })).toBeVisible();
}
async function projectPage(target = project) {
  await openProject(page, target.title);
  await expect(page.locator('.breadcrumb')).toContainText(target.title);
}
try {
  await page.goto(app.url);
  await expect(page).toHaveTitle('NovelCreater · 小说工作台');
  assert.equal(new URL(page.url()).hostname, '127.0.0.1');
  await globalPage();
  await expect(page.locator('.extension-card')).toHaveCount(6);
  assert.ok((await page.locator('main').innerText()).length > 300);
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  checks.push('page identity, six builtins, meaningful content, no framework overlay');

  await page.getByRole('button', { name: '导入方法', exact: true }).click();
  let dialog = page.getByRole('dialog', { name: '导入写作方法' });
  await modalFits(dialog);
  await dialog.getByLabel('选择 SKILL.md', { exact: true }).setInputFiles({ name: 'SKILL.md', mimeType: 'text/markdown', buffer: Buffer.from([0xff, 0xfe]) });
  await expect(dialog.getByRole('alert')).toContainText('不是有效的 UTF-8');
  await expect(dialog.getByRole('button', { name: '保存方法包' })).toBeDisabled();
  await dialog.getByLabel('选择方法目录', { exact: true }).setInputFiles(skillDirectory);
  await expect(dialog.locator('.extension-text-preview')).toContainText('第 一'.replace(' ', ''));
  await dialog.getByLabel('导入预览文件', { exact: true }).selectOption('references/example.md');
  await expect(dialog.locator('.extension-text-preview')).toContainText('甲😀乙');
  await expect(dialog.getByLabel('为新任务启用此方法')).not.toBeChecked();
  await shot('desktop-skill-import');
  await dialog.getByRole('button', { name: '保存方法包', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const installed = store.listSkills().find(item => item.version.name === 'ui-fiction-method'); assert.ok(installed); assert.equal(installed.enabled, false);
  let card = page.locator(`[data-skill-id="${installed.id}"]`);
  await card.getByRole('button', { name: '启用', exact: true }).click();
  await expect(card).toContainText('已启用');
  await card.getByRole('button', { name: '查看内容', exact: true }).click();
  dialog = page.getByRole('dialog', { name: '方法内容' });
  await dialog.getByLabel('方法文件', { exact: true }).selectOption('references/example.md');
  await expect(dialog.locator('.extension-text-preview')).toContainText('甲😀乙');
  const downloading = page.waitForEvent('download'); await dialog.getByRole('button', { name: '导出方法包', exact: true }).click();
  const download = await downloading, archivePath = join(scratch, download.suggestedFilename()); await download.saveAs(archivePath);
  const members = execFileSync('tar', ['-tf', archivePath], { encoding: 'utf8' });
  assert.match(members, /ui-fiction-method\/SKILL.md/u); assert.match(members, /references\/example.md/u);
  assert.equal(execFileSync('tar', ['-xOf', archivePath, 'ui-fiction-method/SKILL.md'], { encoding: 'utf8' }), markdown('一'));
  await dialog.getByRole('button', { name: '关闭方法内容', exact: true }).click();
  checks.push('fatal UTF-8 rejection, directory preview, disabled import, enable, full-file inspection and independently verified ZIP export');

  await page.getByRole('button', { name: '添加资料连接', exact: true }).click();
  dialog = page.getByRole('dialog', { name: '添加资料连接' });
  await dialog.getByLabel('资料连接名称', { exact: true }).fill('本机查证资料');
  await dialog.getByLabel('资料连接方式', { exact: true }).selectOption('stdio');
  await expect(dialog).toContainText('发现工具时会启动下方程序');
  await dialog.getByLabel('资料程序', { exact: true }).fill(process.execPath);
  await dialog.getByLabel('资料启动参数', { exact: true }).fill(JSON.stringify([resolve('../test/fixtures/mcp-server.mjs')]));
  await dialog.getByRole('button', { name: '连接并发现工具', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: '选择允许使用的工具' })).toBeVisible({ timeout: 20000 });
  await expect(dialog.getByLabel('search_notes', { exact: true })).not.toBeChecked();
  await expect(dialog.getByRole('button', { name: '保存资料连接' })).toBeDisabled();
  await dialog.getByLabel('search_notes', { exact: true }).check();
  await dialog.getByLabel('tool_error', { exact: true }).check();
  await dialog.getByLabel('为新任务启用此连接').check();
  await modalFits(dialog);
  await dialog.locator('.discovered-tools').scrollIntoViewIfNeeded();
  await shot('desktop-mcp-discovery');
  await dialog.getByRole('button', { name: '保存资料连接', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const server = store.listMcpServers()[0]; assert.deepEqual(server.version.tools.map(tool => tool.name), ['search_notes', 'tool_error']);
  checks.push('actual stdio discovery, zero tools selected by default, explicit allowed-tool installation');

  await page.getByRole('button', { name: '添加资料连接', exact: true }).click();
  dialog = page.getByRole('dialog', { name: '添加资料连接' });
  await dialog.getByLabel('资料连接名称', { exact: true }).fill('取消中的连接');
  await dialog.getByLabel('资料服务地址', { exact: true }).fill(hangingUrl);
  await dialog.getByRole('button', { name: '连接并发现工具', exact: true }).click();
  await expect.poll(() => hangingRequests).toBeGreaterThan(0);
  await dialog.getByRole('button', { name: '取消发现', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('已取消发现');
  await expect(dialog.getByRole('button', { name: '保存资料连接' })).toBeDisabled();
  await dialog.getByRole('button', { name: '关闭添加资料连接', exact: true }).click();
  checks.push('HTTP discovery cancellation aborts live connection without creating an installation');

  await projectPage();
  await projectSection(page, '方法与资料');
  await page.getByLabel('使用全局已启用的方法与连接').uncheck();
  for (const checkbox of await page.locator('.project-extensions fieldset input[type=checkbox]').all()) if (await checkbox.isChecked()) await checkbox.uncheck();
  await page.getByLabel(/ui-fiction-method/).check();
  await page.getByLabel(/本机查证资料/).check();
  await page.locator('.extension-limits summary').click();
  await page.getByLabel('资料调用次数上限', { exact: true }).fill('200001');
  await page.getByRole('button', { name: '保存小说方法选择', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('1–100000');
  await page.getByLabel('资料调用次数上限', { exact: true }).fill('40');
  await page.getByLabel('累计资料上限', { exact: true }).fill('3');
  await page.getByRole('button', { name: '保存小说方法选择', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('已有任务的版本不变');
  assert.deepEqual(store.getProjectExtensions(project.id).skillIds, [installed.id]);
  assert.deepEqual(store.getProjectExtensions(project.id).serverIds, [server.id]);
  assert.deepEqual(store.getProjectExtensions(project.id).limits, { maxCalls: 40, maxResultBytes: 65536, maxTotalResultBytes: 3145728 });
  await shot('desktop-project-selection');
  checks.push('project-specific selection and editable limits persist; invalid limits rejected before API request');

  await projectPage(secondProject); await projectSection(page, '方法与资料');
  await expect(page.getByLabel('使用全局已启用的方法与连接')).toBeChecked();
  await page.locator('.extension-limits summary').click();
  await expect(page.getByLabel('资料调用次数上限', { exact: true })).toHaveValue('10000');
  await expect(page.getByLabel('资料调用次数上限', { exact: true })).toBeDisabled();
  await projectPage(); await projectSection(page, '方法与资料');
  await expect(page.getByLabel('使用全局已启用的方法与连接')).not.toBeChecked();
  await page.locator('.extension-limits summary').click();
  await expect(page.getByLabel('资料调用次数上限', { exact: true })).toHaveValue('40');
  checks.push('switching projects clears previous selection and restores each novel’s limits');

  const job = store.createJob(project.id, 1, { planningMode: 'legacy', connectionId: 'fixture' });
  const lease = store.claimJob(project.id, job.id), broker = extensions.factory(lease);
  const op = { operationId: randomUUID(), operation: 'draft', chapter: 1, contextHash: hashText('UI integration bounded context') };
  const signal = new AbortController().signal;
  const invoke = (name, args) => broker.execute(op, randomUUID(), name, args, signal);
  assert.notEqual((await invoke('read_skill', { skillId: installed.id })).isError, true);
  assert.notEqual((await invoke('read_skill_resource', { skillId: installed.id, path: 'references/example.md' })).isError, true);
  assert.notEqual((await invoke('call_research', { serverId: server.id, toolName: 'search_notes', arguments: { query: '资料分页:' + 'x'.repeat(7000) } })).isError, true);
  assert.equal((await invoke('call_research', { serverId: server.id, toolName: 'tool_error', arguments: {} })).isError, true);
  store.pauseJob(project.id, job.id, 'UI audit fixture paused after actual extension calls');
  assert.equal(store.listExtensionCalls(project.id, job.id).length, 4);
  assert.deepEqual(store.getCanon(project.id).entries, []);

  await globalPage(); card = page.locator(`[data-skill-id="${installed.id}"]`);
  await card.getByRole('button', { name: '导入新版', exact: true }).click();
  dialog = page.getByRole('dialog', { name: '导入方法新版' });
  await dialog.getByLabel('选择 SKILL.md', { exact: true }).setInputFiles({ name: 'SKILL.md', mimeType: 'text/markdown', buffer: Buffer.from(markdown('二')) });
  await dialog.getByRole('button', { name: '保存方法新版', exact: true }).click(); await expect(dialog).toHaveCount(0);
  assert.notEqual(store.getSkill(installed.id).currentVersionId, installed.currentVersionId);
  assert.equal(store.getJobExtensions(project.id, job.id).skills[0].id, installed.currentVersionId);
  checks.push('updating installed method uses CAS and preserves the existing job version');

  await projectPage(); await projectSection(page, '任务');
  const history = page.getByRole('region', { name: '方法与外部资料使用记录' });
  await expect(history.locator('.extension-call-list li')).toHaveCount(4);
  await history.locator('.extension-snapshot summary').click();
  await expect(history.locator('.extension-snapshot')).toContainText(installed.version.hash.slice(0, 10));
  await expect(history).toContainText('未成功');
  const researchRow = history.locator('li').filter({ hasText: 'search_notes' });
  await researchRow.getByRole('button', { name: '查看返回材料', exact: true }).click();
  await expect(history.locator('.extension-artifact pre')).toContainText('资料分页');
  await expect(history.getByRole('button', { name: '下一页材料', exact: true })).toBeEnabled();
  await history.getByRole('button', { name: '下一页材料', exact: true }).click();
  await expect(history.locator('.extension-artifact > small')).toContainText('12001');
  await shot('desktop-extension-audit');
  checks.push('four real broker calls, failed tool shown honestly, pinned snapshot and research artifact pagination');

  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await shot('mobile-extension-audit');

  store.cancelJob(project.id, job.id);
  await projectSection(page, '方法与资料');
  await page.locator('.extension-limits summary').click();
  await page.getByLabel('资料调用次数上限', { exact: true }).fill('60');
  await page.getByRole('button', { name: '保存小说方法选择', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('已保存');
  assert.equal(store.getJobExtensions(project.id, job.id).limits.maxCalls, 40);
  const nextJob = store.createJob(project.id, 1, { planningMode: 'legacy', connectionId: 'fixture' }); store.pauseJob(project.id, nextJob.id);
  await projectSection(page, '任务');
  await expect(page.locator(`[data-job-id="${nextJob.id}"]`)).toBeVisible();
  await page.locator(`[data-job-id="${nextJob.id}"]`).click();
  await expect(history).toContainText('尚无实际读取记录');
  await expect(history.locator('.extension-artifact')).toHaveCount(0);
  await page.locator(`[data-job-id="${job.id}"]`).click();
  await expect(history.locator('.extension-call-list li')).toHaveCount(4);
  await expect(history.locator('.extension-artifact')).toHaveCount(0);
  checks.push('switching jobs clears previous artifact and call records before showing the selected job');

  store.resumeJob(project.id, nextJob.id);
  const nextBroker = extensions.factory(store.claimJob(project.id, nextJob.id));
  for (let index = 0; index < 51; index++) assert.notEqual((await nextBroker.execute({ ...op, operationId: randomUUID() }, randomUUID(), 'read_skill', { skillId: installed.id }, signal)).isError, true);
  store.pauseJob(project.id, nextJob.id);
  await page.locator(`[data-job-id="${nextJob.id}"]`).click();
  await expect(history.locator('.extension-call-list li')).toHaveCount(50);
  await history.getByRole('button', { name: '加载更早记录', exact: true }).click();
  await expect(history.locator('.extension-call-list li')).toHaveCount(51);
  await expect(history.getByRole('button', { name: '加载更早记录', exact: true })).toHaveCount(0);
  checks.push('51 actual later-job reads paginate without duplicate calls; adjusted limit applies only to the new job');

  await globalPage();
  await page.locator(`[data-server-id="${server.id}"]`).getByRole('button', { name: '编辑连接', exact: true }).click();
  dialog = page.getByRole('dialog', { name: '编辑资料连接' });
  await expect(dialog.getByLabel('资料凭据处理', { exact: true })).toHaveValue('');
  await dialog.getByLabel('资料凭据处理', { exact: true }).selectOption('keep');
  await dialog.getByLabel('资料程序', { exact: true }).fill(process.execPath + ' ');
  await expect(dialog.getByLabel('资料凭据处理', { exact: true })).toHaveValue('');
  await dialog.getByLabel('资料凭据处理', { exact: true }).selectOption('none');
  await dialog.getByRole('button', { name: '连接并发现工具', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: '选择允许使用的工具' })).toBeVisible({ timeout: 20000 });
  await modalFits(dialog);
  await dialog.locator('.extension-modal-body').evaluate(element => { element.scrollTop = 0; });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await shot('mobile-mcp-editor');
  await dialog.getByLabel('search_notes', { exact: true }).check();
  await dialog.getByRole('button', { name: '保存资料连接', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  assert.deepEqual(store.getMcpServer(server.id).version.tools.map(tool => tool.name), ['search_notes']);
  assert.notEqual(store.getMcpServer(server.id).currentVersionId, server.currentVersionId);
  assert.equal(store.getJobExtensions(project.id, job.id).servers[0].id, server.currentVersionId);
  const serverCard = page.locator(`[data-server-id="${server.id}"]`);
  await serverCard.getByRole('button', { name: '禁用', exact: true }).click(); await expect(serverCard).toContainText('已禁用');
  await serverCard.getByRole('button', { name: '启用', exact: true }).click(); await expect(serverCard).toContainText('已启用');
  await page.reload(); await globalPage();
  await expect(page.locator(`[data-skill-id="${installed.id}"]`)).toContainText('已启用');
  checks.push('mobile native modal, explicit credential choice reset, edited MCP version pinned separately, enable/disable and catalog persisted after reload');

  await page.getByRole('button', { name: '导入方法', exact: true }).click();
  dialog = page.getByRole('dialog', { name: '导入写作方法' });
  await dialog.getByLabel('选择 SKILL.md', { exact: true }).setInputFiles({ name: 'SKILL.md', mimeType: 'text/markdown', buffer: Buffer.from(markdown('同名').replace('界面验证用原创场景方法。', '同名方法的另一份原创说明。')) });
  await dialog.getByRole('button', { name: '保存方法包', exact: true }).click(); await expect(dialog).toHaveCount(0);
  const duplicate = store.listSkills().find(item => item.id !== installed.id && item.version.name === 'ui-fiction-method'); assert.ok(duplicate); assert.equal(duplicate.enabled, false);
  await page.locator(`[data-skill-id="${duplicate.id}"]`).getByRole('button', { name: '启用', exact: true }).click();
  await expect(page.locator(`[data-skill-id="${duplicate.id}"]`)).toContainText('已启用');
  await projectPage(); await projectSection(page, '方法与资料');
  const originalChoice = page.locator(`.project-extensions [data-skill-id="${installed.id}"] input`), duplicateChoice = page.locator(`.project-extensions [data-skill-id="${duplicate.id}"] input`);
  await expect(originalChoice).toBeChecked(); await duplicateChoice.check(); await expect(originalChoice).not.toBeChecked();
  await expect(page.getByRole('status')).toContainText('已替换同名方法');
  await page.getByRole('button', { name: '保存小说方法选择', exact: true }).click(); await expect(page.getByRole('status')).toContainText('已保存');
  assert.deepEqual(store.getProjectExtensions(project.id).skillIds, [duplicate.id]);
  assert.equal(store.getJobExtensions(project.id, job.id).skills[0].id, installed.currentVersionId);
  checks.push('same-name independent installation stays disabled until enabled; project checkbox explicitly replaces the prior choice without changing pinned jobs');
  assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []); assert.deepEqual(failedResponses, []);
  const report = { passed: true, browser: browser.version(), browserFallback: 'Browser plugin not available', url: app.url,
    viewports: [{ width: 1536, height: 1024 }, { width: 390, height: 844 }], checks, errors, warnings, external, failedResponses, screenshots,
    actualBrokerCalls: 55, actualStdioResearchCalls: 2, realModelRequests: 0, createdAt: new Date().toISOString() };
  await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
} catch (error) { await shot('failure'); throw error; }
finally { await context.close(); await browser.close(); await app.close(); await extensions.close(); connections.close(); secrets.close(); store.close(); for (const socket of hangingSockets) socket.destroy(); await new Promise(resolve => hanging.close(resolve)); }
