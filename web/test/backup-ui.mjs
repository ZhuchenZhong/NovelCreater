import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { decodeBackupBlockFile } from '../../dist/backup/block-codec.js';
import { chromium, expect } from '@playwright/test';
import { openProject, globalPage, projectSection, chooseChapter, showAgent, openNavigator } from './workspace-navigation.mjs';
import { startWorkbench } from '../../dist/app/server.js';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { ExtensionSecretStore } from '../../dist/app/extension-secrets.js';
import { ExtensionHost } from '../../dist/app/extension-host.js';
import { ChapterWorker } from '../../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { hashText } from '../../dist/core/domain.js';
import { confirmUnboundActors } from '../../test/helpers/confirm-unbound-actors.mjs';

// Browser plugin not available. Real compiled React, same-origin API, two independent stores,
// production backup/broker code and actual stdio MCP. Literary generation is a scripted fixture.
const output = resolve(process.env.NOVEL_UI_OUTPUT ?? '../.test-runs/backup-browser');
await mkdir(output, { recursive: true }); const scratch = await mkdtemp(join(output, 'input-'));
const source = new NovelStore(':memory:'), sourceSecrets = new ExtensionSecretStore(':memory:'), sourceExtensions = new ExtensionHost(source, sourceSecrets);
const novel = source.createProject({ title: '渡口旧信的完整备份', genres: ['悬疑', '历史'], brief: '备份专项：版本与私人方法随小说迁移，账号和执行连接留在本机。' });
const originalJob = source.createJob(novel.id, 2, { connectionId: 'fixture' });
await new ChapterWorker(source, new FixtureProvider()).run(novel.id, originalJob.id);
assert.equal(source.getJob(novel.id, originalJob.id).status, 'completed');
const original = source.getAcceptedChapter(novel.id, 2);
const privateSkill = source.installSkill({ files: { 'SKILL.md': '---\nname: private-backup-method\ndescription: 仅随历史任务迁移的原创方法。\n---\n读者尚未知晓旧信的来处。', 'references/notes.md': '甲😀乙；私人连续性材料。' }, enabled: true });
const transport = { type: 'stdio', command: process.execPath, args: [resolve('../test/fixtures/mcp-server.mjs')] };
const discovered = await sourceExtensions.discover({ displayName: '历史查证连接', transport }, new AbortController().signal);
const sourceServer = await sourceExtensions.install(discovered.discoveryId, ['search_notes'], true);
source.setProjectExtensions(novel.id, { skillIds: [privateSkill.id], serverIds: [sourceServer.id] });
const pendingJob = source.createJob(novel.id, 1, { connectionId: 'fixture', planningMode: 'legacy' });
const lease = source.claimJob(novel.id, pendingJob.id), broker = sourceExtensions.factory(lease);
const operation = { operationId: randomUUID(), operation: 'draft', chapter: 3, contextHash: hashText('backup browser verification') }, signal = new AbortController().signal;
assert.notEqual((await broker.execute(operation, randomUUID(), 'read_skill', { skillId: privateSkill.id }, signal)).isError, true);
assert.notEqual((await broker.execute(operation, randomUUID(), 'call_research', { serverId: sourceServer.id, toolName: 'search_notes', arguments: { query: '跨环境保留的原始查证材料' } }, signal)).isError, true);
const currentProject = source.getProject(novel.id);
confirmUnboundActors(source, lease);
const frozen = source.compileChapterContext(lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } });
assert.equal(frozen.ready, true);
const rawCandidate = source.saveCandidate(lease, { contextId: frozen.id, text: '尚未获接受的第三章原始候选。', baseCanonRevision: currentProject.canonRevision, policyHash: currentProject.policyHash });
const rawBinding = { projectId: novel.id, candidateId: rawCandidate.id, textHash: rawCandidate.textHash, baseCanonRevision: rawCandidate.baseCanonRevision, policyHash: rawCandidate.policyHash, status: 'pass' };
// recordCheck intentionally preserves incomplete observations. They never win acceptance.
source.recordCheck(lease, { ...rawBinding, kind: 'state', issues: [null], proposedDelta: {}, summary: '原始变更结构不完整，保留核查。' });
source.recordCheck(lease, { ...rawBinding, kind: 'continuity', issues: [{ code: 'RAW_MISSING_EVIDENCE', severity: 'major', message: '原始意见缺少依据数组。', evidence: null }], summary: '原始证据数组缺失。' });
source.recordCheck(lease, { ...rawBinding, kind: 'style', issues: [{ code: 'RAW_BAD_SPAN', severity: 'minor', message: '原始依据含空条目。', evidence: [null, { revisionId: 5, quote: {}, start: -1, end: 0 }] }], summary: '原始证据条目不可展示。' });
const rawReports = source.getChecks(novel.id, rawCandidate.id);
source.pauseJob(novel.id, pendingJob.id);
const portable = source.exportProjectBackup(novel.id), backupFile = join(scratch, '渡口.novelbackup.json'); await writeFile(backupFile, portable);
source.inspectProjectBackup(portable);

