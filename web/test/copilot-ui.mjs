import { chooseCatalogModel, openProject, globalPage } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import { startWorkbench } from '../../dist/app/server.js';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { CopilotConnectionStore } from '../../dist/app/copilot-connections.js';
import { CopilotHost } from '../../dist/app/copilot-host.js';
import { ChapterWorker } from '../../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';

// Browser plugin not available. Installed Playwright drives the real loopback
// server and React build; only external authorization/catalog/inference are fixtures.
const accountId = 'copilot-' + 'a'.repeat(32);
let account = { accountId, githubId: '42', login: 'local-fiction-fixture', name: '本地测试作者', signedIn: false, needsSignIn: true, expiresAt: null };
let loginMode = 'hold', modelCalls = 0, started = 0, drained = 0, logoutCalls = 0;
let catalog = [{ id: 'fiction-b', name: '本地合约模型 B' }, { id: 'fiction-a', name: '本地合约模型 A' }];
const attempts = new Map(), begins = [], polls = [], cancels = [], checks = [];
const authorized = id => { const item = attempts.get(id); item.status = 'authorized'; item.accountId = accountId; account = { ...account, signedIn: true, needsSignIn: false, expiresAt: Date.now() + 3_600_000 }; return structuredClone(item); };
const auth = {
  async begin(input) {
    begins.push(input); const attemptId = randomUUID(), now = Date.now();
    const value = { attemptId, status: 'pending', userCode: 'FAKE-CODE', verificationUri: 'https://github.com/login/device', expiresAt: now + 60_000, nextPollAt: now + 1000, intervalSeconds: 1 };
    attempts.set(attemptId, value); return structuredClone(value);
  },
  status(id) { return structuredClone(attempts.get(id)); },
  async poll(id) {
    const item = attempts.get(id); polls.push({ id, time: Date.now() });
    if (!['pending', 'polling'].includes(item.status)) return structuredClone(item);
    if (loginMode === 'success') return authorized(id);
    if (['denied', 'failed', 'expired'].includes(loginMode)) item.status = loginMode;
    else if (loginMode === 'slow') { item.intervalSeconds = 6; item.nextPollAt = Date.now() + 6000; }
    else item.nextPollAt = Date.now() + 1000;
    return structuredClone(item);
  },
  async cancelAndWait(id) { cancels.push(id); const item = attempts.get(id); if (item.status !== 'authorized') item.status = 'cancelled'; return structuredClone(item); },
  async listAccounts() { return [structuredClone(account)]; },
  async logout(id) { assert.equal(id, accountId); assert.equal(drained, started, 'logout waits for worker drain'); logoutCalls++; account = { ...account, signedIn: false, needsSignIn: true }; return { localCleared: true, remoteRevocationConfirmed: false }; },
  async useAccessToken(_id, callback, signal) { return callback('synthetic-not-a-token', signal ?? new AbortController().signal); },
  close() {},
};
const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:'), subscriptions = new CopilotConnectionStore(':memory:');
const host = new CopilotHost(auth, subscriptions, async () => { modelCalls++; return structuredClone(catalog); });
const fixture = new FixtureProvider();
const app = await startWorkbench({ store, connections, webRoot: resolve('dist'), port: 0, copilot: { host,
  async createSession(id) {
    const connection = subscriptions.get(id); await host.models(connection.profile.accountId); let settled = false;
    const worker = new ChapterWorker(store, lease => ({
      design: (context, signal) => fixture.design(context, signal),
      plan: (context, signal) => fixture.plan(context, signal),
      async draft(_context, signal) {
        const request = store.beginModelRequest(lease, { connectionId: id, modelId: connection.profile.modelId, protocol: 'openai-responses' }); started++;
        return new Promise((_resolve, reject) => {
          const cancel = () => { store.finishModelRequest(lease, request.id, { status: 'cancelled', usage: { status: 'unknown' }, errorCode: 'CANCELLED' }); settled = true; reject(new DOMException('Stopped', 'AbortError')); };
          if (signal.aborted) cancel(); else signal.addEventListener('abort', cancel, { once: true });
        });
      },
      async review() { assert.fail('Paused draft cannot reach review'); },
      async revise() { assert.fail('Paused draft cannot reach revision'); },
    }));
    return { worker, async drain() { assert.equal(settled, true); drained++; } };
  },
} });
const output = resolve(process.env.NOVEL_UI_OUTPUT ?? '../.test-runs/copilot-browser/screenshots');
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce' });
const page = await context.newPage(), errors = [], warnings = [], external = [], failedResponses = [], screenshots = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => { if (event.type() === 'error') errors.push(event.text()); if (event.type() === 'warning') warnings.push(event.text()); });
context.on('request', request => { const url = new URL(request.url()); if (!['127.0.0.1', ''].includes(url.hostname) && url.protocol !== 'blob:') external.push(request.url()); });
page.on('response', response => { if (response.status() >= 400) failedResponses.push({ status: response.status(), url: response.url() }); });
async function shot(name) { const path = resolve(output, name + '.png'); await page.screenshot({ path, fullPage: true }); screenshots.push(path); }
async function settings() { await globalPage(page, '模型连接'); }
async function begin(label = '连接 GitHub Copilot') { await page.getByRole('button', { name: label, exact: true }).click(); await expect(page.getByLabel('GitHub 设备代码', { exact: true })).toHaveText('FAKE-CODE'); return [...attempts.keys()].at(-1); }
async function closeTerminal() { await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0); }
try {
  const disabledStore = new NovelStore(':memory:'), disabledConnections = new ConnectionStore(':memory:');
  const disabled = await startWorkbench({ store: disabledStore, connections: disabledConnections, webRoot: resolve('dist'), port: 0 });
  try {
    await page.goto(disabled.url); await settings();
    await expect(page.getByRole('button', { name: '连接 GitHub Copilot', exact: true })).toHaveCount(0);
    await page.getByText('如何开启 Copilot', { exact: true }).click();
    await expect(page.getByText('NOVEL_COPILOT_CLIENT_ID', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: '查看 GitHub 官方配置说明', exact: true })).toHaveAttribute('href', 'https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/github-oauth');
    await shot('desktop-setup-help'); checks.push('Unconfigured host hides login controls and exposes optional own-app Device Flow setup help');
  } finally { await disabled.close(); disabledConnections.close(); disabledStore.close(); }
  await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台'); await settings();
  await expect(page.getByText('需要重新登录 GitHub', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '选择 Copilot 模型', exact: true })).toHaveCount(0); assert.equal(modelCalls, 0);
  const first = await begin();
  await expect(page.getByRole('link', { name: '前往 GitHub 授权' })).toHaveAttribute('href', 'https://github.com/login/device');
  await expect(page.getByRole('link', { name: '前往 GitHub 授权' })).toHaveAttribute('rel', 'noreferrer noopener');
  await shot('desktop-device-code');
  await page.getByRole('button', { name: '取消 GitHub 登录', exact: true }).click();
  await expect(page.getByText('GitHub 登录已取消。', { exact: true })).toBeVisible(); assert.ok(cancels.includes(first));
  checks.push('Actual HTTP login displays synthetic device code with fixed official GitHub link; explicit cancel reaches host');

  loginMode = 'slow'; const slowId = await begin();
  await expect(page.getByText(/GitHub 要求放慢查询，当前间隔 6 秒/)).toBeVisible();
  const slowCount = polls.filter(item => item.id === slowId).length;
  await page.waitForTimeout(1600); assert.equal(polls.filter(item => item.id === slowId).length, slowCount, 'No early poll after slow_down');
  await page.getByRole('button', { name: '取消 GitHub 登录', exact: true }).click();
  checks.push('slow_down updates visible interval and prevents early repeated polls');

  for (const [mode, expected] of [['denied', 'GitHub 授权被拒绝，可重新发起登录。'], ['failed', 'GitHub 登录未完成，请重新尝试。'], ['expired', '设备代码已过期，请重新发起登录。']]) {
    loginMode = mode; await begin(); await expect(page.getByText(expected, { exact: true })).toBeVisible({ timeout: 10_000 });
    if (mode === 'expired') await shot('desktop-expired'); await closeTerminal();
  }
  checks.push('Denied, failed and expired device attempts expose recoverable terminal messages');

  loginMode = 'hold'; const lateId = await begin(); authorized(lateId);
  await page.getByRole('button', { name: '取消 GitHub 登录', exact: true }).click();
  await expect(page.getByText('授权已完成，可在账号设置退出。', { exact: true })).toBeVisible();
  await expect(page.getByText('已登录 · 待确认实验接入', { exact: true })).toBeVisible();
  assert.equal(modelCalls, 0, 'Account identity alone does not fetch models');
  await page.getByRole('button', { name: '开启订阅写作', exact: true }).click();
  await expect(page.getByRole('heading', { name: '确认 Copilot 订阅写作', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '确认并选择模型', exact: true }).click();
  assert.equal(subscriptions.needsConsent(accountId), true, 'Browser required checkbox stops unchecked consent');
  await shot('desktop-subscription-consent');
  await page.getByRole('checkbox').check(); await page.getByRole('button', { name: '确认并选择模型', exact: true }).click();
  const modelSelect = page.getByRole('combobox', { name: 'Copilot 模型', exact: true });
  await expect(modelSelect).toBeEnabled();
  await expect(modelSelect).toContainText('请选择账号可用模型');
  await modelSelect.click();
  await expect(page.getByRole('option').locator('strong')).toHaveText(['本地合约模型 B', '本地合约模型 A']);
  await page.keyboard.press('Escape'); await expect(modelSelect).toBeFocused();
  await page.getByLabel('Copilot 连接名称', { exact: true }).fill('我的订阅写作'); await chooseCatalogModel(page, 'Copilot 模型', 'fiction-a');
  await page.getByRole('button', { name: '保存 Copilot 连接', exact: true }).click();
  await expect(page.getByText('Copilot 写作连接已保存。', { exact: true })).toBeVisible();
  const saved = subscriptions.list()[0]; assert.equal(saved.kind, 'copilot'); assert.equal(saved.profile.accountId, accountId); assert.equal(saved.profile.modelId, 'fiction-a');
  checks.push('Late cancellation reports committed authorization; explicit checked consent gates catalog; account model order and selection persist');

  await page.reload(); await settings(); await expect(page.getByRole('button', { name: '选择 Copilot 模型', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '编辑我的订阅写作', exact: true }).click(); await expect(modelSelect).toContainText('fiction-a');
  await chooseCatalogModel(page, 'Copilot 模型', 'fiction-b'); await page.getByRole('button', { name: '保存 Copilot 连接', exact: true }).click();
  await expect(page.locator('.connection-row')).toContainText('fiction-b'); assert.equal(subscriptions.get(saved.id).profile.modelId, 'fiction-b');
  await page.getByRole('button', { name: '选择 Copilot 模型', exact: true }).click();
  catalog = []; await page.getByRole('button', { name: '刷新 Copilot 模型', exact: true }).click();
  await expect(page.getByText('该账号当前没有可用的 Copilot 模型。', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '保存 Copilot 连接', exact: true })).toBeDisabled();
  catalog = [{ id: 'fiction-b', name: '本地合约模型 B' }, { id: 'fiction-a', name: '本地合约模型 A' }];
  await page.getByRole('button', { name: '刷新 Copilot 模型', exact: true }).click(); await expect(modelSelect).toBeEnabled();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  checks.push('Reload retains consent; edit restores and updates model; empty catalog disables saving and refresh recovers');

  account.needsSignIn = true; await page.reload(); await settings(); loginMode = 'success';
  await begin('重新登录 GitHub'); await expect(page.getByText('已授权', { exact: true })).toBeVisible({ timeout: 10_000 });
  assert.equal(begins.at(-1).accountId, accountId); await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.copilot-panel .notice')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '选择 Copilot 模型' })).toBeVisible();
  await shot('desktop-accounts');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await shot('mobile-accounts');
  loginMode = 'hold'; await begin(); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await shot('mobile-device-code');
  await page.getByRole('button', { name: '取消 GitHub 登录', exact: true }).click();
  await page.getByRole('button', { name: '选择 Copilot 模型', exact: true }).click(); await expect(modelSelect).toBeEnabled(); await chooseCatalogModel(page, 'Copilot 模型', 'fiction-b');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await shot('mobile-model-selection');
  await page.getByRole('button', { name: '取消', exact: true }).click(); await page.setViewportSize({ width: 1536, height: 1024 });
  checks.push('Expired account reauth binds original identity; desktop and mobile device/account/model surfaces have no horizontal overflow');

  await page.getByRole('button', { name: '新建小说', exact: true }).click();
  await page.getByLabel('小说名称', { exact: true }).fill('Copilot 来源与退出验证'); await page.getByLabel('题材', { exact: true }).fill('悬疑');
  await page.getByLabel('创作简述', { exact: true }).fill('仅本机合成规划和暂停供稿器，不连接真实账号或模型。'); await page.getByRole('button', { name: '创建小说', exact: true }).click();
  await page.getByLabel('写作模型').selectOption(saved.id); await expect(page.getByLabel('写作模型').locator('option:checked')).toContainText('Copilot 订阅');
  await expect(page.locator('.next-batch .billing-source')).toHaveCount(0);
  await page.locator('.next-batch form').getByRole('button', { name: '开始写作', exact: true }).click(); await expect.poll(() => started).toBe(1);
  await expect(page.locator('.current-task')).toBeVisible();
  await expect(page.locator('.current-task')).not.toContainText('Copilot 订阅');
  await page.locator('.usage > summary').click();
  await expect(page.locator('.usage').getByText('Copilot 订阅', { exact: true })).toBeVisible(); await shot('desktop-running-subscription');
  await settings(); await page.getByRole('button', { name: '退出 Copilot local-fiction-fixture', exact: true }).click();
  await page.getByRole('button', { name: '确认退出 Copilot', exact: true }).click();
  await expect(page.getByText('已清除本机 Copilot 授权并暂停相关写作，稿件已保留。远程授权撤销尚未确认。', { exact: true })).toBeVisible();
  assert.equal(logoutCalls, 1); assert.equal(drained, 1);
  const project = store.listProjects()[0], job = store.listJobs(project.id)[0]; assert.equal(job.status, 'paused'); assert.equal(store.listAccepted(project.id).length, 0);
  assert.equal(store.listModelRequests(project.id, job.id)[0].outcome.status, 'cancelled');
  await openProject(page, 'Copilot 来源与退出验证', 0);
  await expect(page.getByRole('button', { name: '继续任务', exact: true })).toBeVisible();
  checks.push('Persisted binding labels subscription budget; logout pauses real planned SQLite worker and settles cancelled synthetic request before removing authorization');
  await settings(); await page.getByRole('button', { name: '删除我的订阅写作', exact: true }).click();
  await expect(page.getByText('删除此写作连接？账号授权与稿件会保留。', { exact: true })).toBeVisible(); await page.getByRole('button', { name: '确认删除', exact: true }).click();
  await expect(page.getByText('连接已删除。', { exact: true })).toBeVisible();
  await openProject(page, 'Copilot 来源与退出验证', 0);
  await expect(page.getByText('已保存的写作连接不可用', { exact: true })).toBeVisible();
  await expect(page.locator('.usage')).not.toContainText('Copilot 订阅');
  checks.push('Deleting subscription connection preserves account/project; missing binding never invents another billing source');
  assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []); assert.deepEqual(failedResponses, []);
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  const report = { result: 'passed', browser: `Microsoft Edge ${browser.version()} / Playwright`, fallback: 'Browser plugin not available', baseURL: app.url,
    viewports: ['1536x1024', '390x844'], fakeIdentity: true, liveOAuth: false, realModelRequests: 0, frontendApiInterception: false,
    checks, screenshots, errors, warnings, failedResponses, external };
  await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
} catch (error) {
  await shot('failure').catch(() => {}); console.error(JSON.stringify({ completed: checks, errors, warnings, external, failedResponses, screenshot: resolve(output, 'failure.png') }, null, 2)); throw error;
} finally { await browser.close(); await app.close(); subscriptions.close(); connections.close(); store.close(); }
