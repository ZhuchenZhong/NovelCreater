import { openProject, projectSection } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { startWorkbench } from '../../dist/app/server.js';
import { completionFixture, completionResponse } from '../../test/helpers/book-completion-fixture.mjs';
import { workSubmission } from '../../test/helpers/book-repair-work-fixture.mjs';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';

// Actual Edge, production HTTP/SQLite and a loopback-only synthetic provider.
// Browser plugin unavailable; no user credentials or external inference calls.
const output = await mkdtemp(join(tmpdir(), 'NovelCreater-book-completion-ui-'));
const cleanup = [], inputs = [], failures = [], checks = [], errors = [], warnings = [], external = [], targetReads = [], retryPosts = [];
const fixtureProvider = new FixtureProvider(), workInputs = [];
const targetTail = '修订目标完整尾页：旧信最后归还给她。🌙';
const targetText = '她必须在登船前认清旧信的来处，动机与后果需要连续地展开。'.repeat(110) + targetTail;
let hold = false, retryScenario = false, releases = [], browser, context, app, f;
const remote = createServer((req, res) => { void (async () => {
  try {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    let toolName, submission;
    if (body.tools.some(tool => tool.function.name.startsWith('submit_book_'))) {
      const user = body.messages.find(message => message.role === 'user');
      const content = typeof user.content === 'string' ? user.content : user.content.find(part => part.type === 'text').text;
      const input = JSON.parse(content.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
      inputs.push(input);
      if (['book-repair-work-scope-v1', 'book-repair-work-scope-v2'].includes(input.scope?.version)) {
        workInputs.push(input); toolName = 'submit_book_repair_work';
        if (!retryScenario) {
          assert.equal(input.scope.jobId, f.child.id); assert.deepEqual(input.scope.parent, f.repair);
          assert.equal(input.scope.stage, 'apply');
          submission = workSubmission(input, { status: 'unavailable', summary: '本机验收夹具：此项动机尚不能落实到当前正文，保留意见与原稿。' });
        } else {
          assert.deepEqual(input.scope.parent, f.store.getJobRepairContext(f.project.id, input.scope.jobId));
          submission = workSubmission(input, input.scope.stage === 'apply'
            ? { status: 'changed', revisedText: input.scope.scratch.text + '\n她把旧信交给弟弟，说明自己为何必须登船。' }
            : input.scope.version === 'book-repair-work-scope-v1'
              ? { status: 'unavailable', findings: ['受控首次核验暂不可用；保留同一候选和完整历史。'] }
              : { status: 'satisfied', summary: '受控显式重新核验：当前候选的本页目标已核对。' });
        }
      } else {
        const current = retryScenario ? f.store.listBookCompletions(f.project.id).find(task => task.status === 'running') : null;
        ({ toolName, submission } = completionResponse(input, { createConcern: !!current && current.repairRounds === 0,
          changeSubmission(value) { if (retryScenario && value.concerns?.length) value.concerns[0].detail = '必须完整核验旧信动机。' + '\n'.repeat(3950) + '完整核验目标末页。'; } }));
      }
    } else {
      inputs.push(body);
      const result = body.messages.findLast(message => message.role === 'tool');
      if (!result) { toolName = 'read_context'; submission = {}; }
      else {
        const payload = JSON.parse(typeof result.content === 'string' ? result.content : result.content.map(part => part.text).join(''));
        const signal = new AbortController().signal;
        if (payload.operation === 'replan') { toolName = 'submit_replan'; submission = await fixtureProvider.replan(payload.context, signal); }
        else {
          assert(retryScenario, 'the original apply-unavailable case must not reach ordinary drafting');
          if (payload.operation === 'plan') { toolName = 'submit_plan'; submission = await fixtureProvider.plan(payload.context, signal); }
          else if (['draft', 'revise'].includes(payload.operation)) { toolName = 'submit_text'; submission = { text: '她把旧信念给弟弟听。弟弟接过信，她才踏上渡板。' }; }
          else {
            assert.equal(payload.operation, 'review'); toolName = 'submit_review';
            submission = { status: 'pass', issues: [], summary: '受控正文检查。', ...(payload.kind === 'state'
              ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) };
          }
        }
      }
    }
    if (hold) await new Promise(resolve => releases.push(resolve)); if (res.destroyed) return;
    const base = { id: 'completion', object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: toolName, arguments: JSON.stringify(submission) } }] }, finish_reason: null }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } })}\n\ndata: [DONE]\n\n`);
  } catch (error) { failures.push(error.stack); if (!res.headersSent) res.writeHead(500); res.end(); }
})(); });
const secrets = new Map(), connections = new ConnectionStore(':memory:', { vault: { async protect(value) { const id = randomUUID(); secrets.set(id, value); return id; }, async unprotect(id) { return secrets.get(id); } } });
try {
  await new Promise(resolve => remote.listen(0, '127.0.0.1', resolve));
  const connection = await connections.upsert({ displayName: '本地自动修订机制检查', profile: { protocol: 'openai-completions', modelId: 'fixture-model', baseUrl: `http://127.0.0.1:${remote.address().port}/v1` }, apiKey: 'synthetic-book-completion-key' });
  await connections.upsert({ displayName: '不属于父任务的连接', profile: { protocol: 'openai-completions', modelId: 'other-model', baseUrl: `http://127.0.0.1:${remote.address().port}/v1` }, apiKey: 'synthetic-other-key' });
  f = await completionFixture({ after(fn) { cleanup.push(fn); } }, { connectionId: connection.id,
    changeSubmission(submission) {
      if (submission.concerns?.length) {
        submission.concerns[0].detail = targetText;
        for (let index = 1; index < 11; index++) submission.concerns.push({ title: index === 10 ? '目录末项：旧信的归还' : `人物行为与后果 ${index + 1}`,
          detail: index === 10 ? '完整目录最后一项：她将旧信归还给故人，留下明确的选择与后果。' : `第 ${index + 1} 项独立意见，保留此前已采用的情节依据。`, repair: 'revise', evidence: [] });
        if (submission.repairPlan) submission.repairPlan.newConcernIndices = submission.concerns.map((_value, index) => index);
      }
    } });
  f.now = Date.now(); f.store.pauseBookCompletion(f.project.id, f.completion.id);
  f.store.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  assert.equal(f.refresh().step.kind, 'write'); assert(f.store.getBookCompletionLatestRepair(f.project.id, f.completion.id));
  assert.equal(f.repair.version, 'book-completion-repair-v2');
  assert.equal(f.repair.targets.count, 11); assert.equal(f.repair.targets.concernCount, 11);
  assert.equal(f.repair.plan.targets.count, 0, 'the final-new concern belongs to the full target directory, not the pre-final plan commitment');
  const initialManuscript = f.store.listAccepted(f.project.id), initialRequests = f.refresh().usage.totalRequests;
  app = await startWorkbench({ store: f.store, connections, webRoot: fileURLToPath(new URL('../dist/', import.meta.url)), port: 0 });
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); if (message.type() === 'warning') warnings.push(message.text()); });
  page.on('request', request => { const url = new URL(request.url()); if (url.hostname && url.hostname !== '127.0.0.1') external.push(request.url()); if (url.pathname.includes('/repair-targets')) { assert.equal(request.method(), 'GET'); targetReads.push(request.url()); }
    if (url.pathname.endsWith('/retry-repair-verification')) { assert.equal(request.method(), 'POST'); retryPosts.push(request.postDataJSON()); } });
  const region = () => page.getByRole('region', { name: '自动成书与修订', exact: true });
  const detail = () => page.getByRole('article', { name: '自动修订任务详情', exact: true });
  const screenshot = name => page.screenshot({ path: join(output, name + '.png'), fullPage: !name.startsWith('mobile-') && !name.endsWith('-viewport') });
  const form = () => page.locator('.book-completion-new form');
  async function openForm(requests = 100) {
    if (await page.locator('.book-completion-new').getAttribute('open') === null) await page.locator('.book-completion-new > summary').click();
    await form().locator('select[name=connectionId]').selectOption(connection.id);
    await form().getByLabel('请求次数上限', { exact: true }).fill(String(requests));
    await form().locator('select[name=unknownUsagePolicy]').selectOption('allow-with-request-cap');
  }
  async function cancel() {
    await detail().getByRole('button', { name: '取消自动修订', exact: true }).click();
    await detail().getByRole('button', { name: '确认取消自动修订', exact: true }).click();
    await expect(detail().getByRole('heading', { name: '已取消', exact: true })).toBeVisible();
  }
  try {
    await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台');
    await openProject(page, '归舟', 1);
    await projectSection(page, '整本审读');
    await expect(detail()).toContainText('当前步骤 · 第 1 轮修订 · 从第 1 章开始');
    await expect(page.locator('.writing-control')).toContainText('由自动成书或修订任务统一控制');
    await expect(page.locator('.writing-control').getByRole('button', { name: '继续任务', exact: true })).toHaveCount(0);
    await expect(page.locator('.writing-control').getByRole('button', { name: '取消任务', exact: true })).toHaveCount(0);
    await expect(region()).toContainText('最近 100 项自动成书与修订任务');
    await page.locator('.book-completion-repair > summary').click();
    await expect(detail()).toContainText(f.repair.plan.instruction);
    const directory = page.getByRole('region', { name: '修订目标目录与规划', exact: true });
    await expect(directory).toContainText(`修订目标目录 · 共 ${f.repair.targets.count} 项`);
    await expect(directory).toContainText(`待处理议题 ${f.repair.targets.issueCount} 项 · 整书意见 ${f.repair.targets.concernCount} 项`);
    await expect(directory).toContainText(`已保存 ${f.repair.planning.workItemCount} 条章节修改安排`);
    await expect(directory).toContainText('可查看每项目标的完整依据');
    const beforeBrowse = f.refresh().usage.totalRequests, originalRows = JSON.parse(f.store.exportProjectBackup(f.project.id)).rows;
    const receivedBeforeBrowse = inputs.length; assert.equal(targetReads.length, 0, 'closed target panels do not query target history');
    await directory.getByRole('button', { name: '查看完整修订目标', exact: true }).click();
    const targets = directory.getByRole('region', { name: '完整修订目标', exact: true });
    await expect(targets.locator('[data-repair-target]')).toHaveCount(10);
    const directoryPager = targets.getByRole('navigation', { name: '修订目标目录分页', exact: true });
    await directoryPager.getByRole('button', { name: '下一页', exact: true }).click();
    await expect(targets.locator('[data-repair-target]')).toHaveCount(1);
    await expect(targets).toContainText('目录末项：旧信的归还');
    await targets.getByRole('button', { name: '查看目标 11 详情', exact: true }).click();
    await expect(targets.getByRole('region', { name: '完整目标依据', exact: true })).toContainText('完整目录最后一项');
    await directoryPager.getByRole('button', { name: '上一页', exact: true }).click();
    await expect(targets.locator('[data-repair-target]')).toHaveCount(10);
    await expect(targets).toContainText('人物转变需要铺垫');
    await targets.getByRole('button', { name: '查看目标 1 详情', exact: true }).click();
    const targetDetail = targets.getByRole('region', { name: '修订目标详情', exact: true });
    await expect(targetDetail.getByRole('region', { name: '完整目标依据', exact: true })).toContainText(targetText.slice(0, 40));
    await expect(targetDetail).not.toContainText('canonical-target-json');
    await targetDetail.scrollIntoViewIfNeeded(); await screenshot('desktop-target-body-viewport');
    const fieldPager = targetDetail.getByRole('navigation', { name: '目标正文字段分页', exact: true });
    while (await fieldPager.getByRole('button', { name: '下一页', exact: true }).isEnabled()) {
      const before = await fieldPager.textContent();
      await fieldPager.getByRole('button', { name: '下一页', exact: true }).click();
      await expect(fieldPager).not.toHaveText(before);
    }
    await expect(targetDetail).toContainText(targetTail);
    await targetDetail.getByRole('button', { name: '章节安排', exact: true }).click();
    await expect(targetDetail).toContainText('规划结果已采用');
    await expect(targetDetail).toContainText('补足此项人物动机与前文铺垫');
    await expect(targetDetail).toContainText('当前稿中有可核对的动机与行为后果');
    await targetDetail.scrollIntoViewIfNeeded(); await screenshot('desktop-target-planning-viewport');
    await page.setViewportSize({ width: 390, height: 844 });
    await targetDetail.scrollIntoViewIfNeeded(); await screenshot('mobile-target-planning');
    assert.equal(await targetDetail.evaluate(el => el.scrollWidth > el.clientWidth), false);
    await targetDetail.getByRole('button', { name: '修改与核验', exact: true }).click();
    await expect(targetDetail).toContainText('尚无此目标的修改或核验记录');
    await targetDetail.scrollIntoViewIfNeeded(); await screenshot('mobile-target-work-empty');
    await page.setViewportSize({ width: 1536, height: 1024 });
    assert.equal(f.refresh().usage.totalRequests, beforeBrowse); assert.equal(inputs.length, receivedBeforeBrowse);
    assert.deepEqual(JSON.parse(f.store.exportProjectBackup(f.project.id)).rows, originalRows);
    await directory.getByRole('button', { name: '收起修订目标详情', exact: true }).click();
    checks.push('read-only completion target catalog exposes the actual final-new concern, full Unicode field tail, adopted chapter actions and criteria; browsing changes no request, archive row or model usage');
    await expect(detail()).toContainText('新稿仍需重新审读');
    await detail().getByRole('button', { name: '查看修订前评审记录', exact: true }).click();
    await expect(page.locator('[data-review-task]')).toHaveAttribute('data-review-task', f.repair.source.taskId);
    const planning = page.getByRole('region', { name: '修订方案规划', exact: true });
    await expect(planning).toContainText('修订方案已保存');
    await expect(planning).toContainText('11 / 11 项修订目标已形成章节修改安排');
    await expect(planning.getByRole('progressbar')).toHaveAttribute('value', '11');
    await expect(planning).toContainText('可展开完整目标查看逐项依据');
    await planning.getByRole('button', { name: '查看完整修订目标', exact: true }).click();
    await expect(planning.locator('[data-repair-target]')).toHaveCount(10);
    await planning.getByRole('button', { name: '查看目标 1 详情', exact: true }).click();
    await expect(planning.getByRole('region', { name: '完整目标依据', exact: true })).toContainText(targetText.slice(0, 40));
    await planning.getByRole('button', { name: '收起修订目标详情', exact: true }).click();
    await planning.scrollIntoViewIfNeeded(); await screenshot('desktop-planning-viewport');
    await page.setViewportSize({ width: 390, height: 844 });
    await planning.scrollIntoViewIfNeeded(); await screenshot('mobile-planning');
    assert.equal(await planning.evaluate(el => el.scrollWidth > el.clientWidth), false);
    await page.setViewportSize({ width: 1536, height: 1024 });
    await page.getByRole('button', { name: '本次审读费用', exact: true }).click();
    await expect(page.getByLabel('整本审读任务编号', { exact: true })).toHaveValue(f.repair.source.taskId);
    await page.locator('.billing-request-row').filter({ hasText: '全书 · 修订方案规划' }).first().click();
    await expect(page.getByRole('dialog')).toContainText('修订方案规划范围编号');
    await expect(page.getByRole('dialog')).not.toContainText('undefined');
    await screenshot('desktop-planning-billing-viewport');
    await page.setViewportSize({ width: 390, height: 844 });
    await screenshot('mobile-planning-billing');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.getByRole('dialog').getByRole('button', { name: '关闭窗口', exact: true }).click();
    await page.setViewportSize({ width: 1536, height: 1024 });
    await page.getByRole('button', { name: '工作台', exact: true }).click();
    await projectSection(page, '整本审读');
    if (await page.locator('.book-completion-repair').getAttribute('open') === null) await page.locator('.book-completion-repair > summary').click();
    checks.push('actual compact V2 directory includes the final-new concern; adopted planning counters, original review link and planning bill labels agree at desktop and mobile sizes');
    const readsWhileClosed = targetReads.length;
    await page.getByRole('button', { name: '连接模型与资料', exact: true }).click();
    const reconnect = page.getByRole('form', { name: '恢复任务连接', exact: true });
    await expect(reconnect.getByLabel('恢复任务模型', { exact: true }).locator('option')).toHaveCount(2);
    await reconnect.getByLabel('恢复任务模型', { exact: true }).selectOption(connection.id);
    await reconnect.getByRole('button', { name: '保存连接，不立即写作', exact: true }).click();
    await expect(page.getByRole('region', { name: '恢复任务的连接', exact: true })).toContainText('按原总预算继续自动成书或修订');
    assert.equal(f.refresh().status, 'paused'); assert.equal(f.store.getJobRecovery(f.project.id, f.child.id).needsConfiguration, false);
    assert.equal(inputs.length, 0); assert.equal(targetReads.length, readsWhileClosed, 'closed target panels never poll');
    await detail().scrollIntoViewIfNeeded(); await screenshot('desktop-repair');
    checks.push('restored compact repair directory remains visible; fixed original model reconnects without execution or independent child budget controls');

    await page.setViewportSize({ width: 390, height: 844 });
    await region().getByRole('heading', { name: '自动成书与修订', exact: true }).scrollIntoViewIfNeeded(); await screenshot('mobile-overview');
    await page.locator('.book-completion-repair').scrollIntoViewIfNeeded(); await screenshot('mobile-repair');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.equal(await region().evaluate(el => el.scrollWidth > el.clientWidth), false);
    checks.push('390px mobile controls and the complete target body/actions/work states have no horizontal overflow');
    await page.setViewportSize({ width: 1536, height: 1024 });
    await detail().getByRole('button', { name: '按原预算继续自动修订', exact: true }).click();
    await expect(detail().getByRole('heading', { name: '修订需要处理', exact: true })).toBeVisible({ timeout: 60000 });
    assert.equal(f.refresh().reason, 'book-repair-work-unavailable'); assert(workInputs.length > 0);
    await expect(detail().getByRole('region', { name: '重新核验当前候选稿', exact: true })).toHaveCount(0);
    await expect(detail()).toContainText('直接继续不会清除已保存的不可用判断');
    await expect(page.locator('.writing-control')).toContainText('部分修订目标暂时无法处理或核实');
    assert.deepEqual(f.store.listAccepted(f.project.id), initialManuscript);
    if (await page.locator('.book-completion-repair').getAttribute('open') === null) await page.locator('.book-completion-repair > summary').click();
    await directory.getByRole('button', { name: '查看完整修订目标', exact: true }).click();
    await directory.getByRole('button', { name: '查看目标 1 详情', exact: true }).click();
    const unavailableDetail = directory.getByRole('region', { name: '修订目标详情', exact: true });
    await unavailableDetail.getByRole('button', { name: '修改与核验', exact: true }).click();
    await expect(unavailableDetail).toContainText('本页暂不可处理');
    await expect(unavailableDetail).toContainText('保留意见与原稿');
    await expect(unavailableDetail).toContainText('修改中的草稿');
    await expect(unavailableDetail).not.toContainText('当前正式正文');
    await unavailableDetail.scrollIntoViewIfNeeded(); await screenshot('desktop-target-unavailable-viewport');
    await page.setViewportSize({ width: 390, height: 844 }); await unavailableDetail.scrollIntoViewIfNeeded(); await screenshot('mobile-target-unavailable');
    assert.equal(await unavailableDetail.evaluate(el => el.scrollWidth > el.clientWidth), false);
    await page.setViewportSize({ width: 1536, height: 1024 });
    await directory.getByRole('button', { name: '收起修订目标详情', exact: true }).click();
    checks.push('actual adopted unavailable apply page is visible for its chapter and pass, without claiming a published candidate or a completed book');

    await detail().getByRole('heading', { name: '修订需要处理', exact: true }).scrollIntoViewIfNeeded(); await screenshot('desktop-repair-unavailable-viewport');
    await page.setViewportSize({ width: 390, height: 844 });
    await detail().getByRole('heading', { name: '修订需要处理', exact: true }).scrollIntoViewIfNeeded(); await screenshot('mobile-repair-unavailable');
    await page.setViewportSize({ width: 1536, height: 1024 }); await cancel();
    assert.equal(f.refresh().usage.totalRequests, initialRequests + inputs.length);
    checks.push('real unavailable apply result pauses the parent with a readable repair-specific status, preserves the official manuscript and explicitly explains that ordinary resume does not erase the judgment');
    checks.push('cancel keeps previously billed requests and repair evidence');

    await openForm(100); await form().locator('[name=maxRepairRounds]').fill('1'); await form().locator('[name=maxNoProgressRounds]').fill('2');
    await form().getByRole('button', { name: '开始自动修订与复评', exact: true }).click();
    await expect(form().getByRole('alert')).toContainText('连续无进展轮数不能超过');
    assert.equal(f.store.listBookCompletions(f.project.id).length, 1);
    await form().locator('[name=maxRepairRounds]').fill('3'); await form().locator('[name=maxTotalTokens]').fill('50000');
    await form().scrollIntoViewIfNeeded(); await screenshot('desktop-create');
    hold = true; const before = inputs.length;
    await form().getByRole('button', { name: '开始自动修订与复评', exact: true }).click();
    await expect.poll(() => inputs.length).toBe(before + 1);
    const runningId = await page.getByLabel('选择自动成书与修订任务', { exact: true }).inputValue();
    await expect(detail()).toContainText('当前步骤 · 首次整书审读');
    await detail().getByRole('button', { name: '暂停自动修订', exact: true }).click();
    hold = false; for (const release of releases.splice(0)) release();
    await expect(detail().getByRole('heading', { name: '已暂停', exact: true })).toBeVisible();
    const paused = f.store.getBookCompletion(f.project.id, runningId); assert.equal(paused.usage.totalRequests, 1);
    assert.equal(paused.settings.budget.maxTotalTokens, 50000); assert.equal(paused.settings.maxRepairRounds, 3);
    await expect(detail().locator('input')).toHaveCount(0);
    await expect(detail()).toContainText('全程请求 · 1 / 100'); await screenshot('desktop-paused');
    await detail().getByRole('button', { name: '查看本轮审读记录', exact: true }).click();
    const reviewDetail = page.getByRole('region', { name: '所选审读任务', exact: true });
    await expect(reviewDetail).toContainText('此审读由上方的自动成书或修订任务统一控制');
    await expect(reviewDetail.getByRole('button', { name: '继续审读', exact: true })).toHaveCount(0);
    await expect(reviewDetail.getByRole('button', { name: '取消审读', exact: true })).toHaveCount(0);
    checks.push('form validates rounds and persists total budget; real in-flight request pauses without resetting usage');

    await detail().getByRole('button', { name: '按原预算继续自动修订', exact: true }).click();
    await expect(detail().getByRole('heading', { name: '本稿已通过 Agent 收束审查', exact: true })).toBeVisible({ timeout: 60000 });
    const completed = f.store.getBookCompletion(f.project.id, runningId); assert.equal(completed.status, 'completed'); assert(completed.current); assert(completed.usage.totalRequests > 1);
    assert.deepEqual(completed.settings, paused.settings);
    await screenshot('desktop-completed');
    checks.push('resumed parent finishes actual full review through final gate with the same fixed budget');
    await detail().getByRole('button', { name: '查看本轮审读记录', exact: true }).click();
    await expect(page.locator('[data-review-task]')).toHaveAttribute('data-review-task', completed.step.childId);
    checks.push('current child link selects its persisted review records');

    f.store.updatePolicy(f.project.id, { ...f.project.policy, version: 'completion-ui-changed' });
    await page.getByRole('button', { name: '刷新审读', exact: true }).click();
    await expect(detail().getByRole('heading', { name: '历史完成结果 · 当前稿已变化', exact: true })).toBeVisible();
    await expect(detail().getByRole('heading', { name: '本稿已通过 Agent 收束审查', exact: true })).toHaveCount(0);
    await screenshot('desktop-historical');
    checks.push('real policy change invalidates current completion while retaining historical result');

    await page.setViewportSize({ width: 390, height: 844 });
    await openForm(1); await form().scrollIntoViewIfNeeded(); await screenshot('mobile-create');
    await form().getByRole('button', { name: '开始自动修订与复评', exact: true }).click();
    await expect(detail().getByRole('heading', { name: '已暂停', exact: true })).toBeVisible({ timeout: 30000 });
    await expect(detail()).toContainText('全程请求 · 1 / 1');
    await expect(detail()).toContainText('固定总预算已达到上限');
    await expect(page.getByLabel('选择自动成书与修订任务', { exact: true }).locator('option:checked')).toContainText('已暂停');
    await expect(detail().getByRole('button', { name: '按原预算继续自动修订', exact: true })).toBeDisabled();
    await page.setViewportSize({ width: 390, height: 844 }); await detail().scrollIntoViewIfNeeded(); await screenshot('mobile-budget');
    await cancel(); checks.push('request cap pauses the parent, blocks budget reset and still permits cancel on mobile');

    retryScenario = true; await page.setViewportSize({ width: 1536, height: 1024 }); await openForm(300);
    await form().getByRole('button', { name: '开始自动修订与复评', exact: true }).click();
    const retryRegion = () => detail().getByRole('region', { name: '重新核验当前候选稿', exact: true });
    const retryButton = () => retryRegion().getByRole('button', { name: '重新核验此候选稿', exact: true });
    await expect(retryButton()).toBeEnabled({ timeout: 120000 });
    const retryTaskId = await page.getByLabel('选择自动成书与修订任务', { exact: true }).inputValue();
    const retryPath = new URL(`/api/projects/${f.project.id}/book-completions/${retryTaskId}`, app.url).href;
    const localSession = await (await page.request.get(new URL('/api/session', app.url).href)).json();
    async function readRetry() {
      const response = await page.request.get(retryPath, { headers: { 'X-Novel-Session': localSession.token } });
      assert.equal(response.status(), 200); return response.json();
    }
    const beforeRetry = await readRetry(), originalBeforeRetry = f.store.listAccepted(f.project.id);
    assert.equal(beforeRetry.task.reason, 'book-repair-work-unavailable'); assert.equal(beforeRetry.verificationRetry.attempt, 0);
    assert.equal(beforeRetry.verificationRetry.maxRetries, 2);
    const expected = beforeRetry.verificationRetry.expected;
    const firstVerify = workInputs.filter(input => input.scope.jobId === expected.jobId && input.scope.stage === 'verify');
    assert(firstVerify.length > 1, 'the same candidate must have a real multi-page first verification');
    assert(firstVerify.every(input => input.scope.currentCandidateId === expected.currentCandidateId && input.scope.scratch.textHash === expected.textHash));
    await expect(retryRegion()).toContainText('已额外重试 0 / 2 次'); await expect(retryRegion()).toContainText('会新增模型用量');
    await expect(retryRegion()).toContainText('保持候选稿与正式原稿不变');
    await retryRegion().scrollIntoViewIfNeeded(); await screenshot('desktop-verification-retry-viewport');
    await page.setViewportSize({ width: 390, height: 844 }); await retryRegion().scrollIntoViewIfNeeded(); await screenshot('mobile-verification-retry');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    const ordinaryResume = page.waitForResponse(response => response.url().endsWith(`/${retryTaskId}/resume`) && response.request().method() === 'POST');
    const resumedRead = page.waitForResponse(async response => {
      if (response.url() !== retryPath || response.request().method() !== 'GET') return false;
      const value = await response.json(); return value.task.status === 'paused' && !value.active && value.task.fence > beforeRetry.task.fence;
    }, { timeout: 30000 });
    await detail().getByRole('button', { name: '按原预算继续自动修订', exact: true }).click(); await ordinaryResume;
    await expect.poll(async () => { const value = await readRetry(); return value.task.status === 'paused' && !value.active; }, { timeout: 30000 }).toBe(true);
    await resumedRead;
    await expect(retryButton()).toBeEnabled();
    assert.equal(workInputs.filter(input => input.scope.jobId === expected.jobId && input.scope.stage === 'verify').length, firstVerify.length);
    assert.equal(f.store.getBookCompletionVerificationRetry(f.project.id, retryTaskId).attempt, 0);
    checks.push('a real multi-page unavailable verify exposes the parent-only retry action and fixed usage warning; ordinary resume creates no verification attempt');

    const latest = await readRetry(), requestsBeforeRetry = inputs.length;
    hold = true;
    const [retryResponse] = await Promise.all([
      page.waitForResponse(response => response.url() === retryPath + '/retry-repair-verification'
        && response.request().method() === 'POST', { timeout: 30000 }),
      retryButton().click(),
    ]);
    assert(retryResponse.ok(), 'verification retry response: ' + retryResponse.status());
    // Starting a new lease and rebuilding the candidate view can outlast the HTTP acknowledgement.
    await expect.poll(() => inputs.length, { timeout: 30000 }).toBe(requestsBeforeRetry + 1);
    assert.equal(retryPosts.length, 1); assert.deepEqual(retryPosts[0], latest.verificationRetry.expected); assert(!('requestId' in retryPosts[0]));
    assert.deepEqual(f.store.listAccepted(f.project.id), originalBeforeRetry, 'authorization does not change the official manuscript');
    const retryInput = workInputs.at(-1); assert.equal(retryInput.scope.version, 'book-repair-work-scope-v2');
    assert.equal(retryInput.scope.retry.attempt, 1); assert.equal(retryInput.scope.currentCandidateId, expected.currentCandidateId);
    assert.equal(retryInput.scope.scratch.textHash, expected.textHash);
    hold = false; for (const release of releases.splice(0)) release();
    await expect(detail().getByRole('heading', { name: '本稿已通过 Agent 收束审查', exact: true })).toBeVisible({ timeout: 120000 });
    const afterRetry = f.store.getBookCompletion(f.project.id, retryTaskId);
    assert.deepEqual(afterRetry.settings, beforeRetry.task.settings); assert(afterRetry.usage.totalRequests > beforeRetry.task.usage.totalRequests);
    const repeated = workInputs.filter(input => input.scope.jobId === expected.jobId && input.scope.version === 'book-repair-work-scope-v2');
    assert.equal(repeated.length, firstVerify.length); assert(repeated.every(input => input.scope.currentCandidateId === expected.currentCandidateId && input.scope.scratch.textHash === expected.textHash));
    assert.deepEqual(repeated.map(input => [input.scope.assignment.targetIndex, input.scope.assignment.actionIndex, input.scope.document.page.index]),
      firstVerify.map(input => [input.scope.assignment.targetIndex, input.scope.assignment.actionIndex, input.scope.document.page.index]));
    assert.equal(f.store.listAccepted(f.project.id)[0].candidateId, expected.currentCandidateId);
    await expect(retryRegion()).toHaveCount(0);
    checks.push('explicit retry posts the displayed immutable expectation, rechecks every target page on the same candidate and text, retains the original total budget, then publishes and completes a fresh whole-book review');

    if (await page.locator('.book-completion-repair').getAttribute('open') === null) await page.locator('.book-completion-repair > summary').click();
    const retryDirectory = detail().getByRole('region', { name: '修订目标目录与规划', exact: true });
    await retryDirectory.getByRole('button', { name: '查看完整修订目标', exact: true }).click();
    await retryDirectory.getByRole('button', { name: '查看目标 1 详情', exact: true }).click();
    const retryTarget = retryDirectory.getByRole('region', { name: '修订目标详情', exact: true });
    const requestsBeforeHistory = inputs.length;
    await retryTarget.getByRole('button', { name: '修改与核验', exact: true }).click();
    await expect(retryTarget).toContainText('首次核验 · 历史核验尝试');
    await expect(retryTarget).toContainText('第 1 次重新核验 · 当前核验尝试');
    await expect(retryTarget).toContainText('此不可用判断保留在历史尝试中');
    await expect(retryTarget).toContainText('本页核验通过');
    await retryTarget.scrollIntoViewIfNeeded(); await screenshot('mobile-verification-attempts');
    assert.equal(await retryTarget.evaluate(el => el.scrollWidth > el.clientWidth), false);
    const currentAttempt = retryTarget.locator('[data-work-page]').filter({ hasText: '第 1 次重新核验 · 当前核验尝试' }).first();
    await currentAttempt.scrollIntoViewIfNeeded(); await screenshot('mobile-verification-current');
    await page.setViewportSize({ width: 1536, height: 1024 }); await retryTarget.scrollIntoViewIfNeeded(); await screenshot('desktop-verification-attempts-viewport');
    await currentAttempt.scrollIntoViewIfNeeded(); await screenshot('desktop-verification-current-viewport');
    assert.equal(inputs.length, requestsBeforeHistory);
    checks.push('read-only target history separates the retained unavailable first attempt from the current satisfied retry for the same published candidate at desktop and mobile sizes');
    await expect(page.locator('vite-error-overlay')).toHaveCount(0);
    assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(failures, []); assert.deepEqual(external, []);
    const result = { passed: true, command: 'npm --prefix web run test:book-completion-ui', url: app.url, browser: browser.version(), channel: 'msedge',
      fallback: 'Browser plugin not available; existing project Playwright.', viewports: ['1536x1024', '390x844'], checks, errors, warnings, external,
      localRequests: inputs.length, targetReadRequests: targetReads.length, verificationRetryPosts: retryPosts.length, realModelCalls: 0, output };
    await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result));
  } catch (error) { await screenshot('failure'); await writeFile(join(output, 'failure.json'), JSON.stringify({ error: error.stack, errors, warnings, failures }, null, 2)); throw error; }
} finally {
  hold = false; for (const release of releases.splice(0)) release();
  await context?.close(); await browser?.close(); await app?.close();
  remote.closeAllConnections(); if (remote.listening) await new Promise(resolve => remote.close(resolve)); connections.close();
  for (const fn of cleanup.reverse()) await fn();
}
