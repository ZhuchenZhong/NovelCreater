import { chooseCatalogModel, openProject, globalPage } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { OpenRouterClient } from '../../dist/agent/openrouter.js';
import { startWorkbench } from '../../dist/app/server.js';

// Browser plugin unavailable: actual Edge, production HTTP/SQLite and a loopback-only provider.
// No user credentials, inference calls or live account balance are involved.
const output = await mkdtemp(join(tmpdir(), 'NovelCreater-openrouter-ui-'));
const secret = 'synthetic-browser-openrouter-key', secrets = new Map(), providerReads = [];
const model = (id, name, output = 12000) => ({ id, name, context_length: 100000,
  architecture: { input_modalities: ['text'], output_modalities: ['text'] }, supported_parameters: ['tools'],
  top_provider: { context_length: 100000, max_completion_tokens: output }, pricing: { prompt: '0.000001', completion: '0.000003' } });
let directoryStatus = 200;
const remote = createServer((req, res) => {
  assert.equal(req.method, 'GET'); assert.equal(req.headers.authorization, `Bearer ${secret}`);
  providerReads.push(req.url);
  const directory = req.url === '/api/v1/models/user';
  assert.ok(directory || ['/api/v1/generation?id=gen-ui-reconcile', '/api/v1/generation?id=gen-ui-pending'].includes(req.url));
  res.writeHead(directory ? directoryStatus : 200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(directory ? directoryStatus === 200 ? { data: [model('fiction/writer', '写作模型'), model('fiction/fallback', '保守上限模型', null), model('fiction/batch:batch', '批处理模型')] } : { error: { message: secret } }
    : { data: { id: new URL(req.url, 'http://127.0.0.1').searchParams.get('id'), total_cost: '0.000000012345678901', model: 'fiction/writer', provider_name: '本地账单夹具', native_tokens_prompt: 100, native_tokens_completion: 30 } }));
});
await new Promise(done => remote.listen(0, '127.0.0.1', done));
const remoteURL = `http://127.0.0.1:${remote.address().port}`;
const connections = new ConnectionStore(':memory:', { vault: {
  async protect(value, scope) { const id = randomUUID(); secrets.set(id, { value, scope }); return id; },
  async unprotect(id, scope) { const item = secrets.get(id); assert.equal(item.scope, scope); return item.value; },
}, openrouter: new OpenRouterClient({ fetch: (input, options) => {
  const url = new URL(input); assert.equal(url.origin, 'https://openrouter.ai');
  return fetch(remoteURL + url.pathname + url.search, options);
} }) });
let now = Date.now();
const store = new NovelStore(':memory:', { now: () => now });
const app = await startWorkbench({ store, connections, webRoot: resolve('dist'), port: 0, allowFixture: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce' });
const page = await context.newPage(), errors = [], warnings = [], external = [], checks = [], expectedHTTPFailures = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => { if (event.type() === 'error') {
  if (event.location().url.endsWith('/api/openrouter/models') && /the server responded with a status of (400|401)/.test(event.text())) expectedHTTPFailures.push({ message: event.text(), path: '/api/openrouter/models' }); else errors.push({ message: event.text(), location: event.location() });
} if (event.type() === 'warning') warnings.push(event.text()); });
page.on('request', request => { const url = new URL(request.url()); if (url.hostname && url.hostname !== '127.0.0.1') external.push(request.url()); });
async function shot(name) { await page.screenshot({ path: join(output, `${name}.png`), fullPage: true }); }
const list = () => page.locator('.billing-request-list'), detail = () => page.getByRole('dialog', { name: '请求用量与费用' });
async function filter(values = {}) {
  const form = page.getByRole('form', { name: '费用筛选' });
  await form.getByRole('combobox', { name: '小说', exact: true }).selectOption(values.project ?? '');
  if (values.job) { await expect(form.getByRole('combobox', { name: '任务', exact: true })).toBeEnabled(); await form.getByRole('combobox', { name: '任务', exact: true }).selectOption(values.job); }
  await form.getByRole('combobox', { name: '服务来源', exact: true }).selectOption(values.source ?? '');
  await form.getByLabel('配置模型', { exact: true }).fill(values.model ?? '');
  await form.getByRole('combobox', { name: '步骤', exact: true }).selectOption(values.operation ?? '');
  await form.getByLabel('开始日期', { exact: true }).fill(values.from ?? '');
  await form.getByLabel('结束日期', { exact: true }).fill(values.to ?? '');
  await form.getByRole('combobox', { name: '每页请求', exact: true }).selectOption('10');
  await Promise.all([page.waitForResponse(response => response.url().includes('/api/billing?') && response.request().method() === 'GET'), form.getByRole('button', { name: '应用筛选' }).click()]);
  await expect(page.locator('.billing-loading')).toHaveCount(0);
}
try {
  await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台');
  await globalPage(page, '模型连接');
  await page.getByRole('button', { name: '添加连接', exact: true }).click();
  await expect(page.getByRole('combobox', { name: '连接类型', exact: true })).toHaveValue('openrouter');
  await expect(page.getByLabel('接口地址', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('协议', { exact: true })).toHaveCount(0);
  const key = page.getByLabel('OpenRouter API key', { exact: true });
  await key.fill(secret); await key.press('Tab');
  await expect(page.getByRole('combobox', { name: 'OpenRouter 模型', exact: true })).toBeEnabled();
  await page.getByRole('combobox', { name: 'OpenRouter 模型', exact: true }).click();
  const models = page.getByRole('dialog', { name: 'OpenRouter 模型目录', exact: true }).getByRole('option');
  await expect(models).toHaveCount(2);
  await expect(models.filter({ hasText: 'fiction/batch:batch' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await chooseCatalogModel(page, 'OpenRouter 模型', 'fiction/fallback');
  await expect(page.getByText(/目录未提供输出上限/)).toBeVisible();
  await chooseCatalogModel(page, 'OpenRouter 模型', 'fiction/writer');
  await page.getByText('查看目录报价', { exact: true }).click();
  await expect(page.locator('.openrouter-prices')).toContainText('US$ 1');
  await expect(page.locator('.openrouter-prices')).toContainText('US$ 3');
  await shot('01-openrouter-directory');
  await page.getByRole('button', { name: '保存 OpenRouter 连接', exact: true }).click();
  await expect(page.locator('.connection-list')).toContainText('OpenRouter');
  await expect(key).toHaveCount(0); assert.equal(connections.list().length, 1);
  let connection = connections.list()[0]; assert.equal(connection.profile.baseUrl, 'https://openrouter.ai/api/v1');
  await page.getByRole('button', { name: '编辑OpenRouter', exact: true }).click();
  await expect(key).toHaveValue(''); await expect(page.getByRole('combobox', { name: 'OpenRouter 模型', exact: true })).toBeEnabled();
  directoryStatus = 401; await page.getByRole('button', { name: '刷新模型目录', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('密钥无效或已失效');
  await expect(page.getByRole('combobox', { name: 'OpenRouter 模型', exact: true })).toContainText('fiction/writer');
  await expect(page.getByRole('button', { name: '保存 OpenRouter 连接', exact: true })).toBeDisabled();
  assert.equal(await page.locator('body').innerText().then(text => text.includes(secret)), false);
  directoryStatus = 200; await page.getByRole('button', { name: '刷新模型目录', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'OpenRouter 模型', exact: true })).toBeEnabled();
  await page.getByLabel('连接名称 可选', { exact: true }).fill('我的目录模型');
  await page.getByRole('button', { name: '保存 OpenRouter 连接', exact: true }).click();
  await expect(page.locator('.connection-list')).toContainText('我的目录模型');
  connection = connections.get(connection.id); assert.equal(connection.revision, 2);
  assert.equal(await page.evaluate(secret => JSON.stringify([localStorage, sessionStorage]).includes(secret), secret), false);
  checks.push('Preset key→user directory→model→optional-name save; filtered batch; exact catalog prices and fallback output limit; saved key never echoed; failed directory preserves selection and recovers');
  await page.getByRole('button', { name: '添加连接', exact: true }).click();
  await page.getByRole('combobox', { name: '连接类型', exact: true }).selectOption('custom'); await expect(page.getByLabel('接口地址', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  checks.push('Explicit custom API path retains editable endpoint and protocol');

  function book(title) {
    const project = store.createProject({ title, genres: ['悬疑'], brief: '费用夹具，不发送正文。' });
    const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy', connectionId: connection.id, budget: { maxRequests: 100, unknownUsagePolicy: 'allow-with-request-cap' } });
    return { project, job, lease: store.claimJob(project.id, job.id, 300000) };
  }
  // The connection was created by the browser after the store clock was frozen.
  now = Date.now();
  const main = book('渡口账目'), archived = book('归档旧作');
  function request(f, options = {}) {
    now++;
    const source = options.source ?? 'openrouter', modelId = options.model ?? connection.profile.modelId;
    const req = store.beginModelRequest(f.lease, { connectionId: connection.id, modelId, protocol: source === 'copilot' ? 'copilot-sdk' : 'openai-completions',
      ...(source === 'legacy' ? {} : { billing: { source, mode: ['chatgpt', 'copilot'].includes(source) ? 'subscription' : 'api', displayName: options.name ?? source, revision: connection.revision,
        activity: { operation: options.operation ?? 'draft' }, ...(source === 'openrouter' ? { pricing: { ...connection.profile.pricing, modelId } } : {}) } }) });
    if (options.generation) store.recordModelBillingObservation(f.lease, req.id, { source: 'response-header', generationId: options.generation });
    if (options.cost !== undefined) store.recordModelBillingObservation(f.lease, req.id, { source: 'response-usage', cost: { currency: 'USD', amount: options.cost } });
    if (options.conflict) store.recordModelBillingObservation(f.lease, req.id, { source: 'response-usage', cost: { currency: 'USD', amount: '0.3' } });
    if (!options.pending) store.finishModelRequest(f.lease, req.id, { status: options.status ?? 'succeeded', errorCode: options.status === 'failed' ? 'NETWORK' : options.status === 'cancelled' ? 'CANCELLED' : null,
      usage: options.unknown ? { status: 'unknown' } : { status: 'known', inputTokens: 100, outputTokens: 30, cachedInputTokens: 0, reasoningTokens: 0 } });
    return req;
  }
  for (let i = 0; i < 11; i++) request(main, { name: `分页 ${i}`, cost: '0' });
  request(main, { model: 'case/zero', cost: '0' }); request(main, { model: 'case/tiny', cost: '0.000000000001' });
  request(main, { model: 'case/conflict', cost: '0.2', conflict: true });
  request(main, { model: 'case/estimate' }); request(main, { model: 'case/unknown', unknown: true });
  request(main, { source: 'chatgpt', model: 'case/subscription' }); request(main, { source: 'copilot', model: 'case/subscription', status: 'cancelled' });
  request(main, { source: 'legacy', model: 'case/legacy', unknown: true });
  request(main, { source: 'custom-api', model: 'case/custom', unknown: true, status: 'failed' });
  const recon = request(main, { name: '核对专用', generation: 'gen-ui-reconcile', status: 'failed', operation: 'review' });
  const pending = request(main, { name: '中断请求', generation: 'gen-ui-pending', pending: true, operation: 'replan' });
  request(archived, { cost: '0.5' });
  store.pauseJob(main.project.id, main.job.id); store.cancelJob(archived.project.id, archived.job.id); store.setProjectArchived(archived.project.id, true);
  await page.reload(); await globalPage(page, '用量与费用');
  await expect(page.getByRole('heading', { name: '用量与费用', exact: true })).toBeVisible();
  await filter();
  await expect(list().locator('.billing-request-row')).toHaveCount(10);
  await expect(page.locator('.billing-usage-summary')).toContainText('23 次请求');
  await expect(page.locator('.billing-usage-summary')).toContainText('订阅请求 2 次');
  await expect(page.locator('.billing-totals')).toContainText('未提供金额包含订阅请求');
  await expect(list()).toContainText('归档旧作');
  const seen = new Set(await list().locator('.billing-request-row').allTextContents());
  await page.getByRole('button', { name: '下一页', exact: true }).click(); await expect(page.locator('.billing-pagination')).toContainText('第 2 页');
  for (const text of await list().locator('.billing-request-row').allTextContents()) assert.equal(seen.has(text), false);
  await expect(page.locator('.billing-usage-summary')).toContainText('23 次请求');
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await expect(page.locator('.billing-pagination')).toContainText('第 1 页');
  await shot('02-billing-desktop');
  checks.push('Real ledger summary covers 23 matching requests across pages; archived/failed/cancelled retained; subscription overlaps disclosed');

  for (const [modelId, expected] of [['case/zero', 'US$ 0'], ['case/tiny', 'US$ 0.000000000001'], ['case/estimate', '估算'], ['case/unknown', '费用未知'], ['case/conflict', '费用待核实']]) {
    await filter({ model: modelId }); await expect(list().locator('.billing-request-row')).toHaveCount(1); await expect(list()).toContainText(expected);
  }
  await list().locator('.billing-request-row').click(); await expect(detail()).toContainText('不同费用证据不一致'); await detail().getByRole('button', { name: '关闭窗口' }).click();
  await filter({ model: 'case/subscription' }); await expect(list().locator('.billing-request-row')).toHaveCount(2); await expect(list()).not.toContainText('US$');
  await list().locator('.billing-request-row').first().click(); await expect(detail()).toContainText('不代表逐请求美元账单，也不表示免费');
  await expect(detail().getByRole('button', { name: '核对 OpenRouter 费用' })).toHaveCount(0); await detail().getByRole('button', { name: '关闭窗口' }).click();
  await filter({ source: 'legacy' }); await expect(list()).toContainText('历史来源未记录'); await expect(list()).not.toContainText('ChatGPT');
  checks.push('Zero versus tiny actual amount, estimate, unknown, conflicting evidence and subscription are distinct; old source is never guessed');

  const day = new Date(now); const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  await filter({ project: main.project.id, job: main.job.id, source: 'openrouter', model: 'fiction/writer', operation: 'review', from: date, to: date });
  await expect(list().locator('.billing-request-row')).toHaveCount(1); await expect(list()).toContainText('核对专用'); await expect(list()).toContainText('失败');
  await list().locator('.billing-request-row').click(); await expect(detail().getByRole('button', { name: '核对 OpenRouter 费用' })).toBeVisible();
  await detail().getByRole('button', { name: '核对 OpenRouter 费用' }).click();
  await expect(detail()).toContainText('US$ 0.000000012345678901'); await expect(detail()).toContainText('原估算 US$ 0.00019');
  await expect(detail()).toContainText('本地账单夹具'); assert.equal(store.getBillingRequest(recon.id).status, 'failed');
  const count = store.getBillingRequest(recon.id).observationCount;
  await detail().getByRole('button', { name: '核对 OpenRouter 费用' }).click();
  await expect(detail().getByRole('button', { name: '核对 OpenRouter 费用' })).toBeEnabled(); assert.equal(store.getBillingRequest(recon.id).observationCount, count);
  await detail().getByText(/费用来源与记录/).click(); await shot('03-request-reconciliation');
  await detail().getByRole('button', { name: '关闭窗口' }).click();
  await expect(page.locator('.billing-totals')).toContainText('US$ 0.000000012345678901');
  checks.push('All filters and inclusive UI end-date reach exact request; real HTTP reconciliation preserves failure, shows precise actual alongside estimate, refreshes totals and is idempotent');

  await filter({ project: main.project.id, operation: 'replan' });
  await expect(list()).toContainText('结果未结算'); await list().locator('.billing-request-row').click();
  await expect(detail()).toContainText('可能曾被中断');
  await detail().getByRole('button', { name: '核对 OpenRouter 费用' }).click();
  await expect(detail()).toContainText('US$ 0.000000012345678901');
  assert.equal(store.getBillingRequest(pending.id).outcome, null); await expect(detail()).toContainText('结果未结算');
  await detail().getByRole('button', { name: '关闭窗口' }).click();
  checks.push('Unsettled request with known generation can reconcile amount while outcome remains null, with explicit interruption wording');
  await filter({ project: main.project.id, operation: 'review' });

  await connections.upsertOpenRouter({ id: connection.id, modelId: 'fiction/writer', displayName: '后来改名' });
  await list().locator('.billing-request-row').click(); await expect(detail()).toContainText('原连接已变更');
  await expect(detail()).toContainText('核对专用'); await expect(detail().getByRole('button', { name: '核对 OpenRouter 费用' })).toHaveCount(0);
  await detail().getByRole('button', { name: '关闭窗口' }).click();
  await openProject(page, '渡口账目', 0);
  await page.locator('.usage > summary').click();
  await page.getByRole('button', { name: '查看费用', exact: true }).click();
  await expect(page.getByRole('form', { name: '费用筛选' }).getByRole('combobox', { name: '小说', exact: true })).toHaveValue(main.project.id);
  await expect(page.getByRole('form', { name: '费用筛选' }).getByRole('combobox', { name: '任务', exact: true })).toHaveValue(main.job.id);
  checks.push('Changed connection disables old-request reconciliation without rewriting snapshot; task usage link opens exact novel and task');
  await page.setViewportSize({ width: 390, height: 844 }); await expect(page.getByRole('heading', { name: '用量与费用', exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await shot('04-billing-mobile');
  await page.screenshot({ path: join(output, '04-billing-mobile-viewport.png') });
  await list().locator('.billing-request-row').first().click(); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await shot('05-request-mobile'); await page.screenshot({ path: join(output, '05-request-mobile-viewport.png') }); await detail().getByRole('button', { name: '关闭窗口' }).click();
  const orphanProject = store.createProject({ title: '恢复前的历史费用', genres: ['悬疑'], brief: '恢复书稿不抹掉已经发生的请求。' });
  const earlyBackup = store.exportProjectBackup(orphanProject.id);
  const orphanJob = store.createJob(orphanProject.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy', budget: { maxRequests: 10, unknownUsagePolicy: 'allow-with-request-cap' } });
  const orphan = { project: orphanProject, job: orphanJob, lease: store.claimJob(orphanProject.id, orphanJob.id, 300000) };
  request(orphan, { model: 'case/orphan-first', cost: '0.4' }); request(orphan, { source: 'custom-api', model: 'case/orphan-other', unknown: true });
  store.pauseJob(orphanProject.id, orphanJob.id);
  store.restoreProjectBackup(earlyBackup, { mode: 'replace', expectedProjectFingerprint: store.getRestoration(orphanProject.id).fingerprint });
  assert.equal(store.listJobs(orphanProject.id).length, 0);
  await page.setViewportSize({ width: 1536, height: 1024 }); await page.reload();
  await globalPage(page, '用量与费用');
  await filter({ model: 'case/orphan-first', source: 'openrouter' }); await expect(list().locator('.billing-request-row')).toHaveCount(1);
  await list().locator('.billing-request-row').click(); await expect(detail()).toContainText(orphanJob.id);
  await detail().getByRole('button', { name: '查看此任务全部用量', exact: true }).click();
  await expect(detail()).toHaveCount(0); await expect(list().locator('.billing-request-row')).toHaveCount(2);
  const historicalForm = page.getByRole('form', { name: '费用筛选' });
  await expect(historicalForm.getByRole('combobox', { name: '任务', exact: true })).toHaveValue(orphanJob.id);
  await expect(historicalForm.getByRole('combobox', { name: '任务', exact: true }).locator('option:checked')).toHaveText(`历史任务 · ${orphanJob.id.slice(0, 8)}`);
  await expect(historicalForm.getByRole('combobox', { name: '服务来源', exact: true })).toHaveValue('');
  await expect(historicalForm.getByLabel('配置模型', { exact: true })).toHaveValue('');
  await expect(page.locator('.billing-pagination')).toContainText('第 1 页'); await expect(page.locator('.billing-totals')).toContainText('US$ 0.4');
  await historicalForm.getByRole('button', { name: '应用筛选', exact: true }).click(); await expect(list().locator('.billing-request-row')).toHaveCount(2);
  await shot('07-restored-historical-task');
  checks.push('Real backup replacement removes task but retains two costs; detail exposes original job reference, task shortcut clears old filters and selects explicit historical task at page one');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await globalPage(page, '模型连接');
  await page.getByRole('button', { name: '编辑后来改名', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'OpenRouter 模型', exact: true })).toBeEnabled();
  await page.getByRole('heading', { name: '编辑 OpenRouter 连接', exact: true }).scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path: join(output, '06-openrouter-mobile-viewport.png') });
  await expect(page.getByLabel('OpenRouter API key', { exact: true })).toHaveValue('');
  checks.push('390px responsive filters, records and request dialog have no horizontal overflow');
  assert.equal(await page.locator('vite-error-overlay, nextjs-portal').count(), 0); assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []);
  assert.ok(expectedHTTPFailures.length <= 1); assert.ok(providerReads.every(path => path.startsWith('/api/v1/models/user') || path.startsWith('/api/v1/generation?')));
  const result = { date: new Date().toISOString(), baseURL: app.url, browser: 'Microsoft Edge / Playwright (Browser plugin unavailable)', viewports: ['1536x1024', '390x844'], checks, errors, warnings, external, expectedHTTPFailures, providerReadCount: providerReads.length, output,
    boundary: 'Local HTTP/SQLite with synthetic catalog, credentials and ledger; no real OpenRouter/account/inference or billing accuracy beyond fixture evidence.' };
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result, null, 2));
} catch (error) { await shot('failure').catch(() => {}); console.error(`UI evidence: ${output}`); throw error; }
finally { await browser.close(); await app.close(); connections.close(); store.close(); remote.closeAllConnections(); await new Promise(done => remote.close(done)); }
