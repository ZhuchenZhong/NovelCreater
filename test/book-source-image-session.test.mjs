import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { CopilotClient } from '@github/copilot-sdk';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { Value } from 'typebox/value';
import { NovelStore } from '../dist/core/store.js';
import { prepareImageMaterial } from '../dist/materials/image-admission.js';
import { materialRef } from '../dist/materials/domain.js';
import { creationInput, hashCreationInput, createCreationStageMaterial } from '../dist/creation/domain.js';
import { creationInputWithMaterials, createIntakeWorkItems } from '../dist/creation/intake.js';
import { compileCreationMaterialChangeSet } from '../dist/creation/material-change-domain.js';
import { compileCreationMaterialUpdateInput } from '../dist/creation/material-update-domain.js';
import { compileMaterialUpdateIntakeInput, compileMaterialUpdateIntakeResult } from '../dist/creation/material-update-intake.js';
import { compileMaterialUpdateScope, buildMaterialUpdatePacket } from '../dist/creation/material-update-task-domain.js';
import { direction, foundation, architecture, review } from './helpers/creation-fixtures.mjs';
import { PiMaterialUpdateProvider, CopilotMaterialUpdateProvider } from '../dist/agent/material-update-provider.js';
import { materialUpdatePacketImage, validateMaterialUpdateWire } from '../dist/agent/material-update-wire.js';
import { compileMaterialApplicationPlanScope, buildMaterialApplicationPlanPacket } from '../dist/creation/material-application-plan-domain.js';
import { PiMaterialApplicationPlanProvider, CopilotMaterialApplicationPlanProvider, materialApplicationPlanOperation } from '../dist/agent/material-application-plan-provider.js';
import { materialApplicationPlanPacketImage, validateMaterialApplicationPlanWire } from '../dist/agent/material-application-plan-wire.js';
import { materialApplicationPlanSubmissionSchema, MATERIAL_APPLICATION_PLAN_INSTRUCTIONS, MATERIAL_APPLICATION_PLAN_V2_INSTRUCTIONS,
  MATERIAL_APPLICATION_PLAN_V3_INSTRUCTIONS } from '../dist/agent/material-application-plan-schema.js';
import { MATERIAL_UPDATE_PLAN_LIMITS } from '../dist/creation/material-update-plan.js';
import { createChatGptConnection } from '../dist/agent/chatgpt-connection.js';
import { bookSourceImageFixture } from './helpers/book-source-image-fixture.mjs';
import { sourceSubmission } from './helpers/book-source-review-fixture.mjs';
import { assessment } from './helpers/book-issue-review-fixture.mjs';
import { metadata } from './helpers/book-review-execution-fixture.mjs';
import { isAggregate, aggregateSubmission, aggregateTool } from './helpers/book-aggregate-review-fixture.mjs';
import { createApiBookReviewSession, createChatGptBookReviewSession, createCopilotBookReviewSession } from '../dist/agent/book-review-session.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';

