import { globalPage } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, expect } from '@playwright/test';
import { NovelStore } from '../../dist/core/store.js';
import { BillingPersistence } from '../../dist/billing/persistence.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { startWorkbench } from '../../dist/app/server.js';

// Browser plugin not available: use the existing Edge/Playwright workflow.
// Real HTTP + SQLite, orphan billing fixtures only. No credentials, image generation or external calls.
const output = await mkdtemp(join(tmpdir(), 'NovelCreater-image-billing-ui-'));
const path = join(output, 'novels.sqlite'), store = new NovelStore(path);
const project = store.createProject({ title: '渡口配图', genres: ['悬疑'], brief: '封面与章节插图的费用夹具。' });
const db = new DatabaseSync(path), ledger = new BillingPersistence(db);
const hash = value => createHash('sha256').update(value).digest('hex');
const cover = { kind: 'cover', projectId: project.id, title: '请求时的渡口', titleHash: hash('请求时的渡口'), creationRef: { revision: 1, hash: 'a'.repeat(64), inputHash: 'b'.repeat(64) } };
const chapter = { kind: 'chapter', projectId: project.id, visibility: 'private', chapter: 7, candidateId: 'private-draft-exact', textHash: 'c'.repeat(64), contextId: null, contextHash: null, revisionJobId: 'private-revision' };
const counted = { status: 'known', inputTokens: 13, outputTokens: 17, totalTokens: 30, cachedInputTokens: 3, inputImageTokens: 8, inputTextTokens: 5, outputImageTokens: 16, outputTextTokens: 1 };
const unknown = { status: 'unknown', inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, inputImageTokens: null, inputTextTokens: null, outputImageTokens: null, outputTextTokens: null };
let now = Date.now();
function request(id, stage, target = cover, taskId = 'cover-task', source = 'openrouter') {
  const protocol = stage === 'generate' ? source === 'openrouter' ? 'openrouter-images' : 'openai-images' : source === 'chatgpt' ? 'openai-responses' : 'openai-completions';
  ledger.reserve({ version: 'billing-request-v2', id, projectId: project.id, projectTitle: project.title,
    subject: { kind: 'image-task', taskId, attemptId: `attempt-${id}`, stage, target }, connectionId: 'deleted-image-or-text-connection',
    modelId: stage === 'generate' ? 'image/fixture' : 'text/fixture', protocol, createdAt: now++,
    billing: { source, mode: source === 'chatgpt' ? 'subscription' : 'api', displayName: '请求时的连接', revision: 1 } });
  ledger.settle(id, { status: 'cancelled', errorCode: 'CANCELLED', usage: { status: 'unknown' } }, now++);
}
request('cover-brief', 'brief'); request('cover-generation', 'generate'); request('cover-review', 'review', cover, 'cover-task', 'chatgpt');
request('guard-review', 'review', cover, 'guard-task');
ledger.observe('cover-brief', { source: 'response-header', generationId: 'gen-image-brief-ui' }, now++);
ledger.observe('guard-review', { source: 'response-header', generationId: 'gen-image-review-ui' }, now++);
ledger.observe('cover-generation', { source: 'image-response', protocol: 'openrouter-images', usage: counted, generationId: 'gen-image-ui',
  cost: { currency: 'USD', amount: '0.000000000000000000000000000000000001', raw: '1e-36' }, rawCost: '1e-36' }, now++);
