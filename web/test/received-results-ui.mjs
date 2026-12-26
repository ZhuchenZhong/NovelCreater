import { openProject, projectSection } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { startWorkbench } from '../../dist/app/server.js';
import { receivedResultFixture } from '../../test/helpers/received-results-fixture.mjs';

// Browser plugin unavailable: actual Edge, production HTTP and SQLite, synthetic receipts only.
// No account, provider request, SDK inference, real manuscript or literary quality is tested here.
const output = await mkdtemp(join(tmpdir(), 'NovelCreater-received-results-ui-'));
let now = Date.now();
const store = new NovelStore(':memory:', { now: () => ++now }), connections = new ConnectionStore(':memory:');
const first = receivedResultFixture(store, '收到但未出版的信'), other = receivedResultFixture(store, '另一座城的空档案');
for (let index = 0; index < 22; index++) first.receive({ text: `离线夹具第 ${index + 1} 份。窗边的人将旧信留了下来。` });
const structured = first.receive({ premise: '街上的灯因潮汐亮灭。', note: '<b>这是原始结构化内容</b>' }, { operation: 'design', toolName: 'submit_design' });
const original = '𠮷在信封上写下：<script>globalThis.receivedResultExecuted=true</script>\r\n<img src="https://example.invalid/never-requested.png">\n雨停之后，门口还留着一双湿鞋。';
const received = first.receive({ text: original });
store.cancelJob(first.project.id, first.job.id); store.cancelJob(other.project.id, other.job.id);
const before = store.getRunSnapshot(first.project.id, first.job.id);
const app = await startWorkbench({ store, connections, webRoot: resolve('dist'), port: 0, allowFixture: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce', acceptDownloads: true });
const page = await context.newPage(), errors = [], warnings = [], external = [], checks = [], detailRequests = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => { if (event.type() === 'error') errors.push(event.text()); else if (event.type() === 'warning') warnings.push(event.text()); });
page.on('request', request => {
  const url = new URL(request.url());
  if (url.hostname && url.hostname !== '127.0.0.1') external.push(request.url());
  if (/\/received-results\/[^/]+$/u.test(url.pathname)) detailRequests.push(url.pathname);
});
const list = () => page.getByRole('region', { name: '已接收结果', exact: true });
const modal = () => page.getByRole('dialog', { name: '查看已接收结果', exact: true });
async function chooseProject(project) {
  await openProject(page, project.title, 0);
  await projectSection(page, '任务');
  await expect(list().getByRole('heading', { name: '已接收结果', exact: true })).toBeVisible();
}
async function download(name, filename) {
  const ready = page.waitForEvent('download'); await modal().getByRole('button', { name, exact: true }).click();
  const result = await ready, path = join(output, filename); await result.saveAs(path); return readFile(path, 'utf8');
}
async function screenshot(name) { await page.screenshot({ path: join(output, `${name}.png`), fullPage: false }); }
try {
  await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台');
  await chooseProject(first.project);
  await expect(list().locator('[data-received-result]')).toHaveCount(20);
  await expect(list()).toContainText('共 24 条');
  assert.deepEqual(detailRequests, [], 'the list must not request manuscript details');
  await expect(list()).toContainText('保存在这里不表示已经收录为正式章节');
  await list().scrollIntoViewIfNeeded(); await screenshot('01-received-list');
  await list().getByRole('button', { name: '下一页', exact: true }).click();
  await expect(list().locator('[data-received-result]')).toHaveCount(4);
  await expect(list().getByRole('button', { name: '下一页', exact: true })).toBeDisabled();
  await list().getByRole('button', { name: '上一页', exact: true }).click();
  await expect(list().locator('[data-received-result]')).toHaveCount(20);
  checks.push('Metadata-only first page, actual HTTP pagination and clear receipt-only status');

  await list().locator(`[data-received-result="${received.id}"]`).getByRole('button', { name: '查看结果' }).click();
  await expect(modal().getByLabel('已接收候选正文')).toContainText('<script>globalThis.receivedResultExecuted=true</script>');
  await expect(modal().locator('img,script')).toHaveCount(0);
  assert.equal(await page.evaluate(() => globalThis.receivedResultExecuted), undefined);
  assert.equal(await download('下载候选正文 TXT', 'received.txt'), original);
  assert.deepEqual(JSON.parse(await download('下载完整 JSON', 'received.json')), received);
  assert.equal(detailRequests.length, 1);
  await screenshot('02-escaped-text-and-export');
  await modal().getByRole('button', { name: '关闭查看已接收结果', exact: true }).click();
  checks.push('Selected detail only, HTML-looking prose stays inert, exact Unicode/CRLF TXT and full JSON exports after cancellation');

  await list().locator(`[data-received-result="${structured.id}"]`).getByRole('button', { name: '查看结果' }).click();
  await expect(modal().getByLabel('已接收结构化内容')).toContainText('<b>这是原始结构化内容</b>');
  await expect(modal().getByRole('button', { name: '下载候选正文 TXT', exact: true })).toHaveCount(0);
  assert.deepEqual(JSON.parse(await download('下载完整 JSON', 'structured.json')), structured);
  await screenshot('03-structured-result');
  await page.keyboard.press('Escape'); await expect(modal()).toHaveCount(0);
  checks.push('Unvalidated structured design remains inspectable, JSON-only download, keyboard close');

  await list().getByLabel('已接收结果的任务范围').selectOption(first.job.id);
  await expect(list().locator('[data-received-result]')).toHaveCount(20);
  await expect(list()).toContainText('共 24 条');
  await chooseProject(other.project);
  await expect(list()).toContainText('此范围还没有已接收结果');
  await expect(list().locator('[data-received-result]')).toHaveCount(0);
  await expect(list().getByLabel('已接收结果的任务范围')).toHaveValue('');
  checks.push('Project and task filters are scoped; project switch clears the old result list and selection');

  await chooseProject(first.project); await expect(list().locator('[data-received-result]')).toHaveCount(20);
  await page.setViewportSize({ width: 390, height: 844 });
  await list().locator(`[data-received-result="${received.id}"]`).getByRole('button', { name: '查看结果' }).click();
  await expect(modal().getByLabel('已接收候选正文')).toBeVisible();
  const box = await modal().boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= 391);
  assert.ok(await modal().evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await screenshot('04-mobile-result');
  await page.keyboard.press('Escape');
  await list().getByRole('button', { name: '刷新结果', exact: true }).click();
  await expect(list().locator('[data-received-result]')).toHaveCount(20);
  await list().getByRole('button', { name: '下一页', exact: true }).click();
  await expect(list().locator('[data-received-result]')).toHaveCount(4);
  await list().scrollIntoViewIfNeeded(); await screenshot('05-mobile-pagination');
  checks.push('390px details and page controls fit, refresh returns to the newest page');

  assert.deepEqual(store.getRunSnapshot(first.project.id, first.job.id), before);
  assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []);
  await expect(page.locator('vite-error-overlay, nextjs-portal')).toHaveCount(0);
  const result = { date: new Date().toISOString(), browser: 'Microsoft Edge / Playwright; Browser plugin unavailable', output, viewports: ['1536x1024', '390x844'], checks, errors, warnings, external,
    boundary: 'Production local HTTP and SQLite with synthetic pre-recorded submissions. No provider call, runtime capture, user credentials, literary quality or adoption automation tested.' };
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result, null, 2));
} catch (error) { await screenshot('failure').catch(() => {}); console.error(`UI evidence: ${output}`); throw error; }
finally { await browser.close(); await app.close(); connections.close(); store.close(); }
