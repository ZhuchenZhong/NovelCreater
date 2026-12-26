import { chooseCatalogModel, openProject, projectSection, chooseChapter, globalPage } from './workspace-navigation.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import sharp from 'sharp';
import { NovelStore } from '../../dist/core/store.js';
import { ConnectionStore } from '../../dist/app/connection-store.js';
import { ImageConnectionStore } from '../../dist/app/image-connection-store.js';
import { startWorkbench } from '../../dist/app/server.js';
import { ChapterWorker } from '../../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { prepareImageMaterial } from '../../dist/materials/image-admission.js';
import { materialRef } from '../../dist/materials/domain.js';
import { ImageProviderClient } from '../../dist/agent/image-provider.js';
import { ChatGptConnectionStore } from '../../dist/app/chatgpt-connections.js';
import { CopilotConnectionStore } from '../../dist/app/copilot-connections.js';
import { ChatGptHost } from '../../dist/app/chatgpt-host.js';
import { CopilotHost } from '../../dist/app/copilot-host.js';
import { DomainError } from '../../dist/core/domain.js';
import { creationSubmission } from '../../test/helpers/creation-fixtures.mjs';

// Browser plugin unavailable: real Edge, compiled React, HTTP, SQLite and Pi
// transports. Only model answers and image pixels are scripted on loopback.
// The fixture proves workflow/data binding, not visual quality or account billing.
const output = await mkdtemp(join(tmpdir(), 'NovelCreater-image-studio-ui-'));
const secret = 'synthetic-image-studio-key', secrets = new Map();
const store = new NovelStore(join(output, 'novels.sqlite'));
const vault = {
  async protect(value, scope) { const id = randomUUID(); secrets.set(id, { value, scope }); return id; },
  async unprotect(id, scope) { const item = secrets.get(id); assert.equal(item.scope, scope); return item.value; },
};
const connections = new ConnectionStore(join(output, 'connections.sqlite'), { vault });
const chatgptConnections = new ChatGptConnectionStore(join(output, 'chatgpt-connections.sqlite'));
const copilotConnections = new CopilotConnectionStore(join(output, 'copilot-connections.sqlite'));
const chatgptAccounts = ['ready', 'welcome', 'signedout', 'plandoff'].map(name => ({ registrationId: `oaiapp_image_ui_${name}`, subject: `local-${name}`, email: null, name: `本地状态 ${name}`,
  signedIn: name !== 'signedout', needsSignIn: name === 'signedout', planEnabled: name !== 'plandoff', expiresAt: null }));
const copilotAccounts = ['a', 'b', 'c'].map((name, index) => ({ accountId: `copilot-${name.repeat(32)}`, githubId: String(index + 1), login: `local-image-${name}`, name: null,
  signedIn: index !== 2, needsSignIn: index === 2, expiresAt: null }));
const subscriptionCatalogReads = [];
const chatgptHost = new ChatGptHost({ async listAccounts() { return structuredClone(chatgptAccounts); }, close() {} }, chatgptConnections,
  async id => { subscriptionCatalogReads.push({ kind: 'chatgpt', id }); return [{ slug: 'local-chatgpt-image', displayName: '本地 ChatGPT 视觉模型' }]; });
const copilotHost = new CopilotHost({ async listAccounts() { return structuredClone(copilotAccounts); }, close() {} }, copilotConnections,
  async id => { subscriptionCatalogReads.push({ kind: 'copilot', id }); return [{ id: 'local-copilot-image', name: '本地 Copilot 目录模型', supportsVision: false }]; });
