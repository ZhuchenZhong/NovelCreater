import { openProject, projectSection, globalPage } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { startWorkbench } from '../../dist/app/server.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { completionResponse } from '../../test/helpers/book-completion-fixture.mjs';

// Browser plugin not available; existing project Playwright + actual Edge.
// Flow: empty novel -> write-to-book -> published intent pause -> same-budget
// resume -> next batch -> whole-book review -> current final gate, with costs.
// Only provider choices are synthetic. HTTP, persistence, runners and UI are real.
const output = await mkdtemp(join(tmpdir(), 'NovelCreater-book-writing-ui-'));
const store = new NovelStore(':memory:'), secrets = new Map();
const connections = new ConnectionStore(':memory:', { vault: {
  async protect(value) { const id = randomUUID(); secrets.set(id, value); return id; },
  async unprotect(id) { return secrets.get(id); },
} });
const provider = new FixtureProvider(), signal = new AbortController().signal;
const inputs = [], requests = [], failures = [], errors = [], warnings = [], external = [], checks = [];
let holdBatch = 1, releases = [], browser, context, app, page;
const release = () => { for (const resolve of releases.splice(0)) resolve(); };
async function choose(input) {
  inputs.push(input);
  const { context: current, operation, kind } = input;
  if (operation === 'book-intent') {
    if (current.intent.batch === holdBatch) await new Promise(resolve => releases.push(resolve));
    const window = current.intent.windows[0], quote = [...window.text].slice(0, 12).join('');
    const action = current.project.title === '达到批次上限' || current.intent.batch === 1 ? 'continue-writing' : 'begin-review';
    return { name: 'submit_book_intent', args: { version: 'book-intent-submission-v1', scopeId: current.intent.scopeId, scopeHash: current.intent.scopeHash,
      action, chapters: action === 'continue-writing' ? 1 : null, instruction: action === 'continue-writing' ? '写归还旧信以后的选择，不重复首章。' : '',
      reason: '本地机制测试只选择下一步，不声明小说质量或全书完成。',
      evidence: [{ revisionId: window.revisionId, textHash: window.textHash, start: window.start, end: window.start + [...quote].length, quote }],
      limitations: ['只读取选定正文窗口，整书审读尚未开始。'] } };
  }
  if (operation === 'design') return { name: 'submit_design', args: await provider.design(current, signal) };
  if (operation === 'plan') return { name: 'submit_plan', args: await provider.plan(current, signal) };
  if (operation === 'replan') return { name: 'submit_replan', args: await provider.replan(current, signal) };
  if (operation === 'draft') return { name: 'submit_text', args: { text: `第${current.chapter}章。她把旧信交给渡口的守门人，留下等一句迟来的解释。` } };
  if (operation === 'review') return { name: 'submit_review', args: { status: 'pass', issues: [], summary: '本地机制测试，不代表文学质量。',
    ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) } };
  assert.fail(`Unexpected writing operation: ${operation}`);
}
const remote = createServer((req, res) => { void (async () => {
  try {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()); requests.push(body);
    let response;
    if (body.tools.some(tool => tool.function?.name === 'read_context')) {
      const result = body.messages.findLast(message => message.role === 'tool');
      response = result ? await choose(JSON.parse(typeof result.content === 'string' ? result.content : result.content.map(part => part.text).join(''))) : { name: 'read_context', args: {} };
    } else {
      const user = body.messages.find(message => message.role === 'user');
      const input = JSON.parse(typeof user.content === 'string' ? user.content : user.content.find(part => part.type === 'text').text);
      inputs.push(input); const result = completionResponse(input, { createConcern: false });
      response = { name: result.toolName, args: result.submission };
    }
    if (res.destroyed) return;
    const base = { id: 'writing-ui', object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: response.name, arguments: JSON.stringify(response.args) } }] }, finish_reason: null }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } })}\n\ndata: [DONE]\n\n`);
  } catch (error) { failures.push(error.stack); if (!res.headersSent) res.writeHead(500); res.end(); }
})(); });
try {
  await new Promise(resolve => remote.listen(0, '127.0.0.1', resolve));
  const connection = await connections.upsert({ displayName: '本地成书机制检查', profile: { protocol: 'openai-completions', modelId: 'fixture-model',
    baseUrl: `http://127.0.0.1:${remote.address().port}/v1` }, apiKey: 'synthetic-book-writing-key' });
  const project = store.createProject({ title: '从空书开始的两封信', brief: '两位同名者在渡口澄清旧信的误会，允许安静结尾。', genres: ['关系', '悬疑'] });
  app = await startWorkbench({ store, connections, webRoot: fileURLToPath(new URL('../dist/', import.meta.url)), port: 0 });
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce' });
  page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); if (message.type() === 'warning') warnings.push(message.text()); });
  page.on('request', request => { const url = new URL(request.url()); if (url.hostname && url.hostname !== '127.0.0.1') external.push(request.url()); });
  const region = () => page.getByRole('region', { name: '自动成书与修订', exact: true });
  const detail = () => page.getByRole('article', { name: '自动成书任务详情', exact: true });
  const form = () => page.locator('.book-completion-new form');
  const shot = name => page.screenshot({ path: join(output, name + '.png'), fullPage: !name.startsWith('mobile-') });
  const openReview = () => projectSection(page, '整本审读');
  async function waitForWholeBookGate() {
    const started = performance.now(); let progressed = started, requests = -1;
    const heading = detail().getByRole('heading', { name: '本稿已通过 Agent 收束审查', exact: true });
    for (;;) {
      const now = performance.now();
      assert(now - started < 420000, 'Whole-book review exceeded the 420-second total limit.');
      const text = await detail().getByText(/^全程请求 ·/u).innerText({ timeout: 1000 });
      const match = /^全程请求 · ([\d,]+) \/ ([\d,]+)$/u.exec(text); assert(match, text);
      const current = Number(match[1].replaceAll(',', ''));
      if (current > requests) {
        requests = current; progressed = now;
        console.log(JSON.stringify({ event: 'whole-book-review-progress', elapsedMs: Math.round(now - started), requests }));
      }
      if (await heading.isVisible()) return;
      assert(now - progressed < 60000, `Whole-book review stalled for 60 seconds at ${requests} requests.`);
      await page.waitForTimeout(500);
    }
  }
  async function openForm(batches = 3) {
    await page.locator('.book-completion-new > summary').click();
    await form().getByLabel('请求次数上限', { exact: true }).fill('300');
    await form().locator('[name=unknownUsagePolicy]').selectOption('allow-with-request-cap');
    await form().getByLabel('写作批次上限', { exact: true }).fill(String(batches));
    await form().getByLabel('每批章节上限', { exact: true }).fill('2');
  }
  await page.goto(app.url); await openProject(page, project.title); await expect(page).toHaveTitle('NovelCreater · 小说工作台');
  await expect(page.getByRole('heading', { name: project.title, exact: true })).toBeVisible();
  assert.equal(new URL(page.url()).origin, new URL(app.url).origin);
  await openReview(); await expect(region().getByRole('heading', { name: '自动成书与修订', exact: true })).toBeVisible();
  await shot('desktop-empty-overview'); await openForm();
  await expect(form().getByLabel('任务目标', { exact: true })).toHaveValue('write-to-book');
  await expect(form().locator('option[value=review]')).toHaveJSProperty('disabled', true);
  await expect(form().getByRole('button', { name: '开始持续写到成书', exact: true })).toBeEnabled();
  await form().getByLabel('首批章节数', { exact: true }).fill('3');
  await form().getByRole('button', { name: '开始持续写到成书', exact: true }).click();
  await expect(form().getByRole('alert')).toContainText('首批章节数不能超过每批章节上限');
  assert.equal(store.listBookCompletions(project.id).length, 0);
  await form().getByLabel('首批章节数', { exact: true }).fill('1');
  await form().getByLabel('任务目标', { exact: true }).scrollIntoViewIfNeeded(); await shot('desktop-empty-form');
  await page.setViewportSize({ width: 390, height: 844 }); await form().scrollIntoViewIfNeeded(); await shot('mobile-empty-form');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.setViewportSize({ width: 1536, height: 1024 });
  checks.push('Empty novel defaults to continuous writing, disables review-only mode, validates batch size, and renders on desktop/mobile');

  await form().getByRole('button', { name: '开始持续写到成书', exact: true }).click();
  await expect(form()).toHaveCount(0);
  await expect.poll(() => releases.length, { timeout: 60000 }).toBe(1);
  const first = store.listBookCompletions(project.id)[0], childId = first.step.childId;
  assert.equal(first.settings.version, 'book-completion-settings-v2'); assert.equal(first.step.payload.purpose, 'initial-write');
  assert.equal(store.listAccepted(project.id).length, 1); assert.equal(store.getJob(project.id, childId).phase, 'intent');
  await expect(detail()).toContainText('写作批次 · 1 / 3'); await expect(detail()).toContainText('修订轮数 · 0 / 3');
  await expect(detail()).toContainText('本批正文已发布，正在判断');
  await expect(page.locator('.writing-control')).toContainText('判断续写或整书审读');
  await expect(page.locator('.writing-control')).toContainText('由自动成书或修订任务统一控制');
  await expect(page.locator('.writing-control').getByRole('button', { name: '取消任务', exact: true })).toHaveCount(0);
  await shot('desktop-first-intent');
  await detail().getByRole('button', { name: '暂停自动成书', exact: true }).click();
  holdBatch = 2; release();
  await expect(detail().getByRole('heading', { name: '已暂停', exact: true })).toBeVisible({ timeout: 30000 });
  await expect(detail()).toContainText('本批正文已发布，等待判断');
  const paused = store.getBookCompletion(project.id, first.id), before = paused.usage.totalRequests;
  assert.equal(store.getJob(project.id, childId).phase, 'intent'); assert.equal(paused.writingBatches, 1);
  checks.push('First batch publishes before intent; parent pause retains the same intent-phase child and original total usage');

  await detail().getByRole('button', { name: '按原预算继续自动成书', exact: true }).click();
  await expect.poll(() => releases.length, { timeout: 60000 }).toBe(1);
  await expect(detail()).toContainText('第 2 批写作 · 按上一批判断继续');
  await expect(detail()).toContainText('写作批次 · 2 / 3'); await expect(detail()).toContainText('修订轮数 · 0 / 3');
  const continued = store.getBookCompletion(project.id, first.id);
  assert.deepEqual(continued.settings, paused.settings); assert(continued.usage.totalRequests > before);
  assert.equal(inputs.filter(input => input.operation === 'draft' && input.context.chapter === 1).length, 1);
  assert.equal(store.listAccepted(project.id).length, 2);
  await shot('desktop-second-batch');
  await page.setViewportSize({ width: 390, height: 844 }); await detail().scrollIntoViewIfNeeded(); await shot('mobile-second-batch');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.equal(await region().evaluate(element => element.scrollWidth > element.clientWidth), false);
  await page.setViewportSize({ width: 1536, height: 1024 });
  holdBatch = -1; release();
  await waitForWholeBookGate();
  await expect(detail().getByRole('heading', { name: '本稿已通过 Agent 收束审查', exact: true })).toBeVisible();
  const complete = store.getBookCompletion(project.id, first.id);
  assert.equal(complete.status, 'completed'); assert(complete.current); assert.equal(complete.step.kind, 'review');
  assert.equal(complete.writingBatches, 2); assert.equal(complete.repairRounds, 0);
  assert.equal(inputs.filter(input => input.operation === 'design').length, 4);
  await shot('desktop-completed');
  checks.push('Resume does not rewrite chapter one; a second autonomous batch stays separate from repair rounds and actual final review gates completion');

  await projectSection(page, '任务');
  const result = page.locator('.received-result-list > li').filter({ hasText: '本批发布后 · 收束判断' }).first();
  await expect(result).toBeVisible(); await result.getByRole('button', { name: '查看结果', exact: true }).click();
  await expect(page.getByRole('region', { name: '已接收结果详情', exact: true })).toContainText('本批发布后 · 收束判断');
  await shot('desktop-intent-receipt');
  await page.getByRole('button', { name: '关闭查看已接收结果', exact: true }).click();
  await globalPage(page, '用量与费用');
  const filter = page.getByRole('form', { name: '费用筛选', exact: true });
  await filter.locator('select[name=operation]').selectOption('book-intent');
  await filter.getByRole('button', { name: '应用筛选', exact: true }).click();
  await expect(page.locator('.billing-request-row').first()).toContainText('本批发布后 · 收束判断');
  await expect(page.locator('.billing-request-row').first()).not.toContainText('第 3 章');
  await page.locator('.billing-request-row').first().scrollIntoViewIfNeeded(); await shot('desktop-intent-costs');
  checks.push('Stored raw intent and cost-center operation filter identify batch-level decisions without inventing a next chapter');

  const limited = store.createProject({ title: '达到批次上限', brief: '在渡口归还旧信。', genres: ['关系'] });
  await page.reload(); await openProject(page, '达到批次上限', 0);
  await openReview(); await openForm(1);
  await form().getByRole('button', { name: '开始持续写到成书', exact: true }).click();
  await expect(detail()).toContainText('已达到固定写作批次上限', { timeout: 60000 });
  await expect(detail().getByRole('heading', { name: '已暂停', exact: true })).toBeVisible();
  await expect(detail().getByRole('button', { name: '按原预算继续自动成书', exact: true })).toBeDisabled();
  assert.equal(store.listBookCompletions(limited.id)[0].writingBatches, 1);
  assert.equal(store.listAccepted(limited.id).length, 1);
  await page.setViewportSize({ width: 390, height: 844 }); await detail().scrollIntoViewIfNeeded(); await shot('mobile-batch-limit');
  await detail().getByRole('button', { name: '取消自动成书', exact: true }).click();
  await detail().getByRole('button', { name: '确认取消自动成书', exact: true }).click();
  await expect(detail().getByRole('heading', { name: '已取消', exact: true })).toBeVisible();
  assert.equal(store.listAccepted(limited.id).length, 1);
  checks.push('Fixed batch cap pauses without claiming completion; mobile cancellation preserves published prose');
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []); assert.deepEqual(failures, []);
  const resultData = { passed: true, browser: browser.version(), channel: 'msedge', url: app.url, viewports: ['1536x1024', '390x844'],
    fallback: 'Browser plugin not available; existing project Playwright.', checks, errors, warnings, external,
    localRequests: requests.length, realModelCalls: 0, output };
  await writeFile(join(output, 'result.json'), JSON.stringify(resultData, null, 2)); console.log(JSON.stringify(resultData));
} catch (error) {
  if (page) { await page.screenshot({ path: join(output, 'failure.png'), fullPage: true }); await writeFile(join(output, 'failure.html'), await page.content()); }
  await writeFile(join(output, 'failure.json'), JSON.stringify({ error: error.stack, errors, warnings, failures, operations: inputs.map(input => input.operation ?? input.scope?.purpose ?? input.view), tasks: store.listProjects().flatMap(project => store.listBookCompletions(project.id)) }, null, 2));
  throw error;
} finally {
  holdBatch = -1; release(); await context?.close(); await browser?.close(); await app?.close();
  remote.closeAllConnections(); if (remote.listening) await new Promise(resolve => remote.close(resolve));
  connections.close(); store.close();
}
