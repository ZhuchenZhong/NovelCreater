import assert from 'node:assert/strict';
import test from 'node:test';
import { getCurrentTools } from '@earendil-works/pi-ai';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { buildChatGptRequest, validChatGptToolEvent } from '../dist/agent/chatgpt-request-policy.js';
import { intentContext, intentSubmission } from './helpers/book-intent-fixture.mjs';
import { call, calls, fixtureModel, scriptedStream, results } from './helpers/pi-stream.mjs';

test('Pi intent refuses unread and same-turn context before accepting an exact later-turn decision', async () => {
  const context = intentContext(), good = intentSubmission(context);
  const stream = scriptedStream([
    transcript => {
      assert.deepEqual(getCurrentTools(transcript.messages).map(tool => tool.name).sort(), ['read_context', 'submit_book_intent']);
      return calls(call('early', 'submit_book_intent', good));
    },
    calls(call('read', 'read_context', {}), call('too-soon', 'submit_book_intent', good)),
    transcript => {
      assert.equal(results(transcript).filter(result => result.isError).length, 2);
      const supplied = results(transcript).find(result => result.toolName === 'read_context');
      assert.deepEqual(JSON.parse(supplied.content[0].text), { operation: 'book-intent', context });
      return calls(call('allowed', 'submit_book_intent', good));
    },
  ]);
  const provider = new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn,
    memory: { bind() { assert.fail('Intent has no canon mutation/read capability'); } },
    extensions: { catalog() { assert.fail('Intent does not open unrelated extension operations'); } } });
  assert.deepEqual(await provider.intent(context, new AbortController().signal), good); stream.verify();
});

test('Pi intent rejects a forged completion field before domain tool execution', async () => {
  const context = intentContext(), stream = scriptedStream([
    calls(call('read', 'read_context', {})),
    calls(call('bad', 'submit_book_intent', { ...intentSubmission(context), completed: true })),
  ]);
  const provider = new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn });
  await assert.rejects(provider.intent(context, new AbortController().signal), { code: 'INVALID_INPUT' }); stream.verify();
});

test('ChatGPT intent uses the writing namespace and cannot return under a different namespace', () => {
  const raw = { model: 'fixture', input: [], tools: [{ type: 'function', name: 'submit_book_intent', parameters: { type: 'object' } }] };
  const output = buildChatGptRequest(raw, 'fixture');
  assert.equal(output.tools[0].name, 'novel'); assert.equal(output.tools[0].tools[0].name, 'submit_book_intent');
  assert.equal(validChatGptToolEvent({ type: 'response.output_item.done', item: { type: 'function_call', name: 'submit_book_intent', namespace: 'novel' } }), true);
  assert.equal(validChatGptToolEvent({ type: 'response.output_item.done', item: { type: 'function_call', name: 'submit_book_intent', namespace: 'other' } }), false);
});

test('native Copilot intent actually consumes its fixed context and exposes only the two intent tools', { timeout: 30000 }, async () => {
  const context = intentContext(), submission = intentSubmission(context, { action: 'begin-review', chapters: null, instruction: '' }), requests = [], outcomes = [];
  const provider = new CopilotLiteraryProvider({ modelId: 'gpt-4.1', accountId: 'intent-test', experimental: true, timeoutMs: 10000,
    authorization: { async useAccessToken(_id, use, signal) { return use('synthetic-token', signal ?? new AbortController().signal); } },
    hooks: { async beforeRequest() { return `request-${requests.length + 1}`; }, async afterRequest(id, outcome) { outcomes.push({ id, outcome }); } },
    testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-key' },
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body); requests.push(body);
        assert.deepEqual(body.tools.map(tool => tool.function.name).sort(), ['read_context', 'submit_book_intent']);
        const tool = body.messages.findLast(message => message.role === 'tool');
        if (tool) assert.deepEqual(JSON.parse(tool.content), { operation: 'book-intent', context });
        const name = tool ? 'submit_book_intent' : 'read_context', args = tool ? submission : {};
        return Response.json({ id: 'intent-response', object: 'chat.completion', model: 'gpt-4.1', created: 1,
          choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
            tool_calls: [{ id: `call-${requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
          usage: { prompt_tokens: 100, completion_tokens: 30 } });
      } } });
  assert.deepEqual(await provider.intent(context, new AbortController().signal), submission); await provider.drain();
  assert.equal(requests.length, 2); assert.equal(outcomes.length, 2); assert(outcomes.every(item => item.outcome.status === 'succeeded'));
});
