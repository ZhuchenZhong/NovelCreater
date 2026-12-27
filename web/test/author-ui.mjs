import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { startWorkbench } from '../../dist/app/server.js';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { ChapterWorker } from '../../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { openProject, chooseChapter } from './workspace-navigation.mjs';

const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
const project = store.createProject({ title: '南岸的渡船', genres: ['悬疑'], brief: '末班渡船从南岸驶来，林青在码头等一个人。' });
const count = 15;
class River extends FixtureProvider {
  async draft(ctx) {
    const opening = '第' + ctx.chapter + '章\n\n最后一班渡船离岸时，林青才走到趸船边。🌧️她把湿伞合上，轻轻敲了两下船舷。\n他一直没有来。\n分针走过了六格。\n他一直没有来。\n';
    return opening + Array.from({ length: 50 }, (_, i) => '第' + (i + 1) + '盏灯亮起来。水面荡开一圈细纹，向桥墩漂去。码头西边，报亭的铁皮卷帘门拉下了一半，一只橘猫从里面钻了出来。林青把手伸进口袋，摸到那枚旧船票。\n').join('');
  }
}
const job = store.createJob(project.id, count, { connectionId: 'fixture', inceptionMode: 'legacy', planningMode: 'legacy' });
await new ChapterWorker(store, new River()).run(project.id, job.id);
assert.equal(store.getJob(project.id, job.id).status, 'completed');
const app = await startWorkbench({ store, connections, webRoot: resolve('dist'), port: 0, allowFixture: true });
const output = resolve(process.env.NOVEL_UI_OUTPUT ?? '../.test-runs/author-browser');
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
const errors = [], external = [], requests = [];
context.on('request', req => {
  const url = new URL(req.url());
  if (url.hostname !== '127.0.0.1' && !['blob:', 'edge:'].includes(url.protocol)) external.push(url.origin);
  if (/\/chapters\/\d+$/u.test(url.pathname)) requests.push(url.pathname);
});
const page = await context.newPage();
page.setDefaultTimeout(6500);
page.on('pageerror', err => errors.push(err.message));
page.on('console', event => { if (event.type() === 'warning' || event.type() === 'error') errors.push(event.text()); });
const button = name => page.getByRole('button', { name, exact: true });
const field = label => page.getByLabel(label, { exact: true });
const shot = name => page.screenshot({ path: resolve(output, name + '.png'), animations: 'disabled' });
const editor = field('编辑正文草稿');
const scroll = page.locator('.document-scroll');
const original = store.getAcceptedChapter(project.id, 7);
const prose = page.locator('.reading-pane .prose');
async function select(phrase) {
  await prose.evaluate((el, phrase) => {
    const node = el.firstChild, i = node.data.indexOf(phrase);
    const range = document.createRange();
    range.setStart(node, i); range.setEnd(node, i + phrase.length);
    const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
  }, phrase);
}
const key = chord => page.keyboard.press(chord);
async function reopen() {
  await page.goto(app.url);
  await openProject(page, project.title, count);
  await expect(page.locator('.document-tab')).toHaveText('第 7 章');
}
try {
  await page.goto(app.url);
  await openProject(page, project.title, count);
  await chooseChapter(page, 7);
  await expect(prose).toHaveText(original.text);
  await select('🌧️她把湿伞合上，轻轻敲了两下船舷。\n他一直没有来。');
  await expect(button('添加批注')).toBeVisible();
  await shot('selection');
  await button('添加批注').click();
  await field('批注内容').fill('是谁在等他？'); await button('保存批注').click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await button('书签与批注').click(); await page.locator('.desk-item .passage-link').click();
  await expect(page.locator('.source-passage mark')).toHaveText('🌧️她把湿伞合上，轻轻敲了两下船舷。\n他一直没有来。');
  await button('返回原处').click(); await expect(page.locator('.desk-item')).toContainText('是谁在等他？');
  await key('Escape');
  await key('Control+Shift+f'); await field('全文搜索').fill('他一直没有来。');
  const seventh = page.locator('.desk-list .passage-link').filter({ hasText: '第 7 章' });
  await expect(seventh).toHaveCount(2); await seventh.last().click();
  await expect(page.locator('.source-passage mark')).toHaveText('他一直没有来。');
  await shot('search-source');
  await button('编辑本段').click();
  await expect(editor).toHaveValue(original.text);
  const second = original.text.lastIndexOf('他一直没有来。');
  assert.equal(await editor.evaluate(el => el.selectionStart), second);
  await page.keyboard.insertText('她等到了最后一班船。');
  await expect(page.locator('.draft-tools .save-status')).toHaveText('草稿已保存');
  await key('Control+z'); await expect(editor).toHaveValue(original.text);
  await key('Control+y');
  await key('Control+h'); await field('查找文字').fill('旧船票');
  await field('替换文字').fill('旧车票'); await button('全部替换').click();
  const changed = await editor.inputValue();
  assert.equal(changed.split('旧车票').length, 51);
  assert.ok(changed.includes('她等到了最后一班船。'));
  await expect(page.locator('.draft-tools .save-status')).toHaveText('草稿已保存');
  await shot('editor');
  await key('Escape');
  await chooseChapter(page, 9);
  await chooseChapter(page, 7);
  await reopen();
  await button('继续编辑').click(); await expect(editor).toHaveValue(changed);
  assert.equal(store.getAcceptedChapter(project.id, 7).text, original.text);
  assert.ok(!JSON.stringify(await context.storageState()).includes('旧车票'));
  await button('看正式稿').click();
  await expect(prose).toHaveText(original.text);
  await key('Control+k'); await field('查找命令').fill('连读');
  await key('Enter');
  await expect(page.locator('.continuous-reader .prose')).toHaveCount(7);
  const continuous = page.locator('.continuous-reader');
  const leaf = n => continuous.locator('article[data-edition="' + store.getAcceptedChapter(project.id, n).candidateId + '"]');
  const place = () => page.evaluate(() => JSON.parse(localStorage.getItem('novelcreater:reading-places'))[0]);
  for (const n of [8, 10, 12, 11, 9, 7]) {
    await leaf(n).locator('.prose').waitFor();
    await leaf(n).evaluate(el => {
      const viewport = el.closest('.document-scroll');
      viewport.scrollTop += el.getBoundingClientRect().top - viewport.getBoundingClientRect().top + 535;
    });
    await expect(page.locator('.document-tab')).toHaveText('第 ' + n + ' 章');
    await expect(continuous.locator('.prose')).toHaveCount(7);
    await expect.poll(async () => (await place()).chapter).toBe(n);
    const top = await leaf(n).evaluate(el => el.getBoundingClientRect().top - el.closest('.document-scroll').getBoundingClientRect().top);
    assert.ok(Math.abs(top + 535) < 3, 'unexpected scroll drift: ' + top);
  }
  await expect.poll(async () => (await place()).offset).toBeGreaterThan(150);
  const marker = (await place()).offset;
  await field('阅读排版').click();
  await button('夜间').click(); await field('正文段距').getByText('16 px').click();
  await button('增大字号').click();
  await expect(scroll).toHaveAttribute('data-page','night');
  await shot('night');
  await key('Escape');
  await reopen();
  await expect(continuous.locator('.prose')).toHaveCount(7);
  await expect.poll(async () => Math.abs((await place()).offset - marker)).toBeLessThan(60);
  await expect(leaf(7).locator('.prose')).toHaveText(original.text);
  await button('退出连读').click();
  await expect(prose).toHaveText(original.text);
  await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(80);
  await page.setViewportSize({ width: 390, height: 844 });
  await field('阅读排版').click(); await button('默认排版').click(); await key('Escape');
  await button('继续编辑').click(); await expect(editor).toHaveValue(changed);
  await button('查找和替换').click();
  await shot('mobile-editor');
  assert.ok(await scroll.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.equal(store.listJobs(project.id).length, 1);
  await button('关闭查找').click();
  await editor.focus();
  await editor.evaluate(el => {
    const index = el.value.indexOf('她等到了最后一班船。');
    el.setSelectionRange(index, index + '她等到了最后一班船。'.length);
  });
  await button('润色').click();
  await expect(field('润色选段')).toBeVisible();
  await field('选段要求').fill('保留短句');
  await shot('mobile-suggest');
  await button('生成修改建议').click();
  const suggestion = page.locator('.proposal');
  await expect(suggestion).toBeVisible();
  await expect(suggestion.locator('mark')).toHaveCount(2);
  await shot('mobile-diff');
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(page.locator('.proposal-summary')).toBeVisible();
  await shot('desktop-diff');
  await button('接受').click(); await button('拒绝').click();
  await button('写入草稿 (1)').click();
  await expect(editor).toHaveValue(changed.replace('她等到了最后一班船。', '风声渐远。她等到了最后一班船。'));
  await expect(page.locator('.draft-tools .save-status')).toHaveText('草稿已保存');
  assert.equal(store.getAcceptedChapter(project.id, 7).text, original.text);
  assert.equal(store.listJobs(project.id).length, 2);
  await button('撤销').click(); await expect(editor).toHaveValue(changed);
  await button('重做').click();
  await button('查看选段建议').click();
  await expect(suggestion.getByRole('alert')).toContainText('草稿已变化');
  await button('全部接受').click();
  await expect(button('写入草稿 (2)')).toBeDisabled();
  await button('关闭修改建议').click();
  assert.deepEqual(external, []); assert.deepEqual(errors, []);
  console.log('OK editor, repeated text, annotations, reload, 7-chapter window, reverse scroll, paper, position and mobile layout', { loads: requests.length });
} catch (error) {
  await shot('failure'); console.error({ errors, external }); throw error;
} finally {
  await browser.close(); await app.close(); connections.close(); store.close();
}
