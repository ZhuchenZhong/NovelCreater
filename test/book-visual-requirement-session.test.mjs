import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { createServer } from 'node:http';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createChatGptConnection } from '../dist/agent/chatgpt-connection.js';
import { PiBookReviewOperationProvider } from '../dist/agent/pi-book-reviewer.js';
import { CopilotBookReviewOperationProvider } from '../dist/agent/copilot-book-reviewer.js';
import { PiBookRepairWorkProvider, CopilotBookRepairWorkProvider } from '../dist/agent/book-repair-work-provider.js';
import { createBookRepairWorkHooks } from '../dist/agent/book-repair-work-hooks.js';
import { bookIssueReviewOperationFor } from '../dist/agent/book-issue-review-operation.js';
import { bookVisualRequirementImageInput } from '../dist/agent/book-source-image-transport.js';
import { validateBookReviewWire } from '../dist/agent/book-review-wire.js';
import { buildBookRepairWorkPacket, validateBookRepairWorkWire } from '../dist/agent/book-repair-work-wire.js';
import { validateBookIssueReviewInput, validateBookIssueReviewSubmission } from '../dist/book-closure/issue-review-domain.js';
import { validateBookRepairWorkInput, validateBookRepairWorkSubmission } from '../dist/book-closure/repair-work-validation.js';

// These are exact outbound inputs captured from the real API completion
// regression, not synthetic adoption authority. Here only transport is repeated:
// the owner sink records hooks and never creates a candidate, receipt or bill.
const captured = JSON.parse(gunzipSync(readFileSync(new URL('./helpers/book-visual-transport-golden.json.gz', import.meta.url))).toString('utf8'));
const sha = value => createHash('sha256').update(value).digest('hex');

function respond(response, body, toolName, submission) {
  const args = JSON.stringify(submission);
  if (!body.input) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ id: 'visual-native', object: 'chat.completion', created: 1, model: 'gpt-4.1',
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'visual-call', type: 'function',
        function: { name: toolName, arguments: args } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } })); return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
  const item = { id: 'fc-visual', call_id: 'visual-call', type: 'function_call', name: toolName, namespace: 'novel', arguments: '', status: 'in_progress' };
  emit({ type: 'response.created', response: { id: 'visual-chatgpt', object: 'response', status: 'in_progress', output: [] } });
  emit({ type: 'response.output_item.added', output_index: 0, item });
  emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args });
  emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args });
  const final = { ...item, arguments: args, status: 'completed' };
  emit({ type: 'response.output_item.done', output_index: 0, item: final });
  emit({ type: 'response.completed', response: { id: 'visual-chatgpt', object: 'response', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 40 } } }); response.end();
}

