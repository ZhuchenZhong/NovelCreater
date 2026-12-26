import { openProject, projectSection } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { startWorkbench } from '../../dist/app/server.js';
import { creationContext } from '../../dist/creation/persistence.js';
import { creationSubmission } from '../../test/helpers/creation-fixtures.mjs';

// Browser plugin not available. Real Edge + local HTTP/SQLite, no real model or credentials.
// Flow: persisted design -> inspect four steps -> unavailable review -> continue -> fixed chapter plan.
const output = await mkdtemp(join(tmpdir(), 'NovelCreater-inception-ui-'));
const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
const app = await startWorkbench({ store, connections, webRoot: fileURLToPath(new URL('../dist', import.meta.url)), port: 0, allowFixture: true });
function book(title, options = {}) {
  const project = store.createProject({ title, genres: ['关系', '悬疑'], brief: '两位同名者各有不能交错的信。允许安静的章节与开放的结尾。' });
  const job = store.createJob(project.id, 1, { planningMode: 'required', connectionId: 'fixture', budget: { maxRequests: 100, unknownUsagePolicy: 'stop' }, ...options });
  const lease = store.claimJob(project.id, job.id, 300000);
  return { project, job, lease, submit(status = 'ready') {
    let state = store.getJobCreation(project.id, job.id).state;
    state = store.beginCreationAttempt(lease, { revision: state.revision, hash: state.hash }).state;
    store.submitCreation(lease, { revision: state.revision, hash: state.hash }, creationSubmission(creationContext(state, project), status));
  } };
}
const f = book('渡口的两封信'), errors = [], warnings = [], external = [], checks = [];
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce' });
const page = await context.newPage();
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => { if (event.type() === 'error') errors.push(event.text()); if (event.type() === 'warning') warnings.push(event.text()); });
page.on('request', request => { const url = new URL(request.url()); if (url.hostname && url.hostname !== '127.0.0.1') external.push(request.url()); });
async function shot(name) { await page.screenshot({ path: join(output, `${name}.png`), fullPage: true }); }
async function openStage(name) {
  const details = page.locator('.creation-materials > details').filter({ has: page.locator('summary', { hasText: name }) });
  if (!await details.evaluate(element => element.open)) await details.locator(':scope > summary').click();
  return details;
}
try {
  await page.goto(app.url); await openProject(page, f.project.title);
  await expect(page).toHaveTitle('NovelCreater · 小说工作台');
  await expect(page.getByRole('heading', { name: f.project.title, exact: true })).toBeVisible();
  await expect(page.locator('.writing-control .current-task')).toContainText('构思与方向');
  await expect(page.locator('.writing-control .current-task')).not.toContainText('撰写候选');
  await page.getByRole('button', { name: '查看设计与规划' }).click();
  await expect(page.getByRole('list', { name: '开书步骤' }).locator(':scope > li')).toHaveCount(4);
  await expect(page.getByRole('heading', { name: '等待第一次规划', exact: true })).toBeVisible();
  await shot('01-desktop-design-start');
  checks.push('Page identity, meaningful content and persisted direction activity before any prose');

  f.submit(); f.submit();
  await expect(page.locator('.creation-step-list')).toContainText('全书与当前篇章');
  await expect(page.locator('.creation-design .revision-label')).toHaveText('版本 4', { timeout: 10000 });
  const foundation = await openStage('人物与世界');
  await expect(foundation.getByRole('heading', { name: '沈澄 · 渡口医生', exact: true })).toBeVisible();
  await expect(foundation.getByRole('heading', { name: '沈澄 · 邮差', exact: true })).toBeVisible();
  await expect(foundation.getByText('𠮷把钥匙放下。她没有催。', { exact: true })).toBeVisible();
  await expect(foundation.getByText('AUTHOR_SECRET_实际寄信人是守门人。', { exact: true })).not.toBeVisible();
  await foundation.getByText('作者可见的秘密与揭示条件 · 1 项', { exact: true }).click();
  await expect(foundation.getByText('AUTHOR_SECRET_实际寄信人是守门人。', { exact: true })).toBeVisible();
  await expect(foundation.getByText('这些是未来设计，不表示读者或所有人物已经知道。', { exact: true })).toBeVisible();
  await shot('02-desktop-characters');
  checks.push('Persisted material polling, same-name characters, Unicode and explicit author-only secret disclosure');

  f.submit();
  await expect(page.locator('.creation-design .revision-label')).toHaveText('版本 6', { timeout: 10000 });
  const architecture = await openStage('全书与当前篇章');
  await expect(architecture.getByText('FUTURE_ENDING_医生把信送回，邮差不再替她拆开。', { exact: true })).toBeVisible();
  await expect(architecture.getByRole('heading', { name: '多条故事线', exact: true })).toBeVisible();
  await expect(architecture.getByText('如果正文已解除误认，重审后续依赖。', { exact: true })).toBeVisible();
  f.submit('revise');
  await expect(page.locator('.creation-design .revision-label')).toHaveText('版本 8', { timeout: 10000 });
  await expect(page.getByText('本轮将依据上一轮评审调整设计，尚未进入正文。', { exact: true })).toBeVisible();
  const review = await openStage('设计评审');
  await expect(review.getByText('上一轮 · 需要修改设计', { exact: true })).toBeVisible();
  await expect(review.locator('blockquote p')).toHaveText('𠮷');
  await expect(review.locator('blockquote footer')).toContainText('上一轮设计材料');
  await shot('03-desktop-revision-evidence');
  checks.push('Whole-book direction and exact previous-cycle review evidence remain distinguishable from current materials');

  f.submit(); f.submit(); f.submit(); f.submit('unavailable');
  store.blockJob(f.lease, 'creation-review-unavailable');
  await expect(page.locator('.writing-control .current-task')).toContainText('设计评审');
  await expect(page.getByRole('button', { name: '继续任务', exact: true })).toBeVisible({ timeout: 10000 });
  await projectSection(page, '任务');
  await expect(page.getByRole('heading', { name: '本任务的开书设计', exact: true })).toBeVisible();
  await expect(page.getByText('设计评审暂不可用，材料已保存。是否可继续，请查看写作控制中的任务状态。', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '继续任务', exact: true }).click();
  await page.getByRole('button', { name: '按此预算继续', exact: true }).click();
  await page.getByRole('button', { name: '切换小说', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '我的小说', exact: true }).getByRole('button', { name: `${f.project.title} 1 章正式稿件`, exact: true })).toBeVisible({ timeout: 20000 });
  await page.getByRole('button', { name: '收起导航', exact: true }).click();
  await expect(page.getByText(/本任务使用已通过评审的设计版本/)).toBeVisible();
  await projectSection(page, '规划');
  const storedPlan = store.getActivePlan(f.project.id), plannedChapters = storedPlan.nodes.filter(node => node.kind === 'chapter').length;
  assert.ok(plannedChapters > 0); assert.ok(store.getPlanningCoverageView(f.project.id).latest);
  await expect(page.getByText(`已规划 ${plannedChapters} 章`, { exact: true })).toBeVisible();
  await expect(page.getByText('设计评审后，Agent 根据阶段需要细化章节与场景，随正文进展复核。', { exact: true })).toBeVisible();
  await shot('04-desktop-ready-plan');
  checks.push('Real UI continue request resumes persisted unavailable review via offline provider, saves an adaptive coverage receipt and renders the exact persisted chapter count');

  await page.setViewportSize({ width: 390, height: 844 });
  await openStage('人物与世界');
  await expect(page.getByRole('heading', { name: '沈澄 · 邮差', exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await shot('05-mobile-design');
  await page.locator('.creation-design').scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, '05-mobile-viewport.png') });
  await page.reload();
  await projectSection(page, '规划');
  await expect(page.getByText(`已规划 ${plannedChapters} 章`, { exact: true })).toBeVisible();
  checks.push('390px viewport has no horizontal overflow and reload reconstructs persisted ready design');

  const blocked = book('达到设计上限');
  for (let i = 0; i < 3; i++) { blocked.submit(); blocked.submit(); blocked.submit(); blocked.submit('revise'); }
  store.blockJob(blocked.lease, 'creation-revision-limit');
  await page.setViewportSize({ width: 1536, height: 1024 }); await page.reload();
  await openProject(page, '达到设计上限', 0);
  await projectSection(page, '规划');
  await expect(page.locator('.creation-blocked')).toBeVisible();
  await expect(page.getByRole('button', { name: '继续任务', exact: true })).toHaveCount(0);
  await openStage('人物与世界');
  await expect(page.getByRole('heading', { name: '沈澄 · 渡口医生', exact: true })).toBeVisible();
  await shot('06-desktop-blocked');
  checks.push('Exhausted design retains materials and does not offer a misleading continue action');

  const legacy = book('历史写作任务', { inceptionMode: 'legacy' }); store.pauseJob(legacy.project.id, legacy.job.id);
  await page.reload(); await openProject(page, '历史写作任务', 0);
  await projectSection(page, '任务');
  await expect(page.getByText('这个历史任务没有绑定开书设计，保留原有写作流程。', { exact: true })).toBeVisible();
  await expect(page.getByText(/达到自动返修上限/)).toHaveCount(0);
  checks.push('Project switch does not retain prior design and legacy jobs explicitly preserve their original workflow');
  assert.equal(await page.locator('vite-error-overlay, nextjs-portal').count(), 0);
  assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []);
  const result = { date: new Date().toISOString(), baseURL: app.url, browser: 'Microsoft Edge / Playwright; Browser plugin not available', viewports: ['1536x1024', '390x844'], checks, errors, warnings, external, output, boundary: 'Original hand-authored design fixture and offline provider; no account, live inference or literary-quality validation.' };
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  await shot('failure').catch(() => {}); console.error(`UI evidence: ${output}`); throw error;
} finally { await browser.close(); await app.close(); connections.close(); store.close(); }
