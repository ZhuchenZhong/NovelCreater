import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { Updates } from '../../dist/updates/service.js';
import { startWorkbench } from '../../dist/app/server.js';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { LocalModelConnections } from '../../dist/app/local-models.js';
import { ChapterWorker } from '../../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { openProject, projectSection } from './workspace-navigation.mjs';

const out = resolve(process.env.NOVEL_UI_OUTPUT ?? '../.test-runs/stages-browser');
await mkdir(out, { recursive: true });
const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
const models = ['planning', 'prose', 'review'].map(id => ({ id, name: id }));
const tasks = [], opened = [];
const localModels = new LocalModelConnections(':memory:', async () => ({
  accountId: 'offline-only', models, async close() {},
  open(connection) {
    const { id, profile: { modelId } } = connection; opened.push(modelId);
    return { async drain() {}, worker: new ChapterWorker(store, lease => {
      const fixture = new FixtureProvider();
      for (const operation of ['design', 'plan', 'draft', 'review', 'revise']) {
        const invoke = fixture[operation].bind(fixture);
        fixture[operation] = async (...args) => {
          const request = store.beginModelRequest(lease, { modelId, connectionId: id, protocol: 'openai-responses',
            billing: { mode: 'subscription', source: 'chatgpt', displayName: '离线验证', revision: 1, activity: { operation } } });
          const usage = { status: 'known', inputTokens: 849, outputTokens: 207, cachedInputTokens: null, reasoningTokens: null };
          tasks.push([modelId, operation]);
          store.finishModelRequest(lease, request.id, { status: 'succeeded', errorCode: null, usage });
          return invoke(...args);
        };
      }
      return fixture;
    }) };
  },
}));
const ids = {};
for (const { id } of models) {
  const { catalogId } = await localModels.models('codex', new AbortController().signal);
  ids[id] = localModels.add({ catalogId, modelId: id, subscriptionUsage: true }).id;
}
const project = store.createProject({ title: '雨夜候船', genres: ['悬疑'], brief: '旧渡口的船票晚了二十年。' });
const updates = new Updates(undefined, async () => assert.fail('Reading local release notes must not make a network request'), '0.2.0');
const app = await startWorkbench({ store, connections, localModels, updates, webRoot: resolve('dist'), port: 0 });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1376, height: 892 } });
const errors = [], external = [];
page.setDefaultTimeout(7500);
page.on('request', req => { if (new URL(req.url()).hostname !== '127.0.0.1') external.push(req.url()); });
page.on('pageerror', err => errors.push(err.message));
const button = name => page.getByRole('button', { name, exact: true });
const field = label => page.locator('.writing-control').getByLabel(label, { exact: true });
const shot = name => page.screenshot({ path: resolve(out, name + '.png'), animations: 'disabled' });
const open = async () => {
  await page.goto(app.url); await openProject(page, project.title);
  await expect(page.locator('.writing-control')).toBeVisible();
};
try {
  await page.goto(app.url);
  await expect(page.locator('.shelf-row')).toHaveCount(1);
  await expect(page.getByLabel('本次更新')).toHaveCount(0);
  await page.evaluate(id => {
    localStorage.removeItem('novelcreater:last-version');
    localStorage.setItem('novelcreater:reading-places', JSON.stringify([{ id, generation: 0, chapter: 0, opened: Date.now() }]));
  }, project.id);
  await page.reload();
  await page.getByRole('button', { name: /v0.2.0 · 正文编辑/u }).click();
  await expect(page.getByLabel('这一版的变化')).toContainText('共用本批预算');
  await shot('upgrade');
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(page.locator('.shelf-row')).toHaveCount(1);
  await expect(page.getByLabel('本次更新')).toHaveCount(0);
  await open();
  await field('写作模型').selectOption(ids.prose);
  await page.locator('.stage-choices > summary').click();
  await field('规划模型').selectOption(ids.planning);
  await field('审稿模型').selectOption(ids.review);
  await field('本次章节数').fill('2');
  await field('开书设计完成后暂停').check();
  await page.locator('.next-batch .model-disclosure:not(.stage-choices) > summary').click();
  await field('请求次数上限').fill('50');
  await shot('setup');
  await button('开始写作').click();
  await expect(button('查看开书设计')).toBeVisible({ timeout: 12000 });
  assert.deepEqual(opened, ['planning']);
  assert.equal(store.getProject(project.id).acceptedChapterCount, 0);
  await button('查看开书设计').click();
  await expect(page.locator('.planning-page')).toBeVisible();
  await expect(page.locator('.planning-page .creation-design h2')).toBeFocused();
  await expect.poll(async () => (await page.locator('.planning-page .creation-design h2').boundingBox())?.y).toBeLessThan(195);
  await shot('checkpoint');
  await button('继续任务').click(); await expect(field('请求次数上限')).toHaveValue('50');
  await button('按此预算继续').click();
  await expect(page.locator('.current-task')).toContainText('本批完成', { timeout: 20000 });
  await page.locator('.writing-control .usage > summary').click();
  const table = page.getByRole('table', { name: '各阶段已知用量' });
  await expect(table.locator('tbody')).toHaveCount(4);
  await expect(table).toContainText('审稿');
  const progress = page.getByRole('list', { name: '最近进展' });
  await progress.getByRole('button', { name: /通过/u }).first().click();
  await expect(page.getByRole('dialog')).toContainText('第 2 章 · 审稿记录');
  await expect(page.getByRole('dialog').locator('.check-report')).toHaveCount(1);
  await button('返回记录').click();
  await progress.getByRole('button', { name: '第 2 章已收入正式稿' }).click();
  await expect(page.locator('.document-tab')).toHaveText('第 2 章');
  await expect(page.locator('.reading-pane')).toBeVisible();
  await shot('usage');
  await projectSection(page, '任务');
  await page.locator('.event-list').getByRole('button', { name: /第 1 章 · 第 1 稿 · 情节连续性 · 未通过/u }).click();
  const report = page.getByRole('dialog', { name: '第 1 章 · 审稿记录' });
  await expect(report).toContainText('人物在码头不能直接翻开');
  await report.getByText('查看原文', { exact: true }).click();
  await expect(page.locator('.source-passage mark')).toHaveText('她随手翻开一直拿在手里的账本。');
  await expect(button('编辑本段')).toHaveCount(0);
  await button('返回原处').click(); await expect(report).toBeVisible();
  await report.getByText('查看当时的正文').click();
  await expect(report.locator('.source-passage')).toContainText('【待修复】');
  await shot('original');
  await button('返回记录').click();
  for (const [model, op] of tasks) assert.equal(model, op === 'review' ? 'review' : ['draft','revise'].includes(op) ? 'prose' : 'planning');
  await open();
  await button('任务控制').click();
  await page.locator('.next-batch > summary').click();
  await expect(field('写作模型')).toHaveValue(ids.prose);
  await expect(field('本次章节数')).toHaveValue('2');
  await page.locator('.stage-choices > summary').click();
  await expect(field('规划模型')).toHaveValue(ids.planning);
  await expect(field('审稿模型')).toHaveValue(ids.review);
  await expect(field('开书设计完成后暂停')).toHaveCount(0);
  const total = tasks.length;
  localModels.delete(ids.review);
  await open();
  await button('任务控制').click();
  await page.locator('.next-batch > summary').click();
  await expect(page.locator('.next-batch')).toContainText('请重新选择失效的连接');
  await button('开始写作').click();
  assert.equal(tasks.length, total);
  await page.setViewportSize({ width: 360, height: 780 });
  await expect(button('展开 Agent')).toBeVisible();
  await button('展开 Agent').click();
  await expect(page.locator('#agent-panel:popover-open')).toBeVisible();
  await expect(page.locator('.writing-control')).toBeVisible();
  await expect(page.locator('#agent-panel')).toBeInViewport({ ratio: 0.85 });
  assert.ok(await page.locator('.agent-body').evaluate(element => element.scrollWidth <= element.clientWidth + 1));
  await shot('mobile');
  assert.deepEqual(external, []); assert.deepEqual(errors, []);
  console.log('OK offline design stop, per-stage usage, jump, remembered choices and missing model guard', tasks.length);
} catch (error) {
  await shot('failure'); console.error({ errors, external }); throw error;
} finally {
  await browser.close(); await app.close(); localModels.close(); connections.close(); store.close();
}
