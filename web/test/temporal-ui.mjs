import { openProject, projectSection } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, expect } from '@playwright/test';
import { startWorkbench } from '../../dist/app/server.js';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { TemporalPersistence } from '../../dist/temporal/persistence.js';
import { hashText } from '../../dist/core/domain.js';

// Browser plugin not available. Actual local UI/HTTP/SQLite; hand-authored source
// and reports below are mechanism fixtures, not model or literary evaluation.
// Flow: novel -> task -> proposed temporal change -> historical read -> mobile dialog.
const output = resolve(process.env.NOVEL_UI_OUTPUT ?? '../.test-runs/temporal-browser');
await mkdir(output, { recursive: true }); const scratch = await mkdtemp(join(output, 'run-'));
const store = new NovelStore(join(scratch, 'novels.sqlite')), connections = new ConnectionStore(':memory:');
const reader = new DatabaseSync(join(scratch, 'novels.sqlite'), { readOnly: true }), temporal = new TemporalPersistence(reader);
const project = store.createProject({ title: '第四日的铜钥匙', genres: ['悬疑'], brief: '时间声明界面夹具：先记交接，后查倒叙。' });
const job = store.createJob(project.id, 3, { planningMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
const frame = { worldId: '雾港', axisId: '保管顺序', coordinateSystem: '以交接和查看事件为锚点；数字不代表自然日零点。' };
const span = c => ({ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text });
const target = a => ({ assertionId: a.assertionId, interpretationVersion: a.interpretationVersion, interpretationHash: a.interpretationHash });
function draft(text) { const p = store.getProject(project.id); return store.saveCandidate(lease, { text, baseCanonRevision: p.canonRevision, policyHash: p.policyHash }); }
function reports(c, operations) { for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: project.id, candidateId: c.id, kind, status: 'pass', issues: [], summary: '离线界面夹具；不代表实际模型审稿。', textHash: c.textHash, baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, ...(kind === 'state' ? { proposedDelta: { version: 2, operations } } : {}) }); }
function declare(c, key, value, from, through) { return { op: 'assert', key, activate: true, evidence: [span(c)], content: { entry: { id: '钥匙持有人', layer: 'fact', subject: '铜钥匙', value, evidence: [span(c)] }, nature: 'state', time: { kind: 'ongoing', frame, from, through, expression: c.text, evidence: [span(c)] } } }; }
const first = draft('第三日交接时，阿弥接过铜钥匙，连续保管到第四日查看。');
reports(first, [declare(first, '阿弥保管', '阿弥持有铜钥匙。', 3, 4)]); store.commitCandidate(lease, { candidateId: first.id, operationId: first.id });
const a = temporal.load(project.id, 1).assertions[0], second = draft('阿弥始终保管到第五日交接，辛午接过钥匙，连续保管到第六日查看。');
reports(second, [{ op: 'end', target: target(a), until: 5, reason: '第五日交接结束连续保管。', evidence: [span(second)] }, declare(second, '辛午保管', '辛午持有铜钥匙。', 5, 6)]);
store.commitCandidate(lease, { candidateId: second.id, operationId: second.id });
store.setPhase(lease, 'draft');
const scope = store.beginCanonReadScope(lease, { operation: 'plan', chapter: 3, canonRevision: 2, policyHash: project.policyHash, seed: [], inputHash: hashText('temporal-ui') });
store.readCanon(lease, scope.id, { callId: '查第四日', view: 'history', point: { frame, at: 4 } });
store.readCanon(lease, scope.id, { callId: '查全部历史', view: 'history' });
const third = draft('第八日，书信指出先前的认定存在误读，需要撤回并重新核验。');
reports(third, [{ op: 'retract', target: target(temporal.load(project.id, 2).assertions.find(item => item.assertionId === a.assertionId)), reason: '拟议撤回待审，尚未接受。', evidence: [span(third)] }]);
store.pauseJob(project.id, job.id);
const app = await startWorkbench({ store, connections, webRoot: resolve('dist'), port: 0, allowFixture: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true }), context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce' });
const page = await context.newPage(), errors = [], warnings = [], external = [], checks = [], screenshots = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => { if (event.type() === 'error') errors.push(event.text()); if (event.type() === 'warning') warnings.push(event.text()); });
context.on('request', request => { const url = new URL(request.url()); if (['http:', 'https:'].includes(url.protocol) && url.hostname !== '127.0.0.1') external.push(request.url()); });
const shot = async name => { const path = join(scratch, `${name}.png`); await page.screenshot({ path, fullPage: false }); screenshots.push(path); };
try {
  await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台'); assert.equal(new URL(page.url()).hostname, '127.0.0.1');
  await openProject(page, '第四日的铜钥匙');
  await expect(page.getByRole('heading', { name: project.title, exact: true })).toBeVisible();
  await projectSection(page, '任务'); await page.locator(`[data-job-id="${job.id}"]`).click();
  const report = page.locator('.job-inspection .check-report').filter({ hasText: '正史与状态' }); await report.locator('summary').first().click();
  await expect(report.getByText('拟议故事变更', { exact: true })).toBeVisible(); await expect(report.getByText('撤回认定 · 基于解释版本 2', { exact: true })).toBeVisible();
  await expect(report.getByText('原记录仍保留；撤回不会自动恢复更早的解释。', { exact: true })).toBeVisible();
  checks.push('temporal state report is rendered as an unaccepted proposal, not malformed legacy delta'); await shot('desktop-proposal');
  await page.getByRole('button', { name: '查看查证材料', exact: true }).click(); const dialog = page.getByRole('dialog', { name: '本次查证材料', exact: true });
  await expect(dialog.getByText('当时读取的历史声明', { exact: true })).toBeVisible();
  await expect(dialog.getByText(/查询故事坐标 4/u)).toBeVisible();
  const old = dialog.locator('.canon-read-entry').filter({ hasText: '阿弥持有铜钥匙。' }); await old.locator('summary').first().click();
  await expect(old.getByText('从故事坐标 3 起，到 5 之前', { exact: true })).toBeVisible();
  checks.push('historical read displays the overwritten holder, interpretation version and interval'); await shot('desktop-history');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await dialog.evaluate(element => { const r = element.getBoundingClientRect(); return element.matches(':modal') && r.left >= 0 && r.right <= innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1; }), true);
  await old.locator('summary').filter({ hasText: '时间参照说明' }).click(); await expect(old.getByText(frame.coordinateSystem, { exact: true })).toBeVisible();
  checks.push('mobile dialog remains in the viewport and time-frame disclosure opens'); await shot('mobile-history');
  assert.deepEqual(errors, []); assert.deepEqual(external, []); checks.push('no app console errors or external requests');
  assert.equal(store.listAccepted(project.id).length, 2); assert.equal(store.listModelRequests(project.id, job.id).length, 0);
  await writeFile(join(scratch, 'result.json'), JSON.stringify({ status: 'passed', checks, screenshots, errors, warnings, external, modelRequests: 0, limitation: 'Hand-authored local fixture; no real model or account validation.' }, null, 2));
  console.log(JSON.stringify({ status: 'passed', checks: checks.length, output: scratch }));
} finally { await browser.close(); await app.close(); reader.close(); store.close(); connections.close(); }
