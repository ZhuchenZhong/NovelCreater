import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { NovelStore } from '../dist/core/store.js';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { createChatGptConnection } from '../dist/agent/chatgpt-connection.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createLiteraryMaterialAccess, validateMaterialContext } from '../dist/agent/material-tools.js';
import { prepareDocumentMaterial, preparedDocumentPreview } from '../dist/materials/document-admission.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { fixtureModel, scriptedStream, calls, call, results } from './helpers/pi-stream.mjs';
import { textPdf } from './helpers/pdf-fixtures.mjs';
import { makeDocx, docxParagraph, docxRun, WORD_NS } from './helpers/docx-fixtures.mjs';

const expected = state => ({ revision: state.revision, hash: state.hash });
async function fixture(t) {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '文档来源开书', genres: ['关系'], brief: '根据文档提取文字创作，保留未处理内容的限制。' });
  const docx = await makeDocx(docxParagraph(docxRun('中文DOCX_TEXT_CANARY_人物拒绝遗忘。') + '<w:r><w:footnoteReference w:id="1"/></w:r>'), {
    'word/footnotes.xml': `<w:footnotes xmlns:w="${WORD_NS}"><w:footnote w:id="1">${docxParagraph(docxRun('FOOTNOTE_UNREAD_CANARY'))}</w:footnote></w:footnotes>`,
  });
  const saved = [];
  for (const [format, raw, purpose] of [
    ['pdf', textPdf([{ text: 'PDF_TEXT_CANARY_Hero remembers.', image: true }]), 'requirement'],
    ['docx', docx, 'idea'],
  ]) {
    const prepared = await prepareDocumentMaterial(project.id, store.getRestorationState(project.id).generation, raw, format);
    const preview = preparedDocumentPreview(prepared); assert.equal(preview.extraction.status, 'ready');
    const input = { filename: `设定.${format}`, title: `${format}材料`, sourceNote: '真实本地解析夹具', format, encoding: 'binary', purpose,
      selected: true, hidden: false, rawBase64: raw.toString('base64'), acceptedTextOnly: { artifactHash: preview.extraction.artifactHash } };
    saved.push({ input, value: store.savePreparedMaterial(project.id, input, prepared) });
  }
  store.saveMaterial(project.id, { filename: '补充.txt', title: '补充', sourceNote: '', format: 'txt', encoding: 'utf-8', purpose: 'style', selected: true, hidden: false, rawBase64: Buffer.from('备用TXT_TEXT_CANARY_克制表达。').toString('base64') });
  const job = store.createJob(project.id, 1), lease = store.claimJob(project.id, job.id, 300000);
  const f = { store, project, job, lease, saved, state: () => store.getJobCreation(project.id, job.id).state };
  assert.equal(f.state().input.version, 'creation-input-v3');
  store.beginMaterialIntake(lease, expected(f.state())); f.ctx = store.getMaterialIntakeContext(lease);
  f.access = createLiteraryMaterialAccess(store, lease);
  return f;
}