for (const route of ['chatgpt', 'copilot']) for (const stage of ['issue', 'apply', 'verify']) {
  test(`${route} actually delivers frozen visual requirement pixels with ${stage}, exact raw and one automatic usage settlement`, { timeout: 30000 }, async t => {
    const { input, submission, inputHash, submissionHash } = captured.operations[stage];
    assert.equal(sha(JSON.stringify(input)), inputHash); assert.equal(sha(JSON.stringify(submission)), submissionHash);
    if (stage === 'issue') { validateBookIssueReviewInput(input); validateBookIssueReviewSubmission(submission, input); }
    else { validateBookRepairWorkInput(input); validateBookRepairWorkSubmission(submission, input); }
    const pixels = Buffer.from(captured.image.base64, 'base64'), visual = input.scope.visualRequirement;
    assert(visual); assert.equal(sha(pixels), visual.image.view.hash); assert.equal(pixels.length, visual.image.view.bytes);
    const toolName = stage === 'issue' ? 'submit_book_issue_review' : 'submit_book_repair_work';
    const packet = stage === 'issue' ? bookIssueReviewOperationFor(input).buildPacket(input) : buildBookRepairWorkPacket(input);
    const events = [], wires = [], failures = [], requestId = `${route}-${stage}-attempt`;
    const before = preparation => {
      assert.deepEqual(preparation, { image: { scopeId: input.scopeId, readId: `book-source-image-${input.scopeHash}`, viewHash: visual.image.view.hash } });
      events.push('reserve'); return requestId;
    };
    const delivery = (id, wire) => {
      assert.equal(id, requestId);
      const proof = stage === 'issue' ? validateBookReviewWire(wire, packet) : validateBookRepairWorkWire(wire, packet);
      assert.deepEqual(proof.visual, { version: 'book-source-image-delivery-v1', image: visual.image });
      assert.equal(proof.requestHash, sha(wire.body)); events.push('delivery'); wires.push(wire);
    };
    const raw = (id, value) => { assert.equal(id, requestId); assert.equal(value.toolCalls.length, 1); assert.equal(value.toolCalls[0].name, toolName);
      assert.deepEqual(JSON.parse(value.toolCalls[0].arguments), submission); events.push('raw'); };
    const settle = (id, value) => { assert.equal(id, requestId); assert.equal(value.status, 'succeeded');
      assert.equal(value.usage.status, 'known'); assert.equal(value.usage.inputTokens, 100); assert.equal(value.usage.outputTokens, 40); events.push('settle'); };
    const close = (id, kind) => { assert.equal(id, requestId); events.push(kind); };
    const lease = { projectId: input.scope.projectId, jobId: input.scope.jobId, token: 'transport-owner-only', fence: 1 };
    const metadata = { connectionId: `visual-${route}`, modelId: 'gpt-4.1', protocol: route === 'chatgpt' ? 'openai-responses' : 'copilot-sdk' };
    const owner = {
      getMaterialImageBytes(projectId, source) { assert.equal(projectId, input.scope.projectId); assert.deepEqual(source, visual.image.source); return pixels; },
      beginBookRepairWorkRequest(actualLease, value) { assert.deepEqual(actualLease, lease); assert.equal(value.scopeId, input.scopeId); assert.deepEqual(value.metadata, metadata); events.push('reserve'); return { id: requestId }; },
      recordBookRepairWorkDelivery(actualLease, id, wire) { assert.deepEqual(actualLease, lease); delivery(id, wire); },
      recordBookRepairWorkRaw(actualLease, id, value) { assert.deepEqual(actualLease, lease); raw(id, value); },
      finishModelRequest(actualLease, id, value) { assert.deepEqual(actualLease, lease); settle(id, value); },
      recordModelBillingObservation(actualLease, id) { assert.deepEqual(actualLease, lease); assert.equal(id, requestId); },
      closeModelRequestAccounting(_lease, id) { close(id, 'close-accounting'); },
      closeBookRepairWorkOutput(_lease, id) { close(id, 'close-output'); },
    };
    const baseHooks = stage === 'issue' ? {
      beforeRequest: async preparation => before(preparation), recordDelivery: async (id, supplied, wire) => { assert.deepEqual(supplied, packet); delivery(id, wire); },
      receiveRaw: async (id, value) => raw(id, value), afterRequest: async (id, value) => settle(id, value),
      closeRequestAccounting: async id => close(id, 'close-accounting'), closeRequestOutput: async id => close(id, 'close-output'),
    } : createBookRepairWorkHooks(owner, lease, input, metadata, error => { failures.push(error); });
    const hooks = stage === 'issue' ? baseHooks : { ...baseHooks, async beforeRequest(preparation) {
      assert.deepEqual(preparation, { image: { scopeId: input.scopeId, readId: `book-source-image-${input.scopeHash}`, viewHash: visual.image.view.hash } });
      return baseHooks.beforeRequest(preparation);
    } };
    let sent = 0;
    const server = createServer((request, response) => { void (async () => {
      try {
        const chunks = []; for await (const chunk of request) chunks.push(chunk); const body = JSON.parse(Buffer.concat(chunks).toString()); sent++;
        assert.equal(sent, 1); const messages = body.messages ?? body.input, users = messages.filter(message => message.role === 'user');
        assert.equal(users.length, 1); assert(Array.isArray(users[0].content));
        const text = users[0].content.find(part => ['text', 'input_text'].includes(part.type)).text;
        assert.equal(text.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''), packet.text);
        const images = users[0].content.filter(part => ['image_url', 'input_image'].includes(part.type)); assert.equal(images.length, 1);
        const url = typeof images[0].image_url === 'string' ? images[0].image_url : images[0].image_url.url;
        assert.deepEqual(Buffer.from(url.split(',')[1], 'base64'), pixels);
        assert.deepEqual(body.tools.flatMap(tool => tool.type === 'namespace' ? tool.tools : [tool.function ?? tool]).map(tool => tool.name), [toolName]);
        respond(response, body, toolName, submission);
      } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
    })(); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`, initialImage = bookVisualRequirementImageInput(owner, input, true, route === 'copilot');
    const authorization = { async useAccessToken(_id, operation, signal) { return operation('synthetic-visual-token', signal ?? new AbortController().signal, { expiresAt: null }); } };
    let provider;
    if (route === 'chatgpt') {
      const connect = transport => createChatGptConnection({ id: metadata.connectionId, registrationId: 'oaiapp_visual_transport', modelId: metadata.modelId, imageInput: true }, authorization,
        { ...transport, timeoutMs: 15000, createTransport: (profile, key, options) => createApiConnection({ ...profile, baseUrl }, key, options) });
      provider = stage === 'issue' ? new PiBookReviewOperationProvider({ hooks, initialImage, connect, operation: bookIssueReviewOperationFor(input), maxModelTurns: 1 })
        : new PiBookRepairWorkProvider({ hooks, initialImage, connect, stage, maxModelTurns: 1 });
    } else {
      const options = { hooks, initialImage, accountId: 'synthetic-visual-account', modelId: metadata.modelId, authorization, experimental: true,
        timeoutMs: 15000, maxModelRequests: 1, testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl, apiKey: 'synthetic-visual-key' } } };
      provider = stage === 'issue' ? new CopilotBookReviewOperationProvider({ ...options, operation: bookIssueReviewOperationFor(input) }) : new CopilotBookRepairWorkProvider({ ...options, stage });
    }
    const result = await provider.assess(input, new AbortController().signal); await provider.drain();
    assert.deepEqual(failures, []); assert.equal(result.requestId, requestId); assert.deepEqual(result.submission, submission);
    assert.equal(sent, 1); assert.equal(wires.length, 1);
    for (const kind of ['reserve', 'delivery', 'raw', 'settle', 'close-accounting', 'close-output']) assert.equal(events.filter(value => value === kind).length, 1, kind);
    assert(events.indexOf('raw') < events.indexOf('settle')); assert(events.indexOf('settle') < events.indexOf('close-accounting'));
  });
}
