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
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { hashText } from '../../dist/core/domain.js';
import { hashNarrativeValue } from '../../dist/narrative/planning.js';
import { makeAdaptivePlanningRequest } from '../../dist/narrative/planning-coverage-domain.js';
import { makeFuturePlanAmendmentRequest } from '../../dist/narrative/future-planning-domain.js';
import { creationSubmission } from '../../test/helpers/creation-fixtures.mjs';

// Browser plugin not available. Real Edge, HTTP, worker, SQLite and backup replay.
// Only the offline FixtureProvider responses are scripted; no account or external inference.
// Flow: persisted need -> UI resume -> active amendment -> pause -> second attempt
// -> real future patch -> accepted prose -> exact history, protected scope, restore.
const output = await mkdtemp(join(tmpdir(), 'NovelCreater-future-planning-ui-'));
const store = new NovelStore(join(output, 'novels.sqlite')), connections = new ConnectionStore(':memory:');
const emptyPatch = () => ({ upsertNodes: [], removeNodes: [], addLinks: [], removeLinks: [] });
function makeBook(title, protectedFuture = false) {
  const project = store.createProject({ title, brief: '已写正文改变后续剧情，未来改纲保留正式稿依据。', genres: ['关系', '悬疑'] });
  const job = store.createJob(project.id, 1, { connectionId: 'fixture' }), lease = store.claimJob(project.id, job.id, 300000);
  for (let n = 0; n < 4; n++) {
    let state = store.getJobCreation(project.id, job.id).state;
    state = store.beginCreationAttempt(lease, { revision: state.revision, hash: state.hash }).state;
    store.submitCreation(lease, { revision: state.revision, hash: state.hash }, creationSubmission(store.getCreationContext(project.id, job.id)));
  }
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title, intent: '逐步辨认两封信的来历。' }, { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '等待末班船', intent: '核对地址，再决定归还。' }];
  for (let chapter = 1; chapter <= 5; chapter++) nodes.push({ id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: `原第${chapter}章`, intent: '核对信封。', targetCharacters: 6000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: `旧场景${chapter}`, intent: '等待邮差再次说明。', storyTime: chapter, actors: [], viewpoint: null, intendedChange: '消除误认。', requiredMemoryIds: [] });
  nodes.push({ ...structuredClone(nodes.find(n => n.id === 'scene-2')), id: 'scene-2b', order: 1, title: '当面交还信封' });
  if (protectedFuture) nodes.find(node => node.id === 'scene-4').storyTime = 0;
  const f = { project, job, lease }, links = [{ from: 'scene-2b', to: 'scene-2', relation: 'causes' }, ...(protectedFuture ? [{ from: 'scene-4', to: 'scene-1', relation: 'enables' }] : [])];
  coverage(f, 'extend', { nodes, links });
  accept(f, '信已拆开。门前的人说出了真相。');
  const following = store.createJob(project.id, 1, { connectionId: 'fixture' });
  return { project, job: following, lease: store.claimJob(project.id, following.id, 300000) };
}
function decision(action = 'keep', rationale = '后续计划已准备。') {
  return { action, stopReason: action === 'needs-replan' ? 'needs-replan' : 'coverage-ready', rationale,
    phases: [{ phaseKey: 'waiting', coverage: action === 'needs-replan' ? 'partial' : 'covered', sceneIds: ['scene-2b'], reason: '依据信已拆开的变化安排归还，不重复揭晓。' }],
    setups: [{ setupKey: 'setup-letter', disposition: 'planned', sceneIds: ['scene-2b'], reason: '当面交还之前核对同样的封皮。' }], observations: [],
    pending: action === 'needs-replan' ? [{ key: 'waiting', reason: '身份已公开，未来不应重复揭晓。', reviewWhen: '起稿前调整未写场景。' }] : [],
    review: { afterAcceptedCodePoints: 8000, minRemainingPlannedCodePoints: 1000, conditions: ['人物选择改变后复核。'] } };
}
function coverage(f, action, plan) {
  const source = store.getRunPlan(f.project.id, f.job.id), state = store.getPlanningCoverageState(f.lease), design = store.getRunCreativeDesign(f.project.id, f.job.id);
  const request = makeAdaptivePlanningRequest(state, design, source), scope = store.beginCanonReadScope(f.lease, { operation: 'plan', chapter: state.basis.chapter,
    canonRevision: state.basis.canonRevision, policyHash: f.project.policyHash, planRevision: state.basis.planRevision, seed: [], inputHash: hashText(JSON.stringify(request)),
    planningFrontier: 'future-tail-v1', planningRequestHash: hashNarrativeValue(request) });
  if (source) { let cursor, n = 0; do { const page = store.readCanon(f.lease, scope.id, { view: 'plan', callId: `coverage-${n++}`, chapterFrom: 1, ...(cursor ? { cursor } : {}) }); cursor = page.nextCursor; } while (cursor); }
  return store.savePlanningCoverage(f.lease, scope.id, { request, decision: decision(action), ...(plan ? { plan } : {}) });
}
function accept(f, text) {
  const project = store.getProject(f.project.id), context = store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } }); assert.equal(context.ready, true);
  const candidate = store.saveCandidate(f.lease, { text, baseCanonRevision: project.canonRevision, policyHash: project.policyHash, contextId: context.id });
  for (const kind of ['continuity', 'state']) store.recordCheck(f.lease, { projectId: project.id, candidateId: candidate.id, kind, status: 'pass', issues: [], summary: '手写机制夹具。', textHash: candidate.textHash, baseCanonRevision: project.canonRevision, policyHash: candidate.policyHash,
    ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) });
  store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: candidate.id });
}
function readPlan(lease, scopeId, fragmentNodeId) {
  const nodes = [], links = []; let call = 0;
  for (const part of ['nodes', 'links']) { let cursor; do { const page = store.readCanon(lease, scopeId, { view: 'plan-edit', part, callId: `amend-${call++}`, limit: 3, ...(cursor ? { cursor } : {}) });
    nodes.push(...page.futurePlan.nodes); links.push(...page.futurePlan.links); cursor = page.nextCursor;
  } while (cursor); }
  if (fragmentNodeId) store.readCanon(lease, scopeId, { view: 'plan-edit', part: 'node-source', nodeId: fragmentNodeId, start: 0, limit: 64, callId: `amend-${call++}` });
  return { nodes: new Map(nodes.map(item => [item.node.id, item])), links };
}
function beginAmendment(f) {
  const state = store.getPlanningAmendmentState(f.lease), source = store.getRunPlan(f.project.id, f.job.id), design = store.getRunCreativeDesign(f.project.id, f.job.id);
  const request = makeFuturePlanAmendmentRequest(state, design, source), basis = request.coverage.basis;
  const scope = store.beginCanonReadScope(f.lease, { operation: 'plan', chapter: basis.chapter, canonRevision: basis.canonRevision, policyHash: f.project.policyHash,
    planRevision: basis.planRevision, seed: [], inputHash: hashNarrativeValue(request), planningFrontier: 'future-amend-v1', planningRequestHash: hashNarrativeValue(request),
    planningAmendment: { originReceiptId: request.originReceiptId, attempt: request.attempt } });
  return { request, scope, read: readPlan(f.lease, scope.id) };
}
function recordChange(f, index) {
  coverage(f, 'needs-replan'); const { request, scope, read } = beginAmendment(f), item = read.nodes.get('scene-5');
  return store.savePlanningAmendment(f.lease, scope.id, { request, submission: { status: 'applied', rationale: `历史调整${index}：修正末班船前的选择。`,
    patch: { ...emptyPatch(), upsertNodes: [{ node: { ...item.node, intent: `历史安排${index}` }, expectedHash: item.hash }] }, coverage: decision(), observationRetractions: [] } });
}
function topology(read) {
  const existing = (id, patch) => ({ node: { ...read.nodes.get(id).node, ...patch }, expectedHash: read.nodes.get(id).hash });
  const newChapter = { ...read.nodes.get('chapter-3').node, id: 'added-chapter', chapter: 4, order: 4, title: '归还后的余波', intent: '给沉默留出空间。' };
  const newScene = { ...read.nodes.get('scene-3').node, id: 'added-scene', parentId: 'added-chapter', title: '把空信封留下', intent: '允许关系仍有未说出口的部分。', storyTime: 4 };
  return { upsertNodes: [existing('chapter-4', { chapter: 3, order: 3, title: '重新安排的第三章' }), existing('scene-2', { parentId: 'chapter-4', order: 1, title: '坦白后的选择', intent: '身份已经公开，讨论交还信件的代价。' }), { node: newChapter, expectedHash: null }, { node: newScene, expectedHash: null }],
    removeNodes: ['chapter-3', 'scene-3'].map(id => ({ id, expectedHash: read.nodes.get(id).hash })),
    removeLinks: read.links.filter(item => item.link.from === 'scene-2b' && item.link.to === 'scene-2').map(item => ({ link: item.link, expectedHash: item.hash })),
    addLinks: [{ from: 'scene-2b', to: 'added-scene', relation: 'setup-payoff' }] };
}
const main = makeBook('身份提前公开后的改纲'), protectedBook = makeBook('受保护的未来场景', true), other = store.createProject({ title: '另一部尚未开书', brief: '用于验证项目隔离。', genres: ['关系'] });
const firstAccepted = store.getAcceptedChapter(main.project.id, 1), history = [];
for (let n = 1; n <= 6; n++) history.push(recordChange(main, n).receipt.id);
coverage(main, 'needs-replan'); store.pauseJob(main.project.id, main.job.id);
const beforeRun = store.getActivePlan(main.project.id), backup = store.exportProjectBackup(main.project.id);
coverage(protectedBook, 'needs-replan');
const protectedAttempt = beginAmendment(protectedBook), protectedRevision = store.getActivePlan(protectedBook.project.id).revision;
assert.equal(protectedAttempt.read.nodes.get('scene-4').protected, true);
const protectedReceipt = store.savePlanningAmendment(protectedBook.lease, protectedAttempt.scope.id, { request: protectedAttempt.request, submission: {
  status: 'unavailable', rationale: '旧场景4已被第1章的正文用作前提，不能在普通未来改纲中重写。', patch: emptyPatch(), coverage: decision('needs-replan'), observationRetractions: [],
} }).receipt;
store.blockJob(protectedBook.lease, 'planning-amendment-protected');
let calls = 0, drafts = 0;
const originalProvider = { futureReplan: FixtureProvider.prototype.futureReplan, draft: FixtureProvider.prototype.draft, review: FixtureProvider.prototype.review };
FixtureProvider.prototype.futureReplan = async function(context, signal) {
  const job = store.getJob(context.project.id, context.planning.request.coverage.basis.jobId), lease = { projectId: job.projectId, jobId: job.id, token: job.leaseToken, fence: job.fence };
  assert.equal(context.project.id, main.project.id); calls++;
  const read = readPlan(lease, context.retrieval.scopeId, 'scene-5');
  if (calls === 1) await new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
  signal.throwIfAborted();
  return { status: 'applied', rationale: '身份提前公开：删除重复揭晓，把坦白后的选择移到第三章，再新增余波。', patch: topology(read), coverage: decision(), observationRetractions: [] };
};
FixtureProvider.prototype.draft = async function(context, signal) { signal.throwIfAborted(); drafts++; assert.equal(context.project.id, main.project.id); return '他把信封推回去。她点了点头，没有再问寄信人的名字。'; };
FixtureProvider.prototype.review = async function(_context, _candidate, kind, signal) { signal.throwIfAborted(); return { status: 'pass', issues: [], summary: '离线机制夹具，不代表文学评审。', ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) }; };
const app = await startWorkbench({ store, connections, allowFixture: true, port: 0, webRoot: fileURLToPath(new URL('../dist', import.meta.url)) });
const browser = await chromium.launch({ channel: 'msedge', headless: true }), page = await browser.newPage({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce' });
const checks = [], screenshots = [], errors = [], warnings = [], external = [], failedResponses = [];
page.on('pageerror', error => errors.push(error.message)); page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); if (message.type() === 'warning') warnings.push(message.text()); });
page.on('request', request => { const url = new URL(request.url()); if (['http:', 'https:'].includes(url.protocol) && url.hostname !== '127.0.0.1') external.push(request.url()); });
page.on('response', response => { if (response.status() >= 400) failedResponses.push({ status: response.status(), url: response.url() }); });
const amendments = () => page.getByRole('region', { name: '未来剧情调整', exact: true });
const task = () => page.getByRole('region', { name: '本任务未来剧情调整', exact: true });
async function select(title, count) { await openProject(page, title, count); await projectSection(page, '规划'); await expect(amendments()).toBeVisible(); }
async function resume() { await page.getByRole('button', { name: '继续任务', exact: true }).click(); await page.getByRole('button', { name: '按此预算继续', exact: true }).click(); }
async function shot(name, locator = amendments()) { await locator.evaluate(element => element.scrollIntoView({ block: 'start' })); const path = join(output, `${name}.png`); await page.screenshot({ path }); screenshots.push(path); }
try {
  const session = await (await fetch(`${app.url}/api/session`)).json(), route = `${app.url}/api/projects/${main.project.id}/plan-amendments`;
  const headers = { 'X-Novel-Session': session.token };
  assert.equal((await fetch(route)).status, 403);
  for (const query of ['?before=0', '?limit=51', '?limit=1&limit=2', '?unknown=1']) assert.equal((await fetch(route + query, { headers })).status, 400);
  assert.equal((await fetch(`${route}/${protectedReceipt.id}`, { headers })).status, 404);
  assert.equal((await fetch(`${route}/${history[0]}?limit=2`, { headers })).status, 400);
  const firstPage = await (await fetch(`${route}?limit=2`, { headers })).json(); assert.equal(firstPage.items.length, 2); assert.ok(firstPage.nextCursor);
  assert.deepEqual(firstPage.items.map(item => item.id), history.slice(-2).reverse());
  checks.push('The actual read API requires the local session, rejects invalid/duplicate/unknown pagination parameters, prevents cross-project receipt reads and returns the exact immutable chronological page. Expected negative HTTP probes are separate from browser response failures.');
  await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台'); assert.equal(new URL(page.url()).origin, new URL(app.url).origin);
  await select(main.project.title, 1); await resume(); await expect(task()).toContainText('正在调整未来剧情'); await expect.poll(() => calls).toBe(1); await shot('01-desktop-amending');
  await page.getByRole('button', { name: '暂停', exact: true }).click(); await expect(page.getByRole('button', { name: '继续任务', exact: true })).toBeVisible(); await expect(task()).toContainText('本次调整尚未完成');
  assert.equal(store.getActivePlan(main.project.id).revision, beforeRun.revision); assert.equal(store.listPlanningAmendments(main.project.id).items.length, 6); assert.equal(drafts, 0);
  await page.reload(); await projectSection(page, '规划'); await expect(task()).toContainText('第 1 次尝试'); await resume();
  await expect.poll(() => store.getJob(main.project.id, main.job.id).status).toBe('completed');
  await page.getByRole('button', { name: '切换小说', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '我的小说', exact: true }).getByRole('button', { name: `${main.project.title} 2 章正式稿件`, exact: true })).toBeVisible();
  await page.getByRole('button', { name: '收起导航', exact: true }).click();
  assert.equal(calls, 2); assert.equal(drafts, 1); assert.equal(store.getAcceptedChapter(main.project.id, 1).textHash, firstAccepted.textHash);
  const newest = store.listPlanningAmendments(main.project.id).items[0], detail = store.getPlanningAmendment(main.project.id, newest.id);
  assert.equal(newest.attempt, 2); assert.equal(newest.status, 'applied'); assert.ok(newest.resultPlanRevision > beforeRun.revision);
  const moved = detail.nodes.find(item => item.id === 'scene-2'); assert.equal(moved.beforeChapter, 2); assert.equal(moved.afterChapter, 3);
  const context = store.getCandidateContext(main.project.id, store.getAcceptedChapter(main.project.id, 2).candidateId); assert.equal(context.planRevision, newest.resultPlanRevision);
  await expect(page.getByRole('region', { name: '规划覆盖情况', exact: true })).toContainText('已自动调整未来剧情'); await expect(task()).toContainText('此任务已保存未来剧情调整');
  await expect(amendments()).toContainText(newest.rationale); await amendments().getByRole('button', { name: '查看这次调整', exact: true }).click();
  await expect(amendments()).toContainText('第 2 章 → 第 3 章'); await expect(amendments()).toContainText('旧场景2'); await expect(amendments()).toContainText('坦白后的选择'); await expect(amendments()).toContainText('归还后的余波'); await expect(amendments()).toContainText('移除关联'); await expect(amendments()).toContainText('新增关联');
  await expect(amendments()).toContainText('历史调整记录'); await shot('02-desktop-applied-diff');
  await amendments().getByRole('button', { name: '查看当前场景：第 3 章 · 坦白后的选择', exact: true }).click();
  await expect(page.getByRole('combobox', { name: '查看章节', exact: true })).toHaveValue('3'); await expect(page.locator('[data-plan-scene-id="scene-2"]')).toHaveAttribute('data-focused', 'true');
  checks.push('Real UI resume runs the persisted amendment, pauses before submission, preserves the first attempt, then applies topology changes on attempt two and automatically accepts chapter two using the new plan. Original chapter one stays byte-identical; exact source/target chapter and both versions are visible.');

  await projectSection(page, '任务');
  await page.locator(`[data-job-id="${main.job.id}"]`).click();
  const scope = store.listCanonReadScopes(main.project.id, main.job.id).find(item => item.id === detail.receipt.scopeId);
  const manifest = store.getCanonReadManifest(main.project.id, detail.receipt.scopeId);
  assert.equal(scope.providedPlanNodeCount, beforeRun.nodes.length); assert.equal(scope.providedPlanLinkCount, beforeRun.links.length);
  assert.equal(manifest.planNodes.length, beforeRun.nodes.length); assert.equal(manifest.planLinks.length, beforeRun.links.length);
  const fragment = manifest.reads.find(read => read.kind === 'search' && read.planFragment);
  assert.equal(fragment.returnedPlanNodes, 0); assert.equal(fragment.planFragment.start, 0); assert.equal(fragment.planFragment.end, 64); assert.ok(fragment.planFragment.total > 64);
  const scopeRow = page.locator(`[data-canon-scope-id="${detail.receipt.scopeId}"]`);
  await expect(scopeRow).toContainText(`${beforeRun.nodes.length} 个完整计划节点`); await expect(scopeRow).toContainText(`${beforeRun.links.length} 条计划关联`);
  await scopeRow.getByRole('button', { name: '查看查证材料', exact: true }).click();
  const readDialog = page.getByRole('dialog', { name: '本次查证材料', exact: true });
  await expect(readDialog.getByText(`当时读取的计划 · ${beforeRun.nodes.length} 个完整节点`, { exact: true })).toBeVisible();
  await expect(readDialog.getByText(`当时读取的计划关联 · ${beforeRun.links.length} 条`, { exact: true })).toBeVisible();
  await expect(readDialog).toContainText('返回 0 个完整计划节点 · 1 条计划关联'); await expect(readDialog).not.toContainText('含祖先路径');
  const fragmentRow = readDialog.locator('.canon-query-list > li').filter({ hasText: '分段读取计划节点' });
  await expect(fragmentRow).toContainText(`计划节点 scene-5 · 字符 1–64 / 共 ${fragment.planFragment.total} 字符`);
  await expect(fragmentRow).toContainText('本次返回分段，不单独计作完整节点'); await expect(fragmentRow).not.toContainText('本次查询已到末页');
  await expect(readDialog.getByText('形成原因 · 当面交还信封 → 旧场景2', { exact: true })).toBeVisible();
  await readDialog.getByText('形成原因 · 当面交还信封 → 旧场景2', { exact: true }).click();
  await readDialog.getByText('查看当时完整计划关联', { exact: true }).click(); await expect(readDialog).toContainText('"from": "scene-2b"');
  await shot('06-desktop-plan-read', fragmentRow);
  await page.setViewportSize({ width: 390, height: 844 }); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.equal(await readDialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true); await shot('07-mobile-plan-read', fragmentRow);
  await readDialog.getByRole('button', { name: '关闭本次查证材料', exact: true }).click(); await page.setViewportSize({ width: 1536, height: 1024 });
  await projectSection(page, '规划');
  checks.push('The task audit shows the actual v7 complete-node and link counts, the immutable source-plan association, and a 64-character fragment separately from whole nodes. It does not invent ancestor paths or call a partial fragment the final page; desktop and mobile dialogs remain readable.');

  await amendments().getByRole('button', { name: '展开调整历史', exact: true }).click(); await expect(amendments().locator('[data-amendment-id]')).toHaveCount(5);
  await amendments().getByRole('button', { name: '更早的记录', exact: true }).click(); await expect(amendments().locator('[data-amendment-id]')).toHaveCount(2); await expect(amendments()).toContainText('历史调整1');
  await amendments().locator(`[data-amendment-id="${history[0]}"]`).getByRole('button', { name: '查看这次调整', exact: true }).click(); await expect(amendments()).toContainText('历史安排1'); await expect(amendments()).not.toContainText('坦白后的选择');
  await amendments().getByRole('button', { name: '较新的记录', exact: true }).click(); await expect(amendments()).toContainText(newest.rationale);
  checks.push('Five-record cursor pages expose exact historical revisions, not diffs against the current head; navigating older and newer pages preserves chronological identity.');

  await select(protectedBook.project.title, 1); await expect(amendments()).toContainText('本次未能完成调整'); await amendments().getByRole('button', { name: '查看这次调整', exact: true }).click();
  await expect(amendments()).toContainText('旧场景4已被第1章的正文用作前提'); await expect(amendments()).toContainText('本次没有修改规划节点');
  await amendments().getByText(/受保护的写作依据 ·/u).click(); await expect(amendments()).toContainText('已被第 1 章正文引用');
  assert.equal(store.getActivePlan(protectedBook.project.id).revision, protectedRevision); assert.equal(store.getPlanningAmendment(protectedBook.project.id, protectedReceipt.id).nodes.length, 0);
  await shot('03-desktop-protected');
  await select(other.title, 0); await expect(amendments()).toContainText('尚无未来剧情调整记录'); await expect(amendments()).not.toContainText(newest.rationale); await expect(task()).toHaveCount(0);
  checks.push('A real unavailable receipt identifies protected future dependencies and leaves the plan unchanged. Another novel does not inherit prior history, rationale or task amendment activity.');

  await select(main.project.title, 2); await amendments().getByRole('button', { name: '查看这次调整', exact: true }).click(); await page.setViewportSize({ width: 390, height: 844 });
  await expect(amendments().getByRole('region', { name: '规划改前与改后', exact: true })).toBeVisible(); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await shot('04-mobile-diff', amendments().locator('.amendment-node').filter({ hasText: '坦白后的选择' }));
  await page.setViewportSize({ width: 1536, height: 1024 });
  const restored = store.restoreProjectBackup(backup, { mode: 'replace', expectedProjectFingerprint: store.getRestoration(main.project.id).fingerprint }); assert.ok(restored.generation > 0);
  await expect(page.getByText('已从备份恢复 · 继续任务前请确认模型连接', { exact: true })).toBeVisible(); await projectSection(page, '规划');
  await expect(amendments()).toContainText('历史调整6'); await expect(amendments()).not.toContainText(newest.rationale); await expect(amendments().getByRole('region', { name: '这次调整的详情', exact: true })).toHaveCount(0);
  assert.equal(store.listPlanningAmendments(main.project.id).items.length, 6); assert.equal(store.getProject(main.project.id).acceptedChapterCount, 1); await shot('05-desktop-restored');
  checks.push('Mobile comparison stacks without horizontal overflow. A real backup restore replaces the receipt list, closes the removed detail and resets plan/prose identity using the restoration generation.');
  await expect(page.locator('vite-error-overlay, nextjs-portal')).toHaveCount(0); assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []); assert.deepEqual(failedResponses, []);
  const result = { passed: true, browser: 'Microsoft Edge; Browser plugin not available', url: app.url, viewports: ['1536x1024', '390x844'], checks, errors, warnings, external, failedResponses, screenshots, output,
    boundary: 'Real local persistence/HTTP/worker with hand-scripted offline responses; no real model, account, literary-quality or whole-book completion claim.' };
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result, null, 2));
} catch (error) { await page.screenshot({ path: join(output, 'failure.png'), fullPage: true }).catch(() => {}); await writeFile(join(output, 'failure-dom.txt'), await page.locator('body').ariaSnapshot()).catch(() => {}); await writeFile(join(output, 'failure-result.json'), JSON.stringify({ checks, errors, warnings, external, failedResponses }, null, 2)); console.error(`UI evidence: ${output}`); throw error; }
finally { await browser.close(); await app.close(); Object.assign(FixtureProvider.prototype, originalProvider); connections.close(); store.close(); }
