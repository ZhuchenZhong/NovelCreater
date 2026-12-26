import { chooseCatalogModel, openProject, globalPage } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import { startWorkbench } from '../../dist/app/server.js';
import { NovelStore } from '../../dist/core/store.js';
import { DomainError } from '../../dist/core/domain.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { ChatGptConnectionStore } from '../../dist/app/chatgpt-connections.js';
import { ChatGptHost } from '../../dist/app/chatgpt-host.js';
import { ChapterWorker } from '../../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';

// Browser plugin not available. Use installed Playwright against the actual loopback
// server and React build. No intercepted frontend APIs, real account, or model network.
const registrationId = 'oaiapp_browser_fixture';
let now = Date.now(), loginMode = 'success', draftStarted = 0, drained = 0, logoutCalls = 0, modelCalls = 0;
let account = { registrationId, subject: 'browser-fixture', email: 'writer@example.invalid', name: '本地测试作者',
  signedIn: true, planEnabled: false, needsSignIn: false, expiresAt: now + 3_600_000 };
const attempts = new Map(), cancelCalls = [], beginCalls = [];
const auth = {
  async begin(input) {
    const attemptId = randomUUID(), state = randomUUID(); beginCalls.push(input);
    attempts.set(attemptId, { input, state, mode: loginMode, cancelled: false });
    const url = new URL('https://auth.openai.com/api/accounts/authorize');
    url.searchParams.set('state', state); url.searchParams.set('redirect_uri', input.redirectUri);
    return { attemptId, authorizationUrl: url.href, expiresAt: now + 60_000 };
  },
  async complete(id, callback) {
    const attempt = attempts.get(id);
    assert.equal(new URL(callback).searchParams.get('state'), attempt.state);
    if (attempt.cancelled || attempt.mode === 'failed') throw new DomainError('INVALID_STATE', 'Synthetic authorization failure');
    account = { ...account, signedIn: true, needsSignIn: false, planEnabled: true, expiresAt: now + 3_600_000 };
    return structuredClone(account);
  },
  cancelAttempt(id) { cancelCalls.push(id); if (attempts.has(id)) attempts.get(id).cancelled = true; },
  async listAccounts() { return [structuredClone(account)]; },
  async logout(id) {
    assert.equal(id, registrationId); assert.equal(drained, draftStarted, 'logout waits for the real worker session to drain');
    logoutCalls++; account = { ...account, signedIn: false, needsSignIn: true, planEnabled: false };
    return { remoteRevocationConfirmed: false };
  },
  close() {},
};
class LocalAuthorizationHost extends ChatGptHost {
  launch(ticket) {
    const official = new URL(super.launch(ticket));
    const attempt = [...attempts.values()].find(value => value.state === official.searchParams.get('state'));
    const callback = new URL(official.searchParams.get('redirect_uri'));
    if (attempt.mode === 'hold') return new URL('/auth/chatgpt/complete', callback).href;
    callback.searchParams.set('state', attempt.state); callback.searchParams.set('code', 'synthetic-browser-code');
    return callback.href; // Same browser context, real cookie-bound local callback.
  }
}
const store = new NovelStore(':memory:');
const connections = new ConnectionStore(':memory:');
const subscriptions = new ChatGptConnectionStore(':memory:');
const catalog = [{ slug: 'fiction-model-b', displayName: '本地合约模型 B' }, { slug: 'fiction-model-a', displayName: '本地合约模型 A' }];
const host = new LocalAuthorizationHost(auth, subscriptions, async () => { modelCalls++; return structuredClone(catalog); }, () => now);
const app = await startWorkbench({ store, connections, webRoot: resolve('dist'), port: 0, chatgpt: { host,
  async createSession(id) {
    const connection = subscriptions.get(id);
    await host.models(connection.profile.registrationId);
    let settled = false;
    const worker = new ChapterWorker(store, lease => ({
      design: (context, signal) => new FixtureProvider().design(context, signal),
      plan: (context, signal) => new FixtureProvider().plan(context, signal),
      async draft(_context, signal) {
        const request = store.beginModelRequest(lease, { connectionId: id, modelId: connection.profile.modelId, protocol: 'openai-responses' });
        draftStarted++;
        return new Promise((_resolve, reject) => {
          const cancel = () => {
            store.finishModelRequest(lease, request.id, { status: 'cancelled', usage: { status: 'unknown' }, errorCode: 'CANCELLED' });
            settled = true; reject(new DOMException('Stopped', 'AbortError'));
          };
          if (signal.aborted) cancel(); else signal.addEventListener('abort', cancel, { once: true });
        });
      },
      async review() { assert.fail('The paused draft must never reach review'); },
      async revise() { assert.fail('The paused draft must never reach revision'); },
    }));
    return { worker, async drain() { assert.equal(settled, true); drained++; } };
  },
} });
const output = resolve(process.env.NOVEL_UI_OUTPUT ?? '../.test-runs/chatgpt-browser/screenshots');
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce' });
const page = await context.newPage();
const errors = [], warnings = [], external = [], failedResponses = [], checks = [], screenshots = [];
context.on('page', observe);
observe(page);
function observe(target) {
  target.on('pageerror', error => errors.push(error.message));
  target.on('console', event => { if (event.type() === 'error') errors.push(`${event.text()} at ${event.location().url}`); if (event.type() === 'warning') warnings.push(event.text()); });
  target.on('request', request => { const url = new URL(request.url()); if (!['127.0.0.1', ''].includes(url.hostname) && url.protocol !== 'blob:') external.push(request.url()); });
  target.on('response', response => { if (response.status() >= 400) failedResponses.push({ status: response.status(), url: response.url() }); });
}
async function shot(name) { const path = resolve(output, name + '.png'); await page.screenshot({ path, fullPage: true }); screenshots.push(path); }
async function settings() { await globalPage(page, '模型连接'); }
async function startLogin(label) {
  const popupPromise = context.waitForEvent('page');
  await page.getByRole('button', { name: label, exact: true }).click();
  return popupPromise;
}
async function closeTerminal() { await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0); }
try {
  await page.goto(app.url);
  await settings();
  await expect(page.getByText('已登录 · 尚未开启套餐用量', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '选择写作模型', exact: true })).toHaveCount(0);
  assert.equal(modelCalls, 0);
  await expect(page.getByText('尚未接通', { exact: true })).toHaveCount(1);
  checks.push('Identity-only account cannot select a model; Copilot remains unavailable');
  // Pause only the browser's polling clock, allowing the real cookie-bound callback
  // to commit before the user's late cancel reaches the real backend.
  loginMode = 'hold';
  const firstPoll = page.waitForResponse(response => /\/api\/chatgpt\/attempts\/[^/]+$/u.test(new URL(response.url()).pathname));
  const latePopup = await startLogin('开启套餐用量');
  await firstPoll;
  await expect(page.getByRole('button', { name: '取消登录', exact: true })).toBeVisible();
  await page.clock.pauseAt(new Date());
  const lateAttemptId = [...attempts.keys()].at(-1), lateAttempt = attempts.get(lateAttemptId);
  const callback = new URL(lateAttempt.input.redirectUri);
  callback.searchParams.set('state', lateAttempt.state); callback.searchParams.set('code', 'synthetic-late-cancel-code');
  await latePopup.goto(callback.href);
  assert.equal(host.status(lateAttemptId).status, 'authorized');
  const cancelledResponse = page.waitForResponse(response => new URL(response.url()).pathname.endsWith(`/attempts/${lateAttemptId}/cancel`));
  await page.getByRole('button', { name: '取消登录', exact: true }).click();
  assert.equal((await (await cancelledResponse).json()).status, 'authorized');
  await expect(page.getByText('授权已完成，可在账号设置退出。', { exact: true })).toBeVisible();
  await expect(page.getByText('登录已取消。', { exact: true })).toHaveCount(0);
  await page.clock.resume(); loginMode = 'success';
  checks.push('Late cancel after committed authorization reports authorized, refreshes account, and shows first welcome');
  await expect(page.getByRole('heading', { name: '开始使用 ChatGPT 套餐', exact: true })).toBeVisible({ timeout: 10_000 });
  assert.equal(beginCalls.at(-1).registrationId, registrationId); assert.equal(beginCalls.at(-1).enablePlanUsage, true);
  await expect(page.getByRole('dialog').getByRole('link', { name: '管理 ChatGPT 用量' })).toHaveAttribute('href', 'https://chatgpt.com/settings/usage');
  await shot('desktop-welcome');
  await page.getByRole('button', { name: '继续选择模型', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'ChatGPT 模型', exact: true })).toBeEnabled();
  await expect(page.getByRole('combobox', { name: 'ChatGPT 模型', exact: true })).toContainText('请选择账号可用模型');
  await page.getByRole('combobox', { name: 'ChatGPT 模型', exact: true }).click();
  await expect(page.getByRole('option').locator('strong')).toHaveText(['本地合约模型 B', '本地合约模型 A']);
  await page.keyboard.press('Escape'); await expect(page.getByRole('combobox', { name: 'ChatGPT 模型', exact: true })).toBeFocused();
  await page.getByLabel('连接名称', { exact: true }).fill('我的套餐写作');
  await chooseCatalogModel(page, 'ChatGPT 模型', 'fiction-model-a');
  await expect(page.getByLabel('此模型支持图片输入', { exact: true })).not.toBeChecked();
  await page.getByLabel('此模型支持图片输入', { exact: true }).check();
  await page.getByRole('button', { name: '保存 ChatGPT 连接', exact: true }).click();
  await expect(page.getByText('ChatGPT 写作连接已保存。', { exact: true })).toBeVisible();
  await expect(page.locator('.connection-row')).toContainText('fiction-model-a');
  const saved = subscriptions.list()[0]; assert.equal(saved.profile.modelId, 'fiction-model-a');
  assert.equal(saved.profile.imageInput, true);
  assert.equal(subscriptions.needsWelcome(registrationId), false);
  checks.push('Same-context popup completes the actual cookie-bound local callback; welcome acknowledged; catalog order retained; selected model persisted');
  await page.reload(); await settings(); await expect(page.getByText('套餐用量已开启', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: '编辑我的套餐写作', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'ChatGPT 模型', exact: true })).toContainText('fiction-model-a');
  await expect(page.getByLabel('此模型支持图片输入', { exact: true })).toBeChecked();
  await page.getByLabel('此模型支持图片输入', { exact: true }).uncheck();
  await page.getByRole('button', { name: '保存 ChatGPT 连接', exact: true }).click();
  await expect(page.getByText('ChatGPT 写作连接已保存。', { exact: true })).toBeVisible();
  assert.equal(subscriptions.get(saved.id).profile.imageInput, false);
  checks.push('ChatGPT image capability is explicitly declared, survives reload/edit, and can be cleared; not a verified account vision claim');
  checks.push('Reload does not repeat welcome; editing restores actual saved model');
  loginMode = 'failed'; await startLogin('Continue with ChatGPT');
  await expect(page.getByText('登录未完成，请重新尝试。', { exact: true })).toBeVisible({ timeout: 10_000 });
  await shot('desktop-login-failed'); await closeTerminal();
  loginMode = 'hold'; const pendingPopup = await startLogin('Continue with ChatGPT');
  await expect(page.getByText('请在新窗口完成 ChatGPT 授权。', { exact: true })).toBeVisible();
  assert.equal(beginCalls.at(-1).enablePlanUsage, false, 'Ordinary login does not force consent');
  await expect(page.getByRole('link', { name: '若窗口未打开，继续登录' })).toHaveCount(0);
  const pendingId = [...attempts.keys()].at(-1);
  await page.getByRole('button', { name: '取消登录', exact: true }).click();
  await expect(page.getByText('登录已取消。', { exact: true })).toBeVisible();
  assert.ok(cancelCalls.includes(pendingId)); assert.equal(pendingPopup.isClosed(), true);
  await startLogin('Continue with ChatGPT');
  await expect(page.getByText('请在新窗口完成 ChatGPT 授权。', { exact: true })).toBeVisible();
  now += 60_001;
  await expect(page.getByText('登录已过期，请重新发起。', { exact: true })).toBeVisible({ timeout: 10_000 });
  await closeTerminal(); checks.push('Failed login, explicit cancel with popup close, and expiration all remain recoverable');
  // Browser popup denial is a UI primitive fixture, not a frontend HTTP mock.
  loginMode = 'success';
  await page.evaluate(() => { window.__originalOpen = window.open; window.open = () => null; });
  await page.getByRole('button', { name: 'Continue with ChatGPT', exact: true }).click();
  await expect(page.getByRole('link', { name: '若窗口未打开，继续登录' })).toBeVisible();
  await page.evaluate(() => { window.open = window.__originalOpen; delete window.__originalOpen; });
  await page.getByRole('link', { name: '若窗口未打开，继续登录' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 10_000 });
  checks.push('Blocked popup provides a one-use local fallback link and still completes cookie-bound authorization');
  account.needsSignIn = true;
  await page.reload(); await settings(); await expect(page.getByRole('button', { name: '重新登录', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '选择写作模型', exact: true })).toHaveCount(0);
  loginMode = 'success'; await startLogin('重新登录');
  await expect(page.getByText('套餐用量已开启', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await shot('desktop-accounts');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await shot('mobile-accounts');
  await page.getByRole('button', { name: '选择写作模型', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'ChatGPT 模型', exact: true })).toBeEnabled();
  await chooseCatalogModel(page, 'ChatGPT 模型', 'fiction-model-b');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await shot('mobile-model-selection');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.setViewportSize({ width: 1536, height: 1024 });
  checks.push('Expired account reauthentication; mobile account actions and catalog selection without horizontal overflow');
  await page.getByRole('button', { name: '新建小说', exact: true }).click();
  await page.getByLabel('小说名称', { exact: true }).fill('套餐来源与退出验证');
  await page.getByLabel('题材', { exact: true }).fill('悬疑');
  await page.getByLabel('创作简述', { exact: true }).fill('仅使用本地合成供稿器验证退出时暂停，绝不请求真实模型。');
  await page.getByRole('button', { name: '创建小说', exact: true }).click();
  await page.getByLabel('写作模型').selectOption(saved.id);
  await expect(page.getByLabel('写作模型').locator('option:checked')).toContainText('ChatGPT 套餐');
  await expect(page.locator('.next-batch .billing-source')).toHaveCount(0);
  await page.locator('.next-batch form').getByRole('button', { name: '开始写作', exact: true }).click();
  await expect.poll(() => draftStarted).toBe(1);
  await expect(page.locator('.current-task')).toBeVisible();
  await expect(page.locator('.current-task')).not.toContainText('ChatGPT 套餐');
  await page.locator('.usage > summary').click();
  await expect(page.locator('.usage').getByText('ChatGPT 套餐', { exact: true })).toBeVisible();
  await expect(page.locator('.usage').getByRole('link', { name: '管理 ChatGPT 用量' })).toBeVisible();
  await shot('desktop-running-plan');
  await settings(); await page.getByRole('button', { name: '退出writer@example.invalid', exact: true }).click();
  await page.getByRole('button', { name: '确认退出', exact: true }).click();
  await expect(page.getByText('已清除本机授权并暂停相关写作，稿件已保留。远程授权撤销尚未确认。', { exact: true })).toBeVisible();
  assert.equal(logoutCalls, 1); assert.equal(drained, 1);
  const project = store.listProjects()[0], job = store.listJobs(project.id)[0];
  assert.equal(job.status, 'paused'); assert.equal(store.listAccepted(project.id).length, 0);
  assert.equal(store.listModelRequests(project.id, job.id)[0].outcome.status, 'cancelled');
  await openProject(page, '套餐来源与退出验证', 0);
  await expect(page.getByRole('button', { name: '继续任务', exact: true })).toBeVisible();
  checks.push('Task source uses persisted binding; account logout pauses real SQLite worker and settles synthetic request before auth logout');
  await settings(); await page.getByRole('button', { name: '删除我的套餐写作', exact: true }).click();
  await page.getByRole('button', { name: '确认删除', exact: true }).click();
  await expect(page.getByText('连接已删除。', { exact: true })).toBeVisible();
  await openProject(page, '套餐来源与退出验证', 0);
  await expect(page.getByText('已保存的写作连接不可用', { exact: true })).toBeVisible();
  await expect(page.locator('.usage')).not.toContainText('ChatGPT 套餐');
  checks.push('Deleted binding reports unavailable; no inferred billing source');
  assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []); assert.deepEqual(failedResponses, []);
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  const report = { result: 'passed', browser: 'Microsoft Edge / Playwright', fallback: 'Browser plugin not available',
    baseURL: app.url, viewports: ['1536x1024', '390x844'], fakeIdentity: true, liveOAuth: false, realModelRequests: 0,
    frontendApiInterception: false, checks, screenshots, errors, warnings, failedResponses, external };
  await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  await shot('failure').catch(() => {});
  console.error(JSON.stringify({ errors, warnings, failedResponses, external, completed: checks, screenshot: resolve(output, 'failure.png') }, null, 2));
  throw error;
} finally {
  await browser.close(); await app.close(); subscriptions.close(); connections.close(); store.close();
}