for (const account of chatgptAccounts.filter(item => !item.registrationId.endsWith('welcome'))) chatgptConnections.acknowledgeWelcome(account.registrationId);
copilotConnections.acknowledge(copilotAccounts[0].accountId); copilotConnections.acknowledge(copilotAccounts[2].accountId);
const chatgptReady = chatgptConnections.upsert({ displayName: 'ChatGPT 图片连接', registrationId: chatgptAccounts[0].registrationId, modelId: 'local-chatgpt-image', imageInput: true });
const chatgptWelcome = chatgptConnections.upsert({ displayName: 'ChatGPT 待确认', registrationId: chatgptAccounts[1].registrationId, modelId: 'local-chatgpt-image', imageInput: true });
const chatgptSignedOut = chatgptConnections.upsert({ displayName: 'ChatGPT 已登出', registrationId: chatgptAccounts[2].registrationId, modelId: 'local-chatgpt-image', imageInput: true });
const chatgptPlanOff = chatgptConnections.upsert({ displayName: 'ChatGPT 未启用套餐', registrationId: chatgptAccounts[3].registrationId, modelId: 'local-chatgpt-image', imageInput: true });
const chatgptNoVision = chatgptConnections.upsert({ displayName: 'ChatGPT 未声明图片能力', registrationId: chatgptAccounts[0].registrationId, modelId: 'local-chatgpt-image' });
const copilotReady = copilotConnections.upsert({ displayName: 'Copilot 图片候选', accountId: copilotAccounts[0].accountId, modelId: 'local-copilot-image' });
const copilotConsent = copilotConnections.upsert({ displayName: 'Copilot 待同意', accountId: copilotAccounts[1].accountId, modelId: 'local-copilot-image' });
const copilotSignedOut = copilotConnections.upsert({ displayName: 'Copilot 已登出', accountId: copilotAccounts[2].accountId, modelId: 'local-copilot-image' });
const imageConnections = new ImageConnectionStore(join(output, 'image-connections.sqlite'), { vault, client: new ImageProviderClient({ fetch: (input, options) => {
  const url = new URL(input); assert.equal(url.origin, 'https://openrouter.ai');
  return fetch(`http://127.0.0.1:${provider.address().port}${url.pathname}${url.search}`, options);
} }) });
const calls = [], providerErrors = [], checks = [], errors = [], warnings = [], external = [], screenshots = [], failedResponses = [];
const targetRequests = [];
const expectedLostStartConsole = [], expectedLostStartFailures = [];
let lostStartPath = null;
const catalogReads = [];
const repairIntent = '自动修改验收：按审图反馈修正光线，保留原始报告。';
const exhaustedIntent = '自动修改耗尽验收：连续审图不通过，停止绘图。';
const unavailableIntent = '无法判断验收：停止但不自动重绘。';
const legacyIntent = '旧任务验收：未授权自动修改，不能扩大权限。';
const feedbackMarker = 'AUTO_REPAIR_LIGHT_DIRECTION：窗户的光线方向与场景不一致。';
const reviewTurns = new Map();
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
let heldReview = null;
const raw = await sharp({ create: { width: 120, height: 180, channels: 3, background: '#284968' } }).png().toBuffer();
const parts = message => typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content ?? [];
const images = body => body.messages.flatMap(parts).filter(part => part.type === 'image_url').map(part => Buffer.from(part.image_url.url.split(',')[1], 'base64'));
function metadata(body) {
  for (const message of body.messages) for (const part of parts(message)) {
    if (part.type === 'text' && part.text.startsWith('以下是宿主冻结')) return JSON.parse(part.text.slice(part.text.indexOf('\n') + 1));
  }
  throw Error('Missing frozen image context');
}
function toolResults(body) {
  return body.messages.filter(message => message.role === 'tool').flatMap(message => parts(message).flatMap(part => {
    if (part.type !== 'text') return [];
    // Completions serializes consecutive text parts into one tool message. The
    // retired image observation follows the unchanged JSON receipt on a new line.
    return part.text.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  }));
}
function tool(response, name, args, index) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const base = { id: `completion-${index}`, object: 'chat.completion.chunk', created: 1, model: 'fixture-director' };
  const event = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
  event({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] });
  event({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  event({ ...base, choices: [], usage: { prompt_tokens: 31, completion_tokens: 17, total_tokens: 48 } });
  response.end('data: [DONE]\n\n');
}
const provider = createServer((request, response) => { void (async () => {
  try {
    if (request.method === 'GET') {
      assert.equal(request.headers.authorization, `Bearer ${secret}`); catalogReads.push(request.url);
      const parameters = { n: { type: 'range', min: 1, max: 1 }, input_references: { type: 'range', min: 0, max: 2 }, aspect_ratio: { type: 'enum', values: ['2:3', '1:1'] } };
      response.writeHead(200, { 'Content-Type': 'application/json' });
      if (request.url === '/api/v1/images/models') response.end(JSON.stringify({ data: [{ id: 'fixture/image', name: '目录图片模型', architecture: { input_modalities: ['text', 'image'], output_modalities: ['image'] }, supported_parameters: parameters, supports_streaming: false }] }));
      else { assert.equal(request.url, '/api/v1/images/models/fixture/image/endpoints'); response.end('{"id":"fixture/image","endpoints":[{"provider_name":"目录绘图端点","provider_tag":"fixture","supported_parameters":' + JSON.stringify(parameters) + ',"supports_streaming":false,"pricing":[{"billable":"output_image","unit":"image","cost_usd":0.040000000000000001}]}]}'); }
      return;
    }
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()), index = calls.length;
    calls.push({ path: request.url, body }); assert.equal(request.headers.authorization, `Bearer ${secret}`);
    if (request.url.startsWith('/v1/images/')) {
      assert.equal(body.n ?? 1, 1);
      if (request.url.endsWith('/edits')) {
        assert.equal(body.images.length, 2);
        for (const [i, image] of body.images.entries()) assert.deepEqual(Buffer.from(image.image_url.split(',')[1], 'base64'), referenceViews[i]);
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ data: [{ b64_json: raw.toString('base64') }], usage: { input_tokens: 4, output_tokens: 9, total_tokens: 13 } })); return;
    }
    assert.equal(request.url, '/v1/chat/completions');
    const value = metadata(body);
    if (body.tools.some(item => item.function.name === 'submit_image_review')) {
      assert.deepEqual(images(body), [Buffer.from(store.getImageOutputBytes(value.context.target.projectId, value.outputId, 'view').data)]);
      if (heldReview && !heldReview.used) { heldReview.used = true; heldReview.started.resolve(); await heldReview.release.promise; if (response.destroyed) return; }
      const count = (reviewTurns.get(value.context.intent) ?? 0) + 1; reviewTurns.set(value.context.intent, count);
      const failed = value.context.intent === exhaustedIntent || value.context.intent === legacyIntent || value.context.intent === repairIntent && count === 1;
      const status = value.context.intent === unavailableIntent ? 'unavailable' : failed ? 'fail' : 'pass';
      tool(response, 'submit_image_review', { version: 'image-review-v1', status, summary: failed ? feedbackMarker : status === 'unavailable' ? '夹具暂时无法判定画面，不能触发重绘。' : '循环回送审图夹具：图像字节与输出版本一致。不是审美质量评价。',
        issues: failed ? [{ code: 'WRONG_LIGHT', severity: 'major', message: feedbackMarker }] : [] }, index); return;
    }
    if (value.repair) {
      assert.equal(value.repair.review.payload.status, 'fail'); assert.equal(value.repair.review.payload.issues[0].message, feedbackMarker);
      assert.equal(value.repair.review.outputId, value.repair.output.id);
      assert.equal(value.repair.previousBrief.hash, value.repair.review.briefHash);
      assert.deepEqual(images(body), [Buffer.from(store.getImageOutputBytes(value.context.target.projectId, value.repair.output.id, 'view').data)]);
      assert.equal(value.references.length, 0, 'The repair fixture intentionally has no original references; the failed image remains attached.');
      assert.ok(!value.context.sources.some(source => source.id === value.repair.output.id), 'Failed pixels are feedback, never a new canon source.');
    }
    const results = toolResults(body), reads = results.filter(result => result.source && Object.hasOwn(result, 'intent'));
    const next = value.references.find(ref => !reads.some(read => read.source.id === ref.source.id));
    if (next) {
      const previous = reads.at(-1);
      if (previous) {
        assert.deepEqual(images(body), [referenceViews[reads.length - 1]]);
        assert.deepEqual(previous.intent, referenceIntents[reads.length - 1]);
      }
      tool(response, 'read_reference', { id: next.source.id, ...(previous ? { previousObservation: { sourceId: previous.source.id, observation: '观察一：深蓝背景中有暖色斜线，适合参考渡口雨光；人物身份无法确认。' } } : {}) }, index); return;
    }
    if (reads.length === 2) {
      assert.deepEqual(images(body), [referenceViews[1]], 'Only the latest reference pixels should remain in the final API request.');
      assert.ok(JSON.stringify(body).includes('观察一：深蓝背景中有暖色斜线'), 'Earlier visual observations must survive pixel retirement.');
      assert.deepEqual(reads[1].intent, referenceIntents[1]);
    }
    const selected = results.find(result => result.scene);
    if (value.context.target.kind === 'chapter' && !selected) { tool(response, 'select_scene', { start: 0, end: 6 }, index); return; }
    const cover = value.context.target.kind === 'cover';
    assert.equal(value.context.text.includes('AUTHOR_SECRET_'), false); assert.equal(value.context.text.includes('FUTURE_ENDING_'), false);
    tool(response, 'submit_image_brief', { version: 'image-brief-v1', purpose: cover ? '封面底图' : '章节插图', composition: '雨后的渡口与蓝窗', prompt: value.repair ? '修正后的窗边光线：保持原场景，从左侧窗户照入。' : '深蓝渡口的暖色灯影，不绘制书名或作者文字。',
      required: value.context.requirements, excluded: ['书名文字', '未来剧情'], sourceUses: value.context.sources.map(source => ({ id: source.id, hash: source.hash, rationale: '参考已读取的确切内容；蓝色背景与暖光形成对照。' })),
      references: value.references.map(ref => ({ id: ref.source.id, hash: ref.source.hash, purpose: ref.source.purpose })), scene: cover ? null : selected.scene,
      output: { aspectRatio: value.outputOptions.aspectRatios[0], leaveTitleSpace: cover } }, index);
  } catch (error) { providerErrors.push(error); if (!response.headersSent) response.writeHead(500); response.end('fixture assertion failed'); }
})(); });
provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;
const director = await connections.upsert({ displayName: '本机视觉夹具', apiKey: secret, profile: { protocol: 'openai-completions', baseUrl, modelId: 'fixture-director', imageInput: true, contextWindow: 32768, maxOutputTokens: 4096 } });
await connections.upsert({ displayName: '不支持图片的文字模型', apiKey: secret, profile: { protocol: 'openai-completions', baseUrl, modelId: 'text-only', imageInput: false } });
const drawing = await imageConnections.upsertCustom({ displayName: '本机绘图夹具', apiKey: secret, baseUrl, modelId: 'fixture-paint', capabilities: { operations: ['generate', 'reference-edit'], supportsStreaming: false,
  parameters: { n: { type: 'range', min: 1, max: 1 }, size: { type: 'enum', values: ['1024x1536'] }, input_references: { type: 'range', min: 0, max: 2 } } } });
