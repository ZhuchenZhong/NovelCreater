import { openProject } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { startWorkbench } from '../../dist/app/server.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { NovelStore } from '../../dist/core/store.js';

// Browser plugin unavailable: real local workbench, SQLite, HTTP, Edge and file downloads.
// Every source paragraph, stored check and returned review is a mechanism fixture.
// No model is invoked; this is not independent human or model literary validation.
const output = resolve(process.env.NOVEL_UI_OUTPUT ?? '../.test-runs/reading-workbench-browser');
await mkdir(output, { recursive: true }); const scratch = await mkdtemp(join(output, 'run-'));
const store = new NovelStore(join(scratch, 'novels.sqlite')), connections = new ConnectionStore(':memory:');
const project = store.createProject({ title: '归还的备用钥匙', genres: ['家族', '日常'], brief: '离线界面机制夹具。private-future-canary：未公开的后续情节不应出现在读者页面。' });
const job = store.createJob(project.id, 2, { planningMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
function draft(text, parentId) {
  const current = store.getProject(project.id);
  return store.saveCandidate(lease, { text, parentId, baseCanonRevision: current.canonRevision, policyHash: current.policyHash });
}
function accept(candidate) {
  for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: project.id, candidateId: candidate.id, kind,
    status: 'pass', textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash,
    issues: [], summary: '手工制作的离线界面机制夹具；不是文学审稿结论。',
    ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
}
const previous = draft('父亲说还有一把备用钥匙。她没回答，只把自己的行李提到了门口。'); accept(previous);
const first = draft('父亲临走时把旧钥匙留在碗边。\n她凝视着它，心里充满复杂的感情，终于明白了家的意义。\n</script><img src="https://invalid.test/" onerror="globalThis.injected=true">');
const final = draft('父亲临走时把旧钥匙留在碗边。\n她把那串钥匙推回去，说租的房子已经换了锁。\n他又拿起来，拇指仍按在最小的那一把上。', first.id); accept(final);
const emptyProject = store.createProject({ title: '尚未落笔的空项目', genres: ['现实'], brief: '只验证没有正式稿时不能创建阅读包。' });
const manuscriptBefore = store.listAccepted(project.id), eventsBefore = store.getEvents(project.id, job.id);
const app = await startWorkbench({ store, connections, webRoot: resolve('dist'), port: 0, allowFixture: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, acceptDownloads: true, reducedMotion: 'reduce' });
const page = await context.newPage(), errors = [], warnings = [], external = [], failedResponses = [], screenshots = [], checks = [], cancellations = [], downloads = [];
const base = `${app.url}/api/projects/${project.id}/reading/packages`;
function observe(tab) {
  tab.on('pageerror', error => errors.push({ page: tab.url(), message: error.message }));
  tab.on('console', event => { if (event.type() === 'error') errors.push({ page: tab.url(), message: event.text() }); if (event.type() === 'warning') warnings.push({ page: tab.url(), message: event.text() }); });
  tab.on('response', response => { if (response.status() >= 400) failedResponses.push({ status: response.status(), url: response.url() }); });
}
observe(page);
context.on('request', request => {
  const url = new URL(request.url());
  if (['http:', 'https:'].includes(url.protocol) && url.hostname !== '127.0.0.1') external.push(request.url());
});
async function shot(tab, name) { const path = join(scratch, `${name}.png`); await tab.screenshot({ path, fullPage: false }); screenshots.push(path); }
async function fits(dialog) {
  assert.equal(await dialog.evaluate(element => { const r = element.getBoundingClientRect(); return element.matches(':modal') && !element.closest('[inert]') && r.left >= 0 && r.top >= 0
    && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 && element.scrollWidth <= element.clientWidth + 1; }), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
}
async function reviewDialog() {
  await page.locator('.document-actions').getByRole('button', { name: '阅读评审', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '独立阅读评审', exact: true }); await expect(dialog.getByRole('heading', { name: '独立阅读评审', exact: true })).toBeVisible(); return dialog;
}
async function download(tab, button, filename) {
  const pending = tab.waitForEvent('download'); await button.click(); const file = await pending, path = join(scratch, filename);
  await file.saveAs(path); const bytes = await readFile(path); assert.ok(bytes.length);
  downloads.push({ filename, suggestedFilename: file.suggestedFilename(), bytes: bytes.length }); return { path, bytes };
}
async function createPackage(dialog, chapter = '2', contextChapters = '1') {
  await dialog.getByLabel('阅读章节', { exact: true }).selectOption(chapter);
  await dialog.getByLabel('附带前文', { exact: true }).selectOption(contextChapters);
  const pending = page.waitForResponse(response => response.url() === base && response.request().method() === 'POST');
  await dialog.getByRole('button', { name: '创建阅读包', exact: true }).click();
  const response = await pending; assert.equal(response.status(), 201); const result = await response.json();
  assert.equal(result.package.ticketId, response.request().headers()['x-novel-reading']);
  await expect(dialog.getByRole('region', { name: '当前阅读包' })).toBeVisible(); return result.package;
}
async function closePackage(dialog, ticketId) {
  const pending = page.waitForResponse(response => response.url() === `${base}/${ticketId}` && response.request().method() === 'DELETE');
  await dialog.getByRole('button', { name: '关闭', exact: true }).click(); assert.equal((await pending).status(), 200); await expect(dialog).toHaveCount(0);
}
async function reopenPackage(dialog, path) {
  const pending = page.waitForResponse(response => response.url() === `${base}/import` && response.request().method() === 'POST');
  await dialog.getByLabel('选择主持记录', { exact: true }).setInputFiles(path);
  const response = await pending; assert.equal(response.status(), 201);
  const ticketId = response.request().headers()['x-novel-reading']; assert.match(ticketId, /^[0-9a-f-]{36}$/u);
  await expect(dialog.getByRole('region', { name: '当前阅读包' })).toBeVisible();
  // Read what the app actually accepted, without relying on Edge's post-navigation body cache.
  const packageId = (await dialog.locator('.reading-review-package-meta p').last().textContent()).replace(/^编号：/u, '');
  return { ticketId, packageId };
}
async function collect(dialog, files) {
  await dialog.getByLabel('选择评审文件', { exact: true }).setInputFiles(files);
  await dialog.getByRole('button', { name: '核验并汇总评审', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: '逐人阅读意见', exact: true })).toBeVisible();
}
async function delayedCreation() {
  let ready, rejectReady, release, done, failure;
  const responseReady = new Promise((resolveReady, reject) => { ready = resolveReady; rejectReady = reject; });
  const gate = new Promise(resolveGate => { release = resolveGate; }), completed = new Promise(resolveDone => { done = resolveDone; });
  await page.route(base, async route => {
    try {
      assert.equal(route.request().method(), 'POST'); const response = await route.fetch();
      const ticketId = route.request().headers()['x-novel-reading']; assert.match(ticketId, /^[0-9a-f-]{36}$/u);
      assert.equal(response.status(), 201); assert.equal((await response.json()).package.ticketId, ticketId);
      ready({ ticketId, headers: { 'X-Novel-Session': route.request().headers()['x-novel-session'] } });
      await gate; await route.fulfill({ response });
    } catch (error) { failure = error; rejectReady(error); }
    finally { done(); }
  }, { times: 1 });
  return { responseReady, async finish() { release(); await completed; if (failure) throw failure; } };
}

try {
  await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台');
  await openProject(page, '归还的备用钥匙');
  await expect(page.locator('.breadcrumb').getByText(project.title, { exact: true })).toBeVisible();
  let dialog = await reviewDialog();
  // Five cancellations exceed the four live-ticket limit if unknown-response cleanup fails.
  for (let attempt = 0; attempt < 5; attempt++) {
    const delayed = await delayedCreation(); await dialog.getByRole('button', { name: '创建阅读包', exact: true }).click();
    const { ticketId, headers } = await delayed.responseReady;
    const deleted = page.waitForResponse(response => response.url() === `${base}/${ticketId}` && response.request().method() === 'DELETE');
    await dialog.getByRole('button', { name: '取消操作', exact: true }).click(); assert.equal((await deleted).status(), 200);
    await delayed.finish();
    const probe = await context.request.get(`${base}/${ticketId}/moderator`, { headers });
    assert.equal(probe.status(), 400); assert.equal((await probe.json()).error.code, 'READING_PACKAGE_EXPIRED');
    await expect(dialog.getByRole('region', { name: '当前阅读包' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '创建阅读包', exact: true })).toBeEnabled();
    cancellations.push({ attempt: attempt + 1, ticketId, deleteStatus: 200, subsequentDownloadStatus: 400, error: 'READING_PACKAGE_EXPIRED' });
  }
  checks.push('five real server-created packages cancelled before delayed response delivery are deleted by client UUID and do not exhaust four live slots');
  const prepared = await createPackage(dialog); await fits(dialog); await shot(page, 'desktop-package');
  const moderator = await download(page, dialog.getByRole('button', { name: '下载主持记录', exact: true }), 'moderator.json');
  const bundle = JSON.parse(moderator.bytes.toString('utf8'));
  assert.equal(bundle.snapshot.pairs[0].first.candidateId, first.id); assert.equal(bundle.snapshot.pairs[0].final.candidateId, final.id);
  assert.equal(bundle.snapshot.pairs[0].context[0].candidateId, previous.id);
  const readerFile = await download(page, dialog.getByRole('button', { name: '下载读者页面', exact: true }), 'reader.html');
  assert.equal(readerFile.bytes.toString('utf8').includes('private-future-canary'), false);
  assert.equal(readerFile.bytes.toString('utf8').includes(first.id), false);
  checks.push('project UI captures one accepted chapter, downloads complete facilitator record and separately blinded offline HTML with original prefix');

  const readerPage = await context.newPage(); observe(readerPage); await readerPage.goto(pathToFileURL(readerFile.path).href);
  await expect(readerPage).toHaveTitle('小说独立阅读评审'); await expect(readerPage.getByRole('heading', { name: '版本 A', exact: true })).toBeVisible();
  assert.equal(await readerPage.locator('img').count(), 0); assert.equal(await readerPage.evaluate(() => globalThis.injected), undefined);
  await shot(readerPage, 'desktop-reader');
  await readerPage.getByLabel('评审代号（可使用化名）').fill('offline-ui-mechanism-reader');
  await readerPage.getByLabel('是否参与过这些文本的写作、审稿或本工具研发？').selectOption('true');
  await readerPage.getByLabel('阅读偏好').selectOption('A');
  await readerPage.getByLabel('理由：具体影响了什么阅读体验？保留不确定和分歧。').fill('这条意见由浏览器验收脚本填写，只验证资料收回，不代表独立读者或文学质量结论。');
  await readerPage.getByLabel('原文引用', { exact: true }).fill('这句话不在任何原文中。');
  await readerPage.getByRole('button', { name: '下载本次评审', exact: true }).click();
  await expect(readerPage.getByRole('status')).toHaveText('有一条引用与所选来源不符，请直接复制原句。');
  await readerPage.getByLabel('原文引用', { exact: true }).fill(bundle.packet.samples[0].A);
  const returned = await download(readerPage, readerPage.getByRole('button', { name: '下载本次评审', exact: true }), 'returned-review.json');
  const review = JSON.parse(returned.bytes.toString('utf8')); assert.equal(review.packageId, prepared.packageId);
  assert.equal(review.involvedInWriting, true); assert.equal(review.reviewerKind, 'human');
  await readerPage.setViewportSize({ width: 390, height: 844 }); await readerPage.getByRole('heading', { name: '记录你的阅读意见', exact: true }).scrollIntoViewIfNeeded();
  assert.equal(await readerPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  await shot(readerPage, 'mobile-reader'); await readerPage.close();
  checks.push('independent downloaded file renders inert source text, rejects an invented quote, and downloads a correctly bound synthetic review through its actual form');

  const missingPath = join(scratch, 'missing-review.json');
  await writeFile(missingPath, JSON.stringify({ ...review, reviewerId: 'offline-missing-model-fixture', reviewerKind: 'model', involvedInWriting: false, items: [] }));
  await collect(dialog, [returned.path, missingPath]);
  const person = dialog.locator('.reading-review-person').filter({ hasText: 'offline-ui-mechanism-reader' }); await person.locator('summary').click();
  await expect(person.getByText('自报人工评审 · 自报参与过写作', { exact: true })).toBeVisible();
  await expect(person.locator('.reading-review-quotes')).toContainText(bundle.packet.samples[0].A);
  await person.getByRole('button', { name: '查看样本原文' }).first().click();
  await expect(page.getByRole('dialog', { name: '评审样本 · A' }).locator('mark')).toHaveText(bundle.packet.samples[0].A);
  await page.keyboard.press('Escape');
  await expect(person.locator('.reading-review-quotes')).toBeVisible();
  const missingPerson = dialog.locator('.reading-review-person').filter({ hasText: 'offline-missing-model-fixture' }); await missingPerson.locator('summary').click();
  await expect(missingPerson.getByText('缺评', { exact: true })).toBeVisible();
  await expect(missingPerson.getByText('自报模型评审 · 自报未参与写作', { exact: true })).toBeVisible();
  await dialog.getByRole('heading', { name: '逐人阅读意见', exact: true }).scrollIntoViewIfNeeded(); await shot(page, 'desktop-summary');
  const collected = await download(page, dialog.getByRole('button', { name: '下载评审汇总', exact: true }), 'summary.json');
  const summary = JSON.parse(collected.bytes.toString('utf8')); assert.equal(summary.literaryPass, null);
  assert.equal(summary.reviewers.length, 2); assert.equal(summary.reviewers[1].counts.missing, 1);
  assert.equal(summary.reviewers[0].items[0].interpreted, bundle.mappings[0].firstLabel === 'A' ? 'first' : 'final');
  checks.push('workbench uploads actual downloaded review plus explicit missing-review fixture, presents per-reader declarations/quotes/missingness, and downloads a summary without literary pass');
  await page.setViewportSize({ width: 390, height: 844 }); await fits(dialog);
  await dialog.getByRole('heading', { name: '逐人阅读意见', exact: true }).scrollIntoViewIfNeeded(); await shot(page, 'mobile-summary');
  await expect(person.getByText('自报人工评审 · 自报参与过写作', { exact: true })).toBeVisible();
  checks.push('390px workbench modal and standalone reader fit without horizontal overflow; review evidence remains accessible');
  await closePackage(dialog, prepared.ticketId);

  await page.reload(); await expect(page.locator('.breadcrumb').getByText(project.title, { exact: true })).toBeVisible();
  dialog = await reviewDialog(); await expect(dialog.getByRole('region', { name: '当前阅读包' })).toHaveCount(0);
  await expect(dialog.getByRole('heading', { name: '逐人阅读意见', exact: true })).toHaveCount(0);
  await dialog.getByLabel('选择主持记录', { exact: true }).setInputFiles(readerFile.path);
  await expect(dialog.getByRole('alert')).toHaveText('这是读者页面，请选择主持记录 JSON。读者页面不含恢复汇总所需的信息。');
  const reopened = await reopenPackage(dialog, moderator.path); assert.equal(reopened.packageId, prepared.packageId); assert.notEqual(reopened.ticketId, prepared.ticketId);
  await collect(dialog, [returned.path, missingPath]);
  const reopenedSummary = await download(page, dialog.getByRole('button', { name: '下载评审汇总', exact: true }), 'reopened-summary.json');
  assert.deepEqual(JSON.parse(reopenedSummary.bytes.toString('utf8')), summary);
  checks.push('closing releases the temporary ticket; refresh has no saved package or summary; wrong HTML upload is explained and facilitator JSON reopens the same blinded package for identical recollection');
  await closePackage(dialog, reopened.ticketId);

  dialog = await reviewDialog(); const identicalPackage = await createPackage(dialog, '1', '0'); assert.equal(identicalPackage.identical, true);
  await expect(dialog.getByText('两份正文完全相同。本包保留这项观察，不会把 A/B 选择算成改写优劣。', { exact: true })).toBeVisible();
  const identicalModerator = await download(page, dialog.getByRole('button', { name: '下载主持记录', exact: true }), 'identical-moderator.json');
  const identicalBundle = JSON.parse(identicalModerator.bytes.toString('utf8'));
  const identicalReviewPath = join(scratch, 'identical-review.json');
  await writeFile(identicalReviewPath, JSON.stringify({ ...review, packageId: identicalBundle.packet.packageId, packetHash: identicalBundle.packetHash,
    reviewerId: 'offline-identical-mechanism-fixture', items: [{ ...review.items[0], sampleId: identicalBundle.packet.samples[0].id,
      evidence: [{ source: 'A', quote: identicalBundle.packet.samples[0].A }] }] }));
  await collect(dialog, [identicalReviewPath]); await expect(dialog.locator('.reading-review-verdict')).toHaveText('正文相同');
  const identicalSummaryFile = await download(page, dialog.getByRole('button', { name: '下载评审汇总', exact: true }), 'identical-summary.json');
  const identicalSummary = JSON.parse(identicalSummaryFile.bytes.toString('utf8'));
  assert.equal(identicalSummary.reviewers[0].counts.identical, 1); assert.equal(identicalSummary.reviewers[0].counts.first, 0); assert.equal(identicalSummary.reviewers[0].counts.final, 0);
  await closePackage(dialog, identicalPackage.ticketId);
  checks.push('unchanged text remains an explicit identical observation and does not produce an invented first/final winner');

  await openProject(page, '尚未落笔的空项目');
  await expect(page.locator('.breadcrumb').getByText(emptyProject.title, { exact: true })).toBeVisible();
  dialog = await reviewDialog(); await expect(dialog.getByRole('button', { name: '创建阅读包', exact: true })).toBeDisabled();
  await expect(dialog.getByLabel('阅读章节', { exact: true })).toBeDisabled();
  await fits(dialog); await shot(page, 'mobile-empty-project'); await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  assert.equal(store.listJobs(emptyProject.id).length, 0);
  checks.push('empty novel keeps create disabled while the mobile reading workspace remains accessible without creating jobs');

  assert.deepEqual(errors, []); assert.deepEqual(failedResponses, []); assert.deepEqual(external, []);
  assert.deepEqual(store.listAccepted(project.id), manuscriptBefore); assert.deepEqual(store.getEvents(project.id, job.id), eventsBefore);
  assert.equal(store.listModelRequests(project.id, job.id).length, 0);
  checks.push('no unexpected console errors, failed page responses, external requests, novel mutations or model ledger entries');
  await writeFile(join(scratch, 'result.json'), JSON.stringify({ status: 'passed', checks, screenshots, downloads, cancellations, errors, warnings, failedResponses, external,
    modelRequests: 0, acceptedChapters: manuscriptBefore.length, limitation: 'Hand-authored local mechanism fixtures and scripted review. No real human/model literary validation or account calls.' }, null, 2));
  console.log(JSON.stringify({ status: 'passed', checks: checks.length, output: scratch }));
} catch (error) {
  await writeFile(join(scratch, 'result.json'), JSON.stringify({ status: 'failed', checks, screenshots, downloads, cancellations, errors, warnings, failedResponses, external,
    failure: error instanceof Error ? error.stack : String(error), modelRequests: store.listModelRequests(project.id, job.id).length }, null, 2));
  console.error(JSON.stringify({ status: 'failed', output: scratch })); throw error;
} finally { await browser.close(); await app.close(); store.close(); connections.close(); }