request('chapter-unknown', 'generate', chapter, 'chapter-task', 'custom-api');
ledger.observe('chapter-unknown', { source: 'image-response', protocol: 'openai-images', usage: counted, costError: 'unsupported', rawCost: '100' }, now++);
request('cover-conflict', 'generate', cover, 'conflict-task');
ledger.observe('cover-conflict', { source: 'image-response-header', protocol: 'openrouter-images', generationId: 'gen-header-ui', usage: unknown }, now++);
ledger.observe('cover-conflict', { source: 'image-response', protocol: 'openrouter-images', generationId: 'gen-body-ui', usage: counted, cost: { currency: 'USD', amount: '0.1', raw: '0.1' }, rawCost: '0.1' }, now++);
// A v1 row verifies writing labels still coexist on the same page.
ledger.reserve({ version: 'billing-request-v1', id: 'writing-row', projectId: project.id, projectTitle: project.title, jobId: 'writing-history', connectionId: 'writing-history', modelId: 'text/old', protocol: 'openai-completions', chapter: 2, candidateId: null, phase: 'draft', createdAt: now++, billing: { source: 'custom-api', mode: 'api', displayName: '文字连接', revision: 1 } });
let connectionReads = 0, credentialReads = 0;
const connections = new ConnectionStore(':memory:', { vault: { async protect() { throw Error('No credentials in fixture'); }, async unprotect() { credentialReads++; throw Error('No credentials in fixture'); } } });
const getConnection = connections.get.bind(connections), getResolved = connections.getResolved.bind(connections);
connections.get = (...args) => { connectionReads++; return getConnection(...args); };
connections.getResolved = (...args) => { credentialReads++; return getResolved(...args); };
const app = await startWorkbench({ store, connections, webRoot: resolve('dist'), port: 0, allowFixture: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce' });
const page = await context.newPage(), errors = [], warnings = [], external = [], checks = [], mutations = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => { if (event.type() === 'error') errors.push(event.text()); if (event.type() === 'warning') warnings.push(event.text()); });
page.on('request', request => { const url = new URL(request.url()); if (url.hostname && url.hostname !== '127.0.0.1') external.push(request.url()); if (request.method() !== 'GET') mutations.push(url.pathname); });
const list = () => page.locator('.billing-request-list'), detail = () => page.getByRole('dialog', { name: '请求用量与费用' });
const form = () => page.getByRole('form', { name: '费用筛选' });
const shot = name => page.screenshot({ path: join(output, `${name}.png`), fullPage: false });
async function filter(taskId = '', stage = '') {
  await form().getByLabel('图片任务编号', { exact: true }).fill(taskId);
  await form().getByRole('combobox', { name: '图片阶段', exact: true }).selectOption(stage);
  await Promise.all([page.waitForResponse(response => response.url().includes('/api/billing?') && response.request().method() === 'GET'), form().getByRole('button', { name: '应用筛选' }).click()]);
  await expect(page.locator('.billing-loading')).toHaveCount(0);
}
try {
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  for (const id of ['cover-brief', 'cover-generation', 'guard-review']) {
    const read = await fetch(`${app.url}/api/billing/requests/${id}`, { headers: { 'x-novel-session': token } });
    assert.deepEqual((await read.json()).reconciliation, { eligible: false, reason: 'image-task' });
    const denied = await fetch(`${app.url}/api/billing/requests/${id}/reconcile`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-novel-session': token }, body: '{}' });
    assert.ok(denied.status >= 400); assert.equal((await denied.json()).error.code, 'BILLING_RECONCILIATION_UNAVAILABLE');
  }
  assert.equal(connectionReads, 0); assert.equal(credentialReads, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM capacity_reconciliation_channels').get().n, 0);
  checks.push('Direct HTTP GET/POST rejects reconciliation for brief/generate/review before writing connection lookup, credential resolution or capacity reservation');
  await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台');
  await globalPage(page, '用量与费用');
  await expect(page.getByRole('heading', { name: '用量与费用', exact: true })).toBeVisible();
  await expect(list().locator('.billing-request-row')).toHaveCount(7);
  await expect(list()).toContainText('第 2 章 · 起稿准备与写作');
  await expect(list()).toContainText('封面 · 生成图片');
  await expect(list()).toContainText('封面 · 配图构思');
  await expect(list()).toContainText('封面 · 图片审查');
  await expect(list()).not.toContainText('第  章'); await expect(list()).not.toContainText('第 null 章');
  await expect(page.locator('.billing-usage-summary')).toContainText('已知输入 39 token · 已知输出 51 token');
  await shot('01-image-billing-desktop'); checks.push('Mixed v1/v2 labels, all three image stages and cover without fictitious chapter; totals count 13/17 tokens per image response once');

  await filter('cover-task', 'generate'); await expect(list().locator('.billing-request-row')).toHaveCount(1);
  await expect(list()).toContainText('US$ 0.000000000000000000000000000000000001');
  await list().locator('.billing-request-row').click(); await expect(detail()).toContainText('请求时书名：请求时的渡口');
  await expect(detail()).toContainText('图片任务暂不支持补查');
  await expect(detail().getByRole('button', { name: '核对 OpenRouter 费用' })).toHaveCount(0);
  await detail().getByText(/费用来源与记录/).click(); await expect(detail()).toContainText('原始金额记录：1e-36');
  await expect(detail()).toContainText('其中图像输入 / 文字输入：8 / 5');
  await expect(detail()).toContainText('其中图像输出 / 文字输出：16 / 1');
  await expect(detail()).toContainText('不额外叠加'); await shot('02-image-billing-evidence');
  await detail().getByRole('button', { name: '查看此任务全部用量' }).click();
  await expect(list().locator('.billing-request-row')).toHaveCount(3);
  await expect(form().getByLabel('图片任务编号', { exact: true })).toHaveValue('cover-task');
  await expect(form().getByRole('combobox', { name: '图片阶段', exact: true })).toHaveValue('');
  await expect(page.locator('.billing-usage-summary')).toContainText('已知输入 13 token · 已知输出 17 token');
  checks.push('Image task/stage filters reach exact row; tiny actual USD and original decimal are retained; detail exposes frozen target and subsets; task shortcut clears stage and includes brief/review');

  await filter('cover-task', 'review'); await expect(list()).toContainText('订阅用量'); await expect(list()).not.toContainText('US$');
  await list().locator('.billing-request-row').click(); await expect(detail()).toContainText('图片任务暂不支持补查');
  await expect(detail().getByRole('button', { name: '核对 OpenRouter 费用' })).toHaveCount(0); await detail().getByRole('button', { name: '关闭窗口' }).click();
  await filter('chapter-task'); await expect(list()).toContainText('第 7 章私有稿插图'); await expect(list()).toContainText('实际费用未知');
  await expect(list()).not.toContainText('US$'); await expect(page.locator('.billing-totals')).not.toContainText('US$ 0');
  await expect(page.locator('.billing-totals')).toContainText('0 次请求提供金额');
  await list().locator('.billing-request-row').click(); await expect(detail()).toContainText('请求时稿件编号：private-draft-exact');
  await detail().getByText(/费用来源与记录/).click(); await expect(detail()).toContainText('此接口未提供可确认的美元金额');
  await expect(detail()).not.toContainText('US$ 100'); await detail().getByRole('button', { name: '关闭窗口' }).click();
  checks.push('Image review subscription remains unpriced; private chapter frozen target is explicit; custom provider amount cannot become USD or misleading zero');

  await filter('conflict-task'); await list().locator('.billing-request-row').click();
  await expect(detail()).toContainText('费用待核实'); await detail().getByText(/费用来源与记录/).click();
  await expect(detail()).toContainText('图片响应头'); await expect(detail()).toContainText('图片请求返回用量');
  await expect(detail()).toContainText('gen-header-ui'); await expect(detail()).toContainText('gen-body-ui');
  await detail().getByRole('button', { name: '关闭窗口' }).click(); checks.push('Conflicting header/body generation identities are both displayed, not silently replaced');

  await filter('cover-task'); await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('heading', { name: '用量与费用', exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await shot('03-image-billing-mobile');
  await list().locator('.billing-request-row').filter({ hasText: '生成图片' }).click();
  await shot('04-image-detail-mobile');
  await detail().getByText(/费用来源与记录/).click(); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await detail().locator('.billing-observations article').scrollIntoViewIfNeeded();
  await shot('05-image-evidence-mobile'); checks.push('390px filters and expanded evidence dialog have no horizontal overflow');
  assert.equal(await page.locator('vite-error-overlay, nextjs-portal').count(), 0);
  assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []); assert.deepEqual(mutations, []);
  assert.equal(connectionReads, 0); assert.equal(credentialReads, 0);
  const result = { date: new Date().toISOString(), baseURL: app.url, browser: 'Microsoft Edge / Playwright (Browser plugin not available)', viewports: ['1536x1024', '390x844'], checks, errors, warnings, external, mutations, output,
    boundary: 'Real local HTTP and SQLite orphan billing rows; no image runner, remote provider, credentials or paid inference tested.' };
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result, null, 2));
} catch (error) { await shot('failure').catch(() => {}); console.error(`UI evidence: ${output}`); throw error; }
finally { await browser.close(); await app.close(); db.close(); store.close(); connections.close(); }
