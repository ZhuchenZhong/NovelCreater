import { openProject, projectSection } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { chromium, expect } from '@playwright/test';
import { startWorkbench } from '../../dist/app/server.js';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { hashText } from '../../dist/core/domain.js';
import { digest } from '../../dist/canon/search.js';
import { scopeHash } from '../../dist/canon/persistence.js';
import { accept, amend, candidate, envelope, read, records, scope, seed, span, startJob, temporal, temporalTarget } from '../../test/helpers/network-agent-fixture.mjs';

// Uses the existing local Playwright installation and real Edge.
// Flow: novel -> task -> bound read receipt -> exact old record/support/source ->
// 390px dialog -> independently restored v1/v2 read receipts. No provider calls.
const output = resolve(process.env.NOVEL_UI_OUTPUT ?? fileURLToPath(new URL('../../.test-runs/network-read-history-browser/', import.meta.url)));
await mkdir(output, { recursive: true }); const scratch = await mkdtemp(join(output, 'run-'));
const path = join(scratch, 'novels.sqlite'), store = new NovelStore(path), connections = new ConnectionStore(':memory:');
const db = new DatabaseSync(path, { readOnly: true });
const project = store.createProject({ title: '网络查证中的旧钥匙', brief: '研究 Agent 构造的确定性机制材料；无独立人类文学审读。', genres: ['悬疑'] });
const f = { store, db, p: project }; startJob(f, 3);
const first = seed(f, true);
const second = candidate(f, '第二响，邮差展示铜钥匙。医生的登记名称改为沈澄医生。𠮷砂承认第一响时的猜想不准确。');
const secondScope = scope(f), secondPage = read(f, secondScope, { objectIds: [first.doctor.id, first.link.id] }, 'before-correction');
assert.equal(secondPage.network.items.length, 2);
const correction = { op: 'amend', target: temporalTarget(first.assertion), reason: '第二响的证词纠正第一响的认知解释。', evidence: [span(second)],
  content: { ...structuredClone(first.assertion.content), entry: { ...first.assertion.content.entry, value: '邮差已接过铜钥匙。', evidence: [span(second)] },
    time: { ...first.assertion.content.time, evidence: [span(second)] }, about: { ...first.assertion.content.about, evidence: [span(second)] } } };
accept(f, second, envelope([amend(second, first.doctor, { ...first.doctor.content, name: '沈澄医生', description: '第二响核对登记后使用的名称。' })], { version: 2, operations: [correction] }), secondScope);
const third = candidate(f, '第三响，𠮷砂复查旧记录，保留第一响误认的原文，不把后来更正写回旧材料。');
const thirdScope = scope(f), thirdPage = read(f, thirdScope, { objectIds: [first.doctor.id, first.link.id] }, 'after-correction');
assert.equal(thirdPage.network.items.find(item => item.record.id === first.link.id).support.status, 'stale');
assert.equal(thirdPage.network.items.find(item => item.record.id === first.link.id).support.interpretation.interpretationVersion, 1);
accept(f, third, envelope(), thirdScope);
assert.equal(records(f).find(item => item.id === first.doctor.id).version, 2);
assert.equal(temporal(f, 3).assertions[0].interpretationVersion, 2);
store.inspectProjectBackup(store.exportProjectBackup(project.id));