function assertDisclosures(ctx) {
  const input = ctx.creation.input; assert.equal(input.version, 'creation-input-v3');
  const documents = input.sources.filter(source => source.document);
  assert.equal(documents.length, 2);
  for (const { document } of documents) {
    assert.equal(document.coverage, 'text-only'); assert.equal(document.acceptedTextOnly.artifactHash, document.artifactHash);
    assert.ok(document.issues.some(issue => issue.code === (document.format === 'pdf' ? 'images-not-read' : 'notes-not-read')));
  }
  assert.equal(input.sources.filter(source => !source.document).length, 1);
  assert.doesNotMatch(JSON.stringify(ctx), /PDF_TEXT_CANARY|DOCX_TEXT_CANARY|TXT_TEXT_CANARY|FOOTNOTE_UNREAD_CANARY/);
}
function reads(f) {
  return f.ctx.creation.workItem.spans.map((span, index) => ({ name: 'read_material', args: { source: span.source, offset: span.start, limit: span.end - span.start }, id: `source-${index}` }));
}
function intake(f) {
  const manifest = f.store.getMaterialReadManifest(f.project.id, f.ctx.materialScope.id).reads;
  return { workItemId: f.ctx.creation.workItem.id, disposition: 'use', summary: '依据已提取文字保留记忆主题，图像与脚注没有读取。', reason: '用户接受仅文字范围。', facts: [], conflicts: [],
    sourceUses: f.ctx.creation.workItem.spans.map(span => {
      const read = manifest.find(item => item.result.kind === 'text' && item.result.source.materialId === span.source.materialId);
      assert.ok(read); assert.equal(read.result.end, span.end);
      if (span.document) {
        assert.equal(read.result.document.artifactHash, span.document.artifactHash);
        assert.deepEqual(read.result.document.issues, span.document.issues);
        assert.ok(read.result.document.segments.length);
        assert.equal(read.result.document.segments[0].kind, span.document.format === 'pdf' ? 'pdf-page' : 'extracted-paragraph');
      } else assert.equal(read.result.document, undefined);
      return { readId: read.id, source: span.source, textHash: span.textHash, start: span.start, end: span.start + 1, quote: [...read.result.text][0], path: '/summary' };
    }) };
}
function design(ctx) {
  assertDisclosures(ctx);
  const value = creationSubmission(ctx);
  const path = value.stage === 'direction' ? '/content/selectionReason' : value.stage === 'foundation' ? '/content/characters/0/role' : value.stage === 'architecture' ? '/content/book/throughline' : '/content/summary';
  value.sourceUses = ctx.creation.intake.map(guide => ({ intake: guide.ref, path, rationale: '仅使用已整理文字，保留固定文档遗漏。' }));
  return value;
}
async function run(f, provider) {
  const signal = new AbortController().signal;
  f.store.submitMaterialIntake(f.lease, expected(f.state()), f.ctx.materialScope.id, await provider.organize(f.ctx, signal));
  for (let stage = 0; stage < 4; stage++) {
    f.store.beginCreationAttempt(f.lease, expected(f.state()));
    const ctx = f.store.getCreationContext(f.project.id, f.job.id);
    f.store.submitCreation(f.lease, expected(f.state()), await provider.design(ctx, signal));
  }
  assert.equal(f.state().status, 'ready'); assert.equal(f.state().revision, 10);
  assert.deepEqual(f.state().input.sources, f.ctx.creation.input.sources);
}

test('Pi carries PDF/DOCX omissions and exact page/paragraph receipts through intake and all design stages', async t => {
  const f = await fixture(t);
  const script = [calls(call('context', 'read_context', {})),
    transcript => { assertDisclosures(JSON.parse(results(transcript).at(-1).content[0].text).context); return calls(...reads(f).map(({ id, name, args }) => call(id, name, args))); },
    transcript => { const material = JSON.stringify(results(transcript)); assert.match(material, /PDF_TEXT_CANARY/); assert.match(material, /DOCX_TEXT_CANARY/); assert.doesNotMatch(material, /FOOTNOTE_UNREAD_CANARY|NO DEATH/); return calls(call('intake', 'submit_material_intake', intake(f))); },
  ];
  for (const stage of ['direction', 'foundation', 'architecture', 'review']) script.push(calls(call(`read-${stage}`, 'read_context', {})),
    transcript => calls(call(`submit-${stage}`, 'submit_design', design(JSON.parse(results(transcript).at(-1).content[0].text).context))));
  const stream = scriptedStream(script);
  await run(f, new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn, materials: f.access })); stream.verify();
});

test('document omissions cannot be changed in provider context or rewritten from a newer material head', async t => {
  const f = await fixture(t), snapshot = structuredClone(f.ctx.creation.input);
  const altered = structuredClone(f.ctx); altered.creation.input.sources.find(source => source.document).document.issues = [];
  assert.throws(() => validateMaterialContext(altered), error => error.code === 'MATERIAL_SCOPE_CHANGED');
  const changedWindow = structuredClone(f.ctx); changedWindow.creation.workItem.spans[0].plannedReads[0].end--;
  assert.throws(() => validateMaterialContext(changedWindow), error => error.code === 'MATERIAL_SCOPE_CHANGED');
  const first = f.saved[0];
  const { rawBase64, ...metadata } = first.input;
  f.store.saveMaterial(f.project.id, { ...metadata, materialId: first.value.materialId, expected: { materialId: first.value.materialId, version: first.value.version, hash: first.value.hash }, selected: false, acceptedTextOnly: null });
  assert.deepEqual(f.store.getMaterialIntakeContext(f.lease).creation.input, snapshot);
});

