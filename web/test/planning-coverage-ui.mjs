import { openProject, projectSection } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { startWorkbench } from '../../dist/app/server.js';
import { hashText } from '../../dist/core/domain.js';
import { makeAdaptivePlanningRequest } from '../../dist/narrative/planning-coverage-domain.js';
import { hashNarrativeValue } from '../../dist/narrative/planning.js';
import { creationSubmission } from '../../test/helpers/creation-fixtures.mjs';

// Browser plugin not available. Production HTTP, SQLite and React; handcrafted
// planning submissions go through the normal author scope/coverage admission.
// Flow: current coverage -> exact scene -> pending budget -> changed basis ->
// real backup restore -> project isolation and mobile. No model/network access.
const output = await mkdtemp(join(tmpdir(), 'NovelCreater-planning-coverage-ui-'));
const store = new NovelStore(join(output, 'novels.sqlite')), connections = new ConnectionStore(':memory:');
function create(title, { unit = 'han-characters', legacy = false } = {}) {
  const project = store.createProject({ title, brief: '同一故事阶段可采用不同分章方式，已保存计划不等于已发生事实。', genres: ['关系'] });
  const job = store.createJob(project.id, 1, { connectionId: 'fixture', ...(legacy ? { inceptionMode: 'legacy' } : {}) });
  const lease = store.claimJob(project.id, job.id, 300000);
  if (!legacy) for (let i = 0; i < 4; i++) {
    let state = store.getJobCreation(project.id, job.id).state;
    state = store.beginCreationAttempt(lease, { revision: state.revision, hash: state.hash }).state;
    const submission = creationSubmission(store.getCreationContext(project.id, job.id));
    if (submission.stage === 'direction') submission.content.length = { unit, min: 20000, max: 40000 };
    store.submitCreation(lease, { revision: state.revision, hash: state.hash }, submission);
  }
  return { project, job, lease };
}
function draft(title, count, target) {
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title, intent: '关系边界形成有意义的变化。' }, { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '等待末班船', intent: '先核对门牌，再让对方自行选择。' }];
  for (let chapter = 1; chapter <= count + 1; chapter++) nodes.push({ id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: `安排第${chapter}章`, intent: '观察信封并核对地址。', targetCharacters: chapter === 1 ? 1000 : target },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: `信封旁的选择${chapter}`, intent: '说明一次选择的原因。', storyTime: chapter, actors: [], viewpoint: null, intendedChange: '减少一个误认。', requiredMemoryIds: [] });
  return { nodes, links: [] };
}
function submit(f, decision, plan) {
  const current = store.getRunPlan(f.project.id, f.job.id), state = store.getPlanningCoverageState(f.lease), design = store.getRunCreativeDesign(f.project.id, f.job.id);
  const request = makeAdaptivePlanningRequest(state, design, current);
  const scope = store.beginCanonReadScope(f.lease, { operation: 'plan', chapter: state.basis.chapter, canonRevision: state.basis.canonRevision, policyHash: f.project.policyHash, planRevision: state.basis.planRevision, seed: [], inputHash: hashText(JSON.stringify(request)), planningFrontier: 'future-tail-v1', planningRequestHash: hashNarrativeValue(request) });
  if (current) { let cursor, n = 0; do { const page = store.readCanon(f.lease, scope.id, { view: 'plan', callId: `read-future-${n++}`, chapterFrom: 1, ...(cursor ? { cursor } : {}) }); cursor = page.nextCursor; } while (cursor); }
  return store.savePlanningCoverage(f.lease, scope.id, { request, decision, ...(plan ? { plan } : {}) });
}
function decision(title, count, overrides = {}) {
  return { action: 'extend', stopReason: 'coverage-ready', rationale: `${title}：按等待末班船这一阶段安排约两万四千字符，分章方式不会替代阶段准备。`,
    phases: [{ phaseKey: 'waiting', coverage: 'covered', sceneIds: Array.from({ length: count }, (_, i) => `scene-${i + 2}`), reason: '已经安排核对地址和交还信件的因果路径；它们尚未发生。' }],
    setups: [{ setupKey: 'setup-letter', disposition: 'planned', sceneIds: ['scene-2'], reason: '在进入阶段前让相同封皮出现。' }], observations: [], pending: [],
    review: { afterAcceptedCodePoints: 8000, minRemainingPlannedCodePoints: 6000, conditions: ['如果正文已解除误认，重审后续依赖。'] }, ...overrides };
}
function acceptOpening(f) {
  const context = store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } }); assert.equal(context.ready, true);
  const candidate = store.saveCandidate(f.lease, { text: '雨，停了。门牌 A-7，灯亮着😀。', baseCanonRevision: 0, policyHash: f.project.policyHash, contextId: context.id });
  for (const kind of ['continuity', 'state']) store.recordCheck(f.lease, { projectId: f.project.id, candidateId: candidate.id, kind, status: 'pass', issues: [], summary: '手工机制夹具，非文学质量判断。', textHash: candidate.textHash, baseCanonRevision: 0, policyHash: candidate.policyHash, ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) });
  store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: candidate.id });
  return candidate;
}
const long = create('四个长章的阶段'), short = create('十二个短章的阶段', { unit: 'unicode-codepoints' }), waiting = create('尚待首次评估'), legacy = create('兼容历史章纲', { legacy: true });
store.pauseJob(waiting.project.id, waiting.job.id); store.pauseJob(legacy.project.id, legacy.job.id);
submit(long, decision(long.project.title, 4), draft(long.project.title, 4, 6000));
submit(short, decision(short.project.title, 12), draft(short.project.title, 12, 2000));
const opening = acceptOpening(long); acceptOpening(short);
const original = store.getPlanningCoverageView(long.project.id), backup = store.exportProjectBackup(long.project.id);
assert.equal(original.remainingPlannedCodePoints, 24000); assert.equal(store.getPlanningCoverageView(short.project.id).remainingPlannedCodePoints, 24000);
const app = await startWorkbench({ store, connections, port: 0, allowFixture: true, webRoot: fileURLToPath(new URL('../dist', import.meta.url)) });
const browser = await chromium.launch({ channel: 'msedge', headless: true }), page = await browser.newPage({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce' });
const checks = [], screenshots = [], errors = [], warnings = [], external = [], failedResponses = [];
page.on('pageerror', error => errors.push(error.message)); page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); if (message.type() === 'warning') warnings.push(message.text()); });
page.on('request', request => { const url = new URL(request.url()); if (['http:', 'https:'].includes(url.protocol) && url.hostname !== '127.0.0.1') external.push(request.url()); });
page.on('response', response => { if (response.status() >= 400) failedResponses.push({ status: response.status(), url: response.url() }); });
const coverage = () => page.getByRole('region', { name: '规划覆盖情况', exact: true });
const activity = () => page.getByRole('region', { name: '当前正式稿规划', exact: true });
async function select(f, accepted = 1) { await openProject(page, f.project.title, accepted); await projectSection(page, '规划'); await expect(coverage()).toBeVisible(); }
async function shot(name) { await coverage().evaluate(element => element.scrollIntoView({ block: 'start' })); const viewport = join(output, `${name}-viewport.png`), full = join(output, `${name}.png`); await page.screenshot({ path: viewport }); await page.screenshot({ path: full, fullPage: true }); screenshots.push(viewport, full); }
try {
  await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台'); assert.equal(new URL(page.url()).origin, new URL(app.url).origin);
  await select(long); await page.locator('.planning-disclosure > summary').click(); await expect(coverage()).toContainText('20,000–40,000 汉字'); await expect(coverage()).toContainText('第 2–5 章'); await expect(coverage()).toContainText('剩余预计 24,000 字符');
  const han = [...opening.text].filter(char => /\p{Script=Han}/u.test(char)).length, points = [...opening.text].length;
  await expect(coverage()).toContainText(`${han} 汉字 · ${points} 字符`); assert.notEqual(han, points);
  await expect(coverage().getByRole('region', { name: '阶段计划覆盖', exact: true })).toContainText('等待末班船'); await expect(coverage()).toContainText('计划已覆盖');
  await expect(page.locator('.current-task')).toContainText('本批完成'); await expect(activity()).toContainText('本批章节已完成');
  await expect(coverage()).not.toContainText('%'); await expect(page.locator('.planning-page')).not.toContainText('八章'); await shot('01-desktop-long-chapters');
  await coverage().getByRole('button', { name: '查看场景：第 3 章 · 信封旁的选择3', exact: true }).click(); await expect(page.getByRole('combobox', { name: '查看章节', exact: true })).toHaveValue('3'); await expect(page.locator('[data-plan-scene-id="scene-3"]')).toHaveAttribute('data-focused', 'true');
  await select(short); await expect(coverage()).toContainText('20,000–40,000 字符'); await expect(coverage()).toContainText('第 2–13 章'); await expect(coverage()).toContainText('剩余预计 24,000 字符'); await expect(coverage()).not.toContainText(long.project.title); await shot('02-desktop-short-chapters');
  checks.push('The same 24,000 planned code points span four long or twelve short future chapters. Whole-book Han/code-point target, accepted dual counts, planned coverage and batch completion are distinct; scene buttons select the exact stored chapter/scene without claiming prose realization.');

  const job = store.createJob(long.project.id, 2, { connectionId: 'fixture' }), lease = store.claimJob(long.project.id, job.id, 300000), follow = { project: long.project, job, lease };
  const pending = submit(follow, decision('预算暂停前的复核', 4, { action: 'keep', stopReason: 'response-budget', phases: [{ phaseKey: 'waiting', coverage: 'partial', sceneIds: ['scene-2'], reason: '需要补足另一条关系线的交汇，当前计划只覆盖一部分。' }], pending: [{ key: 'cross-line', reason: '另一条人物线尚未准备交汇。', reviewWhen: '下次起稿前补足对方的选择。' }] }));
  store.blockJob(lease, 'model-request-limit');
  await select(long); await page.locator('.planning-disclosure > summary').click(); await expect(coverage()).toContainText('本次规划容量已用完'); await expect(coverage()).toContainText('仍待处理 · 1 项'); await expect(activity()).toContainText('本次预算策略已停止新的请求'); await expect(activity()).toContainText('仍有 1 项规划事项待处理');
  await expect(coverage()).toContainText('还有待补齐的规划事项'); await expect(coverage()).toContainText('8,000 字符'); await expect(coverage()).toContainText('6,000 字符'); await expect(coverage()).toContainText('如果正文已解除误认'); await shot('03-desktop-pending-budget');
  checks.push('A real admitted response-budget receipt and a stopped task retain incomplete coverage, rationale, setup preparation and review thresholds. The UI explains why another assessment is due and does not relabel a budget stop as book completion.');

  store.resumeJob(long.project.id, job.id); const revisedLease = store.claimJob(long.project.id, job.id, 300000), plan = store.getRunPlan(long.project.id, job.id), nodes = structuredClone(plan.nodes); nodes.find(node => node.id === 'chapter-2').intent = '在后续选择前先观察门牌的新位置。';
  store.savePlan(revisedLease, { nodes, links: plan.links, expectedRevision: plan.revision, baseCanonRevision: store.getProject(long.project.id).canonRevision }); store.pauseJob(long.project.id, job.id);
  assert.equal(store.getPlanningCoverageView(long.project.id).usable, false); await expect(coverage()).toContainText('上次评估的依据已变化'); await expect(coverage()).toContainText(pending.receipt.decision.rationale); await shot('04-desktop-stale-basis');
  const restored = store.restoreProjectBackup(backup, { mode: 'replace', expectedProjectFingerprint: store.getRestoration(long.project.id).fingerprint }); assert.ok(restored.generation > 0);
  await expect(page.getByText('已从备份恢复 · 继续任务前请确认模型连接', { exact: true })).toBeVisible();
  await projectSection(page, '规划');
  await expect(coverage()).toContainText(original.latest.decision.rationale); await expect(coverage()).not.toContainText(pending.receipt.decision.rationale); await expect(coverage()).not.toContainText('另一条人物线尚未准备交汇');
  assert.equal(store.getPlanningCoverageView(long.project.id).latest.id, original.latest.id);
  checks.push('A later future-plan revision makes the previous assessment visibly stale. Restoring a real project backup increments generation and replaces both plan and receipt UI; the later pending rationale does not survive as current data.');

  await select(waiting, 0); await expect(coverage()).toContainText('等待首次自适应评估'); await expect(coverage()).not.toContainText('计划已覆盖'); await expect(coverage()).not.toContainText(original.latest.decision.rationale);
  await select(legacy, 0); await expect(coverage()).toContainText('保留原有规划流程'); await expect(coverage()).not.toContainText('计划已覆盖');
  await projectSection(page, '任务'); await expect(page.locator('.creation-design')).toContainText('历史任务没有绑定开书设计');
  await select(short); await page.setViewportSize({ width: 390, height: 844 }); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await shot('05-mobile-coverage');
  await coverage().getByRole('button', { name: '查看场景：第 12 章 · 信封旁的选择12', exact: true }).click(); await expect(page.getByRole('combobox', { name: '查看章节', exact: true })).toHaveValue('12');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await page.screenshot({ path: join(output, '06-mobile-scene.png') }); screenshots.push(join(output, '06-mobile-scene.png'));
  checks.push('First-assessment and legacy states do not borrow another novel\'s coverage. The 390px layout has no horizontal overflow; the exact scene navigation works on mobile.');
  await expect(page.locator('vite-error-overlay, nextjs-portal')).toHaveCount(0); assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []); assert.deepEqual(failedResponses, []);
  const result = { passed: true, browser: 'Microsoft Edge', browserAvailability: 'Browser plugin not available', url: app.url, viewports: ['1536x1024', '390x844'], checks, errors, warnings, external, failedResponses, screenshots, output };
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result, null, 2));
} catch (error) { await page.screenshot({ path: join(output, 'failure.png'), fullPage: true }).catch(() => {}); await writeFile(join(output, 'failure-dom.txt'), await page.locator('body').ariaSnapshot()).catch(() => {}); await writeFile(join(output, 'failure-result.json'), JSON.stringify({ checks, errors, warnings, external, failedResponses }, null, 2)).catch(() => {}); console.error(`UI evidence: ${output}`); throw error; }
finally { await browser.close(); await app.close(); connections.close(); store.close(); }