const isSource = input => input.scope.version === 'book-source-review-scope-v2';
const inputFrom = body => {
  const message = (body.messages ?? body.input).find(message => message.role === 'user');
  const text = typeof message.content === 'string' ? message.content : message.content.find(part => ['text', 'input_text'].includes(part.type)).text;
  return JSON.parse(text.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
};
function images(value, output = []) {
  if (Array.isArray(value)) for (const child of value) images(child, output);
  else if (value && typeof value === 'object') {
    if (value.type === 'input_image') output.push(value.image_url);
    else if (value.type === 'image_url') output.push(value.image_url.url);
    else for (const child of Object.values(value)) images(child, output);
  }
  return output;
}
function responseFor(f, body) {
  const input = inputFrom(body), picture = images(body);
  const visualPart = isSource(input) && input.scope.purpose === 'source-part' && input.scope.source.requiresPixels;
  if (visualPart) {
    assert.equal(picture.length, 1, 'the actual assigned user request must contain one image');
    assert.match(picture[0], /^data:image\/png;base64,/u);
    const bytes = Buffer.from(picture[0].split(',')[1], 'base64');
    assert.deepEqual(bytes, Buffer.from(f.store.getMaterialImageBytes(f.project.id, input.scope.visual.source)));
    assert.deepEqual(input.scope.visual.source, { materialId: f.image.materialId, version: f.image.version, hash: f.image.hash });
    assert.deepEqual(input.scope.visual.view, f.image.extraction.view);
    assert.equal(input.scope.visual.artifactHash, f.image.extraction.artifactHash);
    assert.equal(bytes.length, input.scope.visual.view.bytes);
  } else assert.deepEqual(picture, [], 'fresh non-part sessions must not resend pixels or inherit image history');
  let submitted;
  if (isSource(input)) {
    submitted = sourceSubmission(input);
    if (input.scope.source.requiresPixels) {
      assert(input.scope.visual, 'image-aware source descendants retain the frozen descriptor');
      assert(input.scope.dependencies.every(dependency => dependency.status === 'assessed'));
      submitted.status = 'assessed'; submitted.summary = '实际像素只用于蓝衣领配色；人物身份仍不确定。';
      if (input.scope.purpose === 'source-classify') submitted.classification = 'context-only';
    }
  } else submitted = isAggregate(input) ? aggregateSubmission(input) : assessment(input);
  const tool = isAggregate(input) ? aggregateTool(input) : isSource(input) ? 'submit_book_synthesis' : 'submit_book_issue_review';
  const tools = body.tools.flatMap(value => value.type === 'namespace' ? value.tools : [value.function ?? value]);
  assert.deepEqual(tools.map(value => value.name), [tool]);
  return { input, submitted, tool, imageCount: picture.length };
}
function emitResponse(response, body, captured) {
  // Native non-streaming requests omit stream entirely; absence is not SSE.
  if (!body.input && body.stream !== true) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ id: 'native-image-source', object: 'chat.completion', created: 1, model: 'gpt-4.1',
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-image-source', type: 'function',
        function: { name: captured.tool, arguments: JSON.stringify(captured.submitted) } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 100, completion_tokens: 40 } })); return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`), args = JSON.stringify(captured.submitted), name = captured.tool;
  if (body.input) {
    const item = { id: 'fc-image-source', call_id: 'call-image-source', type: 'function_call', name, namespace: 'novel', arguments: '', status: 'in_progress' };
    const final = { ...item, arguments: args, status: 'completed' };
    emit({ type: 'response.created', response: { id: 'image-source', object: 'response', status: 'in_progress', output: [] } });
    emit({ type: 'response.output_item.added', output_index: 0, item });
    emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args });
    emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args });
    emit({ type: 'response.output_item.done', output_index: 0, item: final });
    emit({ type: 'response.completed', response: { id: 'image-source', object: 'response', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 40 } } }); response.end();
  } else {
    const base = { id: 'image-source', object: 'chat.completion.chunk', created: 1, model: 'gpt-4.1' };
    emit({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-image-source', type: 'function', function: { name, arguments: args } }] }, finish_reason: null }] });
    emit({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } }); response.end('data: [DONE]\n\n');
  }
}
async function transport(t, f, resolveResponse = responseFor) {
  const actual = [], errors = [];
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const serialized = Buffer.concat(chunks).toString(), body = JSON.parse(serialized), captured = resolveResponse(f, body);
      actual.push({ ...captured, serialized });
      if (actual.length === 1 || actual.length % 10 === 0) console.log(`image-source trace: request=${actual.length} stage=${captured.input.scope.purpose ?? captured.input.scope.phase} scope=${captured.input.scopeId}`);
      emitResponse(response, body, captured);
    } catch (error) { errors.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { actual, errors, wires: [], baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}
function session(f, remote, source, vision = true) {
  if (source === 'api') return createApiBookReviewSession(f.store,
    { id: metadata.connectionId, modelId: 'gpt-4.1', protocol: 'openai-completions', baseUrl: remote.baseUrl, imageInput: vision },
    'synthetic-image-source', { displayName: 'Image source API', connectionRevision: 1, timeoutMs: 20000 });
  if (source === 'chatgpt') return createChatGptBookReviewSession(f.store,
    { id: metadata.connectionId, registrationId: 'oaiapp_image_source', modelId: 'gpt-4.1', imageInput: vision },
    { async useAccessToken(_id, operation, signal) { return operation('synthetic-image-source', signal ?? new AbortController().signal); } },
    { displayName: 'Image source subscription', timeoutMs: 20000, createTransport: (profile, key, options) => createApiConnection({ ...profile, baseUrl: remote.baseUrl }, key, options) });
  return createCopilotBookReviewSession(f.store, { id: metadata.connectionId, accountId: 'offline-image-source', modelId: 'gpt-4.1' },
    { async useAccessToken(_id, operation, signal) { return operation('synthetic-image-source', signal ?? new AbortController().signal, { expiresAt: null }); } },
    { displayName: 'Image source Copilot', experimental: true, supportsVision: vision, timeoutMs: 20000, testOnly: {
      provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-loopback' },
      fetch: async (_url, options) => {
        remote.wires.push(options.body);
        let captured;
        try { captured = responseFor(f, JSON.parse(options.body)); }
        catch (error) { remote.errors.push(error); throw error; }
        remote.actual.push({ ...captured, serialized: options.body });
        if (remote.actual.length === 1 || remote.actual.length % 10 === 0) console.log(`image-source trace: source=copilot request=${remote.actual.length} stage=${captured.input.scope.purpose ?? captured.input.scope.phase} scope=${captured.input.scopeId}`);
        return Response.json({ id: 'native-image-source', object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0,
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-image-source', type: 'function', function: { name: captured.tool, arguments: JSON.stringify(captured.submitted) } }] }, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 100, completion_tokens: 40 } });
      },
    } });
}
function resume(f) { f.store.pauseBookReviewLease(f.lease, 'continue-image-source'); f.store.resumeBookReviewTask(f.project.id, f.task.id); }

for (const source of ['api', 'chatgpt', 'copilot']) test(`${source} sends exact selected image pixels through source classification and the whole-book source gate`, { timeout: 600000 }, async t => {
  const f = await bookSourceImageFixture(t), remote = await transport(t, f); resume(f);
  t.after(() => t.diagnostic(JSON.stringify({ source, actualRequests: remote.actual.length, transportErrors: remote.errors.map(error => String(error)) })));
  const runtime = session(f, remote, source), result = await runtime.worker.run(f.project.id, f.task.id, AbortSignal.timeout(550000)); await runtime.drain();
  console.log(`image-source terminal: source=${source} requests=${remote.actual.length} reason=${result.task.reason}`);
  if (result.task.reason !== 'book-review-passed') {
    const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
    mkdirSync('.local', { recursive: true });
    writeFileSync(`.local/book-source-images-${source}-failure.json`, JSON.stringify({ task: result.task, progress: result.progress,
      errors: remote.errors.map(error => ({ message: String(error), stack: error.stack })), wires: remote.wires,
      requests: archive.rows.book_review_requests, outputs: archive.rows.book_review_received_outputs, deliveries: archive.rows.book_review_deliveries }, null, 2));
  }
  assert.deepEqual(remote.errors, []); assert.equal(result.task.status, 'paused'); assert.equal(result.task.reason, 'book-review-passed');
  const imageParts = remote.actual.filter(value => value.imageCount === 1); assert(imageParts.length > 0);
  const imageClassify = remote.actual.filter(value => isSource(value.input) && value.input.scope.source.requiresPixels && value.input.scope.purpose === 'source-classify');
  assert.equal(imageClassify.length, 1); assert.equal(imageClassify[0].submitted.status, 'assessed'); assert.equal(imageClassify[0].submitted.classification, 'context-only');
  const progress = f.store.getBookSourceReviewProgress(f.project.id, f.run.id); assert.equal(progress.classifiedSources, progress.sourceCount); assert.equal(progress.unavailableSources, 0);
  const aggregate = remote.actual.filter(value => isAggregate(value.input)); assert(aggregate.some(value => value.input.scope.purpose === 'book-final'));
  assert(aggregate.every(value => value.input.scope.hostChecks.sourceCoverageValid));
  assert(aggregate.every(value => !value.input.scope.hostChecks.reasons.includes('CLOSURE_SOURCE_PIXELS_NOT_REVIEWED')));
  const final = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id);
  assert.equal(final.finalVerdict, 'complete'); assert.equal(final.gateAllowed, true); assert.deepEqual(final.gateReasons, []);
  const serialized = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(serialized);
  assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  assert.equal(result.progress.usage.totalRequests, f.units.length + remote.actual.length);
  for (const captured of remote.actual) {
    const request = archive.rows.book_review_requests.find(row => JSON.parse(row.binding).scopeId === captured.input.scopeId); assert(request);
    const binding = JSON.parse(request.binding), raw = f.store.getReceivedBookReviewOutput(f.project.id, request.id).raw;
    assert.equal(raw.toolCalls[0].arguments, JSON.stringify(captured.submitted));
    const bill = f.store.getBillingRequest(request.id); assert.equal(bill.snapshot.billing.source, source === 'api' ? 'custom-api' : source);
    assert.equal(bill.subject.bindingHash, hash(binding));
    const delivery = JSON.parse(archive.rows.book_review_deliveries.find(row => row.request_id === request.id).payload);
    assert.equal(delivery.requestHash, hashText(captured.serialized)); assert.equal(delivery.packetHash, hashText(binding.packet.text));
    if (captured.imageCount) assert.deepEqual(delivery.visual, { version: 'book-source-image-delivery-v1', image: captured.input.scope.visual });
    else assert.equal(Object.hasOwn(delivery, 'visual'), false);
  }
  const filename = join(f.directory, 'actual-source-image.json'); writeFileSync(filename, serialized);
  await f.store.inspectProjectBackupFile(filename, f.backupOptions);
  const target = f.open(); await target.restoreProjectBackupFile(filename, { mode: 'import' }, f.backupOptions);
  assert.deepEqual(target.getBookSourceReviewProgress(f.project.id, f.run.id), progress);
  assert.equal(target.getBookAggregateReviewProgress(f.project.id, f.run.id).gateAllowed, true);
  assert.deepEqual(Buffer.from(target.getMaterialImageBytes(f.project.id, imageParts[0].input.scope.visual.source)), Buffer.from(f.store.getMaterialImageBytes(f.project.id, imageParts[0].input.scope.visual.source)));
  const restored = JSON.parse(target.exportProjectBackup(f.project.id));
  for (const table of ['book_review_requests', 'book_review_received_outputs', 'book_review_deliveries', 'book_review_work_results', 'book_review_source_decisions', 'billing_requests'])
    assert.deepEqual(restored.rows[table], archive.rows[table]);
  t.diagnostic(`${source}: ${imageParts.length} image parts; ${remote.actual.length} actual model requests; ${progress.classifiedSources} source classifications; actual final gate passed and retained after restore. Mechanism fixture does not certify literary quality.`);
});

test('an unverified image model leaves the image scope pending without a request or an adopted visual claim', async t => {
  const f = await bookSourceImageFixture(t), remote = await transport(t, f); resume(f);
  const before = f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).total;
  const runtime = session(f, remote, 'api', false), result = await runtime.worker.run(f.project.id, f.task.id, new AbortController().signal); await runtime.drain();
  assert.equal(result.task.status, 'paused'); assert.equal(result.task.reason, 'review-provider-failed');
  assert.deepEqual(remote.actual, []); assert.equal(f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).total, before);
  assert(f.store.getBookSourceReviewProgress(f.project.id, f.run.id).pendingScopeId);
});

test('native Copilot rejects a changed runtime image envelope before any model reservation', async t => {
  const f = await bookSourceImageFixture(t), remote = await transport(t, f); resume(f);
  const before = f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).total;
  const create = CopilotClient.prototype.createSession; let transformed = 0;
  CopilotClient.prototype.createSession = function(options) {
    const original = options.hooks?.onUserPromptTransformed; assert.equal(typeof original, 'function');
    return create.call(this, { ...options, hooks: { ...options.hooks,
      onUserPromptTransformed: (value, invocation) => {
        transformed++;
        return original({ ...value, transformedPrompt: `${value.transformedPrompt}\nUnexpected runtime instruction.` }, invocation);
      },
    } });
  };
  const runtime = session(f, remote, 'copilot'); let result;
  try { result = await runtime.worker.run(f.project.id, f.task.id, new AbortController().signal); }
  finally { CopilotClient.prototype.createSession = create; await runtime.drain(); }
  assert.equal(transformed, 1); assert.equal(result.task.status, 'paused'); assert.equal(result.task.reason, 'review-provider-failed');
  assert.deepEqual(remote.actual, []); assert.deepEqual(remote.wires, []);
  assert.equal(f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).total, before);
  assert(f.store.getBookSourceReviewProgress(f.project.id, f.run.id).pendingScopeId);
});

async function materialUpdateImageFixture(t) {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '独立图片材料更新', genres: ['关系'], brief: '保留作者的蓝色参考，不把观察当成正史。' });
  const raw = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#23587a' } }).png().toBuffer();
  const prepared = await prepareImageMaterial(project.id, 0, raw, 'png');
  const image = store.savePreparedImageMaterial(project.id, { filename: '参考.png', title: '新参考图', sourceNote: '', format: 'png', encoding: 'binary',
    purpose: 'idea', selected: true, hidden: false, rawBase64: raw.toString('base64'), imageReference: { target: 'scene', description: '配色参考，身份未知。', focus: ['配色'] } }, prepared);
  const parentInput = creationInput(project), inputHash = hashCreationInput(parentInput), materials = [];
  for (const submission of [direction(), foundation(), architecture()]) materials.push(createCreationStageMaterial(submission,
    { stage: submission.stage, cycle: 1, inputHash, materials, sources: null }));
  const parent = { ref: { revision: 8, hash: hash('transport-only-parent'), inputHash }, input: parentInput, materials, review: review(materials).content };
  const basis = { projectId: project.id, designHash: parent.ref.hash, inputHash, canonHash: hash('fixed-canon'), manuscriptHash: hash('fixed-prose'), planHash: null };
  const changeSet = compileCreationMaterialChangeSet(basis, [], [{ kind: 'add', source: materialRef(image) }]);
  const update = compileCreationMaterialUpdateInput(parent, basis, changeSet, creationInputWithMaterials(parentInput.project, [image]), '考虑新增图像参考。', { kind: 'future-only' });
  const task = { id: 'transport-material-update', projectId: project.id, input: update }, work = createIntakeWorkItems(update.effectiveInput)[0];
  const input = compileMaterialUpdateIntakeInput(update, task.id, 1, work.id, [], [], []);
  const scope = compileMaterialUpdateScope(task, 0, hash('fixed-task-work-root'), { phase: 'intake', toolName: 'submit_material_update_intake', input });
  const submission = { version: 'material-update-intake-submission-v1', scopeId: input.scopeId, kind: 'image', disposition: 'use',
    summary: '蓝色块面作为参考。', reason: '不据此认定人物身份。', observations: [{ key: 'blue', text: '蓝色块面。', certainty: 'clear' }],
    proposals: [], requirements: [], uncertainties: [], conflicts: [], sourceUses: [{ kind: 'image', basis: 'visual', scopeId: input.scopeId,
      source: materialRef(image), artifactHash: image.extraction.artifactHash, viewHash: image.extraction.view.hash, path: '/observations/0/text' }] };
  compileMaterialUpdateIntakeResult(input, submission, update);
  return { store, project, image, update, task, input, scope, submission, packet: buildMaterialUpdatePacket(scope), pixels: Buffer.from(store.getMaterialImageBytes(project.id, materialRef(image))) };
}

for (const route of ['chatgpt', 'copilot']) test(`${route} material-update subscription delivers one frozen PNG with exact intake scope and automatic usage`, { timeout: 30000 }, async t => {
  // This exercises real SDK/HTTP transport with a domain-valid independent
  // scope. Hooks are an observation sink, never task-adoption or billing proof.
  const f = await materialUpdateImageFixture(t), events = [], outcomes = [], observations = [], wires = [];
  const requestId = `material-update-${route}`, tool = 'submit_material_update_intake';
  const remote = await transport(t, f, (_fixture, body) => {
    assert.deepEqual(inputFrom(body), { operation: 'material-update', scope: f.scope });
    const users = (body.messages ?? body.input).filter(message => message.role === 'user'); assert.equal(users.length, 1);
    const pictures = images(users[0]); assert.equal(pictures.length, 1); assert.equal(images(body).length, 1);
    assert.deepEqual(Buffer.from(pictures[0].split(',')[1], 'base64'), f.pixels);
    assert.deepEqual(body.tools.flatMap(value => value.type === 'namespace' ? value.tools : [value.function ?? value]).map(value => value.name), [tool]);
    return { input: { scope: f.scope }, submitted: f.submission, tool, imageCount: pictures.length };
  });
  let authorizations = 0, reads = 0, validations = 0;
  const authorization = { async useAccessToken(_id, operation, signal) { authorizations++; return operation('synthetic-material-update', signal ?? new AbortController().signal, { expiresAt: null }); } };
  const hooks = {
    async beforeRequest(preparation) { assert.deepEqual(preparation, { image: { scopeId: f.scope.id, readId: `book-source-image-${f.scope.hash}`, viewHash: f.image.extraction.view.hash } }); events.push('reserve'); return requestId; },
    async recordDelivery(id, packet, actual) { assert.equal(id, requestId); assert.deepEqual(packet, f.packet);
      const proof = validateMaterialUpdateWire(actual, packet); assert.equal(proof.requestHash, hashText(actual.body));
      assert.deepEqual(proof.visual, { version: 'book-source-image-delivery-v1', image: materialUpdatePacketImage(packet) });
      wires.push(actual); events.push('delivery'); },
    async receiveRaw(id, value) { assert.equal(id, requestId); assert.equal(value.toolCalls.length, 1); assert.equal(value.toolCalls[0].name, tool);
      assert.deepEqual(JSON.parse(value.toolCalls[0].arguments), f.submission); events.push('raw'); },
    async afterRequest(id, value) { assert.equal(id, requestId); outcomes.push(value); events.push('settle'); },
    async observeBilling(id, value) { assert.equal(id, requestId); observations.push(value); },
    async closeRequestAccounting(id) { assert.equal(id, requestId); events.push('close-accounting'); },
    async closeRequestOutput(id) { assert.equal(id, requestId); events.push('close-output'); },
  };
  const make = vision => {
    const options = { scope: f.scope, hooks,
      validateSubmission(scope, value) { validations++; assert.deepEqual(scope, f.scope); return compileMaterialUpdateIntakeResult(scope.input, value, f.update).submission; },
      image: { supportsVision: vision, read(source) { reads++; assert.deepEqual(source, materialRef(f.image)); return f.store.getMaterialImageBytes(f.project.id, source); } } };
    if (route === 'chatgpt') return new PiMaterialUpdateProvider({ ...options, maxModelTurns: 1,
      connect: transport => createChatGptConnection({ id: 'material-update-chatgpt', registrationId: 'oaiapp_material_update', modelId: 'gpt-4.1', imageInput: true }, authorization,
        { ...transport, timeoutMs: 15000, createTransport: (profile, key, options) => createApiConnection({ ...profile, baseUrl: remote.baseUrl }, key, options) }) });
    return new CopilotMaterialUpdateProvider({ ...options, accountId: 'synthetic-material-update-account', modelId: 'gpt-4.1', authorization,
      experimental: true, timeoutMs: 15000, maxModelRequests: 1,
      testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: remote.baseUrl, apiKey: 'synthetic-material-update-key' } } });
  };
  assert.throws(() => make(false), error => error?.code === 'MATERIAL_IMAGE_UNSUPPORTED');
  assert.equal(authorizations, 0); assert.equal(reads, 0); assert.deepEqual(events, []); assert.deepEqual(remote.actual, []);
  const provider = make(true);
  const replaced = compileMaterialUpdateScope({ ...f.task, id: 'another-independent-task' }, 0, hash('other-parent-prefix'),
    { phase: 'intake', toolName: tool, input: f.input });
  await assert.rejects(provider.assess(replaced, new AbortController().signal), error => error?.code === 'MATERIAL_UPDATE_WORK_CHANGED');
  await provider.drain(); assert.equal(authorizations, 0); assert.deepEqual(events, []); assert.deepEqual(remote.actual, []);
  const result = await provider.assess(f.scope, new AbortController().signal); await provider.drain();
  assert.deepEqual(remote.errors, []); assert.equal(remote.actual.length, 1); assert.equal(wires.length, 1); assert.equal(reads, 1); assert.equal(validations, 1);
  assert.equal(result.requestId, requestId); assert.deepEqual(result.submission, f.submission); assert.equal(result.submission.scopeId, f.input.scopeId);
  for (const kind of ['reserve', 'delivery', 'raw', 'settle', 'close-accounting', 'close-output']) assert.equal(events.filter(value => value === kind).length, 1, kind);
  assert(events.indexOf('raw') < events.indexOf('settle')); assert(events.indexOf('settle') < events.indexOf('close-accounting'));
  assert.equal(outcomes.length, 1); assert.equal(outcomes[0].status, 'succeeded');
  assert.deepEqual(outcomes[0].usage, { status: 'known', inputTokens: 100, outputTokens: 40, cachedInputTokens: null, reasoningTokens: null });
  assert.equal(Object.hasOwn(outcomes[0].usage, 'cost'), false);
  assert(observations.every(value => value.cost === undefined), 'subscription usage does not create an estimated or zero-priced charge');
  t.diagnostic('One actual local subscription-protocol request; 100/40 provider tokens and no reported amount. No real account, durable task adoption or invoice validation.');
});

function batchPlanningInput(owner, pages, visual) {
  const requestBody = { version: 'material-update-plan-request-v1', basis: { projectId: owner.projectId, taskId: owner.taskId,
    mode: 'empty-book', chapter: 1, canonRevision: 0, prefixCanonRevision: 0, acceptedChapterCount: 0,
    restorationGeneration: 0, policyHash: hash('transport-policy') },
    creationRef: { version: 'creation-updated-design-ref-v1', taskId: owner.taskId, hash: hash('design'), inputHash: hash('design-input') },
    sourcePlan: null, protection: { hash: hash([]), nodeCount: 0 }, nodeNamespace: 'transport:', limits: MATERIAL_UPDATE_PLAN_LIMITS };
  return { version: 'material-application-plan-input-v3', applicationHash: owner.applicationHash, evidenceHash: owner.evidenceHash,
    request: { ...requestBody, hash: hash(requestBody) }, stage: 'sources',
    progress: { operations: 0, affected: 0, covered: 0, targets: 0, addressed: 0, proposalHash: null,
      outputs: 0, deleted: 0, verified: 0, verifications: 0 }, notes: '',
    required: pages.length ? { id: pages[0].id, hash: pages[0].hash, purpose: 'source' } : null,
    pages, catalog: null, structure: null, ...(visual ? { visual } : {}) };
}
function planningPage(id, text) {
  return { id, category: 'material', label: id, hash: hashText(text), start: 0, end: [...text].length, total: [...text].length, text };
}

test('material-application-plan legacy v1/v2 instructions, schema and packet remain byte-identical', () => {
  // Captured from the pre-batching build; these are wire bytes, not just shape checks.
  const expected = {
    v1: ['f970480cbaa28f906c730bbbe42428465d12ceac927f0b4ec886412d5b5b801a',
      '078bdc17af358d02acdbbb855c9cee8007a5bfbfea05158ff695be5bcae7d497', '5901e0b9a202938d9143fe36ef0ca130c63d4846151f81447ecaab007953f7f5'],
    v2: ['a08b8d7fd75db985535d08837ecf88c60b9b559de8b2d8e542320f73636a4edf',
      'b7e063bcbdd1bc737a3e3aa134f0e6c0af5d673f2c75ce22791d8d5b33fd143e', '7b77d661d62550bb99a092cfef8c7a0bd71fd1bb50e76911cde0d18f017d94ff'],
  };
  const owner = { projectId: 'legacy-project', applicationId: 'legacy-application', taskId: 'legacy-parent',
    applicationHash: hash('application'), evidenceHash: hash('evidence') };
  for (const version of ['v1', 'v2']) {
    const scope = compileMaterialApplicationPlanScope(owner, 0, hash('previous'), { input: {
      version: `material-application-plan-input-${version}`, stage: 'sources', page: {
        id: 'source-1', category: 'material', label: '固定材料', hash: hash('正文😀'), start: 0, end: 3, total: 3, text: '正文😀' } } });
    const operation = materialApplicationPlanOperation(scope, (_scope, value) => value);
    const instructions = version === 'v1' ? MATERIAL_APPLICATION_PLAN_INSTRUCTIONS : MATERIAL_APPLICATION_PLAN_V2_INSTRUCTIONS;
    assert.equal(operation.instructions, instructions);
    assert.deepEqual([hashText(instructions), hashText(JSON.stringify(operation.schema)),
      hashText(JSON.stringify(operation.packet(scope)))], expected[version]);
  }
});

for (const [route, version] of [['chatgpt', 'v1'], ['copilot', 'v1'], ['api', 'v3'], ['chatgpt', 'v3'], ['copilot', 'v3']])
test(`${route} material-application-plan ${version} preserves frozen PNG, raw output and automatic usage`, { timeout: 30000 }, async t => {
  // The scope and actual image are fixed at this transport boundary. Durable
  // planning action order and adoption are covered by the Store execution test.
  const f = await materialUpdateImageFixture(t), visual = materialUpdatePacketImage(f.packet);
  const owner = { projectId: f.project.id, applicationId: 'transport-material-application', taskId: f.task.id,
    applicationHash: hash('frozen-application'), evidenceHash: hash('frozen-impact-evidence') };
  const input = version === 'v1' ? { version: 'material-application-plan-input-v1', stage: 'sources', visual,
    page: { source: materialRef(f.image), imageReference: f.image.imageReference, text: '配色参考，身份未知。' } }
    : batchPlanningInput(owner, [planningPage('visual-material', '配色参考，身份未知。')], visual);
  const scope = compileMaterialApplicationPlanScope(owner, 0, hash('fixed-application-work-root'), { input });
  const packet = buildMaterialApplicationPlanPacket(scope), tool = 'submit_material_application_plan';
  const submission = { version: version === 'v1' ? 'material-application-plan-submission-v1' : 'material-application-plan-submission-v2', scopeHash: scope.hash,
    action: 'acknowledge', notes: '收到固定参考图；尚未修改规划或正文。' };
  const schema = materialApplicationPlanSubmissionSchema(scope);
  assert.equal(schema.type, 'object'); assert.equal(Value.Check(schema, submission), true);
  assert.equal(Value.Check(schema, { ...submission, action: 'read' }), false, 'read still requires its query');
  assert.equal(Value.Check(schema, { ...submission, query: { kind: 'catalog', offset: 0 } }), false, 'acknowledge cannot borrow another action field');
  assert.equal(Value.Check(schema, { ...submission, usage: { inputTokens: 100 } }), false, 'tools never accept reported token counts');
  const requestId = `material-application-plan-${route}`, events = [], outcomes = [], observations = [], wires = [];
  const remote = await transport(t, f, (_fixture, body) => {
    assert.deepEqual(inputFrom(body), { operation: 'material-application-plan', scope });
    const users = (body.messages ?? body.input).filter(message => message.role === 'user'); assert.equal(users.length, 1);
    const pictures = images(users[0]); assert.equal(pictures.length, 1); assert.equal(images(body).length, 1);
    assert.deepEqual(Buffer.from(pictures[0].split(',')[1], 'base64'), f.pixels);
    assert.deepEqual(inputFrom(body).scope.input.visual, visual);
    assert.deepEqual(body.tools.flatMap(value => value.type === 'namespace' ? value.tools : [value.function ?? value]).map(value => value.name), [tool]);
    return { input: { scope }, submitted: submission, tool, imageCount: pictures.length };
  });
  t.after(() => t.diagnostic(JSON.stringify({ route, actualRequests: remote.actual.length, events,
    transportErrors: remote.errors.map(error => ({ message: String(error), stack: error.stack })) })));
  let authorizations = 0, reads = 0, validations = 0;
  const authorization = { async useAccessToken(_id, operation, signal) { authorizations++; return operation('synthetic-material-application-plan', signal ?? new AbortController().signal, { expiresAt: null }); } };
  const hooks = {
    async beforeRequest(preparation) { assert.deepEqual(preparation, { image: { scopeId: scope.id, readId: `book-source-image-${scope.hash}`, viewHash: visual.view.hash } }); events.push('reserve'); return requestId; },
    async recordDelivery(id, deliveredPacket, actual) { assert.equal(id, requestId); assert.deepEqual(deliveredPacket, packet);
      const proof = validateMaterialApplicationPlanWire(actual, packet); assert.equal(proof.requestHash, hashText(actual.body));
      assert.deepEqual(proof.visual, { version: 'book-source-image-delivery-v1', image: materialApplicationPlanPacketImage(packet) });
      wires.push(actual); events.push('delivery'); },
    async receiveRaw(id, value) { assert.equal(id, requestId); assert.equal(value.toolCalls.length, 1); assert.equal(value.toolCalls[0].name, tool);
      assert.equal(value.toolCalls[0].arguments, JSON.stringify(submission)); events.push('raw'); },
    async afterRequest(id, value) { assert.equal(id, requestId); outcomes.push(value); events.push('settle'); },
    async observeBilling(id, value) { assert.equal(id, requestId); observations.push(value); },
    async closeRequestAccounting(id) { assert.equal(id, requestId); events.push('close-accounting'); },
    async closeRequestOutput(id) { assert.equal(id, requestId); events.push('close-output'); },
  };
  const make = (supportsVision, pixels = f.pixels) => {
    const options = { scope, hooks,
      validateSubmission(bound, value) { validations++; assert.deepEqual(bound, scope); assert.deepEqual(value, submission); return value; },
      image: { supportsVision, read(source) { reads++; assert.deepEqual(source, visual.source); return pixels; } } };
    if (route === 'api') return new PiMaterialApplicationPlanProvider({ ...options, maxModelTurns: 1,
      connect: transport => createApiConnection({ id: 'material-application-plan-api', modelId: 'gpt-4.1',
        protocol: 'openai-completions', baseUrl: remote.baseUrl, imageInput: true }, 'synthetic-material-plan-key', { ...transport, timeoutMs: 15000 }) });
    if (route === 'chatgpt') return new PiMaterialApplicationPlanProvider({ ...options, maxModelTurns: 1,
      connect: transport => createChatGptConnection({ id: 'material-application-plan-chatgpt', registrationId: 'oaiapp_material_plan', modelId: 'gpt-4.1', imageInput: true }, authorization,
        { ...transport, timeoutMs: 15000, createTransport: (profile, key, options) => createApiConnection({ ...profile, baseUrl: remote.baseUrl }, key, options) }) });
    return new CopilotMaterialApplicationPlanProvider({ ...options, accountId: 'synthetic-material-plan-account', modelId: 'gpt-4.1', authorization,
      experimental: true, timeoutMs: 15000, maxModelRequests: 1,
      testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: remote.baseUrl, apiKey: 'synthetic-material-plan-key' } } });
  };
  assert.throws(() => make(false), error => error?.code === 'MATERIAL_IMAGE_UNSUPPORTED');
  assert.equal(reads, 0);
  const replacement = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#ed2f47' } }).png().toBuffer();
  assert.throws(() => make(true, replacement), error => error?.code === 'MATERIAL_IMAGE_TRANSPORT');
  assert.equal(authorizations, 0); assert.deepEqual(events, []); assert.deepEqual(remote.actual, []);
  const provider = make(true), changedScope = compileMaterialApplicationPlanScope({ ...owner, applicationId: 'another-application' }, 0,
    hash('fixed-application-work-root'), { input });
  await assert.rejects(provider.assess(changedScope, new AbortController().signal), error => error?.code === 'MATERIAL_APPLICATION_PLAN_WORK_CHANGED');
  await provider.drain(); assert.equal(authorizations, 0); assert.deepEqual(events, []); assert.deepEqual(remote.actual, []);
  const result = await provider.assess(scope, new AbortController().signal); await provider.drain();
  assert.deepEqual(remote.errors, []); assert.equal(remote.actual.length, 1); assert.equal(wires.length, 1); assert.equal(reads, 2); assert.equal(validations, 1);
  assert.equal(result.requestId, requestId); assert.deepEqual(result.submission, submission);
  assert.equal(wires[0].body, remote.actual[0].serialized);
  const replacedWire = { ...wires[0], body: wires[0].body.replace(f.pixels.toString('base64'), replacement.toString('base64')) };
  assert.notEqual(replacedWire.body, wires[0].body); assert.deepEqual(inputFrom(JSON.parse(replacedWire.body)), { operation: 'material-application-plan', scope });
  assert.throws(() => validateMaterialApplicationPlanWire(replacedWire, packet));
  for (const kind of ['reserve', 'delivery', 'raw', 'settle', 'close-accounting', 'close-output']) assert.equal(events.filter(value => value === kind).length, 1, kind);
  assert(events.indexOf('raw') < events.indexOf('settle')); assert(events.indexOf('settle') < events.indexOf('close-accounting'));
  assert.equal(outcomes.length, 1); assert.equal(outcomes[0].status, 'succeeded');
  assert.deepEqual(outcomes[0].usage, { status: 'known', inputTokens: 100, outputTokens: 40, cachedInputTokens: null, reasoningTokens: null });
  assert.equal(Object.hasOwn(outcomes[0].usage, 'cost'), false);
  assert(observations.every(value => value.cost === undefined), 'subscription tokens must not manufacture a charge or a zero-cost claim');
  t.diagnostic('One actual local planning request; fixed PNG, exact raw submission, automatic 100/40 tokens and one accounting/output close. Real account access and invoices are not exercised.');
});

for (const route of ['api', 'chatgpt', 'copilot']) test(`${route} material-application-plan v3 delivers a complete bounded batch in one model request`, { timeout: 30000 }, async t => {
  const owner = { projectId: 'batch-project', applicationId: 'batch-application', taskId: 'batch-parent',
    applicationHash: hash('batch-application'), evidenceHash: hash('batch-evidence') };
  // JSON escaping and astral characters must survive the actual wire without
  // confusing text code points with UTF-16 units or serialized packet bytes.
  const pages = [planningPage('first-material', '甲😀\\"'.repeat(1000)), planningPage('second-material', '乙\n\\"'.repeat(1000))];
  assert.equal(pages.reduce((sum, page) => sum + [...page.text].length, 0), 8000);
  const input = batchPlanningInput(owner, pages), scope = compileMaterialApplicationPlanScope(owner, 0, hash('batch-root'), { input });
  const packet = buildMaterialApplicationPlanPacket(scope), tool = 'submit_material_application_plan';
  const submission = { version: 'material-application-plan-submission-v2', scopeHash: scope.hash,
    action: 'acknowledge', notes: '确认本次送达的两份完整材料，尚未发布或赋予正文权限。' };
  const operation = materialApplicationPlanOperation(scope, (_scope, value) => value);
  assert.equal(operation.instructions, MATERIAL_APPLICATION_PLAN_V3_INSTRUCTIONS);
  assert.equal(Value.Check(operation.schema, submission), true);
  assert.equal(Value.Check(operation.schema, { ...submission, version: 'material-application-plan-submission-v3' }), false);
  assert.equal(Value.Check(operation.schema, { ...submission, pages }), false, 'model output cannot self-attest received pages');
  const { pages: _batchPages, ...singleInput } = input;
  const v2 = compileMaterialApplicationPlanScope(owner, 0, hash('batch-root'), { input: {
    ...singleInput, version: 'material-application-plan-input-v2', page: pages[0] } });
  const normalizeScope = schema => JSON.stringify(schema).replaceAll(scope.hash, 'SCOPE').replaceAll(v2.hash, 'SCOPE');
  assert.equal(normalizeScope(operation.schema), normalizeScope(materialApplicationPlanSubmissionSchema(v2)), 'v3 retains the v2 action schema');
  const events = [], outcomes = [], observations = [], wires = [], requestId = `batch-${route}`;
  const remote = await transport(t, {}, (_fixture, body) => {
    assert.deepEqual(inputFrom(body), { operation: 'material-application-plan', scope });
    assert.deepEqual(images(body), []);
    assert.deepEqual(body.tools.flatMap(value => value.type === 'namespace' ? value.tools : [value.function ?? value]).map(value => value.name), [tool]);
    return { input: { scope }, submitted: submission, tool, imageCount: 0 };
  });
  const hooks = {
    async beforeRequest(preparation) { assert.equal(preparation?.image, undefined); events.push('reserve'); return requestId; },
    async recordDelivery(id, actualPacket, actual) { assert.equal(id, requestId); assert.deepEqual(actualPacket, packet);
      const proof = validateMaterialApplicationPlanWire(actual, packet); assert.equal(proof.visual, undefined);
      assert.equal(proof.requestHash, hashText(actual.body)); wires.push(actual); events.push('delivery'); },
    async receiveRaw(id, raw) { assert.equal(id, requestId); assert.equal(raw.toolCalls.length, 1);
      assert.equal(raw.toolCalls[0].name, tool); assert.equal(raw.toolCalls[0].arguments, JSON.stringify(submission)); events.push('raw'); },
    async afterRequest(id, outcome) { assert.equal(id, requestId); outcomes.push(outcome); events.push('settle'); },
    async observeBilling(id, value) { assert.equal(id, requestId); observations.push(value); },
    async closeRequestAccounting(id) { assert.equal(id, requestId); events.push('close-accounting'); },
    async closeRequestOutput(id) { assert.equal(id, requestId); events.push('close-output'); },
  };
  const authorization = { async useAccessToken(_id, execute, signal) {
    return execute('synthetic-batch-key', signal ?? new AbortController().signal, { expiresAt: null }); } };
  const options = { scope, hooks, validateSubmission(bound, value) { assert.deepEqual(bound, scope); assert.deepEqual(value, submission); return value; } };
  const provider = route === 'copilot' ? new CopilotMaterialApplicationPlanProvider({ ...options,
    accountId: 'synthetic-batch-account', modelId: 'gpt-4.1', authorization, experimental: true, timeoutMs: 15000, maxModelRequests: 1,
    testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: remote.baseUrl, apiKey: 'synthetic-batch-key' } } })
    : new PiMaterialApplicationPlanProvider({ ...options, maxModelTurns: 1, connect: transport => route === 'api'
      ? createApiConnection({ id: 'batch-api', modelId: 'gpt-4.1', protocol: 'openai-completions', baseUrl: remote.baseUrl },
        'synthetic-batch-key', { ...transport, timeoutMs: 15000 })
      : createChatGptConnection({ id: 'batch-chatgpt', registrationId: 'oaiapp_batch', modelId: 'gpt-4.1' }, authorization,
        { ...transport, timeoutMs: 15000, createTransport: (profile, key, options) => createApiConnection({ ...profile, baseUrl: remote.baseUrl }, key, options) }) });
  const result = await provider.assess(scope, new AbortController().signal); await provider.drain();
  assert.deepEqual(remote.errors, []); assert.equal(remote.actual.length, 1); assert.equal(wires.length, 1);
  assert.equal(wires[0].body, remote.actual[0].serialized); assert.deepEqual(result, { requestId, submission });
  const omitted = JSON.parse(wires[0].body), user = (omitted.messages ?? omitted.input).find(message => message.role === 'user');
  const missingPage = JSON.stringify({ operation: 'material-application-plan', scope: { ...scope, input: { ...input, pages: pages.slice(0, 1) } } });
  if (typeof user.content === 'string') user.content = missingPage;
  else user.content.find(part => ['text', 'input_text'].includes(part.type)).text = missingPage;
  assert.throws(() => validateMaterialApplicationPlanWire({ ...wires[0], body: JSON.stringify(omitted) }, packet),
    'an actual request missing the second page cannot attest the full batch');
  for (const kind of ['reserve', 'delivery', 'raw', 'settle', 'close-accounting', 'close-output']) assert.equal(events.filter(value => value === kind).length, 1, kind);
  assert(events.indexOf('raw') < events.indexOf('settle')); assert(events.indexOf('settle') < events.indexOf('close-accounting'));
  assert.equal(outcomes.length, 1); assert.equal(outcomes[0].status, 'succeeded');
  assert.deepEqual(outcomes[0].usage, { status: 'known', inputTokens: 100, outputTokens: 40, cachedInputTokens: null, reasoningTokens: null });
  // Terminal usage is carried by settle; an extra billing observation is optional.
  assert(observations.every(value => value.cost === undefined));
  t.diagnostic('One real local protocol request delivers both pages and records one 100/40-token outcome. No durable workflow adoption or real account/model quality is claimed.');
});
