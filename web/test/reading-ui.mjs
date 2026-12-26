import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { hashText } from '../../dist/core/domain.js';
import { buildReadingBundle, summarizeReadingReviews } from '../../dist/evaluation/reading-review.js';
import { renderReadingHtml } from '../../dist/evaluation/reading-html.js';

// Real browser, offline hand-authored mechanism fixture. Not a human literary review.
const output = resolve('../.test-runs/reading-browser'); await mkdir(output, { recursive: true });
const dir = await mkdtemp(join(output, 'run-'));
const first = '父亲临走时把旧钥匙留在碗边。\n她凝视着它，心里充满复杂的感情，终于明白了家的意义。\n</script><img src="https://invalid.test/" onerror="globalThis.injected=true">';
const final = '父亲临走时把旧钥匙留在碗边。\n她把那串钥匙推回去，说租的房子已经换了锁。\n他又拿起来，拇指仍按在最小的那一把上。';
const bundle = buildReadingBundle({ project: { brief: 'private-canary:后续故事的谜底', genres: ['家族', '日常'] }, pairs: [{ chapter: 2,
  context: [{ chapter: 1, text: '父亲说还有一把备用钥匙。她没回答，只把自己的行李提到了门口。' }],
  first: { text: first, textHash: hashText(first) }, final: { text: final, textHash: hashText(final) } }] });
const htmlPath = join(dir, 'reading.html'); await writeFile(htmlPath, renderReadingHtml(bundle.packet));
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, acceptDownloads: true });
const page = await context.newPage(), errors = [], external = [], screenshots = [], checks = [];
page.on('pageerror', error => errors.push(error.message)); page.on('console', event => { if (event.type() === 'error') errors.push(event.text()); });
context.on('request', request => { if (/^https?:/u.test(request.url())) external.push(request.url()); });
try {
  await page.goto(pathToFileURL(htmlPath).href); await expect(page).toHaveTitle('小说独立阅读评审');
  await expect(page.getByRole('heading', { name: '版本 A', exact: true })).toBeVisible();
  await expect(page.locator('section')).toHaveCount(2);
  assert.equal(await page.evaluate(() => globalThis.injected), undefined); assert.equal(await page.locator('img').count(), 0);
  assert.equal((await page.locator('body').innerText()).includes('private-canary'), false);
  checks.push('offline packet renders both variants without private brief or script/image execution');
  const shot = async name => { const path = join(dir, `${name}.png`); await page.screenshot({ path, fullPage: false }); screenshots.push(path); };
  await shot('desktop-reading');
  await page.getByLabel('评审代号（可使用化名）').fill('offline-ui-fixture');
  await page.getByLabel('是否参与过这些文本的写作、审稿或本工具研发？').selectOption('true');
  await page.getByLabel('阅读偏好').selectOption('A');
  await page.getByLabel('理由：具体影响了什么阅读体验？保留不确定和分歧。').fill('这条意见只验证离线表单的收回能力，不作为文学评审结论。');
  await page.getByLabel('原文引用').fill('这句话不存在');
  await page.getByRole('button', { name: '下载本次评审' }).click();
  await expect(page.getByRole('status')).toHaveText('有一条引用与所选来源不符，请直接复制原句。');
  await page.getByLabel('原文引用').fill(bundle.packet.samples[0].A);
  const downloadReady = page.waitForEvent('download'); await page.getByRole('button', { name: '下载本次评审' }).click();
  const downloaded = await downloadReady; const reviewPath = join(dir, 'returned-review.json'); await downloaded.saveAs(reviewPath);
  const summary = summarizeReadingReviews(bundle, [JSON.parse(await readFile(reviewPath, 'utf8'))]);
  assert.equal(summary.literaryPass, null); assert.equal(summary.reviewers[0].reviewerId, 'offline-ui-fixture');
  checks.push('wrong quote refused; browser download is accepted by independent collection validator');
  await page.setViewportSize({ width: 390, height: 844 }); await page.getByRole('heading', { name: '记录你的阅读意见' }).scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  await shot('mobile-review'); checks.push('mobile form fits screen');
  assert.deepEqual(errors, []); assert.deepEqual(external, []); checks.push('no console errors or external requests');
  await writeFile(join(dir, 'result.json'), JSON.stringify({ status: 'passed', checks, screenshots, errors, external, modelRequests: 0,
    limitation: 'Synthetic offline browser review; not real human/model literary validation.' }, null, 2));
  console.log(JSON.stringify({ status: 'passed', checks: checks.length, output: dir }));
} finally { await browser.close(); }