const store = new NovelStore(join(scratch, 'destination.sqlite')), connections = new ConnectionStore(':memory:'), secrets = new ExtensionSecretStore(':memory:'), extensions = new ExtensionHost(store, secrets);
extensions.initializeBuiltins();
const neighbour = store.createProject({ title: '留在本机的另一部小说', genres: ['现实'], brief: '备份导入不得覆盖这部小说或全局安装。' });
const localServer = store.upsertMcpServer({ displayName: '本机明确授权的查证连接', transport, tools: sourceServer.version.tools, enabled: true });
const globalSkills = store.listSkills().map(item => item.id), globalServers = store.listMcpServers().map(item => item.id);
const app = await startWorkbench({ store, connections, extensions, webRoot: resolve('dist'), port: 0, allowFixture: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, acceptDownloads: true, reducedMotion: 'reduce' });
const page = await context.newPage(), errors = [], warnings = [], external = [], failedResponses = [], expectedRejections = [], screenshots = [], checks = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => {
  if (event.type() === 'error') {
    const url = event.location().url;
    if (event.text().startsWith('Failed to load resource:') && /\/api\/backups\/(inspect|import)$/u.test(url)) expectedRejections.push({ console: event.text(), url });
    else errors.push(event.text());
  }
  if (event.type() === 'warning') warnings.push(event.text());
});
context.on('request', request => { const url = new URL(request.url()); if (['http:', 'https:'].includes(url.protocol) && url.hostname !== '127.0.0.1') external.push(request.url()); });
page.on('response', response => { if (response.status() >= 400) { const record = { status: response.status(), url: response.url() }; if (response.status() < 500 && /\/api\/backups\/(inspect|import)$/u.test(record.url)) expectedRejections.push(record); else failedResponses.push(record); } });
async function shot(name) { const path = resolve(output, `${name}.png`); await page.screenshot({ path, fullPage: !(await page.getByRole('dialog').count()) }); screenshots.push(path); }
async function modalFits(dialog) { assert.equal(await dialog.evaluate(element => { const box = element.getBoundingClientRect(); return element.matches(':modal') && box.left >= 0 && box.top >= 0 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1 && element.scrollWidth <= element.clientWidth + 1; }), true); }
async function openImport() {
  await globalPage(page, '我的小说');
  await page.locator('.shelf-actions').getByRole('button', { name: '导入备份', exact: true }).click();
  return page.getByRole('dialog', { name: '导入小说备份', exact: true });
}
async function inspect(dialog) { await dialog.getByLabel('选择小说备份', { exact: true }).setInputFiles(backupFile); await expect(dialog.getByRole('region', { name: '备份预览' })).toBeVisible(); }
async function openBackups() { await openNavigator(page); await page.locator('.navigator-footer').getByRole('button', { name: '备份与归档', exact: true }).click(); return page.getByRole('dialog', { name: '备份与归档', exact: true }); }
async function manuscript(text) { await chooseChapter(page, 2); await expect(page.locator('.reading-pane .prose')).toHaveText(text); }
async function delayRealInspectionResponse() {
  let reveal, ready, fail, finished;
  const gate = new Promise(resolve => { reveal = resolve; }), responseReady = new Promise((resolve, reject) => { ready = resolve; fail = reject; });
  const complete = new Promise(resolve => { finished = resolve; });
  await page.route('**/api/backups/inspect', async route => {
    try {
      // The production server receives and validates the real file. Only delivery
      // to the browser is delayed, reproducing a lost response after ticket creation.
      const response = await route.fetch(), id = route.request().headers()['x-novel-inspection'];
      assert.equal(response.status(), 200); assert.match(id, /^[0-9a-f-]{36}$/u);
      assert.equal((await response.json()).inspectionId, id); ready(id);
      await gate; await route.fulfill({ response });
    } catch (error) { fail(error); throw error; } finally { finished(); }
  }, { times: 1 });
  return { responseReady, release: async () => { reveal(); await complete; } };
}
try {
  await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台');
  await openProject(page, neighbour.title, 0);
  await expect(page.getByRole('heading', { name: neighbour.title, exact: true })).toBeVisible();
  let dialog = await openImport(); await modalFits(dialog);
  await dialog.getByLabel('选择小说备份', { exact: true }).setInputFiles({ name: 'broken.novelbackup.json', mimeType: 'application/json', buffer: Buffer.from('{"broken":true}') });
  await expect(dialog.getByRole('alert')).toContainText('备份文件无效'); await expect(dialog.getByRole('button', { name: '导入小说', exact: true })).toBeDisabled();
  assert.equal(store.listProjects().length, 1);
  await inspect(dialog); await expect(dialog).toContainText(novel.title); await shot('desktop-backup-preview');
  await dialog.getByRole('button', { name: '取消', exact: true }).click(); await expect(dialog).toHaveCount(0); assert.equal(store.listProjects().length, 1);
  checks.push('damaged archive rejected, validated preview cancelled without project writes');

  for (const cancel of ['button', 'close', 'replace']) {
    dialog = await openImport(); const delayed = await delayRealInspectionResponse();
    await dialog.getByLabel('选择小说备份', { exact: true }).setInputFiles(backupFile);
    const id = await delayed.responseReady;
    await expect(dialog.getByRole('region', { name: '备份预览' })).toHaveCount(0);
    const deleted = page.waitForResponse(response => response.request().method() === 'DELETE' && response.url().endsWith(`/backups/inspections/${id}`));
    if (cancel === 'button') await dialog.getByRole('button', { name: '取消检查', exact: true }).click();
    else if (cancel === 'close') await dialog.getByRole('button', { name: '关闭导入小说备份', exact: true }).click();
    else await dialog.getByLabel('选择小说备份', { exact: true }).setInputFiles({ name: '再次选择.novelbackup.json', mimeType: 'application/json', buffer: Buffer.from(portable) });
    assert.equal((await deleted).status(), 200); await delayed.release();
    if (cancel === 'button') await expect(dialog.getByRole('alert')).toContainText('已取消检查');
    if (cancel === 'replace') {
      await expect(dialog.getByRole('region', { name: '备份预览' })).toBeVisible();
      await expect(dialog.getByRole('button', { name: '导入小说', exact: true })).toBeEnabled();
    }
    if (cancel !== 'close') await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(dialog).toHaveCount(0); assert.equal(store.listProjects().length, 1);
  }
  checks.push('cancel, unmount and replacement delete client-known inspection IDs before preview delivery; repeated lost responses do not exhaust the two-ticket limit or clear the newer preview');

  dialog = await openImport(); await inspect(dialog); await dialog.getByRole('button', { name: '导入小说', exact: true }).click(); await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading', { name: novel.title, exact: true })).toBeVisible();
  await showAgent(page, 'tasks');
  await expect(page.getByRole('button', { name: '连接模型与资料', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '继续任务', exact: true })).toHaveCount(0);
  assert.equal(store.getJob(novel.id, pendingJob.id).status, 'paused'); assert.equal(store.getJobConnectionId(novel.id, pendingJob.id), null);
  assert.deepEqual(store.listSkills().map(item => item.id), globalSkills); assert.deepEqual(store.listMcpServers().map(item => item.id), globalServers);
  assert.equal(store.getProject(neighbour.id).brief, neighbour.brief); assert.equal(store.getAcceptedChapter(novel.id, 2).text, original.text);
  assert.equal(store.getAcceptedChapter(novel.id, 2).candidateId, original.candidateId);
  assert.equal(store.listExtensionCalls(novel.id, pendingJob.id).length, 2);
  await manuscript(original.text); checks.push('new-environment import preserves manuscript identity and actual audit, pauses tasks, clears model binding and leaves neighbour/global installations untouched');

  assert.deepEqual(store.getChecks(novel.id, rawCandidate.id), rawReports);
  await projectSection(page, '任务');
  const rawChecks = page.locator('.job-inspection .check-report');
  await expect(rawChecks).toHaveCount(3); await expect(page.locator('.job-inspection .check-pass')).toHaveCount(0);
  for (const report of rawReports) {
    const row = rawChecks.filter({ has: page.getByText(report.summary, { exact: true }) });
    await expect(row.locator('.check-status')).toHaveText('原始格式不完整');
    await row.getByText('查看原始数据', { exact: true }).click();
    assert.deepEqual(JSON.parse(await row.locator('pre').innerText()), report);
  }
  await shot('desktop-original-audit');
  await projectSection(page, '稿件');
  await page.getByRole('button', { name: '当前候选', exact: true }).click();
  await expect(page.locator('.candidate-prose .prose')).toHaveText(rawCandidate.text);
  await expect(page.locator('.checks-section .check-incomplete')).toHaveCount(3);
  await expect(page.locator('.checks-section .check-pass')).toHaveCount(0);
  await page.getByRole('button', { name: '正式稿件', exact: true }).click(); await manuscript(original.text);
  checks.push('actual malformed recordCheck observations survive backup unchanged, display as incomplete with readable original JSON in tasks and candidate view, and never show a passing badge');

  dialog = await openBackups(); const downloading = page.waitForEvent('download'); await dialog.getByRole('button', { name: '下载完整备份', exact: true }).click();
  const download = await downloading, downloaded = join(scratch, download.suggestedFilename()); await download.saveAs(downloaded);
  assert.match(download.suggestedFilename(), /\.novelbackup$/u);
  const downloadedBytes = await readFile(downloaded); const downloadedPreview = await source.inspectProjectBackupFile(downloaded, { scratchDirectory: scratch }); assert.equal(downloadedPreview.project.chapters, 2); assert.equal(downloadedPreview.format, 'novelcreater-project-v3');
  const checkCredentials = record => assert.equal(JSON.stringify(record).includes('credentialRef'), false);
  const decoded = await decodeBackupBlockFile(downloaded, { onHeader: checkCredentials, onRow: (table, row) => checkCredentials({ table, row }) });
  assert.equal(decoded.bytes, downloadedBytes.length);
  assert.equal(decoded.logicalBytes, downloadedPreview.logicalBytes);
  await dialog.getByRole('button', { name: '关闭备份与归档', exact: true }).click();
  checks.push('downloaded attachment is a complete valid structured archive, independently inspected by the other store');

  await page.getByRole('button', { name: '连接模型与资料', exact: true }).click();
  const reconnect = page.getByRole('form', { name: '恢复任务连接' });
  await expect(reconnect.getByLabel('恢复任务模型', { exact: true })).toHaveValue('');
  await expect(reconnect.getByLabel('恢复资料连接 历史查证连接', { exact: true })).toHaveValue('');
  await expect(reconnect.getByRole('button', { name: '保存连接，不立即写作', exact: true })).toBeDisabled();
  await reconnect.getByLabel('恢复任务模型', { exact: true }).selectOption('fixture');
  await reconnect.getByLabel('恢复资料连接 历史查证连接', { exact: true }).selectOption(localServer.id);
  await expect(reconnect.locator('.recovery-target')).toContainText(process.execPath); await shot('desktop-recovery-mapping');
  await reconnect.getByRole('button', { name: '保存连接，不立即写作', exact: true }).click();
  await expect(page.getByRole('button', { name: '继续任务', exact: true })).toBeVisible();
  assert.equal(store.getJob(novel.id, pendingJob.id).status, 'paused'); assert.equal(store.getJobRecovery(novel.id, pendingJob.id).needsConfiguration, false);
  assert.equal(store.getJobRecovery(novel.id, pendingJob.id).mcp[0].targetServerId, localServer.id);
  assert.equal(store.listExtensionCalls(novel.id, pendingJob.id).length, 2);
  store.resumeJob(novel.id, pendingJob.id); const reboundBroker = extensions.factory(store.claimJob(novel.id, pendingJob.id));
  const reviewOperation = { ...operation, operation: 'review', candidateId: rawCandidate.id, checkKind: 'continuity' };
  assert.notEqual((await reboundBroker.execute({ ...reviewOperation, operationId: randomUUID() }, randomUUID(), 'read_skill', { skillId: privateSkill.id }, signal)).isError, true);
  assert.notEqual((await reboundBroker.execute({ ...reviewOperation, operationId: randomUUID() }, randomUUID(), 'call_research', { serverId: sourceServer.id, toolName: 'search_notes', arguments: { query: '恢复后由明确匹配的本机连接查证' } }, signal)).isError, true);
  store.pauseJob(novel.id, pendingJob.id);
  checks.push('model and compatible MCP choices start empty; reconnect does not execute; production broker later reads private pinned method and invokes explicit local mapping');

  dialog = await openBackups(); await dialog.getByRole('button', { name: '暂停并归档', exact: true }).click(); await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '小说已归档', exact: true })).toBeVisible();
  await manuscript(original.text); await expect(page.getByRole('button', { name: '修订本章', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '版本记录', exact: true }).click(); await expect(page.locator('.version-list button')).toHaveCount(1);
  await projectSection(page, '方法与资料');
  await expect(page.getByRole('button', { name: '保存小说方法选择', exact: true })).toBeDisabled();
  assert.equal(store.getProjectArchiveState(novel.id).archived, true); await shot('desktop-archived-novel');
  await globalPage(page, '我的小说');
  const shelf = page.getByRole('region', { name: '小说书架', exact: true });
  await expect(shelf.getByRole('button', { name: `${neighbour.title} 0 章正式稿件`, exact: true })).toBeVisible();
  await expect(shelf.getByText(novel.title, { exact: true })).toHaveCount(0);
  await page.getByRole('navigation', { name: '工作区导航' }).getByRole('button', { name: '已归档', exact: true }).click();
  await expect(shelf.getByRole('heading', { name: '已归档', exact: true })).toBeVisible();
  await expect(shelf.getByText(neighbour.title, { exact: true })).toHaveCount(0);
  await shelf.getByRole('button', { name: `${novel.title} 2 章正式稿件`, exact: true }).click();
  await expect(page.getByRole('heading', { name: '小说已归档', exact: true })).toBeVisible();
  dialog = await openBackups(); await dialog.getByRole('button', { name: '取消归档', exact: true }).click(); await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '小说已归档', exact: true })).toHaveCount(0); assert.equal(store.getJob(novel.id, pendingJob.id).status, 'paused');
  checks.push('archive retains reading and history, blocks revision/configuration, and unarchive never resumes writing');

  store.cancelJob(novel.id, pendingJob.id);
  const replacement = '界面备份专项的新版本。雨停了，林青把旧信放回抽屉，账本仍在书房。她走到码头后又折返取账本。';
  const revision = store.createRevisionJob(novel.id, { chapter: 2, expectedCandidateId: original.candidateId, replacementText: replacement, instruction: '保留账本位置，核对新正文。', connectionId: 'fixture' });
  await new ChapterWorker(store, new FixtureProvider()).run(novel.id, revision.id);
  assert.equal(store.getJob(novel.id, revision.id).status, 'completed'); await manuscript(replacement);
  dialog = await openImport(); await dialog.getByLabel('选择小说备份', { exact: true }).setInputFiles(downloaded);
  await expect(dialog.getByRole('region', { name: '备份预览' })).toBeVisible(); await expect(dialog).toContainText('压缩备份'); await expect(dialog).toContainText('展开校验'); await shot('desktop-compressed-preview');
  await page.setViewportSize({ width: 390, height: 844 }); await modalFits(dialog); await shot('mobile-compressed-preview'); await page.setViewportSize({ width: 1536, height: 1024 });
  await expect(dialog.getByRole('button', { name: '导入小说', exact: true })).toBeDisabled();
  await dialog.getByLabel('替换本机同一部小说，并保留撤回副本').check();
  const policy = store.getProject(novel.id).policy; store.updatePolicy(novel.id, { ...policy, maxRevisions: policy.maxRevisions + 1 });
  await dialog.getByRole('button', { name: '替换并保留撤回副本', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('小说在预览后已有变化'); assert.equal(store.getAcceptedChapter(novel.id, 2).text, replacement);
  await dialog.getByRole('button', { name: '重新检查备份', exact: true }).click(); await expect(dialog.getByRole('region', { name: '备份预览' })).toBeVisible();
  await expect(dialog.getByLabel('替换本机同一部小说，并保留撤回副本')).not.toBeChecked();
  await dialog.getByLabel('替换本机同一部小说，并保留撤回副本').check(); await shot('desktop-replace-preview');
  await dialog.getByRole('button', { name: '替换并保留撤回副本', exact: true }).click(); await expect(dialog).toHaveCount(0);
  await manuscript(original.text); assert.equal(store.getRestoration(novel.id).generation, 2); assert.equal(store.listRestorePoints(novel.id).length, 1);
  await expect(page.locator('.revision-history')).toHaveCount(0);
  checks.push('same-ID replacement requires explicit selection, stale preview refuses writes, reinspection resets approval, and replacement clears old manuscript/history caches');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('#project-navigator')).toBeHidden();
  await expect(page.locator('#agent-panel')).toBeHidden();
  dialog = await openBackups(); await expect(dialog.locator('[data-restore-point]')).toHaveCount(1); await modalFits(dialog);
  await dialog.getByRole('button', { name: '选择此版本', exact: true }).click(); await shot('mobile-restore-point');
  await dialog.getByRole('button', { name: '恢复此版本并保留当前内容', exact: true }).click(); await expect(dialog).toHaveCount(0);
  await manuscript(replacement); assert.equal(store.listRestorePoints(novel.id).length, 2); assert.equal(store.getRestoration(novel.id).generation, 3);
  await page.reload();
  await expect(page.locator('.breadcrumb').getByText(novel.title, { exact: true })).toBeVisible();
  await openProject(page, novel.title, 2);
  await expect(page.locator('.breadcrumb').getByText(novel.title, { exact: true })).toBeVisible(); await manuscript(replacement);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await shot('mobile-restored-manuscript');
  checks.push('mobile restore point preserves current version, restores prior content and survives reload without horizontal overflow');

  await projectSection(page, '任务');
  await page.locator(`[data-job-id="${pendingJob.id}"]`).click();
  await expect(page.locator('.job-inspection .check-incomplete')).toHaveCount(3);
  await page.locator('.job-inspection .raw-audit').first().getByText('查看原始数据', { exact: true }).click();
  await expect(page.locator('.job-inspection .raw-audit pre')).toBeVisible();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await shot('mobile-original-audit');
  await page.locator(`[data-job-id="${revision.id}"]`).click();
  await showAgent(page, 'tasks');
  await expect(page.getByRole('region', { name: '恢复任务的连接' })).toHaveCount(0);
  assert.deepEqual(store.listSkills().map(item => item.id), globalSkills); assert.deepEqual(store.listMcpServers().map(item => item.id), globalServers);
  assert.equal(store.getProject(neighbour.id).brief, neighbour.brief);
  checks.push('completed restored task remains historical-only; repeated restore never changes neighbouring novel or global installations');
  assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []); assert.deepEqual(failedResponses, []);
  assert.equal(expectedRejections.filter(item => item.status === 400).length, 1); assert.equal(expectedRejections.filter(item => item.status === 409).length, 1);
  const report = { passed: true, browser: browser.version(), browserFallback: 'Browser plugin not available', url: app.url,
    viewports: [{ width: 1536, height: 1024 }, { width: 390, height: 844 }], checks, errors, warnings, external, failedResponses, expectedRejections, screenshots,
    independentStores: 2, actualBrokerCalls: 4, actualStdioResearchCalls: 2, realModelRequests: 0, createdAt: new Date().toISOString() };
  await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
} catch (error) { await shot('failure'); throw error; }
finally { await context.close(); await browser.close(); await app.close(); await extensions.close(); connections.close(); secrets.close(); store.close(); await sourceExtensions.close(); sourceSecrets.close(); source.close(); }