const project = store.createProject({ title: '雨后的渡口与蓝窗', brief: '原创界面机制夹具：分开正式插图、待发布插图与封面底图。', genres: ['悬疑', '关系'] });
const writing = store.createJob(project.id, 2, { connectionId: 'fixture' });
class SeedFixture extends FixtureProvider {
  async design(context, signal) { signal.throwIfAborted(); return creationSubmission(context); }
}
await new ChapterWorker(store, new SeedFixture()).run(project.id, writing.id);
assert.equal(store.getJob(project.id, writing.id).status, 'completed');
assert.equal(store.getProjectCreation(project.id).status, 'ready');
assert.ok(JSON.stringify(store.getProjectCreation(project.id)).includes('AUTHOR_SECRET_'));
assert.ok(JSON.stringify(store.getProjectCreation(project.id)).includes('FUTURE_ENDING_'));
const original = store.getAcceptedChapter(project.id, 1);
const revision = store.createRevisionJob(project.id, { chapter: 1, expectedCandidateId: original.candidateId, instruction: '把雨后光线写得更清楚。', connectionId: 'fixture' });
class PendingFixture extends FixtureProvider {
  async replan(context, signal) {
    if (context.chapter === 2) { store.pauseJob(project.id, revision.id); throw Error('Fixture pauses between staged chapters.'); }
    return super.replan(context, signal);
  }
}
await new ChapterWorker(store, new PendingFixture()).run(project.id, revision.id);
assert.equal(store.getJob(project.id, revision.id).status, 'paused');
const pending = store.getJobAcceptedChapter(project.id, revision.id, 1); assert.notEqual(pending.candidateId, original.candidateId);
const referenceIntents = [
  { target: 'scene', description: '只参考雨后渡口的光线，不引入新人物。', focus: ['蓝色阴影', '暖色灯光'] },
  { target: 'item', description: '参考铜钥匙的磨损，不改变正文中的归属。', focus: ['金属缺口'] },
];
const materials = [], referenceViews = [];
for (const [i, intent] of referenceIntents.entries()) {
  const bytes = await sharp({ create: { width: 90 + i * 30, height: 120, channels: 3, background: i ? '#af7737' : '#284968' } }).png().toBuffer();
  const material = store.savePreparedImageMaterial(project.id, { filename: `${i ? '铜钥匙' : '雨后渡口'}.png`, title: i ? '铜钥匙' : '雨后渡口', sourceNote: '原创合成像素夹具', format: 'png', encoding: 'binary', purpose: 'idea', selected: false, hidden: false,
    rawBase64: bytes.toString('base64'), imageReference: intent }, await prepareImageMaterial(project.id, store.getRestorationState(project.id).generation, bytes, 'png'));
  materials.push(material); referenceViews.push(Buffer.from(store.getMaterialImageBytes(project.id, materialRef(material))));
}
const other = store.createProject({ title: '没有图片的另一本小说', brief: '验证项目切换不串图。', genres: ['现实'] });
const backup = join(output, 'before-image-tasks.novelbackup');
await store.exportProjectBackupFile(project.id, backup, { scratchDirectory: output });
const app = await startWorkbench({ store, connections, imageConnections, webRoot: fileURLToPath(new URL('../dist', import.meta.url)), port: 0, allowFixture: true,
  chatgpt: { host: chatgptHost, async createSession() { assert.fail('Image UI must not start a writing session.'); },
    async createImageDirector() { assert.fail('This browser fixture checks ChatGPT selection, not subscription inference.'); } },
  copilot: { host: copilotHost, async createSession() { assert.fail('Image UI must not start a writing session.'); },
    async createImageDirector(expected, _hooks, signal) {
      assert.deepEqual(expected, copilotConnections.get(expected.id));
      const models = await copilotHost.models(expected.profile.accountId, signal);
      const model = models.find(item => item.id === expected.profile.modelId); assert(model);
      if (model.supportsVision !== true) throw new DomainError('IMAGE_DIRECTOR_VISION_REQUIRED', 'Fixture catalog does not grant visual input.');
      assert.fail('The local negative catalog must stop before any subscription model invocation.');
    } } });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1536, height: 1024 }, reducedMotion: 'reduce', acceptDownloads: true });
