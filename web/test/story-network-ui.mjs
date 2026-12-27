import { openProject, projectSection, chooseChapter, showAgent } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { startWorkbench } from '../../dist/app/server.js';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { createStoryNetworkUiFixture } from '../../test/helpers/story-network-ui-fixture.mjs';

// Real Edge, HTTP, SQLite and UI; all eight source
// chapters and interpretation reports are hand-authored mechanism fixtures.
const output = resolve(process.env.NOVEL_UI_OUTPUT ?? join(tmpdir(), 'NovelCreater-story-network-ui'));
await mkdir(output, { recursive: true }); const scratch = await mkdtemp(join(output, 'run-'));
const secrets = new Map();
const path = join(scratch, 'novels.sqlite'), store = new NovelStore(path), connections = new ConnectionStore(':memory:', { vault: { async protect(value) { const id = randomUUID(); secrets.set(id, value); return id; }, async unprotect(id) { return secrets.get(id); } } });
const fixture = createStoryNetworkUiFixture(store, path);
const provider = new FixtureProvider(), modelRequests = [], modelPayloads = [], modelFailures = [];
const alias = '桥东旧友', actor = fixture.targets.get('archive-lin');
let holdModel = false; const releases = [];
const remote = createServer((req, res) => { void (async () => {
  try {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()); modelRequests.push(body);
    const outputs = body.messages.filter(message => message.role === 'tool').map(message => JSON.parse(typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join('')));
    const payload = outputs.find(item => item.operation), last = outputs.at(-1);
    let toolName = 'read_context', args = {};
    if (payload) {
      modelPayloads.push(payload);
      const signal = new AbortController().signal;
      if (payload.operation === 'replan') { toolName = 'submit_replan'; args = await provider.replan(payload.context, signal); }
      else if (payload.operation === 'plan') { toolName = 'submit_plan'; args = await provider.plan(payload.context, signal); }
      else if (['draft', 'revise'].includes(payload.operation)) {
        toolName = 'submit_text'; args = { text: payload.context.revision.original.text + `\n档案员林桥补充说，学生私下也称他“${alias}”。` };
      } else {
        assert.equal(payload.operation, 'review');
        if (payload.kind === 'state' && !last.network) { toolName = 'search_network'; args = { objectIds: [actor.id] }; }
        else {
          toolName = 'submit_review'; args = { status: 'pass', issues: [], summary: '受控本机机制验收，不表示文学质量通过。' };
          if (payload.kind === 'state') {
            const record = last.network.items.find(item => item.record.id === actor.id).record;
            const quote = `学生私下也称他“${alias}”。`, text = payload.candidate.text, start = [...text.slice(0, text.indexOf(quote))].length;
            assert(text.includes(quote));
            args.proposedDelta = { version: 3, state: { version: 2, operations: [] }, network: { operations: [{ op: 'amend', target: { id: record.id, version: record.version, hash: record.hash }, content: { ...record.content, aliases: [...new Set([...record.content.aliases, alias])] }, reason: '当前候选明确新增称呼。', evidence: [{ revisionId: payload.candidate.id, start, end: start + [...quote].length, quote }] }] } };
          }
        }
      }
    }
    if (holdModel) await new Promise(resolve => releases.push(resolve));
    if (res.destroyed) return;
    const base = { id: 'network-ui', object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-${modelRequests.length}`, type: 'function', function: { name: toolName, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } })}\n\ndata: [DONE]\n\n`);
  } catch (error) { modelFailures.push(String(error.stack ?? error)); if (!res.headersSent) res.writeHead(500); res.end(); }
})(); });
await new Promise(resolve => remote.listen(0, '127.0.0.1', resolve));
const connection = await connections.upsert({ displayName: '本地网络修订机制验证', profile: { protocol: 'openai-completions', modelId: 'fixture-model', baseUrl: `http://127.0.0.1:${remote.address().port}/v1` }, apiKey: 'synthetic-network-ui-key' });
const app = await startWorkbench({ store, connections, webRoot: fileURLToPath(new URL('../dist/', import.meta.url)), port: 0, allowFixture: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce' }), page = await context.newPage();
const errors = [], warnings = [], external = [], checks = [], screenshots = [], requests = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', event => { if (event.type() === 'error') errors.push(event.text()); if (event.type() === 'warning') warnings.push(event.text()); });
context.on('request', request => { const url = new URL(request.url()); if (['http:', 'https:'].includes(url.protocol) && url.hostname !== '127.0.0.1') external.push(request.url()); if (url.pathname.includes('/network/') || url.pathname.endsWith('/network-source')) requests.push({ path: url.pathname, body: request.postDataJSON() }); });
const shot = async name => { const path = join(scratch, `${name}.png`); await page.screenshot({ path, fullPage: false }); screenshots.push(path); };
const selectProject = async title => { await openProject(page, title); await expect(page.locator('.breadcrumb').getByText(title, { exact: true })).toBeVisible(); };
const network = () => page.getByRole('region', { name: '故事网络浏览', exact: true });
const openNetwork = async () => { await projectSection(page, '故事网络'); await expect(network().locator('.network-scope-summary')).toBeVisible(); };
const objects = async () => { await network().getByRole('button', { name: '对象与关系', exact: true }).click(); await expect(page.getByRole('complementary', { name: '对象索引' })).toBeVisible(); };
const index = () => page.getByRole('complementary', { name: '对象索引' });
const neighborhood = () => page.getByRole('region', { name: '局部关系', exact: true });
const search = async (text, type = '') => { await index().getByLabel('对象类型', { exact: true }).selectOption(type); await index().getByLabel('搜索对象', { exact: true }).fill(text); await index().getByRole('button', { name: '搜索', exact: true }).click(); await expect(index().locator('.network-loading')).toHaveCount(0); };
const selectObject = async (text, description) => { await search(text); const button = index().locator('.network-entity-list button').filter({ has: page.getByText(text, { exact: true }) }); await expect(button).toHaveCount(1); await button.click(); await expect(neighborhood().getByRole('heading', { name: text, exact: true })).toBeVisible(); };
const scope = async (chapter = '', version = 'official') => { await network().getByLabel('版本范围', { exact: true }).selectOption(version); await network().getByLabel('截至阅读章', { exact: true }).fill(chapter); await network().getByRole('button', { name: '应用阅读范围', exact: true }).click(); await expect(network().locator('.network-scope-summary')).toContainText(`截至阅读第 ${chapter || 8} 章`); };
const noOverflow = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
let releaseDelayed;
try {
  await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台'); assert.equal(new URL(page.url()).hostname, '127.0.0.1');
  await selectProject(fixture.project.title); await openNetwork();
  await expect(network().locator('.network-lane')).toHaveCount(3);
  await expect(network().getByText('此项不计作实际推进。', { exact: true }).first()).toBeVisible();
  await expect(network().getByText('主线', { exact: true })).toBeVisible();
  checks.push('three genuine story lanes, explicit record-chapter ordering and mention/defer not called progress');
  await shot('desktop-lanes');
  for (let lane = 0; lane < 3; lane++) { await network().locator('.network-lane').nth(lane).scrollIntoViewIfNeeded(); await shot(`desktop-lane-${lane + 1}`); } await noOverflow();
  const networkRequestsBeforePoll = requests.length;
  for (let poll = 0; poll < 2; poll++) await page.waitForResponse(response => response.url().endsWith(`/jobs/${fixture.revisionJob.id}`) && response.status() === 200);
  assert.equal(requests.length, networkRequestsBeforePoll);
  checks.push('two genuine workbench detail polls do not refetch or rebuild network query pages');
  await network().getByRole('button', { name: '查看事件 · 验桥当天三线交汇', exact: true }).first().click();
  await expect(neighborhood().getByRole('heading', { name: '验桥当天三线交汇', exact: true })).toBeVisible();
  await expect(neighborhood().getByRole('button', { name: /查看这条故事线/u })).toHaveCount(3);
  const backToLine = neighborhood().getByRole('button', { name: /查看这条故事线/u }).first(); const lineName = (await backToLine.textContent()).replace('查看这条故事线 · ', '');
  await backToLine.click(); await expect(network().getByRole('region', { name: `故事线：${lineName}`, exact: true })).toBeVisible(); await expect(network().locator('.network-lane')).toHaveCount(1);
  await network().getByRole('button', { name: '返回所有故事线', exact: true }).click(); await expect(network().locator('.network-lane')).toHaveCount(3);
  checks.push('event and exact stable-ID storyline navigation works in both directions');

  await objects(); await search('林桥'); await expect(index().locator('.network-entity-list button')).toHaveCount(2);
  const sameNames = await index().locator('.network-entity-list strong').allTextContents(); assert.deepEqual(sameNames, ['林桥', '林桥']);
  await index().locator('.network-entity-list button').filter({ hasText: '河工；' }).click(); await expect(neighborhood().locator('.network-focus')).toContainText('河工');
  await index().locator('.network-entity-list button').filter({ hasText: '档案员；' }).click(); await expect(neighborhood().locator('.network-focus')).toContainText('桥东先生');
  checks.push('same-name people remain distinct and late alias appears only in accepted current scope');
  const tab = name => page.getByRole('tab', { name, exact: true });
  await network().getByRole('button', { name: '在新标签打开林桥' }).click();
  await expect(tab('林桥')).toHaveAttribute('aria-selected', 'true');
  await expect(neighborhood().locator('.network-focus')).toContainText('桥东先生');
  await tab('故事网络').click(); await objects(); await search('林桥');
  await index().locator('.network-entity-list button').filter({ hasText: '河工；' }).click();
  await network().getByRole('button', { name: '在新标签打开林桥' }).click();
  await expect(tab('林桥 · 2')).toHaveAttribute('aria-selected', 'true');
  await expect(neighborhood().locator('.network-focus')).toContainText('河工');
  await tab('林桥').click(); await expect(neighborhood().locator('.network-focus')).toContainText('桥东先生');
  assert.ok(await page.evaluate(() => !JSON.stringify(sessionStorage).includes('林桥')));
  await shot('desktop-person-tabs');
  await tab('故事网络').click(); await objects();
  checks.push('same-name entity tabs preserve version and object IDs and leave names out of browser storage');
  await search(''); await expect(index().locator('.network-entity-list button')).toHaveCount(12); await index().getByRole('button', { name: '下一页对象', exact: true }).click(); await expect(index().locator('.network-page-controls')).toContainText('第 2 页');
  await selectObject('工资原册'); await expect(neighborhood().locator('.network-focus')).toContainText('账册');
  await expect(neighborhood().locator('.network-graph-edge.stale')).toHaveCount(1); await expect(neighborhood().locator('.network-relations')).toContainText('已撤回'); await expect(neighborhood().locator('.network-relations')).toContainText('支持有效');
  checks.push('entity pagination and custom type render; retracted relation with still-current support is marked invalid in graph and list');

  await selectObject('沈意'); await expect(neighborhood().getByText('认知持有者：沈意', { exact: true })).toBeVisible();
  await expect(neighborhood().getByText(/本段时间参照：石桥镇 \/ 渡口钟响/u)).toBeVisible(); await expect(neighborhood().getByText(/本段时间参照：石桥镇 \/ 验桥四日/u)).toBeVisible();
  await expect(neighborhood().getByText('铜钥匙已经丢进河里。', { exact: false })).toBeVisible(); await expect(neighborhood().getByText('支持已变化', { exact: true })).toBeVisible();
  await expect(neighborhood().locator('.network-edge-label')).toContainText(['信念']);
  await neighborhood().scrollIntoViewIfNeeded(); await shot('desktop-belief-graph');
  await neighborhood().getByRole('button', { name: '打开支持原文 · 第 3 章', exact: true }).first().click();
  let dialog = page.getByRole('dialog', { name: '原文依据 · 第 3 章', exact: true }); await expect(dialog.locator('mark')).toHaveText(fixture.candidates[2].text);
  await dialog.getByText('来源版本信息', { exact: true }).click(); await expect(dialog).toContainText(fixture.candidates[2].textHash); await shot('desktop-source'); await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click();
  const graphButton = neighborhood().getByRole('button', { name: '展开 泵房铜钥匙 的关系', exact: true }); await graphButton.focus(); await expect(graphButton).toBeFocused(); await page.keyboard.press('Enter'); await expect(neighborhood().getByRole('heading', { name: '泵房铜钥匙', exact: true })).toBeVisible();
  await neighborhood().getByTitle('泵房的铜钥匙属于河务所，平日由河工林桥保管。', { exact: true }).click();
  dialog = page.getByRole('dialog', { name: '原文依据 · 第 1 章', exact: true }); await expect(dialog.locator('mark')).toHaveText('泵房的铜钥匙属于河务所，平日由河工林桥保管。');
  // The quote follows a non-BMP character; source offset must be codepoints, not UTF-16.
  const sourceRequest = requests.filter(r => r.path.endsWith('/source')).at(-1).body.source;
  assert.equal([...fixture.candidates[0].text].slice(sourceRequest.start, sourceRequest.end).join(''), await dialog.locator('mark').textContent());
  await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click();
  checks.push('belief layer, holder, independently framed time/about and stale exact support render; exact version source and Unicode codepoint quote open; SVG node keyboard Enter works');

  await scope('1'); await expect(network().getByRole('button', { name: /^让 Agent 调整/u })).toHaveCount(0); await objects(); await search('桥东先生'); await expect(index().locator('.network-entity-list button')).toHaveCount(0); await search('沈意'); await expect(index().locator('.network-entity-list button')).toHaveCount(0);
  await scope('4'); await objects(); await selectObject('收件回执'); await expect(neighborhood().locator('.network-relations')).toContainText('阅读记录章 4'); await expect(neighborhood().locator('.network-relations')).toContainText('故事坐标 10');
  await scope('4', fixture.revisionJob.id); await expect(network().getByRole('button', { name: /^让 Agent 调整/u })).toHaveCount(0); await objects(); await selectObject('林桥（私有修订）'); await expect(neighborhood()).not.toContainText('桥东先生');
  await scope(''); await objects(); await search('私有修订'); await expect(index().locator('.network-entity-list button')).toHaveCount(0);
  checks.push('old prefix hides future identity/alias; recorded chapter and earlier world time differ; private revision name never leaks into official scope');

  let reached; const delivered = new Promise(resolve => { reached = resolve; }), release = new Promise(resolve => { releaseDelayed = resolve; });
  await page.route('**/network/query', async route => { const body = route.request().postDataJSON(); if (body.query.kind === 'entities' && body.query.text === '沈意') { const response = await route.fetch(); reached(); await release; await route.fulfill({ response }).catch(() => {}); } else await route.continue(); });
  await index().getByLabel('搜索对象', { exact: true }).fill('沈意'); await index().getByRole('button', { name: '搜索', exact: true }).click(); await delivered;
  await scope('1'); releaseDelayed(); await page.unroute('**/network/query'); await objects(); await expect(index().locator('.network-entity-list')).not.toContainText('沈意');
  assert.equal(requests.filter(r => r.path.endsWith('/query') && r.body.query.kind === 'entities' && r.body.query.text === '沈意').length >= 2, true);
  checks.push('real delayed old-scope HTTP response cannot populate a newer reading prefix');

  await chooseChapter(page, 8);
  await page.locator('details.checks-section > summary').click();
  const report = page.locator('.check-report').filter({ hasText: '正史与状态' }); await report.locator('summary').first().click();
  await expect(report.getByText('拟议故事网络变更', { exact: true })).toBeVisible(); await expect(report.getByText('以下是候选提案，须随正文接受后才进入故事网络。对象关系的认知与时间以所引声明为准。', { exact: true })).toBeVisible(); await expect(page.locator('.check-incomplete')).toHaveCount(0);
  checks.push('accepted chapter v3 state report preserves proposal label and renders network changes without malformed fallback');

  await openNetwork(); await scope(''); await objects(); await selectObject('沈意');
  await page.setViewportSize({ width: 390, height: 844 }); await neighborhood().scrollIntoViewIfNeeded(); await noOverflow(); await expect(neighborhood().locator('.network-graph')).toBeHidden();
  await expect(neighborhood().getByRole('button', { name: '泵房铜钥匙', exact: true })).toBeVisible(); await shot('mobile-relations');
  await neighborhood().getByRole('button', { name: '打开支持原文 · 第 3 章', exact: true }).first().click(); dialog = page.getByRole('dialog', { name: '原文依据 · 第 3 章', exact: true }); await expect(dialog.locator('mark')).toHaveText(fixture.candidates[2].text);
  assert.equal(await dialog.evaluate(element => { const r = element.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1; }), true); await shot('mobile-source'); await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click();
  await neighborhood().getByRole('button', { name: '泵房铜钥匙', exact: true }).click(); await expect(neighborhood().getByRole('heading', { name: '泵房铜钥匙', exact: true })).toBeVisible();
  checks.push('390px mobile has no document overflow, graph has navigable list equivalent, exact-source dialog stays within viewport');
  await selectProject(fixture.empty.title); await openNetwork(); await expect(network().getByText('这个范围还没有故事线记录', { exact: true })).toBeVisible(); await expect(network().locator('.network-coverage')).toContainText('0/1 章有网络记录'); await network().locator('.network-empty').scrollIntoViewIfNeeded(); await shot('mobile-old-book-empty');
  await projectSection(page, '稿件'); await expect(page.locator('.prose')).toHaveText(fixture.oldCandidate.text); assert.equal(store.listAccepted(fixture.empty.id).length, 1);
  checks.push('a genuine accepted legacy chapter stays readable and empty network contains no invented storylines');
  assert.equal(fixture.modelRequests(), 0); assert.equal(modelRequests.length, 0); assert.deepEqual(errors, []); assert.deepEqual(external, []); await noOverflow();
  checks.push('read-only browsing makes no model request, external HTTP request, page error or console error');

  // Actual user actions, not a mocked job response: local HTTP -> real Pi session
  // -> durable model accounting -> candidate checks -> suffix publication/cancellation.
  await selectProject(fixture.project.title); await openNetwork();
  await expect(network().getByRole('button', { name: /^让 Agent 调整/u }).first()).toBeDisabled();
  await showAgent(page, 'tasks');
  await page.locator('.writing-control').getByRole('button', { name: '取消任务', exact: true }).click();
  await page.locator('.writing-control').getByRole('button', { name: '确认取消', exact: true }).click();
  await expect.poll(() => store.getJob(fixture.project.id, fixture.revisionJob.id).status).toBe('cancelled');
  await page.getByRole('button', { name: '收起Agent', exact: true }).click();
  await expect(network().getByRole('button', { name: /^让 Agent 调整/u }).first()).toBeEnabled();
  await page.setViewportSize({ width: 1536, height: 1024 });
  const lane = network().locator('.network-lane').first();
  await lane.getByRole('button', { name: /^让 Agent 调整/u }).click();
  let revisionDialog = page.getByRole('dialog', { name: '从故事网络发起修订', exact: true });
  await expect(revisionDialog.getByLabel('修订起始章', { exact: true })).toHaveValue('');
  await expect(revisionDialog.getByRole('button', { name: '开始修订并复核后文', exact: true })).toBeDisabled();
  await revisionDialog.getByLabel('修订起始章', { exact: true }).selectOption('8');
  await revisionDialog.getByLabel('网络修订要求', { exact: true }).fill('核对这条线在末章的回访；本次用于真实取消验证。');
  await revisionDialog.getByLabel('修订模型', { exact: true }).selectOption(connection.id);
  await revisionDialog.getByLabel('请求次数上限', { exact: true }).fill('40');
  await revisionDialog.evaluate(element => { element.scrollTop = 0; });
  await shot('desktop-network-revision-form'); await noOverflow();
  holdModel = true;
  await revisionDialog.getByRole('button', { name: '开始修订并复核后文', exact: true }).click();
  const sourceCard = () => page.getByRole('region', { name: '本次网络修订来源', exact: true });
  await expect(sourceCard().getByRole('button', { name: '返回故事网络', exact: true })).toBeVisible();
  const cancelJob = store.listJobs(fixture.project.id).find(item => item.kind === 'revision' && item.id !== fixture.revisionJob.id);
  assert(cancelJob); assert.equal(cancelJob.startChapter, 8);
  const firstPost = requests.find(request => request.path.endsWith('/network/revisions')).body;
  assert.equal(firstPost.budget.maxRequests, 40); assert.equal(firstPost.connectionId, connection.id);
  await sourceCard().getByText('查看当时记录和完整来源', { exact: true }).click();
  await expect(sourceCard()).toContainText('核对这条线在末章的回访');
  await sourceCard().scrollIntoViewIfNeeded(); await shot('desktop-network-revision-source');
  const sourceReadCount = requests.filter(request => request.path.endsWith('/network-source')).length;
  for (let poll = 0; poll < 2; poll++) await page.waitForResponse(response => response.url().endsWith(`/jobs/${cancelJob.id}`) && response.status() === 200);
  assert.equal(requests.filter(request => request.path.endsWith('/network-source')).length, sourceReadCount, 'polling cannot reload the full frozen source');
  await showAgent(page, 'tasks');
  await page.locator('.writing-control').getByRole('button', { name: '取消任务', exact: true }).click();
  const cancelled = page.locator('.writing-control').getByRole('button', { name: '确认取消', exact: true }).click();
  holdModel = false; releases.splice(0).forEach(release => release()); await cancelled;
  await expect.poll(() => store.getJob(fixture.project.id, cancelJob.id).status).toBe('cancelled');
  assert.equal(store.getAcceptedChapter(fixture.project.id, 8).candidateId, fixture.candidates[7].id);
  checks.push('storyline action requires explicit starting chapter, real connection and budget; creates a real source-bound job; two polls do not reload full source; cancellation preserves official manuscript');

  await sourceCard().getByRole('button', { name: '返回故事网络', exact: true }).click();
  await objects(); await selectObject('沈意');
  await page.setViewportSize({ width: 390, height: 844 });
  await neighborhood().locator('.network-relations').getByRole('button', { name: /^让 Agent 调整/u }).first().click();
  revisionDialog = page.getByRole('dialog', { name: '从故事网络发起修订', exact: true });
  await expect(revisionDialog).toContainText('误以为已丢失');
  await expect(revisionDialog.getByLabel('修订起始章', { exact: true })).toHaveValue('');
  await shot('mobile-network-relation-form'); await noOverflow();
  await revisionDialog.getByRole('button', { name: '关闭窗口', exact: true }).click();
  checks.push('mobile relation action binds one exact record rather than an aggregated SVG edge; opening and closing the form creates no task');

  await search('桥东先生'); await index().locator('.network-entity-list button').click();
  await neighborhood().locator('.network-focus').getByRole('button', { name: /^让 Agent 调整/u }).click();
  revisionDialog = page.getByRole('dialog', { name: '从故事网络发起修订', exact: true });
  await revisionDialog.getByLabel('修订起始章', { exact: true }).selectOption('8');
  await revisionDialog.getByLabel('网络修订要求', { exact: true }).fill(`在末章补充档案员林桥的称呼“${alias}”，保留同名河工的身份。`);
  await revisionDialog.getByLabel('修订模型', { exact: true }).selectOption(connection.id);
  await revisionDialog.getByLabel('请求次数上限', { exact: true }).fill('40');
  await revisionDialog.evaluate(element => { element.scrollTop = 0; }); await shot('mobile-network-object-form'); await noOverflow();
  await revisionDialog.getByRole('button', { name: '开始修订并复核后文', exact: true }).click();
  await expect(sourceCard().getByRole('button', { name: '返回故事网络', exact: true })).toBeVisible();
  const publishedJob = store.listJobs(fixture.project.id).find(item => item.kind === 'revision' && ![fixture.revisionJob.id, cancelJob.id].includes(item.id));
  assert(publishedJob);
  await expect.poll(() => store.getJob(fixture.project.id, publishedJob.id).status, { timeout: 60000 }).toMatch(/completed|blocked|cancelled/u);
  assert.equal(store.getJob(fixture.project.id, publishedJob.id).status, 'completed', JSON.stringify(store.getJob(fixture.project.id, publishedJob.id)));
  await showAgent(page, 'tasks');
  await expect(page.locator('.current-task')).toContainText('整批修订已发布');
  await page.getByRole('button', { name: '收起Agent', exact: true }).click();
  await expect(sourceCard().locator('.network-revision-usage')).not.toContainText('累计 0 次');
  assert.equal(store.getJob(fixture.project.id, publishedJob.id).revision.status, 'published');
  assert(store.getAcceptedChapter(fixture.project.id, 8).text.includes(alias));
  const frozenSource = store.getNetworkRevisionSource(fixture.project.id, publishedJob.id);
  assert.equal(frozenSource.target.id, actor.id); assert.equal(frozenSource.target.hash, actor.hash);
  assert.deepEqual(frozenSource.reference.record, actor);
  assert.equal(frozenSource.reference.record.content.aliases.includes(alias), false);
  const currentActor = store.getStoryNetwork(fixture.project.id).records.find(record => record.id === actor.id);
  assert(currentActor.content.aliases.includes(alias));
  assert.equal(store.getStoryNetwork(fixture.project.id).records.find(record => record.id === fixture.targets.get('river-lin').id).content.aliases.includes(alias), false);
  await sourceCard().getByText('查看当时记录和完整来源', { exact: true }).click();
  await expect(sourceCard()).toContainText('当时别名：桥东先生');
  await sourceCard().locator('.network-saved-source > details').first().locator('summary').click();
  await sourceCard().evaluate(element => element.scrollIntoView({ block: 'start' })); await shot('mobile-network-revision-published'); await noOverflow();
  const completedRequests = store.listModelRequests(fixture.project.id, publishedJob.id);
  assert(completedRequests.length > 0); assert(completedRequests.every(request => request.status !== 'pending'));
  for (const input of modelPayloads) {
    if (['draft', 'revise'].includes(input.operation)) assert.equal(input.context.networkRevision, undefined);
    if (['replan', 'review'].includes(input.operation)) {
      assert.equal(input.context.networkRevision.purpose, 'historical-editing-reference');
      assert.equal(input.context.networkRevision.sourceHash, store.getNetworkRevisionSource(fixture.project.id, input.context.revision.requestId).hash);
    }
  }
  assert(modelRequests.some(body => body.messages.some(message => message.tool_calls?.some(call => call.function.name === 'search_network'))));
  const lastPost = requests.filter(request => request.path.endsWith('/network/revisions')).at(-1).body;
  const replay = await page.evaluate(async ({ projectId, body }) => {
    const session = await (await fetch('/api/session')).json();
    const response = await fetch(`/api/projects/${projectId}/network/revisions`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Novel-Session': session.token }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }, { projectId: fixture.project.id, body: lastPost });
  assert.equal(replay.status, 200); assert.equal(replay.body.job.id, publishedJob.id);
  assert.equal(store.listModelRequests(fixture.project.id, publishedJob.id).length, completedRequests.length);
  checks.push('real Pi/Completions revision reads bound author source and actual old network record, updates the intended same-name object only, publishes reviewed prose, retains old source and settled usage; identical completed request is idempotent');
  await sourceCard().getByRole('button', { name: '查看本任务费用', exact: true }).click();
  await expect(page.getByRole('heading', { name: '用量与费用', exact: true })).toBeVisible();
  await expect(page.getByRole('form', { name: '费用筛选', exact: true }).getByRole('combobox', { name: '任务', exact: true })).toHaveValue(publishedJob.id);
  await shot('mobile-network-revision-billing');
  await selectProject(fixture.project.title); await openNetwork(); await objects(); await search(alias);
  await expect(index().locator('.network-entity-list button')).toHaveCount(1); await index().locator('.network-entity-list button').click();
  await expect(neighborhood().locator('.network-focus')).toContainText(alias);
  await shot('mobile-network-after-publication'); await noOverflow();
  checks.push('published graph displays the accepted change and task cost link filters the actual job; return path remains usable on mobile');
  assert.deepEqual(modelFailures, []); assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []);
  await writeFile(join(scratch, 'result.json'), JSON.stringify({ status: 'passed', checks, screenshots, errors, warnings, external, requests, localModelRequests: modelRequests.length, modelFailures, realExternalModelRequests: 0, limitation: 'Eight hand-authored chapters plus one legacy chapter and a controlled local Pi/Completions revision. Not real-account, model extraction, literary acceptance or million-character frontend performance.' }, null, 2));
  console.log(JSON.stringify({ status: 'passed', checks: checks.length, output: scratch }));
} catch (error) {
  await shot('failure').catch(() => {}); await writeFile(join(scratch, 'result.json'), JSON.stringify({ status: 'failed', error: String(error.stack ?? error), checks, screenshots, errors, warnings, external, requests }, null, 2)); throw error;
} finally { releaseDelayed?.(); holdModel = false; releases.splice(0).forEach(release => release()); await browser.close(); await app.close(); remote.closeAllConnections(); await new Promise(resolve => remote.close(resolve)); store.close(); connections.close(); }