function operation(f, body, index, readContext) {
  if (index === 0) return [{ name: 'read_context', args: {} }];
  if (index === 1) { assertDisclosures(readContext(body).context); return reads(f); }
  if (index === 2) return [{ name: 'submit_material_intake', args: intake(f) }];
  if ((index - 3) % 2 === 0) return [{ name: 'read_context', args: {} }];
  return [{ name: 'submit_design', args: design(readContext(body).context) }];
}
function completion(batch) {
  return Response.json({ id: 'document-fixture', object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0, message: { role: 'assistant', content: null,
    tool_calls: batch.map((item, index) => ({ id: `call-${index}-${item.name}`, type: 'function', function: { name: item.name, arguments: JSON.stringify(item.args) } })) }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 120, completion_tokens: 37, total_tokens: 157 } });
}

test('native Copilot consumes document v3 disclosures through its real material tool pipeline', async t => {
  const f = await fixture(t), requests = [], outcomes = [];
  const provider = new CopilotLiteraryProvider({ modelId: 'gpt-4.1', accountId: 'offline-document-fixture', experimental: true, timeoutMs: 10000, materials: f.access,
    authorization: { async useAccessToken(_id, execute, signal) { return execute('gho_document_fixture', signal); } },
    hooks: { async beforeRequest() { return `req-${requests.length}`; }, async afterRequest(id, outcome) { outcomes.push({ id, outcome }); } },
    testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'unused' }, fetch: async (_url, init) => {
      const body = JSON.parse(init.body), index = requests.length; requests.push(body);
      return completion(operation(f, body, index, value => JSON.parse(value.messages.findLast(message => message.role === 'tool').content)));
    } } });
  try { await run(f, provider); } finally { await provider.drain(); }
  assert.equal(requests.length, 11); assert.equal(outcomes.length, 11); assert.ok(outcomes.every(item => item.outcome.status === 'succeeded' && item.outcome.usage.inputTokens === 120));
});

function responseTools(response, batch) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`), output = [];
  emit({ type: 'response.created', response: { id: 'document-response', status: 'in_progress', output: [] } });
  batch.forEach((item, index) => {
    const started = { type: 'function_call', id: `fc_${index}`, call_id: `call_${index}`, namespace: 'novel', name: item.name, arguments: '', status: 'in_progress' };
    const finished = { ...started, arguments: JSON.stringify(item.args), status: 'completed' }; output.push(finished);
    emit({ type: 'response.output_item.added', output_index: index, item: started });
    emit({ type: 'response.function_call_arguments.delta', output_index: index, item_id: started.id, delta: finished.arguments });
    emit({ type: 'response.function_call_arguments.done', output_index: index, item_id: started.id, arguments: finished.arguments });
    emit({ type: 'response.output_item.done', output_index: index, item: finished });
  });
  emit({ type: 'response.completed', response: { id: 'document-response', status: 'completed', output, usage: { input_tokens: 120, output_tokens: 37, total_tokens: 157 } } }); response.end();
}

test('ChatGPT real loopback HTTP preserves document v3 context and exact receipt references', async t => {
  const f = await fixture(t), requests = [], failures = [], outcomes = [];
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')), index = requests.length; requests.push(body);
      responseTools(response, operation(f, body, index, value => JSON.parse(value.input.findLast(item => item.type === 'function_call_output').output)));
    } catch (error) { failures.push(error); response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const connection = createChatGptConnection({ id: 'chatgpt-documents', registrationId: 'oaiapp_doc_fixture', modelId: 'fixture-model' },
    { async useAccessToken(_id, execute, signal) { return execute('synthetic-document-access', signal); } },
    { timeoutMs: 10000, hooks: { async beforeRequest() { return `req-${requests.length}`; }, async afterRequest(id, outcome) { outcomes.push({ id, outcome }); } },
      createTransport(profile, key, options) { return createApiConnection({ ...profile, baseUrl: `http://127.0.0.1:${server.address().port}/v1` }, key, options); } });
  try { await run(f, new PiLiteraryProvider({ ...connection, materials: f.access })); } finally { await connection.drain(); }
  if (failures.length) throw failures[0]; assert.equal(requests.length, 11); assert.equal(outcomes.length, 11); assert.ok(outcomes.every(item => item.outcome.status === 'succeeded' && item.outcome.usage.inputTokens === 120));
});