function observePage(surface) {
  surface.on('pageerror', error => errors.push(error.message));
  surface.on('console', event => {
    if (event.type() === 'error') {
      const location = event.location(), value = { message: event.text(), location };
      if (lostStartPath && location.url.endsWith(lostStartPath) && /net::ERR_FAILED/u.test(event.text()) && !expectedLostStartConsole.length) expectedLostStartConsole.push(value);
      else errors.push(value);
    }
    if (event.type() === 'warning') warnings.push(event.text());
  });
  surface.on('request', request => { const url = new URL(request.url()); if (['http:', 'https:'].includes(url.protocol) && url.hostname !== '127.0.0.1') external.push(request.url()); if (url.pathname.endsWith('/image-target')) targetRequests.push(url.pathname); });
  surface.on('response', response => { if (response.status() >= 400) failedResponses.push({ status: response.status(), url: response.url(), method: response.request().method() }); });
  surface.on('requestfailed', request => { if (lostStartPath && request.method() === 'POST' && new URL(request.url()).pathname === lostStartPath) expectedLostStartFailures.push(request.failure()?.errorText); });
}
observePage(page);
await page.addInitScript(() => {
  const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
  window.__imageUrls = { created: [], revoked: [] };
  URL.createObjectURL = value => { const url = create(value); window.__imageUrls.created.push(url); return url; };
  URL.revokeObjectURL = url => { window.__imageUrls.revoked.push(url); revoke(url); };
});
const studio = () => page.getByRole('region', { name: '封面与插图', exact: true });
const form = () => studio().getByRole('form', { name: '图片创作', exact: true });
const detail = () => studio().getByRole('region', { name: '图片任务详情', exact: true });
const gallery = () => studio().getByRole('region', { name: '项目图片历史', exact: true });
async function shot(name) {
  const path = join(output, `${name}.png`), viewport = join(output, `${name}-viewport.png`);
  await page.screenshot({ path, fullPage: true }); await page.screenshot({ path: viewport }); screenshots.push(path, viewport);
}
async function target(match) {
  const select = form().getByRole('combobox', { name: '配图位置', exact: true });
  const choices = await select.locator('option').evaluateAll(nodes => nodes.map(node => ({ value: node.value, text: node.textContent })));
  const chosen = choices.find(option => match(option.text)); assert.ok(chosen, JSON.stringify(choices));
  if (await select.inputValue() !== chosen.value) await select.selectOption(chosen.value); return chosen;
}
async function settings(scope = form(), directorId = director.id) {
  await scope.getByRole('combobox', { name: '构图与审图模型', exact: true }).selectOption(directorId);
  await scope.getByRole('combobox', { name: '绘图连接', exact: true }).selectOption(drawing.id);
  await scope.getByRole('combobox', { name: '图片尺寸或比例', exact: true }).selectOption('size=1024x1536');
}
async function newTask(match, intent, references = false, options = {}) {
  await studio().getByRole('button', { name: '新的配图', exact: true }).click(); await target(match);
  await form().getByLabel('图片想法', { exact: true }).fill(intent); await settings(form(), options.directorId);
  await form().getByLabel('审图通过后自动采用', { exact: true }).setChecked(options.autoAdopt === true);
  if (options.revisions !== undefined) await form().getByRole('combobox', { name: '最多自动修改', exact: true }).selectOption(String(options.revisions));
  const choices = form().getByRole('region', { name: '参考图片', exact: true }).getByRole('checkbox');
  await expect(choices).toHaveCount(materials.length); for (const checkbox of await choices.all()) await checkbox.uncheck();
  if (references) for (const material of materials) await form().getByRole('region', { name: '参考图片', exact: true }).getByRole('checkbox', { name: `${material.title} · 版本 ${material.version}`, exact: false }).check();
  const count = store.listImageTasks(project.id).length;
  await form().getByRole('button', { name: '开始生成', exact: true }).click();
  await expect.poll(() => store.listImageTasks(project.id).length).toBe(count + 1);
  return store.listImageTasks(project.id).at(-1);
}
async function ready(task) {
  await expect.poll(() => ({ status: store.getImageTask(project.id, task.id).status, active: app.imageRunner.isActive(task.id) }), { timeout: 20000 }).toEqual({ status: 'paused', active: false });
  if (providerErrors.length) throw providerErrors[0];
  assert.equal(store.getImageTask(project.id, task.id).reason, 'awaiting-image-adoption');
  await expect(detail().getByRole('button', { name: '采用这张图片', exact: true })).toBeEnabled();
  return store.getImageTaskHistory(project.id, task.id);
}
async function adopt(task) {
  const count = calls.length; await detail().getByRole('button', { name: '采用这张图片', exact: true }).click();
  await expect.poll(() => store.getImageTask(project.id, task.id).status).toBe('completed');
  assert.equal(calls.length, count); return store.getImageBinding(project.id, task.targetKey);
}
async function download(button, filename) {
  const pending = page.waitForEvent('download'); await button.click(); const event = await pending, path = join(output, filename); await event.saveAs(path); assert.deepEqual(await readFile(path), raw);
}
try {
  await page.goto(app.url); await expect(page).toHaveTitle('NovelCreater · 小说工作台');
  assert.equal(new URL(page.url()).origin, new URL(app.url).origin);
  await openProject(page, project.title, 2);
  await projectSection(page, '封面与插图'); await expect(studio()).toBeVisible();
  await expect(form().getByRole('combobox', { name: '配图位置', exact: true }).locator('option')).toHaveCount(4);
  await expect(form().getByRole('combobox', { name: '最多自动修改', exact: true })).toHaveValue('2');
  await expect(form()).toContainText('本次最多绘制 3 张');
  assert.equal((await form().getByRole('combobox', { name: '构图与审图模型', exact: true }).locator('option').allTextContents()).some(text => text.includes('不支持图片的文字模型')), false);
  const directorSelect = form().getByRole('combobox', { name: '构图与审图模型', exact: true });
  const directorOption = id => directorSelect.locator(`option[value="${id}"]`);
  await expect(directorOption(chatgptReady.id)).toHaveJSProperty('disabled', false); await expect(directorOption(copilotReady.id)).toHaveJSProperty('disabled', false);
  await expect(directorOption(chatgptNoVision.id)).toHaveCount(0);
  for (const connection of [chatgptWelcome, chatgptSignedOut, chatgptPlanOff, copilotConsent, copilotSignedOut]) await expect(directorOption(connection.id)).toHaveJSProperty('disabled', true);
  await expect(directorOption(chatgptWelcome.id)).toContainText('需要确认套餐用量说明');
  await expect(directorOption(copilotConsent.id)).toContainText('需要确认实验性订阅用量');
  await directorSelect.selectOption(chatgptReady.id); await expect(form()).toContainText('此连接已明确声明支持图片输入');
  await expect(form()).toContainText('订阅用量单列，不换算成 API 美元费用');
  await directorSelect.selectOption(copilotReady.id); await expect(form()).toContainText('运行前由本机宿主读取账号的最新模型目录并确认视觉支持');
  assert.equal(calls.length, 0); assert.deepEqual(subscriptionCatalogReads, [], 'Browsing saved connections must not invoke a model or its fresh model catalog.');
  await directorSelect.scrollIntoViewIfNeeded(); await shot('13-subscription-directors');
  await page.setViewportSize({ width: 390, height: 844 }); await directorSelect.scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await shot('14-mobile-subscription-directors');
  await page.setViewportSize({ width: 1536, height: 1024 });
  chatgptAccounts[0].signedIn = false; chatgptAccounts[0].needsSignIn = true;
  await studio().getByRole('button', { name: '刷新图片工作台', exact: true }).click();
  await expect(directorOption(chatgptReady.id)).toHaveJSProperty('disabled', true); await expect(directorOption(chatgptReady.id)).toContainText('需要重新登录 ChatGPT');
  chatgptAccounts[0].signedIn = true; chatgptAccounts[0].needsSignIn = false;
  await studio().getByRole('button', { name: '刷新图片工作台', exact: true }).click(); await expect(directorOption(chatgptReady.id)).toHaveJSProperty('disabled', false);
  checks.push('The real saved connection list and public account routes expose API, explicitly image-enabled ChatGPT and experimental Copilot choices. Missing vision declarations, welcome/consent, plan access and signed-out states are accurately disabled; refresh reflects changed account state. Desktop/mobile show cumulative request and separate subscription/drawing cost boundaries, with zero model or fresh-catalog calls while browsing. Account states are local fixtures, not a real OAuth account test.');
  await shot('01-desktop-new-illustration');
  const first = await newTask(text => text.includes('正式') && /第\s*1\s*章/u.test(text), '参考雨光与铜钥匙，只画第一章已经出现的内容。', true);
  const firstHistory = await ready(first); assert.equal(first.target.candidateId, original.candidateId);
  assert.deepEqual(firstHistory.requestCounts, { brief: 4, generate: 1, review: 1 });
  assert.equal(firstHistory.outputs.length, 1); assert.equal(firstHistory.reviews[0].payload.status, 'pass');
  assert.equal(firstHistory.briefs[0].payload.scene.candidateId, original.candidateId);
  assert.deepEqual(first.context.references.map(ref => ref.source), materials.map(materialRef));
  await expect.poll(() => detail().getByRole('img').first().evaluate(node => node.complete && node.naturalWidth > 0)).toBe(true);
  await download(detail().getByRole('button', { name: '下载原图', exact: true }).first(), 'official-original.png');
  await shot('02-desktop-reviewed-image');
  const binding = await adopt(first); assert.equal(binding.outputId, firstHistory.outputs[0].id);
  checks.push('Two exact material references pass through actual Pi tool rounds; earlier pixels become source-linked visual observations. Scene selection, Images edit, exact-pixel review, preview, byte-exact download and manual adoption use the official chapter version.');

  await chooseChapter(page, 1);
  const artwork = page.getByRole('complementary', { name: '本章采用插图', exact: true });
  await expect(artwork.getByRole('img', { name: '本章采用插图', exact: true })).toBeVisible();
  await download(artwork.getByRole('button', { name: '下载原图', exact: true }), 'reader-original.png');
  await page.getByRole('button', { name: '为本章配图', exact: true }).click();
  await expect(form().getByRole('combobox', { name: '配图位置', exact: true })).toHaveValue(original.candidateId);
  await studio().getByRole('button', { name: '图片任务', exact: true }).click();
  await studio().locator(`[data-image-task-id="${first.id}"]`).click();
  await expect(detail().getByRole('heading', { name: '第 1 章 · 正式稿插图', exact: true })).toBeVisible();
  checks.push('The manuscript reader shows and downloads its exact adopted artwork; the chapter toolbar opens image creation already bound to that candidate.');

  await detail().getByRole('button', { name: '查看本次费用', exact: true }).click();
  await expect(page.getByRole('heading', { name: '用量与费用', exact: true })).toBeVisible();
  const filter = page.getByRole('form', { name: '费用筛选', exact: true });
  await expect(filter.getByRole('combobox', { name: '小说', exact: true })).toHaveValue(project.id);
  await expect(page.locator('.billing-request-list .billing-request-row')).toHaveCount(6);
  assert.equal(store.listBillingRequests({ imageTaskId: first.id }).summary.totalRequests, 6);
  await shot('03-image-request-costs');
  await openProject(page, project.title, 2);
  await projectSection(page, '封面与插图');
  checks.push('The image-task cost shortcut opens the selected novel and its six real local request ledger records; unsupported text-only director models are not selectable.');

  heldReview = { started: deferred(), release: deferred(), used: false };
  const cover = await newTask(text => text.includes('封面'), '为中文书名留白，保留渡口的冷暖光影。');
  await expect.poll(() => heldReview.used, { timeout: 20000 }).toBe(true);
  await expect(detail().getByRole('button', { name: '暂停任务', exact: true })).toBeEnabled();
  await detail().getByRole('button', { name: '暂停任务', exact: true }).click(); heldReview.release.resolve();
  await expect.poll(() => app.imageRunner.isActive(cover.id), { timeout: 10000 }).toBe(false);
  assert.equal(store.getImageTask(project.id, cover.id).status, 'paused');
  const beforeResume = store.getImageTaskHistory(project.id, cover.id), draws = calls.filter(call => call.path.startsWith('/v1/images/')).length;
  assert.equal(beforeResume.outputs.length, 1); assert.equal(beforeResume.reviews.length, 0); assert.equal(beforeResume.openRequests.length, 0);
  await settings(detail()); await detail().getByRole('button', { name: '继续任务', exact: true }).click();
  const coverHistory = await ready(cover);
  assert.equal(calls.filter(call => call.path.startsWith('/v1/images/')).length, draws);
  assert.deepEqual(coverHistory.outputs, beforeResume.outputs); assert.equal(coverHistory.briefs[0].payload.scene, null); assert.equal(coverHistory.briefs[0].payload.output.leaveTitleSpace, true);
  await adopt(cover); await shot('04-resumed-cover');
  checks.push('A real in-flight review is paused after original image persistence; resume reuses the saved brief and pixels without another generation request, completes a new review, and adopts the cover base with explicit title space.');

  const staged = await newTask(text => /待发布|修订|私稿/u.test(text) && /第\s*1\s*章/u.test(text), '配合待发布版本，在发布前保留独立插图。');
  const stagedHistory = await ready(staged); assert.equal(staged.target.visibility, 'private'); assert.equal(staged.target.candidateId, pending.candidateId);
  assert.equal(staged.target.revisionJobId, revision.id); await adopt(staged);
  assert.equal(store.getImageBinding(project.id, first.targetKey).outputId, binding.outputId);
  assert.notEqual(stagedHistory.outputs[0].id, binding.outputId);
  checks.push('Pending revision artwork targets its exact staged candidate and revision job; adopting it does not replace the official chapter image.');

  await studio().getByRole('button', { name: '新的配图', exact: true }).click();
  await target(text => text.includes('正式') && /第\s*1\s*章/u.test(text)); await settings();
  await form().getByLabel('图片想法', { exact: true }).fill('这份尚未提交的表单绑定当前正式章。');
  await expect(form().getByRole('button', { name: '开始生成', exact: true })).toBeEnabled();
  const identityPage = await browser.newPage({ viewport: { width: 1536, height: 960 } }); observePage(identityPage);
  await identityPage.goto(app.url);
  await openProject(identityPage, project.title, 2);
  await projectSection(identityPage, '封面与插图');
  const identityForm = identityPage.getByRole('form', { name: '图片创作', exact: true });
  await identityForm.getByRole('combobox', { name: '配图位置', exact: true }).selectOption(pending.candidateId);
  await expect(identityForm).toContainText('已选择第 1 章 · 已复核私稿插图');
  const requestsBeforePublication = calls.length;
  store.resumeJob(project.id, revision.id); await new ChapterWorker(store, new FixtureProvider()).run(project.id, revision.id);
  assert.equal(store.getJob(project.id, revision.id).status, 'completed');
  assert.notEqual(store.getAcceptedChapter(project.id, 1).candidateId, original.candidateId);
  await expect(form().getByText('此前选择的稿件已换版或不再可用，请重新选择配图位置。', { exact: true })).toBeVisible({ timeout: 10000 });
  await expect(form().getByRole('button', { name: '开始生成', exact: true })).toBeDisabled();
  await expect(identityForm.getByRole('combobox', { name: '配图位置', exact: true })).toHaveValue(pending.candidateId);
  await expect(identityForm).toContainText('已选择第 1 章 · 正式稿插图', { timeout: 10000 });
  await identityPage.close();
  assert.equal(calls.length, requestsBeforePublication); assert.equal(store.listImageTasks(project.id).length, 3);
  await chooseChapter(page, 1);
  await expect(page.locator('.reading-pane .prose')).toHaveText(store.getAcceptedChapter(project.id, 1).text);
  await expect(page.getByRole('complementary', { name: '本章采用插图', exact: true })).toHaveCount(0);
  await projectSection(page, '封面与插图');
  checks.push('Publishing a real revision while image creation is open invalidates an older official selection without a request. A second open page re-resolves the same candidate ID from staged to official. The new manuscript does not display artwork adopted for its earlier candidate.');

  await studio().getByRole('button', { name: '图片历史', exact: true }).click();
  await expect(gallery().locator('article[data-output-id]')).toHaveCount(3);
  await gallery().locator('article[data-output-id]').first().getByRole('button', { name: '查看图片', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 }); await gallery().scrollIntoViewIfNeeded();
  await page.getByRole('button', { name: '展开章节目录', exact: true }).click();
  const tabs = page.getByRole('navigation', { name: '小说内容', exact: true });
  await expect(tabs).toBeVisible();
  await expect(tabs.getByRole('button')).toHaveText(['稿件', '资料']);
  const tabSizes = await tabs.getByRole('button').evaluateAll(nodes => nodes.map(node => ({ text: node.textContent, height: node.getBoundingClientRect().height })));
  assert.ok(tabSizes.every(item => item.height <= 56), `Mobile tabs must remain horizontal readable words: ${JSON.stringify(tabSizes)}`);
  assert.equal(await tabs.evaluate(node => node.scrollWidth <= node.clientWidth), true, 'Both mobile navigation buttons fit inside the chapter drawer.');
  await page.getByRole('button', { name: '收起章节与资料', exact: true }).click();
  assert.equal(await page.locator('.skip-link').evaluate(node => {
    const rect = node.getBoundingClientRect(), style = getComputedStyle(node);
    return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth;
  }), false, 'The skip link must stay outside the visible mobile viewport until keyboard focus.');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await shot('05-mobile-history');
  await gallery().locator('article[data-output-id]').first().getByRole('img').scrollIntoViewIfNeeded();
  const bounds = await gallery().locator('article[data-output-id]').first().getByRole('img').boundingBox(); assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 391);
  await page.setViewportSize({ width: 1536, height: 1024 });
  await openProject(page, other.title, 0);
  await projectSection(page, '封面与插图');
  await expect(form().getByRole('button', { name: '开始生成', exact: true })).toBeDisabled();
  await expect(form()).toContainText('开书');
  assert.equal(targetRequests.some(path => path === `/api/projects/${other.id}/image-target`), false, 'A novel with no approved design must not make a known-invalid cover request.');
  await studio().getByRole('button', { name: '图片历史', exact: true }).click();
  await expect(gallery().locator('article[data-output-id]')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__imageUrls.created.filter(url => !window.__imageUrls.revoked.includes(url)).length)).toBe(0);
  checks.push('390px history stays within the viewport, novel tabs remain readable in a horizontal scroller and the unfocused skip link stays hidden. Changing projects clears the old gallery and preview blobs; a novel without an approved design makes no invalid cover request.');

  const bills = store.listBillingRequests({ projectId: project.id }).summary.totalRequests;
  app.imageRunner.assertProjectIdle(project.id);
  await store.restoreProjectBackupFile(backup, { mode: 'replace', expectedProjectFingerprint: store.getRestoration(project.id).fingerprint }, { scratchDirectory: output });
  assert.equal(store.listImageTasks(project.id).length, 0); assert.equal(store.listImageOutputs(project.id).items.length, 3);
  assert.equal(store.listBillingRequests({ projectId: project.id }).summary.totalRequests, bills);
  await page.reload(); await openProject(page, project.title, 2);
  await projectSection(page, '封面与插图'); await studio().getByRole('button', { name: '图片历史', exact: true }).click();
  await expect(gallery().locator('article[data-output-id]')).toHaveCount(3);
  await gallery().locator(`[data-output-id="${firstHistory.outputs[0].id}"]`).getByRole('button', { name: '查看图片', exact: true }).click();
  await download(gallery().locator(`[data-output-id="${firstHistory.outputs[0].id}"]`).getByRole('button', { name: '下载原图', exact: true }), 'retained-after-restore.png');
  await shot('06-restored-paid-history');
  checks.push('Replacing the novel from a real backup removes later image tasks while preserving all three received originals and request costs. The restored gallery still downloads the exact paid image bytes.');

  await globalPage(page, '模型连接');
  await page.getByRole('dialog', { name: '开始使用 ChatGPT 套餐', exact: true }).getByRole('button', { name: '继续选择模型', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '开始使用 ChatGPT 套餐', exact: true })).toHaveCount(0);
  const settingsRegion = page.getByRole('region', { name: '绘图连接', exact: true });
  await settingsRegion.getByRole('button', { name: '添加绘图连接', exact: true }).click();
  await settingsRegion.getByRole('combobox', { name: '绘图服务类型', exact: true }).selectOption('custom');
  let custom = settingsRegion.getByRole('form', { name: '自定义绘图连接设置', exact: true });
  await custom.getByLabel('绘图连接名称', { exact: true }).fill('界面保存的绘图连接');
  await custom.getByLabel('图片接口地址', { exact: true }).fill(baseUrl);
  await custom.getByLabel('图片模型名称', { exact: true }).fill('ui-image-model');
  await custom.getByLabel('图片 API key', { exact: true }).fill(secret);
  await custom.getByLabel('支持的图片尺寸', { exact: true }).fill('1024x1536, 1024x1024');
  await custom.getByLabel('支持参考图绘制', { exact: true }).check();
  await custom.getByLabel('参考图数量上限', { exact: true }).fill('2');
  await custom.getByRole('button', { name: '保存自定义绘图连接', exact: true }).click();
  await expect(settingsRegion.getByRole('button', { name: '编辑绘图连接 界面保存的绘图连接', exact: true })).toBeVisible();
  const saved = imageConnections.list().find(item => item.displayName === '界面保存的绘图连接'); assert.ok(saved);
  assert.deepEqual(saved.profile.endpoint.parameters.size.values, ['1024x1536', '1024x1024']); assert.equal(saved.profile.endpoint.parameters.input_references.max, 2);
  await settingsRegion.getByRole('button', { name: '编辑绘图连接 界面保存的绘图连接', exact: true }).click();
  custom = settingsRegion.getByRole('form', { name: '自定义绘图连接设置', exact: true }); await expect(custom.getByLabel('图片 API key', { exact: true })).toHaveValue('');
  await custom.getByLabel('绘图连接名称', { exact: true }).fill('改名后保留密钥');
  await custom.getByRole('button', { name: '保存自定义绘图连接', exact: true }).click();
  await expect(settingsRegion.getByRole('button', { name: '编辑绘图连接 改名后保留密钥', exact: true })).toBeVisible();
  assert.equal(imageConnections.get(saved.id).revision, 2); assert.equal(await imageConnections.credentialReader(saved.id, 2)(), secret);
  await settingsRegion.getByRole('button', { name: '删除绘图连接 改名后保留密钥', exact: true }).click();
  await settingsRegion.getByRole('button', { name: '确认删除绘图连接', exact: true }).click();
  await expect(settingsRegion.getByRole('button', { name: '编辑绘图连接 改名后保留密钥', exact: true })).toHaveCount(0);
  assert.equal(imageConnections.list().some(item => item.id === saved.id), false);
  checks.push('Custom drawing connection UI stores explicit size/reference capabilities, edits a name with blank secret input while preserving the credential, and deletes only that connection.');

  await settingsRegion.getByRole('button', { name: '添加绘图连接', exact: true }).click();
  await expect(settingsRegion.getByRole('combobox', { name: '绘图服务类型', exact: true })).toHaveValue('openrouter');
  const router = () => settingsRegion.getByRole('form', { name: 'OpenRouter 绘图连接设置', exact: true });
  await router().getByLabel('OpenRouter 图片 API key', { exact: true }).fill(secret);
  await router().getByLabel('OpenRouter 图片 API key', { exact: true }).press('Tab');
  await expect(router().getByRole('combobox', { name: '图片模型', exact: true })).toBeEnabled();
  await chooseCatalogModel(page, '图片模型', 'fixture/image');
  await expect(router().getByRole('combobox', { name: '绘图端点', exact: true })).toBeEnabled(); await router().getByRole('combobox', { name: '绘图端点', exact: true }).selectOption('fixture');
  await router().getByLabel('绘图连接名称 可选', { exact: true }).fill('我的 OpenRouter 图片');
  await page.setViewportSize({ width: 390, height: 844 }); await router().scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await shot('07-mobile-image-connections');
  await router().getByRole('button', { name: '保存 OpenRouter 绘图连接', exact: true }).click();
  await expect(settingsRegion.getByRole('button', { name: '编辑绘图连接 我的 OpenRouter 图片', exact: true })).toBeVisible();
  const routerSaved = imageConnections.list().find(item => item.displayName === '我的 OpenRouter 图片'); assert.ok(routerSaved);
  assert.equal(routerSaved.profile.baseUrl, 'https://openrouter.ai/api/v1'); assert.equal(routerSaved.profile.endpoint.providerTag, 'fixture');
  assert.equal(routerSaved.profile.endpoint.pricing[0].rawCostUsd, '0.040000000000000001');
  await settingsRegion.getByRole('button', { name: '编辑绘图连接 我的 OpenRouter 图片', exact: true }).click();
  await expect(router().getByLabel('OpenRouter 图片 API key', { exact: true })).toHaveValue('');
  await expect(router().getByRole('combobox', { name: '绘图端点', exact: true })).toBeEnabled();
  await router().getByRole('button', { name: '取消绘图连接设置', exact: true }).click();
  assert.ok(catalogReads.includes('/api/v1/images/models')); assert.ok(catalogReads.filter(path => path.endsWith('/endpoints')).length >= 3);
  checks.push('The built-in OpenRouter image preset uses the actual image model/endpoint catalog parser over loopback HTTP, retains exact decimal quotes and provider pin, hides stored secrets on edit, and fits a 390px screen.');

  await page.setViewportSize({ width: 1536, height: 1024 });
  await openProject(page, project.title, 2);
  await projectSection(page, '封面与插图');
  const beforeLostStart = calls.length;
  lostStartPath = `/api/projects/${project.id}/image-tasks`;
  const lostStartPattern = `**${lostStartPath}`; let realStartStatus = null;
  const loseAcknowledgement = async route => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    const response = await route.fetch(); realStartStatus = response.status(); await route.abort('failed');
  };
  await page.route(lostStartPattern, loseAcknowledgement);
  const unknown = await newTask(text => text.includes('正式') && /第\s*1\s*章/u.test(text), '丢失回执测试，只提交一次，不可因切页而重画。');
  await expect(studio().getByRole('button', { name: '查看图片任务', exact: true })).toBeVisible();
  await page.unroute(lostStartPattern, loseAcknowledgement); assert.equal(realStartStatus, 201);
  await expect(form().getByRole('button', { name: '开始生成', exact: true })).toBeDisabled();
  const markerKey = `novelcreater:image-launch:${encodeURIComponent(project.id)}`;
  const marker = await page.evaluate(key => sessionStorage.getItem(key), markerKey);
  assert.ok(marker); assert.equal(marker.includes(secret), false); assert.equal(marker.includes('丢失回执测试'), false);
  await shot('08-unknown-start-blocked');
  await projectSection(page, '稿件');
  await projectSection(page, '封面与插图');
  await expect(form().getByRole('button', { name: '开始生成', exact: true })).toBeDisabled();
  await expect(studio().getByRole('button', { name: '查看图片任务', exact: true })).toBeVisible();
  await page.reload(); await openProject(page, project.title, 2);
  await projectSection(page, '封面与插图');
  await expect(form().getByRole('button', { name: '开始生成', exact: true })).toBeDisabled();
  assert.ok(await page.evaluate(key => sessionStorage.getItem(key), markerKey));
  await studio().getByRole('button', { name: '查看图片任务', exact: true }).click();
  await expect(studio().locator(`[data-image-task-id="${unknown.id}"]`)).toBeVisible();
  const acknowledge = studio().getByRole('button', { name: '已核对最新任务，允许新建', exact: true });
  await expect(acknowledge).toBeEnabled();
  await app.imageRunner.wait(unknown.id); if (providerErrors.length) throw providerErrors[0];
  assert.equal(store.getImageTask(project.id, unknown.id).reason, 'awaiting-image-adoption');
  assert.equal(store.listImageTasks(project.id).length, 1);
  assert.equal(calls.length - beforeLostStart, 4, 'Losing the response and navigating/reloading must not duplicate the paid workflow.');
  await acknowledge.click(); await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), markerKey)).toBe(null);
  await studio().getByRole('button', { name: '新的配图', exact: true }).click(); await settings();
  await expect(form().getByRole('button', { name: '开始生成', exact: true })).toBeEnabled();
  assert.equal(calls.length - beforeLostStart, 4); assert.deepEqual(expectedLostStartFailures, ['net::ERR_FAILED']);
  await shot('09-start-acknowledged');
  checks.push('A deliberately lost HTTP 201 acknowledgement still creates exactly one real image task. Its non-secret session marker blocks resubmission across tab changes and reload; only a successful latest-task read followed by explicit acknowledgement unlocks a new creation.');

  const repaired = await newTask(text => text.includes('正式') && /第\s*1\s*章/u.test(text), repairIntent, false, { autoAdopt: true });
  await expect.poll(() => ({ status: store.getImageTask(project.id, repaired.id).status, active: app.imageRunner.isActive(repaired.id) }), { timeout: 30000 }).toEqual({ status: 'completed', active: false });
  if (providerErrors.length) throw providerErrors[0];
  const repairedHistory = store.getImageTaskHistory(project.id, repaired.id);
  assert.equal(repaired.policy.maxRevisions, 2); assert.equal(repaired.policy.maxGenerationRequests, 3);
  assert.ok(repaired.policy.maxBriefRequests >= 6); assert.ok(repaired.policy.maxReviewRequests >= 3);
  assert.deepEqual(repairedHistory.requestCounts, { brief: 4, generate: 2, review: 2 });
  assert.deepEqual(repairedHistory.reviews.map(review => review.payload.status), ['fail', 'pass']);
  assert.equal(repairedHistory.outputs.length, 2); assert.equal(repairedHistory.briefs.length, 2);
  assert.notEqual(repairedHistory.briefs[0].payload.prompt, repairedHistory.briefs[1].payload.prompt);
  assert.equal(store.getImageBinding(project.id, repaired.targetKey).outputId, repairedHistory.outputs[1].id);
  await expect(detail()).toContainText('第 2 轮 · 已生成 2 张 · 最多绘制 3 张');
  await expect(detail().getByRole('form', { name: '继续图片任务', exact: true })).toHaveCount(0);
  await detail().getByText('完整创作历史 · 2 份构图 / 2 张图片 / 2 份审图', { exact: true }).click();
  const fullHistory = detail().locator('[aria-label="完整图片创作历史"]');
  await expect(fullHistory.locator('[data-history-brief-id]')).toHaveCount(2);
  await expect(fullHistory.locator('[data-history-output-id]')).toHaveCount(2);
  await expect(fullHistory).toContainText(feedbackMarker);
  await expect(fullHistory).toContainText('修正后的窗边光线');
  await fullHistory.locator(`[data-history-output-id="${repairedHistory.outputs[0].id}"]`).getByRole('button', { name: '查看历史图片', exact: true }).click();
  await expect(fullHistory.getByRole('img')).toBeVisible();
  await shot('10-auto-repair-history');
  const paidBeforeRead = calls.length;
  await detail().getByRole('button', { name: '刷新详情', exact: true }).click();
  await expect(detail()).toContainText('第 2 轮 · 已生成 2 张');
  assert.equal(calls.length, paidBeforeRead, 'Reading task progress/history must not reserve or send a new model call.');
  await page.setViewportSize({ width: 390, height: 844 }); await fullHistory.scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); await shot('11-mobile-auto-repair-history');
  await page.setViewportSize({ width: 1536, height: 1024 });
  checks.push('New tasks default to two automatic revisions with visible cumulative budgets. A real failed review and exact failed pixels reach a fresh Pi brief request, a changed prompt generates a second original, the new review passes, and only that image is automatically adopted. Both briefs/images/reports remain visible; desktop/mobile history reads make no paid calls.');

  const exhausted = await newTask(text => text.includes('正式') && /第\s*1\s*章/u.test(text), exhaustedIntent, false, { revisions: 1 });
  await expect.poll(() => ({ reason: store.getImageTask(project.id, exhausted.id).reason, active: app.imageRunner.isActive(exhausted.id) }), { timeout: 30000 }).toEqual({ reason: 'IMAGE_REVISION_LIMIT', active: false });
  const exhaustedHistory = store.getImageTaskHistory(project.id, exhausted.id);
  assert.equal(exhausted.policy.maxRevisions, 1); assert.equal(exhausted.policy.maxGenerationRequests, 2);
  assert.equal(exhaustedHistory.outputs.length, 2); assert.deepEqual(exhaustedHistory.reviews.map(review => review.payload.status), ['fail', 'fail']);
  assert.equal(store.getImageBinding(project.id, exhausted.targetKey).outputId, repairedHistory.outputs[1].id);
  await expect(detail()).toContainText('已达到本任务的自动修改次数上限');
  await expect(detail().getByRole('form', { name: '继续图片任务', exact: true })).toHaveCount(0);
  await shot('12-revision-limit');
  checks.push('Choosing one revision allows exactly two generated outputs, then stops with the explicit revision limit and no useless resume action. Failed alternatives cannot replace the previously adopted image.');

  const unavailable = await newTask(text => text.includes('正式') && /第\s*1\s*章/u.test(text), unavailableIntent);
  await expect.poll(() => ({ reason: store.getImageTask(project.id, unavailable.id).reason, active: app.imageRunner.isActive(unavailable.id) }), { timeout: 20000 }).toEqual({ reason: 'IMAGE_REVIEW_UNAVAILABLE', active: false });
  const unavailableHistory = store.getImageTaskHistory(project.id, unavailable.id);
  assert.equal(unavailableHistory.outputs.length, 1); assert.equal(unavailableHistory.reviews[0].payload.status, 'unavailable');
  await expect(detail()).toContainText('审图暂时无法判断，已停止自动绘制');
  await expect(detail().getByRole('form', { name: '继续图片任务', exact: true })).toHaveCount(0);
  checks.push('Unavailable visual review retains its original and report, never consumes a revision or generates another image, and clearly explains the stopped state.');

  const legacy = app.imageRunner.start(project.id, { target: repaired.target, intent: legacyIntent, references: [],
    policy: { maxBriefRequests: 6, maxGenerationRequests: 3, maxReviewRequests: 3, autoAdopt: true }, directorConnectionId: director.id, imageConnectionId: drawing.id, parameters: { size: '1024x1536' } });
  await app.imageRunner.wait(legacy.id); if (providerErrors.length) throw providerErrors[0];
  assert.equal(store.getImageTask(project.id, legacy.id).reason, 'IMAGE_REVIEW_FAILED');
  assert.equal(store.getImageTaskHistory(project.id, legacy.id).outputs.length, 1);
  assert.equal(Object.hasOwn(store.getImageTask(project.id, legacy.id).policy, 'maxRevisions'), false);
  await studio().getByRole('button', { name: '刷新任务', exact: true }).click();
  await studio().locator(`[data-image-task-id="${legacy.id}"]`).click();
  await expect(detail()).toContainText('本任务未授权自动修改');
  await expect(detail().getByRole('form', { name: '继续图片任务', exact: true })).toHaveCount(0);
  checks.push('A real task created with the unchanged old policy shape retains zero automatic-revision authorization even when its old generation budget is three. The UI reflects the host decision and offers no implicit upgrade or resume loop.');

  const beforeSubscriptionStart = calls.length, beforeSubscriptionCatalog = subscriptionCatalogReads.length;
  const rejectedSubscription = await newTask(text => text.includes('正式') && /第\s*1\s*章/u.test(text), '订阅目录验收：实际目录不支持图片，保留任务后换连接继续。', false, { directorId: copilotReady.id });
  await expect.poll(() => ({ reason: store.getImageTask(project.id, rejectedSubscription.id).reason, active: app.imageRunner.isActive(rejectedSubscription.id) }), { timeout: 20000 }).toEqual({ reason: 'IMAGE_DIRECTOR_VISION_REQUIRED', active: false });
  assert.equal(calls.length, beforeSubscriptionStart);
  assert.equal(store.listBillingRequests({ imageTaskId: rejectedSubscription.id }).summary.totalRequests, 0);
  assert.deepEqual(store.getImageTaskHistory(project.id, rejectedSubscription.id).requestCounts, { brief: 0, generate: 0, review: 0 });
  assert.deepEqual(subscriptionCatalogReads.slice(beforeSubscriptionCatalog), [{ kind: 'copilot', id: copilotAccounts[0].accountId }]);
  await expect(detail()).toContainText('没有可用的图片输入能力');
  const subscriptionResume = detail().getByRole('form', { name: '继续图片任务', exact: true });
  await expect(subscriptionResume).toBeVisible(); await subscriptionResume.scrollIntoViewIfNeeded(); await shot('15-subscription-catalog-stopped');
  const policyBeforeResume = structuredClone(store.getImageTask(project.id, rejectedSubscription.id).policy);
  await settings(subscriptionResume); await subscriptionResume.getByRole('button', { name: '继续任务', exact: true }).click();
  const resumedSubscriptionHistory = await ready(rejectedSubscription);
  assert.deepEqual(store.getImageTask(project.id, rejectedSubscription.id).policy, policyBeforeResume);
  assert.deepEqual(resumedSubscriptionHistory.requestCounts, { brief: 2, generate: 1, review: 1 });
  const resumedBills = store.listBillingRequests({ imageTaskId: rejectedSubscription.id });
  assert.equal(resumedBills.summary.totalRequests, 4);
  assert.equal(resumedBills.rows.some(item => item.source === 'chatgpt' || item.source === 'copilot'), false);
  assert.equal(store.listImageTasks(project.id).filter(item => item.id === rejectedSubscription.id).length, 1);
  checks.push('Selecting the locally authorized Copilot connection starts one real image task; its actual host catalog denies vision before any model request or budget use. The UI shows the recoverable reason, and selecting API resumes that same task through actual brief/generate/review with its original policy. No subscription inference or subscription charge is fabricated.');

  assert.equal(await page.locator('vite-error-overlay, nextjs-portal').count(), 0);
  assert.equal(await page.evaluate(value => JSON.stringify([localStorage, sessionStorage]).includes(value), secret), false);
  assert.equal((await page.locator('body').innerText()).includes(secret), false);
  assert.deepEqual(errors, []); assert.deepEqual(warnings, []); assert.deepEqual(external, []); assert.deepEqual(providerErrors, []); assert.deepEqual(failedResponses, []);
  const result = { date: new Date().toISOString(), baseURL: app.url, browser: 'Microsoft Edge / Playwright; Browser plugin unavailable', viewports: ['1536x1024', '390x844'], checks,
    errors, warnings, external, failedResponses, expectedLostStartConsole, expectedLostStartFailures, providerRequestCount: calls.length, catalogReads, subscriptionCatalogReads, screenshots, output,
    boundary: 'Synthetic loopback provider and original fixture pixels through production HTTP/SQLite/Pi; no external account, real inference, image quality or real provider cost verification.' };
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result, null, 2));
} catch (error) { await shot('failure').catch(() => {}); await writeFile(join(output, 'failure-dom.txt'), await page.locator('body').ariaSnapshot()).catch(() => {}); await writeFile(join(output, 'failure-result.json'), JSON.stringify({ checks, errors, warnings, failedResponses, external }, null, 2)).catch(() => {}); console.error(`UI evidence: ${output}`); if (providerErrors.length) console.error(providerErrors.map(item => item.stack).join('\n')); throw error; }
finally { heldReview?.release.resolve(); await browser.close(); await app.close(); imageConnections.close(); connections.close(); chatgptConnections.close(); copilotConnections.close(); store.close(); provider.closeAllConnections(); await new Promise(done => provider.close(done)); }