// Reconstruct narrowly compatible old recipes through the production importer.
// The provenance is explicitly synthetic, not a claim of historical model reads.
function oldRecipe(recipe) {
  const source = new NovelStore(':memory:');
  try {
    const p = source.createProject({ title: `旧版查证 ${recipe}`, brief: '重建旧版读取合同的兼容夹具。', genres: ['机制'] });
    const legacy = { store: source, p }; startJob(legacy, 2);
    const c = candidate(legacy, '旧版原文：红钥匙放在书房抽屉里。');
    accept(legacy, c, { upsert: [{ id: 'old-key', layer: 'fact', subject: '红钥匙', value: '红钥匙在书房抽屉。', evidence: [span(c)] }], remove: [] });
    source.setPhase(legacy.lease, 'draft');
    const s = scope(legacy, 'draft'); source.readCanon(legacy.lease, s.id, { callId: 'legacy-read', entryIds: ['old-key'] });
    const final = candidate(legacy, '旧版第二章继续核对书房。', { readScopeId: s.id }); accept(legacy, final, { upsert: [], remove: [] });
    const archive = JSON.parse(source.exportProjectBackup(p.id)), row = archive.rows.canon_read_scopes.find(item => item.id === s.id), value = JSON.parse(row.payload);
    value.recipeVersion = recipe; value.basisHash = scopeHash(value); row.payload = JSON.stringify(value);
    for (const readRow of archive.rows.canon_reads.filter(item => item.scope_id === s.id)) {
      const page = JSON.parse(readRow.result); page.basisHash = value.basisHash;
      const { resultHash: _old, ...body } = page; page.resultHash = digest(body); readRow.result = JSON.stringify(page); readRow.result_hash = page.resultHash; readRow.result_units = [...readRow.result].length;
    }
    const { hash: _old, ...body } = archive; store.restoreProjectBackup(JSON.stringify({ ...body, hash: digest(body) }), { mode: 'import' });
    return { project: p, job: legacy.job, recipe, scopeId: s.id };
  } finally { source.close(); }
}
const legacy = ['canon-read-v1', 'canon-read-v2'].map(oldRecipe);
const app = await startWorkbench({ store, connections, webRoot: fileURLToPath(new URL('../dist/', import.meta.url)), port: 0, allowFixture: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce' }), page = await context.newPage();
const errors = [], warnings = [], external = [], checks = [], screenshots = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => { if (event.type() === 'error') errors.push(event.text()); if (event.type() === 'warning') warnings.push(event.text()); });
context.on('request', request => { const url = new URL(request.url()); if (['http:', 'https:'].includes(url.protocol) && url.hostname !== '127.0.0.1') external.push(request.url()); });
const shot = async name => { const file = join(scratch, `${name}.png`); await page.screenshot({ path: file, fullPage: false }); screenshots.push(file); };
const openJob = async (p, job) => {
  await openProject(page, p.title);
  await expect(page.locator('.breadcrumb').getByText(p.title, { exact: true })).toBeVisible();
  await projectSection(page, '任务'); await page.locator(`[data-job-id="${job.id}"]`).click();
};
const openReceipt = async chapter => {
  const row = page.locator('.canon-scope-list > li').filter({ has: page.getByText(new RegExp(`^第 ${chapter} 章 ·`, 'u')) });
  await expect(row).toHaveCount(1); await row.getByRole('button', { name: '查看查证材料', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '本次查证材料', exact: true }); await expect(dialog.getByRole('region', { name: '当时提供的材料' })).toBeVisible(); return dialog;
};
const noOverflow = async dialog => {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  assert.equal(await dialog.evaluate(element => { const r = element.getBoundingClientRect(); return element.matches(':modal') && r.left >= 0 && r.right <= innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1; }), true);
};
try {
  await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台'); assert.equal(new URL(page.url()).hostname, '127.0.0.1');
  await openJob(project, f.job);
  await expect(page.locator('.canon-scope-list > li').filter({ hasText: '第 3 章' })).toContainText('2 条故事网络记录');
  let dialog = await openReceipt(2);
  await expect(dialog.getByText('当时读取的故事网络 · 2 条', { exact: true })).toBeVisible();
  await expect(dialog.getByText('返回 2 条完整网络记录 · 本次查询已到末页', { exact: true })).toBeVisible();
  const oldDoctor = dialog.locator('.canon-read-entry').filter({ has: page.locator('summary').filter({ hasText: /^沈澄 · 版本 1$/u }) });
  await oldDoctor.locator('summary').first().click(); await expect(oldDoctor.getByText('医生，与同名邮差是两个独立的人。', { exact: true })).toBeVisible();
  await oldDoctor.getByText('查看当时完整网络记录', { exact: true }).click(); await expect(oldDoctor).toContainText(first.doctor.hash);
  await expect(dialog.getByText('沈澄医生 · 版本 2', { exact: true })).toHaveCount(0);
  checks.push('bound chapter-2 receipt retains the complete v1 entity and hash after its current accepted name becomes v2');
  await oldDoctor.scrollIntoViewIfNeeded(); await shot('desktop-old-record');
  await dialog.getByRole('button', { name: '关闭本次查证材料', exact: true }).click(); dialog = await openReceipt(3);
  await expect(dialog.getByText('沈澄医生 · 版本 2', { exact: true })).toBeVisible();
  const oldSupport = dialog.locator('.canon-read-entry').filter({ has: page.locator('summary').filter({ hasText: /铜钥匙的保管人.*医生仍拿着铜钥匙。.*解释版本 1/u }) });
  await oldSupport.locator('summary').first().click(); await expect(oldSupport.getByText('医生仍拿着铜钥匙。', { exact: true })).toBeVisible();
  await expect(oldSupport.getByText(`人物信念 · 铜钥匙的保管人 · ${first.observer.id}`, { exact: true })).toBeVisible();
  await expect(dialog.getByText('邮差已接过铜钥匙。', { exact: true })).toHaveCount(0);
  const relation = dialog.locator('.canon-read-entry').filter({ has: page.locator('summary').filter({ hasText: /^持有 · 版本 1$/u }) });
  await relation.locator('summary').first().click(); await relation.getByText('查看当时完整网络记录', { exact: true }).click(); await expect(relation).toContainText(first.assertion.interpretationHash);
  checks.push('chapter-3 stale relation displays exact old belief v1 support instead of silently substituting its amended v2 body');
  await oldSupport.scrollIntoViewIfNeeded(); await shot('desktop-exact-support');
  const source = dialog.locator('.canon-read-entry').filter({ has: page.locator('summary').filter({ hasText: /^第 1 章 · 字符 1–/u }) });
  await expect(source).toHaveCount(1); await source.locator('summary').first().click(); await expect(source.locator('pre')).toHaveText(first.c.text);
  assert.equal([...first.c.text][0], '𠮷'); checks.push('source window reproduces the exact accepted non-BMP Unicode original');
  await source.scrollIntoViewIfNeeded(); await shot('desktop-source');
  await page.setViewportSize({ width: 390, height: 844 }); await noOverflow(dialog);
  await relation.scrollIntoViewIfNeeded(); await shot('mobile-record'); await noOverflow(dialog);
  await source.scrollIntoViewIfNeeded(); await expect(source.locator('pre')).toBeVisible(); await shot('mobile-source');
  checks.push('390px modal, complete record disclosure and exact source remain usable without horizontal overflow');
  await dialog.getByRole('button', { name: '关闭本次查证材料', exact: true }).click();
  await page.setViewportSize({ width: 1536, height: 1024 });
  for (const item of legacy) {
    await openJob(item.project, item.job); dialog = await openReceipt(2);
    await expect(dialog.getByText('提供的设定 · 1 条', { exact: true })).toBeVisible();
    const entry = dialog.locator('.canon-read-entry').filter({ has: page.locator('summary').filter({ hasText: /红钥匙/u }) });
    await entry.locator('summary').first().click(); await expect(entry.getByText('红钥匙在书房抽屉。', { exact: true })).toBeVisible();
    await expect(dialog.getByText(/当时读取的故事网络/u)).toHaveCount(0);
    assert.equal(store.getCanonReadManifest(item.project.id, item.scopeId).scope.recipeVersion, item.recipe);
    await shot(item.recipe); checks.push(`${item.recipe} restored receipt remains readable without fabricated network records`);
    await dialog.getByRole('button', { name: '关闭本次查证材料', exact: true }).click();
  }
  await expect(page.locator('vite-error-overlay')).toHaveCount(0); assert.deepEqual(errors, []); assert.deepEqual(external, []);
  for (const [p, job] of [[project, f.job], ...legacy.map(item => [item.project, item.job])]) assert.equal(store.listModelRequests(p.id, job.id).length, 0);
  checks.push('page identity, nonblank UI, no framework overlay, app console errors or external/model requests');
  await writeFile(join(scratch, 'result.json'), JSON.stringify({ status: 'passed', url: app.url, viewports: [[1536, 1024], [390, 844]], browser: 'Edge via existing Playwright', checks, screenshots, errors, warnings, external, modelRequests: 0, limitation: 'Three deterministic chapters and two reconstructed legacy recipes; no real model, OAuth, literary quality or large-book UI performance assessment.' }, null, 2));
  console.log(JSON.stringify({ status: 'passed', checks: checks.length, output: scratch }));
} catch (error) {
  await shot('failure').catch(() => {}); await writeFile(join(scratch, 'result.json'), JSON.stringify({ status: 'failed', error: String(error.stack ?? error), checks, screenshots, errors, warnings, external }, null, 2)); throw error;
} finally { await browser.close(); await app.close(); db.close(); store.close(); connections.close(); }
