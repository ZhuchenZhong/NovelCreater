import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { startWorkbench } from '../../dist/app/server.js';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { LocalModelConnections } from '../../dist/app/local-models.js';
import { ChapterWorker } from '../../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { globalPage, openProject, chooseChapter, openExport } from './workspace-navigation.mjs';

const out = resolve(process.env.NOVEL_UI_OUTPUT ?? '../.test-runs/studio-browser');
await mkdir(out, { recursive: true });
const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
let discovery = 0;
const localModels = new LocalModelConnections(':memory:', async () => {
  discovery++;
  return { accountId: 'offline-only', models: [
      { id: 'fixture', name: '演示模型' },
      { id: 'studio/text-01', name: '长篇写作' }, { id: 'studio/text-02', name: '长篇写作' },
      ...Array.from({ length: 30 }, (_, i) => ({ id: 'local/fixture-' + i, name: '编辑模型 ' + i })),
      { id: 'long-id-'.repeat(12), name: '超长的模型名称'.repeat(6) },
    ],
    async close() {}, open: () => assert.fail('No model sessions allowed in the UI test') };
});
const book = store.createProject({ title: '旧信与雨后的码头', genres: ['悬疑', '历史'], brief: '林青在渡口听见了熟悉的汽笛。' });
const job = store.createJob(book.id, 3, { connectionId: 'fixture' });
await new ChapterWorker(store, new FixtureProvider()).run(book.id, job.id);
assert.equal(store.getJob(book.id, job.id).status, 'completed');
for (const [title, genre] of [['长夜书简', '历史'], ['风经过的村庄', '乡土'], ['山寺来信', '推理'], ['潮汐的另一面', '科幻'],
  ['冬至以前', '短篇'], ['很长的小说标题与编号1234567890'.repeat(6), '很长的分类名称'.repeat(3)]]) {
  store.createProject({ title, genres: [genre, '文学'], brief: '这是一份仅在界面测试中使用的本地数据。' });
}
const app = await startWorkbench({ store, connections, localModels, webRoot: resolve('dist'), port: 0, allowFixture: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, reducedMotion: 'no-preference' });
const errors = [], screens = [], recorded = [];
page.on('pageerror', e => errors.push(e.message));
page.on('console', e => { if (e.type() === 'error' || e.type() === 'warning') errors.push(e.text()); });
page.on('response', r => { if (r.status() >= 400) errors.push(r.status() + ' ' + new URL(r.url()).pathname); });
await page.route('**/*', route => {
  const url = new URL(route.request().url());
  if (url.origin === app.url || url.protocol === 'blob:' || url.protocol === 'data:') return route.continue();
  errors.push('External request: ' + url.hostname); return route.abort();
});
const button = (name, container = page) => container.getByRole('button', { name, exact: true });
const shot = async name => {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: resolve(out, name + '.png') });
  screens.push(name + '.png');
};
const frame = () => page.evaluate(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => ok(true)))));
const widths = [1536, 1280, 1201, 1024, 901, 768, 605, 600, 490, 390, 360, 320];
async function fits(width) {
  await page.setViewportSize({ width, height: width > 600 ? 920 : 810 });
  await frame();
  const overflow = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(
    'main, .bookshelf, .shelf-row, .document-workspace, .document-scroll, .document-actions, .reader-options, .agent-body, .topbar, .connections-page, .modal'
  )].filter(el => el.clientWidth && el.clientWidth + 1 < el.scrollWidth).map(el => el.className + ' ' + el.clientWidth + '/' + el.scrollWidth));
  assert.deepEqual(overflow, [], 'Overflow at ' + width + ': ' + overflow.join(', '));
}
async function settle() {
  await frame();
  await page.evaluate(() => Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => {
    a.finish(); return a.finished;
  })));
}
async function slow(action, selector, property, name) {
  await settle();
  await page.evaluate(() => { window.slowStudio = true; });
  await action();
  await page.waitForFunction(({ selector, property }) => document.getAnimations().some(t =>
    t instanceof CSSTransition && t.transitionProperty === property && t.effect.target?.matches(selector) && t.playbackRate === .1),
    { selector, property }, { timeout: 2000 });
  await frame();
  const detail = await page.evaluate(({ selector, property }) => {
    window.slowStudio = false;
    const transitions = document.getAnimations().filter(a => a instanceof CSSTransition && a.effect.target?.matches(selector));
    const chosen = transitions.find(a => a.transitionProperty === property);
    if (!chosen) return { found: false, actual: transitions.map(a => a.transitionProperty) };
    const timing = chosen.effect.getTiming();
    for (const t of document.getAnimations().filter(a => a instanceof CSSTransition)) {
      t.pause(); t.currentTime = t.effect.getTiming().duration * .45;
    }
    return { found: true, property, ms: timing.duration, rate: chosen.playbackRate };
  }, { selector, property });
  assert.equal(detail.found, true, name + ' ' + JSON.stringify(detail));
  assert.equal(detail.rate, 0.1);
  recorded.push({ name, ...detail });
  await shot(name);
}
await page.addInitScript(() => {
  document.addEventListener('transitionrun', event => {
    if (!window.slowStudio) return;
    for (const a of event.target.getAnimations({ subtree: true })) if (a instanceof CSSTransition) a.playbackRate = .1;
  }, true);
});
try {
  await page.goto(app.url);
  const shelf = page.locator('.bookshelf');
  await expect(shelf.locator('.shelf-row')).toHaveCount(7);
  await expect(shelf.locator('.book-excerpt')).not.toBeEmpty();
  for (const width of widths) {
    await fits(width);
    if (width === 390 || width === 1536) await shot('shelf-' + width);
  }
  await fits(1440);
  await button('展开导航栏').click();
  await expect(page.locator('.global-rail')).toHaveCSS('width', '232px');
  await button('收起导航栏').click();
  await expect(page.locator('.global-rail')).toHaveCSS('width', '64px');
  await slow(() => button('列表视图').click(), '.view-switch', 'transform', 'mid-view');
  await button('封面视图').click(); await settle();
  await expect(page.locator('.view-switch')).toHaveCSS('display', 'grid');
  await button('封面视图').press('ArrowRight');
  await expect(button('列表视图')).toBeFocused();
  await expect(button('列表视图')).toHaveAttribute('aria-pressed', 'true');
  const order = page.getByLabel('小说排序', { exact: true });
  await order.selectOption('length');
  await expect(shelf.locator('.shelf-row').first()).toContainText(book.title);
  await order.selectOption('title');
  const sorted = await shelf.locator('.book-record strong').allTextContents();
  assert.deepEqual(sorted, [...sorted].sort(new Intl.Collator('zh-CN', { numeric: true }).compare));
  await page.reload();
  await expect(order).toHaveValue('title');
  await expect(button('列表视图')).toHaveAttribute('aria-pressed', 'true');
  await shot('list');
  await slow(() => button('新建小说').click(), 'dialog.modal', 'transform', 'mid-create');
  await settle(); await expect(page.getByLabel('小说名称', { exact: true })).toBeFocused();
  await page.setViewportSize({ width: 320, height: 568 }); await frame();
  await expect(button('创建小说')).toBeInViewport({ ratio: 1 });
  await shot('create-320');
  await fits(1440);
  await settle(); await page.keyboard.press('Escape');
  await expect(button('新建小说')).toBeFocused();
  await openProject(page, book.title, 3);
  const nav = page.locator('#project-navigator'), activeTab = page.getByRole('tab', { selected: true });
  const text = page.locator('.reading-pane .prose');
  const atChapter = async n => {
    await expect(activeTab).toHaveText('第 ' + n + ' 章');
    await expect(text).toHaveText(store.getAcceptedChapter(book.id, n).text);
  };
  await atChapter(3);
  await chooseChapter(page, 1); await atChapter(1);
  await chooseChapter(page, 2); await atChapter(2);
  await expect(page.getByRole('tab')).toHaveCount(3);
  await activeTab.press('ArrowLeft'); await atChapter(1);
  await expect(activeTab).toBeFocused();
  await activeTab.press('Delete'); await atChapter(2);
  await expect(activeTab).toBeFocused();
  await expect(page.getByRole('tab')).toHaveCount(2);
  await slow(() => page.locator('.reader-menu summary').click(), '.reader-options', 'transform', 'mid-style');
  await settle();
  await button('增大字号').click(); await button('宽松').click(); await button('黑体').click();
  await expect(text).toHaveCSS('font-size', '17px'); await expect(text).toHaveCSS('line-height', '38.25px');
  await expect(text).toHaveCSS('font-family', /Noto Sans SC/u); await shot('reader-settings');
  await page.keyboard.press('Escape'); await expect(page.locator('.reader-menu summary')).toBeFocused();
  await page.reload(); await atChapter(2); await expect(page.getByRole('tab')).toHaveCount(2);
  await expect(text).toHaveCSS('font-size', '17px');
  await page.locator('.reader-menu summary').click();
  await button('默认排版').click();
  await expect(text).toHaveCSS('font-size', '16px');
  await text.click({ position: { x: 10, y: 16 } });
  await expect(page.locator('.reader-menu[open]')).toHaveCount(0);
  await slow(() => openExport(page), '.export-options', 'transform', 'mid-export');
  await settle();
  await expect(page.locator('.reader-menu')).not.toHaveAttribute('open', '');
  await page.keyboard.press('Escape');
  await expect(page.locator('.export-menu summary')).toBeFocused();
  await button('收起章节目录').click();
  await button('收起 Agent').click();
  await page.reload(); await atChapter(2);
  await expect(nav).toBeHidden(); await expect(page.locator('#agent-panel')).toBeHidden();
  await slow(() => button('展开章节目录').click(), '#project-navigator .panel-surface', 'transform', 'mid-directory');
  await button('收起章节目录').click(); await expect(nav).toBeHidden(); await button('展开章节目录').click();
  await button('展开 Agent').click(); await settle();
  const activity = page.getByRole('list', { name: '最近进展' });
  await expect(activity.getByRole('listitem')).toHaveCount(3);
  await expect(activity).toContainText('情节连续性 · 通过');
  await expect(activity.getByRole('listitem').last()).toContainText('第 3 章已收入正式稿');
  await shot('workspace');
  await button('任务控制').click(); await expect(activity).toBeHidden();
  await expect(page.locator('.next-batch')).toBeVisible();
  await button('Agent').click(); await expect(activity).toBeVisible();
  for (const width of widths) {
    await fits(width);
    await expect.poll(() => activeTab.evaluate(link => {
      const tab = link.parentElement.getBoundingClientRect(), strip = link.closest('.document-tabs').getBoundingClientRect();
      return tab.left + 1 >= strip.left && tab.right - 1 <= strip.right;
    })).toBe(true);
    if (width === 390 || width === 901 || width === 1280) {
      await settle(); await shot('chapter-' + width);
    }
  }
  const switcher = page.getByLabel('切换文档');
  await switcher.click();
  await button('第 3 章', page.locator('.open-documents')).click();
  await atChapter(3);
  await expect(page.locator('.open-documents')).toBeHidden();
  await switcher.click(); await settle();
  const openDocs = page.locator('.open-documents');
  await expect(openDocs).toBeInViewport({ ratio: 1 });
  await expect(openDocs).toHaveCSS('opacity', '1');
  for (const option of await openDocs.getByRole('button').all()) {
    await option.click({ trial: true });
  }
  await shot('switcher-small');
  await button('第 2 章', page.locator('.open-documents')).click();
  await atChapter(2);
  await expect(page.locator('.manuscript-toolbar')).toBeInViewport({ ratio: .95 });
  assert.ok(await page.locator('.manuscript-toolbar').evaluate(el => el.offsetHeight <= 56), 'narrow toolbar keeps a single row');
  await page.locator('.reader-menu summary').click(); await settle(); await fits(320); await shot('reader-small');
  await page.keyboard.press('Escape');
  await slow(() => button('展开章节目录').click(), '#project-navigator .panel-surface', 'transform', 'mid-drawer');
  await page.keyboard.press('Escape'); await settle();
  await expect(button('展开章节目录')).toBeFocused();
  await button('展开 Agent').click(); await settle(); await expect(button('收起Agent')).toBeFocused();
  await page.keyboard.press('Escape'); await settle(); await expect(button('展开 Agent')).toBeFocused();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await button('展开章节目录').click();
  await button('资料', nav).click();
  assert.deepEqual(await page.evaluate(() => document.getAnimations().filter(a => a instanceof CSSTransition &&
    /transform|translate|scale|filter/u.test(a.transitionProperty)).map(a => a.transitionProperty)), []);
  await page.keyboard.press('Escape'); await fits(1440);
  await expect(nav).toBeVisible(); await expect(page.locator('#agent-panel')).toBeVisible();
  await globalPage(page, '我的小说'); await fits(390);
  await openProject(page, '长夜书简', 0);
  await fits(320);
  await expect(button('展开写作面板')).toHaveText('写作');
  await shot('new-book-320');
  await button('展开写作面板').click(); await settle();
  await expect(button('开始写作', page.locator('.next-batch form'))).toBeVisible();
  await expect(page.locator('.agent-tabs')).toHaveCount(0);
  const writingModel = page.locator('.next-batch form select').first();
  if (await writingModel.evaluate(e => getComputedStyle(e).appearance === 'base-select')) {
    const icon = await writingModel.evaluate(e => {
      const arrow = getComputedStyle(e, '::picker-icon');
      return { width: parseFloat(arrow.width), height: parseFloat(arrow.height), overflow: e.scrollHeight - e.clientHeight };
    });
    assert.ok(icon.width > 0 && icon.width <= 12 && icon.height <= 12 && icon.overflow < 2, JSON.stringify(icon));
    await writingModel.click(); await expect(writingModel).toHaveJSProperty('disabled', false);
    await expect(page.locator('.next-batch form select:open')).toHaveCount(1);
    await shot('writing-select-320');
    await page.keyboard.press('Escape'); await expect(writingModel).toBeFocused();
    await expect(button('开始写作', page.locator('.next-batch form'))).toBeVisible();
  }
  await page.keyboard.press('Escape'); await fits(1440);
  await globalPage(page, '模型连接');
  await expect(page.locator('.local-accounts')).toBeVisible();
  assert.equal(discovery, 0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await slow(() => button('连接本机 Codex').click(), '.local-trigger[aria-expanded=true] svg:last-child', 'transform', 'mid-local');
  await settle();
  const picker = page.getByRole('combobox', { name: 'Codex 写作模型', exact: true });
  await expect(picker).toBeVisible();
  await slow(() => picker.click(), '.catalog-popup', 'transform', 'mid-catalog');
  await settle();
  const search = page.getByLabel('搜索模型', { exact: true });
  await expect(search).toBeFocused();
  await search.fill('无此模型');
  await expect(page.getByText('没有匹配的模型')).toBeVisible();
  await page.keyboard.press('Escape'); await expect(picker).toBeFocused();
  await expect(button('使用订阅添加')).toBeDisabled();
  await picker.press('Enter'); await expect(search).toHaveValue('');
  await search.fill('演示 FIXTURE');
  await expect(page.getByRole('option')).toHaveCount(1);
  await search.press('Enter'); await expect(picker).toContainText('fixture');
  await expect(button('使用订阅添加')).toBeEnabled();
  await picker.click(); await search.fill('未找到'); await search.press('Escape');
  await expect(picker).toContainText('fixture');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await fits(320); await picker.click(); await expect(search).toBeFocused();
  await expect(page.getByRole('option')).toHaveCount(34);
  await frame();
  assert.ok(await page.locator('.catalog-options').evaluate(list =>
    list.scrollWidth <= list.clientWidth && list.scrollHeight > list.clientHeight));
  await expect(page.locator('.catalog-popup')).toBeInViewport({ ratio: .99 });
  assert.equal(await page.locator('.catalog-popup').evaluate(popup => popup.getAnimations().length), 0);
  await search.fill('长篇　ＴｅＸＴ'); await expect(page.getByRole('option')).toHaveCount(2);
  await shot('model-search-320');
  await search.press('ArrowDown'); await search.press('Enter'); await expect(picker).toBeFocused();
  await expect(picker).toContainText('studio/text-02');
  await picker.click(); await search.fill('超长'); await search.press('Enter');
  await expect(picker).toContainText('long-id-');
  await fits(320); await expect(button('使用订阅添加')).toBeEnabled();
  await button('取消', page.locator('.local-choice')).click();
  await expect(button('连接本机 Codex')).toBeFocused();
  assert.equal(discovery, 1); assert.deepEqual(errors, []);
  const result = { passed: true, browser: browser.version(), widths, recorded, screens, externalRequests: 0, realModelCalls: 0 };
  await writeFile(resolve(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result));
} catch (err) {
  await shot('failure');
  if (errors.length) console.error(errors);
  console.error(await page.evaluate(() => ({
    open: [...document.querySelectorAll('details[open]')].map(d => d.className),
    transitions: document.getAnimations().map(a => a.transitionProperty),
    menu: getComputedStyle(document.querySelector('.reader-options') ?? document.body).transition,
  })));
  throw err;
} finally {
  await browser.close(); await app.close(); localModels.close(); connections.close(); store.close();
}
