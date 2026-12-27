import { openProject, projectSection } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { NovelStore } from '../../dist/core/store.js';
import { startWorkbench } from '../../dist/app/server.js';
import { fixture } from '../../test/helpers/book-review-execution-fixture.mjs';
import { assessment as issueAssessment } from '../../test/helpers/book-issue-review-fixture.mjs';
import { sourceSubmission } from '../../test/helpers/book-source-review-fixture.mjs';
import { isAggregate, aggregateSubmission, aggregateTool } from '../../test/helpers/book-aggregate-review-fixture.mjs';
// Actual Edge, production HTTP/SQLite and a loopback-only synthetic provider.
// Browser plugin unavailable; no user credentials or external inference calls.
const output = await mkdtemp(join(tmpdir(), 'NovelCreater-book-review-ui-'));
const webRoot = fileURLToPath(new URL('../dist/', import.meta.url));
if (process.env.NOVEL_VISUAL_REVIEW_ARCHIVE) {
 await visualArchiveReview(process.env.NOVEL_VISUAL_REVIEW_ARCHIVE);
} else {
const cleanup = [], f = fixture({ after(fn) { cleanup.push(fn); } });
f.store.cancelBookReviewTask(f.project.id, f.task.id); f.now = Date.now();
const inputs = [], failures = []; let hold = false, releases = [], responseMode = 'issues';
const concernTasks = new Set();
const remote = createServer((req, res) => { void (async () => {
 try {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const user = body.messages.find(message => message.role === 'user');
  const input = JSON.parse(typeof user.content === 'string' ? user.content : user.content.find(part => part.type === 'text').text);
  inputs.push(input);
  if (hold) await new Promise(resolve => releases.push(resolve));
  if (res.destroyed) return;
  const isReader = input.scope?.version === 'book-reader-scope-v1';
  const leafInput = isReader ? { unitId: input.scope.unitId, unitHash: input.scope.unitHash,
    view: 'reader-sequential', payload: input.scope.current } : input;
  const range = leafInput.payload?.ranges?.[0];
  const isSource = ['book-source-review-scope-v1', 'book-source-review-scope-v2'].includes(input.scope?.version);
  let aggregateExtra = {};
  if (isAggregate(input) && responseMode === 'revision' && input.scope.purpose !== 'book-final' && !concernTasks.has(input.scope.taskId)) {
   concernTasks.add(input.scope.taskId); aggregateExtra = { verdict: 'needs-revision',
    concerns: [{ title: '整体转折仍需铺垫', detail: '机制夹具保留整体修订意见，不能由末级摘要自动消除。', repair: 'revise', evidence: [] }] };
  }
  const value = isAggregate(input) ? aggregateSubmission(input,aggregateExtra) : isSource ? sourceSubmission(input) : input.scope && !isReader ? issueAssessment(input) : { version: 'book-review-leaf-v1', unitId: leafInput.unitId, unitHash: leafInput.unitHash, view: leafInput.view,
   status: 'assessed', summary: leafInput.view === 'reader-sequential' ? '她把旧信收进口袋并登船。这个片段保留了旧信去向的疑问。' : '本页提供了故事构思与写作要求，后续需要结合其他来源继续核对。',
   findings: range && responseMode === 'issues' ? [{kind:'reader-promise', severity:'note', statement:'旧信的后续仍待展开。', evidence:[{sourceId:range.candidateId,sourceHash:range.textHash,start:range.start,end:Math.min(range.end,range.start+8),quote:[...range.text].slice(0,8).join('')}]}] : [],
   sourceAssessments: leafInput.view === 'reader-sequential' ? [] : leafInput.payload.items.map(item => ({ itemId: item.id, itemHash: item.contentHash,
    disposition: input.sourceParts?.find(part => part.partId === item.id)?.role === 'header' ? 'unavailable' : 'context', reason: '这是本页提供的局部来源，尚不能替代全书判断。' })) };
  const reply = isReader ? { version: 'book-reader-action-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, action: 'assess', assessment: value } : value;
  const base = {id:'completion',object:'chat.completion.chunk',created:1,model:'fixture-model'};
  res.writeHead(200, {'content-type':'text/event-stream'});
  res.write(`data: ${JSON.stringify({...base,choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'call-assess',type:'function',function:{name:isReader?'submit_book_reader':isAggregate(input)?aggregateTool(input):isSource?'submit_book_synthesis':input.scope?'submit_book_issue_review':'submit_book_assessment',arguments:JSON.stringify(reply)}}]},finish_reason:null}]})}\n\n`);
  res.end(`data: ${JSON.stringify({...base,choices:[{index:0,delta:{},finish_reason:'tool_calls'}],usage:{prompt_tokens:100,completion_tokens:40}})}\n\ndata: [DONE]\n\n`);
 } catch(error) {failures.push(error.stack); if (!res.headersSent) res.writeHead(500); res.end();}
})();});
await new Promise(resolve => remote.listen(0,'127.0.0.1',resolve));
const secrets=new Map(), connections=new ConnectionStore(':memory:',{vault:{async protect(value){const id=randomUUID();secrets.set(id,value);return id;},async unprotect(id){return secrets.get(id);}}});
const connection=await connections.upsert({displayName:'本地审读机制检查',profile:{protocol:'openai-completions',modelId:'fixture-model',baseUrl:`http://127.0.0.1:${remote.address().port}/v1`},apiKey:'synthetic-book-ui-key'});
const app=await startWorkbench({store:f.store,connections,webRoot,port:0});
const budget={maxRequests:400,unknownUsagePolicy:'allow-with-request-cap'};
const readingLimits={maxTextCodePoints:12,maxPayloadCodePoints:4000,maxPayloadBytes:16000,maxRanges:2};
const task=app.bookReviewRunner.start(f.project.id,{requestId:'ui-pagination',connectionId:connection.id,budget,readingLimits});
await app.bookReviewRunner.wait(task.id);
const seeded=f.store.getBookReviewExecutionProgress(f.project.id,task.id);
assert(seeded.assessedUnits>10,JSON.stringify({seeded,task:f.store.getBookReviewTask(f.project.id,task.id),failures}));
const browser=await chromium.launch({channel:'msedge',headless:true});
const context=await browser.newContext({viewport:{width:1536,height:1024},reducedMotion:'reduce'});
const page=await context.newPage(), errors=[], warnings=[], external=[], checks=[];
page.on('pageerror',e=>errors.push(e.message));
page.on('console',e=>{if(e.type()==='error')errors.push(e.text());if(e.type()==='warning')warnings.push(e.text());});
page.on('request',req=>{const url=new URL(req.url());if(url.hostname && url.hostname!=='127.0.0.1')external.push(req.url());});
const shot=async name=>{await page.screenshot({path:join(output,name+'.png'),fullPage:!name.startsWith('mobile-')});};
const review=()=>page.getByRole('region',{name:'整本审读',exact:true});
try{
 await page.goto(app.url);await expect(page).toHaveTitle('NovelCreater · 小说工作台');
 await openProject(page, '归舟', 1);await projectSection(page, '整本审读');
 await expect(review().getByRole('heading',{name:'整本审读',exact:true})).toBeVisible();
 await expect(review().getByRole('heading',{name:'需要修订既有稿',exact:true})).toBeVisible();await expect(review()).toContainText('不能据此认定整书已定稿');
 const synthesis = f.store.getBookReviewSynthesis(f.project.id,task.id), sources = f.store.getBookSourceReviewProgress(f.project.id,synthesis.id);
 assert.equal(sources.classifiedSources,sources.sourceCount); assert(sources.partRequests>0);
 await expect(page.getByRole('region',{name:'材料综合进度',exact:true})).toContainText(`${sources.classifiedSources} / ${sources.sourceCount} 个来源已保存分类`);
 await expect(page.getByRole('region',{name:'材料综合进度',exact:true})).toContainText('来源已分类也不代表其中的要求已经解决');
 checks.push('source classifications have their own adopted counters and completion boundary');
 const issueProgress = f.store.getBookIssueReviewProgress(f.project.id,synthesis.id);
 assert(issueProgress.pageRequests > 0); assert.equal(issueProgress.assessedIssues,issueProgress.issueCount);
 const issueStatus = page.getByRole('region',{name:'议题核查进度',exact:true});
 await expect(issueStatus).toContainText('原件及证据页已评阅 '+issueProgress.pageRequests+' 次');
 await expect(issueStatus).toContainText('页评阅不计作议题判断完成');
 checks.push('actual adopted issue pages and completed decisions display separately and retain the completion boundary');
 const aggregate = f.store.getBookAggregateReviewProgress(f.project.id,synthesis.id);
 assert(aggregate.finalResultId); assert.equal(aggregate.gateAllowed,false);
 await expect(page.getByRole('region',{name:'整书判断',exact:true})).toContainText(aggregate.finalSummary);
 await expect(page.getByRole('heading',{name:'本稿已通过 Agent 收束审查',exact:true})).toHaveCount(0);
 checks.push('final result with unresolved issues is displayed honestly and cannot claim a passed gate');
 await expect(page.locator('[data-review-assessment]')).toHaveCount(10); await page.locator('main').evaluate(el => el.scrollTop = 0); await shot('desktop-overview');
 await page.locator('.book-review-finding').first().getByText('观察 · 阅读期待 · 旧信的后续仍待展开。',{exact:true}).click();
 await expect(page.locator('.book-review-finding blockquote').first()).toBeVisible();
 await shot('desktop-review');checks.push('loaded real stored assessments, boundary and exact quote');
 const finding = page.locator('[data-review-assessment] details[open] blockquote').first();
 const excerpt = await finding.locator('p').first().textContent();
 await finding.getByRole('button', { name: '查看原文' }).click();
 await expect(page.locator('.source-passage mark')).toHaveText(excerpt);
 await shot('evidence-source');
 await page.getByRole('button', { name: '编辑本段' }).click();
 const draft = page.getByLabel('编辑正文草稿');
 await expect(draft).toBeVisible();
 assert.equal(await draft.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), excerpt);
 await page.getByRole('button', { name: '返回整本审读' }).click();
 await expect(finding).toBeVisible();
 await expect(finding.locator('p').first()).toHaveText(excerpt);
 checks.push('open a precise assessment excerpt, edit that range and return to the expanded finding');
 await page.getByRole('navigation',{name:'局部意见分页'}).getByRole('button',{name:'下一页',exact:true}).click();
 await expect(page.getByRole('navigation',{name:'局部意见分页'})).toContainText('11');
 await page.getByRole('button',{name:'议题核查',exact:true}).click();
 await expect(page.locator('[data-review-issue]')).toHaveCount(10);
 await expect(page.locator('[data-review-issue]').first()).toContainText('仍需处理');
 await page.locator('[data-review-issue]').first().getByText('查看判断与原文依据 · 第 2 版',{exact:true}).click();
 await expect(page.locator('[data-review-issue] blockquote').first()).toBeVisible(); await shot('desktop-issues');
 await page.getByRole('navigation',{name:'议题分页'}).getByRole('button',{name:'下一页',exact:true}).click();
 await expect(page.getByRole('navigation',{name:'议题分页'})).toContainText('11'); checks.push('persisted issue updates and exact quotes paginate without claiming full-book completion');
 await page.getByRole('button',{name:'评阅范围',exact:true}).click();await expect(page.locator('[data-review-unit]')).toHaveCount(10);
 await page.getByRole('navigation',{name:'评阅范围分页'}).getByRole('button',{name:'下一页',exact:true}).click();await expect(page.getByRole('navigation',{name:'评阅范围分页'})).toContainText('11');
 await page.getByRole('button',{name:'请求记录',exact:true}).click();await expect(page.locator('[data-review-request]')).toHaveCount(10);
 await page.getByRole('navigation',{name:'审读请求分页'}).getByRole('button',{name:'下一页',exact:true}).click();await expect(page.getByRole('navigation',{name:'审读请求分页'})).toContainText('11');checks.push('all four record lists paginate');
 await page.getByRole('button',{name:'本次审读费用',exact:true}).click();
 await expect(page.getByLabel('整本审读任务编号',{exact:true})).toHaveValue(task.id);
 await expect(page.locator('.billing-request-row')).toHaveCount(Math.min(25,seeded.usage.totalRequests));
 await expect(page.locator('.billing-request-row').first()).toContainText('整本审读');
 await expect(page.locator('.billing-usage-summary')).toContainText(`${seeded.usage.totalRequests} 次请求`);
 await page.locator('.billing-request-row').filter({hasText:'全书 · 议题复核'}).first().click();
 await expect(page.getByRole('dialog')).toContainText('议题复核范围编号');
 await expect(page.getByRole('dialog')).not.toContainText('undefined');
 await page.getByRole('dialog').getByRole('button',{name:'关闭窗口',exact:true}).click();
 if (seeded.usage.totalRequests > 25) {
  await page.locator('.billing-pagination').getByRole('button',{name:'下一页',exact:true}).click();
  await expect(page.locator('.billing-request-row')).toHaveCount(Math.min(25,seeded.usage.totalRequests-25));
  await page.locator('.billing-pagination').getByRole('button',{name:'上一页',exact:true}).click();
 }
 await shot('desktop-billing');checks.push('fee jump filters independent book-review requests');
 await page.getByRole('button',{name:'工作台',exact:true}).click();await projectSection(page, '整本审读');
 hold=true;const beforePauseRequestCount=inputs.length;
 if (await page.locator('.book-review-new').getAttribute('open') === null) await page.locator('.book-review-new > summary').click();
 const form=page.locator('.book-review-new form');await form.getByLabel('请求次数上限',{exact:true}).fill('100');
 await form.locator('select[name=unknownUsagePolicy]').selectOption('allow-with-request-cap');
 await form.getByRole('button',{name:'开始审读与核查',exact:true}).click();
 await expect(page.getByRole('button',{name:'暂停审读',exact:true})).toBeVisible();
 const activeId=await page.locator('[data-review-task]').getAttribute('data-review-task');
 await expect.poll(()=>f.store.getBookReviewExecutionProgress(f.project.id,activeId).usage.totalRequests).toBe(1);
 await expect.poll(()=>inputs.length).toBe(beforePauseRequestCount+1);
 await page.getByRole('button',{name:'暂停审读',exact:true}).click();hold=false;for(const release of releases.splice(0))release();
 await expect(page.getByRole('button',{name:'继续审读',exact:true})).toBeVisible();
 assert.equal(f.store.getBookReviewTask(f.project.id,activeId).status,'paused');
 await page.getByRole('button',{name:'继续审读',exact:true}).click();
 await expect(page.locator('.book-review-resume')).toContainText('沿用原预算：100 次请求');
 await expect(page.locator('.book-review-resume input[name=maxRequests]')).toHaveCount(0);
 await page.getByRole('button',{name:'按原预算继续审读',exact:true}).click();
 await expect(page.getByRole('heading',{name:'需要修订既有稿',exact:true})).toBeVisible({timeout:20000});
 await expect(page.locator('[data-review-assessment]')).toHaveCount(f.store.getBookReviewExecutionProgress(f.project.id,activeId).assessedUnits);
 checks.push('UI starts, pauses and resumes real loopback transport with fixed budget; adopted list refreshes');
 if (await page.locator('.book-review-new').getAttribute('open') === null) await page.locator('.book-review-new > summary').click();
 await form.getByLabel('请求次数上限',{exact:true}).fill('1');
 await form.getByRole('button',{name:'开始审读与核查',exact:true}).click();
 await expect(review()).toContainText('本次预算已用尽');
 const cappedId=await page.locator('[data-review-task]').getAttribute('data-review-task');
 await expect.poll(()=>f.store.getBookReviewTask(f.project.id,cappedId).reason).toBe('review-budget-reached');
 assert.equal(f.store.getBookReviewExecutionProgress(f.project.id,cappedId).assessedUnits,1);
 await expect(page.getByRole('button',{name:'继续审读',exact:true})).toHaveCount(0);
 await page.getByRole('button',{name:'取消审读',exact:true}).click();await page.getByRole('button',{name:'确认取消审读',exact:true}).click();
 await expect(page.getByRole('heading',{name:'已取消',exact:true})).toBeVisible();checks.push('budget stop cannot reset with resume; cancellation retains records');
 for (const mode of ['pass','revision']) {
  responseMode=mode;
  const reviewed=app.bookReviewRunner.start(f.project.id,{requestId:`ui-${mode}`,connectionId:connection.id,budget});
  await app.bookReviewRunner.wait(reviewed.id);
  const run=f.store.getBookReviewSynthesis(f.project.id,reviewed.id), final=f.store.getBookAggregateReviewProgress(f.project.id,run.id);
  assert(final.finalResultId); assert.equal(final.current,true); assert.equal(final.gateAllowed,mode==='pass');
  assert.equal(final.finalVerdict,mode==='pass'?'complete':'needs-revision');
  await page.getByRole('button',{name:'刷新审读',exact:true}).click();
  await expect(page.getByLabel('选择审读任务',{exact:true}).locator(`option[value="${reviewed.id}"]`)).toHaveCount(1);
  await page.getByLabel('选择审读任务',{exact:true}).selectOption(reviewed.id);
  const label=mode==='pass'?'本稿已通过 Agent 收束审查':'需要修订既有稿';
  await expect(page.getByRole('heading',{name:label,exact:true})).toBeVisible();
  await expect(page.getByRole('region',{name:'整书判断',exact:true})).toContainText('未自动修改正文');
  await expect(page.getByRole('button',{name:'继续审读',exact:true})).toHaveCount(0);
  await page.getByRole('region',{name:'整书判断',exact:true}).scrollIntoViewIfNeeded();await shot(`desktop-${mode}`);
 }
 responseMode='issues'; checks.push('actual retained final results distinguish a passed Agent gate from needs-revision without claiming automatic edits');
 await page.getByLabel('选择审读任务',{exact:true}).selectOption(task.id);
 await page.setViewportSize({width:390,height:844});
 await review().getByRole('heading',{name:'整本审读',exact:true}).scrollIntoViewIfNeeded();await shot('mobile-overview');
 await page.getByRole('button',{name:'议题核查',exact:true}).click();await expect(page.locator('[data-review-issue]')).toHaveCount(10);
 await page.locator('[data-review-issue]').first().getByText('查看判断与原文依据 · 第 2 版',{exact:true}).click();
 await page.locator('[data-review-issue]').first().scrollIntoViewIfNeeded();await expect(page.locator('[data-review-issue] blockquote').first()).toBeVisible();await shot('mobile-issues');
 await page.getByRole('button',{name:'评阅范围',exact:true}).click();await expect(page.locator('[data-review-unit]')).toHaveCount(10);
 await page.getByRole('navigation',{name:'评阅范围分页'}).getByRole('button',{name:'下一页',exact:true}).click();
 await expect(page.getByRole('navigation',{name:'评阅范围分页'})).toContainText('11');await shot('mobile-records');
 await page.getByRole('button',{name:'本次审读费用',exact:true}).scrollIntoViewIfNeeded();await shot('mobile-progress');
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
 assert.equal(await review().evaluate(el=>el.scrollWidth>el.clientWidth),false);
 checks.push('390px mobile records and pagination usable without horizontal overflow');
 await expect(page.locator('vite-error-overlay')).toHaveCount(0);assert.deepEqual(errors,[]);assert.deepEqual(warnings,[]);assert.deepEqual(external,[]);assert.deepEqual(failures,[]);
 const result={passed:true,command:'npm --prefix web run test:book-review-ui',url:app.url,browser:browser.version(),channel:'msedge',fallback:'Browser plugin not available; existing project Playwright.',viewports:['1536x1024','390x844'],checks,errors,warnings,external,localRequests:inputs.length,realModelCalls:0,output};
 await writeFile(join(output,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
}catch(error){await shot('failure');await writeFile(join(output,'failure.json'),JSON.stringify({error:error.stack,errors,warnings,failures},null,2));throw error;}
finally{hold=false;for(const release of releases.splice(0))release();await context.close();await browser.close();await app.close();remote.closeAllConnections();await new Promise(resolve=>remote.close(resolve));connections.close();for(const fn of cleanup.reverse())await fn();}
}

/** Read a genuine completed transport archive. No seeded scopes, synthetic
 * HTTP projection or model server are used in this UI-only replay. */
async function visualArchiveReview(filename) {
 const archive = JSON.parse(await readFile(filename, 'utf8')), store = new NovelStore(join(output, 'restored.sqlite'));
 await store.restoreProjectBackupFile(filename, { mode: 'import' }, { scratchDirectory: output });
 const project = store.getProject(archive.projectId), completions = archive.rows.book_completion_tasks;
 assert.equal(completions.length, 1);
 assert.equal(completions[0].status, 'completed', 'the source must be a genuine completed execution');
 const completion = store.getBookCompletion(project.id, completions[0].id);
 assert.equal(completion.status, 'paused'); assert.equal(completion.reason, 'book-completion-restored'); assert.equal(completion.step.kind, 'review');
 const tasks = archive.rows.book_review_tasks, freshId = completion.step.childId, oldId = tasks.find(row => row.id !== freshId).id;
 const visualIssue = taskId => {
  const run = store.getBookReviewSynthesis(project.id, taskId);
  const issue = store.listBookReviewIssueHeads(project.id, run.id, { limit: 100 }).items.find(item => item.title === '衣领配色应符合图片要求');
  assert(issue); return { run, issue, proof: store.getBookIssueVisualEvidence(project.id, taskId, { issueId: issue.issueId, version: issue.version, hash: issue.hash }) };
 };
 const current = visualIssue(freshId), historical = visualIssue(oldId); assert(current.proof); assert(historical.proof);
 assert.equal(current.proof.reviews[0].assessment.relation, 'matches'); assert.equal(historical.proof.reviews[0].assessment.relation, 'conflicts');
 const guarded = ['book_review_requests', 'book_review_work_scopes', 'book_review_work_results', 'book_review_received_outputs',
  'book_review_deliveries', 'book_review_ledger_rounds', 'book_repair_work_scopes', 'book_repair_work_results', 'model_requests', 'billing_requests'];
 const before = JSON.parse(store.exportProjectBackup(project.id));
 const connections = new ConnectionStore(':memory:', { vault: { async protect() { throw new Error('No credentials in archive browsing'); }, async unprotect() { throw new Error('No credentials in archive browsing'); } } });
 const app = await startWorkbench({ store, connections, webRoot, port: 0 });
 const browser = await chromium.launch({ channel: 'msedge', headless: true }), context = await browser.newContext({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce' });
 const page = await context.newPage(), errors = [], external = [], mutations = [], checks = [];
 const check = expect.configure({ timeout: 30000 });
 page.on('pageerror', error => errors.push(error.message)); page.on('console', event => { if (event.type() === 'error') errors.push(event.text()); });
 page.on('request', request => { const url = new URL(request.url()); if (url.hostname && url.hostname !== '127.0.0.1') external.push(request.url()); if (!['GET', 'HEAD'].includes(request.method())) mutations.push({ method: request.method(), path: url.pathname }); });
 const shot = async name => { await page.screenshot({ path: join(output, `${name}.png`), fullPage: false }); };
 const select = async (id, issue) => {
  await page.getByLabel('选择审读任务', { exact: true }).selectOption(id);
  await page.getByRole('button', { name: '议题核查', exact: true }).click();
  const article = page.locator(`[data-review-issue="${issue.issueId}"]`);
  await check(article).toBeVisible(); await article.getByRole('button', { name: '查看图片要求核查', exact: true }).click();
  return article.getByRole('region', { name: '图片要求与正文核查', exact: true });
 };
 const image = async card => {
  await card.getByRole('button', { name: '查看参考图', exact: true }).click();
  await check(card.getByRole('img')).toBeVisible();
  assert.equal(await card.getByRole('img').evaluate(element => element.complete && element.naturalWidth > 0), true);
 };
 try {
  await page.goto(app.url); await check(page).toHaveTitle('NovelCreater · 小说工作台');
  await openProject(page, project.title, 1);
  await projectSection(page, '整本审读');
  const card = await select(freshId, current.issue);
  await check(card).toContainText('这份核查对应当前稿本。');
  await check(card).toContainText(current.proof.requirement.author.reference.description);
  await check(card).toContainText('模型的视觉观察'); await check(card).toContainText('正文与图片要求相符');
  await check(card).toContainText('她穿着蓝色衣领的外套'); await check(card).toContainText('本项通过不等于整书完成');
  await image(card); await card.scrollIntoViewIfNeeded(); await shot('desktop-visual-current');
  checks.push('current manuscript evidence separates author instruction, model visual observation and exact blue prose');
  const old = await select(oldId, historical.issue);
  await check(old).toContainText('这份核查对应历史稿本'); await check(old).toContainText('正文与图片要求冲突');
  await check(old).toContainText('她穿着红色衣领的外套'); await image(old); await old.scrollIntoViewIfNeeded(); await shot('desktop-visual-history');
  checks.push('historical red manuscript remains paired with its exact picture and cannot claim current satisfaction');
  const summary = page.locator('.book-completion-repair > summary'); await summary.click();
  const directory = page.getByRole('region', { name: '修订目标目录与规划', exact: true });
  await directory.getByRole('button', { name: '查看完整修订目标', exact: true }).click();
  await directory.locator('[data-repair-target]').filter({ hasText: '衣领配色应符合图片要求' }).getByRole('button').click();
  const detail = directory.getByRole('region', { name: '修订目标详情', exact: true });
  await detail.getByRole('button', { name: '查看图片要求核查', exact: true }).click();
  await check(detail).toContainText('正文与图片要求冲突'); await check(detail).toContainText('这份核查对应历史稿本');
  await detail.getByRole('button', { name: '修改与核验', exact: true }).click();
  await check(detail).toContainText('核验'); await detail.scrollIntoViewIfNeeded(); await shot('desktop-visual-repair');
  checks.push('completed repair directory retains the original visual conflict while showing separate modification and verification history');
  await page.setViewportSize({ width: 390, height: 844 }); await summary.click();
  await old.scrollIntoViewIfNeeded(); await check(old.getByRole('img')).toBeVisible(); await shot('mobile-visual-history');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.equal(await old.evaluate(element => element.scrollWidth > element.clientWidth), false);
  const mobile = await select(freshId, current.issue); await check(mobile).toContainText('正文与图片要求相符'); await image(mobile);
  await mobile.scrollIntoViewIfNeeded(); await shot('mobile-visual-current');
  await mobile.locator('[data-visual-review]').scrollIntoViewIfNeeded(); await shot('mobile-visual-prose-evidence');
  checks.push('390px current and historical evidence remains readable with working exact-image previews and no horizontal overflow');
  const ref = current.proof.requirement.image.source, material = store.getMaterialVersion(project.id, ref);
  const changed = store.saveMaterial(project.id, { materialId: ref.materialId, expected: ref, filename: material.filename, title: '后来材料库的说明',
   sourceNote: material.sourceNote, format: material.format, encoding: material.encoding, purpose: material.purpose, selected: material.selected, hidden: material.hidden,
   imageReference: { ...material.imageReference, description: '后来改成绿色，仅供之后采用。' } });
  assert.equal(changed.version, ref.version + 1);
  await mobile.getByRole('button', { name: '收起参考图', exact: true }).click(); await image(mobile);
  await check(mobile).toContainText(`${material.title} · 版本 ${ref.version}`); await check(mobile).not.toContainText(changed.title);
  checks.push('later library version does not replace the frozen image version or author requirement in the evidence card');
  const after = JSON.parse(store.exportProjectBackup(project.id)); for (const table of guarded) assert.deepEqual(after.rows[table], before.rows[table], `${table}: browser inspection cannot create or alter authority/costs`);
  checks.push('all original requests, raw outputs, deliveries, ledger results, repair results and bills remain byte-for-byte unchanged by browsing');
  assert.deepEqual(errors, []); assert.deepEqual(external, []); assert.deepEqual(mutations, []); await check(page.locator('vite-error-overlay')).toHaveCount(0);
  const result = { passed: true, command: 'NOVEL_VISUAL_REVIEW_ARCHIVE=<genuine full-chain archive> npm --prefix web run test:book-review-ui',
   browser: browser.version(), channel: 'msedge', fallback: 'Browser plugin unavailable; existing project Playwright.', viewports: ['1536x1024', '390x844'],
   sourceArchive: filename, projectId: project.id, oldTaskId: oldId, freshTaskId: freshId, checks, errors, external, mutations, realModelCalls: 0, output };
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result));
 } catch (error) { await shot('failure'); await writeFile(join(output, 'failure.json'), JSON.stringify({ error: error.stack, errors, external, mutations }, null, 2)); throw error; }
 finally { await context.close(); await browser.close(); await app.close(); connections.close(); store.close(); }
}
