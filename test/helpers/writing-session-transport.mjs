import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createApiConnection } from '../../dist/agent/api-connection.js';
import { createApiWritingSession } from '../../dist/agent/api-writing-session.js';
import { createChatGptWritingSession } from '../../dist/agent/chatgpt-writing-session.js';
import { createCopilotWritingSession } from '../../dist/agent/copilot-writing-session.js';

/** Loopback scripted responses exercise the real Pi/native sessions, not model quality. */
export async function writingTransport(t, source, store, choose, options = {}) {
  const requests = [], payloads = [], workPayloads = [], failures = [], modelId = source === 'copilot' ? 'gpt-4.1' : 'fixture-model';
  let callSequence = 0;
  const callId = name => `call-${name}${options.uniqueCallIds ? `-${++callSequence}` : ''}`;
  const select = async body => {
    requests.push(body);
    for (const message of body.input ?? body.messages ?? []) {
      if (message.role !== 'user') continue;
      const content = typeof message.content === 'string' ? message.content
        : message.content?.find(part => ['text', 'input_text'].includes(part.type))?.text;
      let input; try { input = JSON.parse(content?.replace(/^<current_datetime>[^<]+<\/current_datetime>\n/u, '') ?? ''); } catch { continue; }
      if (!['book-repair-work-scope-v1', 'book-repair-work-scope-v2'].includes(input?.scope?.version)) continue;
      assert.equal(typeof options.repairWork, 'function', 'A repair fixture must supply its scoped work response');
      workPayloads.push(input); return { name: 'submit_book_repair_work', args: await options.repairWork(input) };
    }
    const result = body.input?.findLast(item => item.type === 'function_call_output')
      ?? body.messages?.findLast(item => item.role === 'tool');
    if (!result) return { name: 'read_context', args: {} };
    const serialized = result.output ?? (typeof result.content === 'string' ? result.content : result.content.map(part => part.text).join(''));
    const payload = JSON.parse(serialized); payloads.push(payload);
    return choose(payload);
  };
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()), { name, args } = await select(body);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
      const item = { id: `fc-${name}`, call_id: callId(name), type: 'function_call', name,
        ...(source === 'chatgpt' ? { namespace: 'novel' } : {}), arguments: '', status: 'in_progress' };
      emit({ type: 'response.created', response: { id: 'writing-response', status: 'in_progress', output: [] } });
      emit({ type: 'response.output_item.added', output_index: 0, item });
      const serialized = JSON.stringify(args), final = { ...item, arguments: serialized, status: 'completed' };
      emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: serialized });
      emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: serialized });
      emit({ type: 'response.output_item.done', output_index: 0, item: final });
      emit({ type: 'response.completed', response: { id: 'writing-response', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 30 } } });
      response.end();
    } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const auth = { async useAccessToken(_account, operation, signal) {
    return operation('synthetic-writing-token', signal ?? new AbortController().signal, { expiresAt: null });
  } };
  const shared = { timeoutMs: 10000, ...(options.extensions ? { extensions: options.extensions } : {}) };
  const session = source === 'api'
    ? createApiWritingSession(store, { id: options.connectionId ?? 'writing-api', protocol: 'openai-responses', baseUrl, modelId }, 'synthetic-writing-key', shared)
    : source === 'chatgpt'
      ? createChatGptWritingSession(store, { id: options.connectionId ?? 'chatgpt-writing', registrationId: 'oaiapp_writing_fixture', modelId }, auth,
        { ...shared, createTransport: (profile, key, settings) => createApiConnection({ ...profile, baseUrl }, key, settings) })
      : createCopilotWritingSession(store, { id: options.connectionId ?? 'copilot-writing', accountId: 'synthetic-writing-account', modelId }, auth,
        { ...shared, experimental: true, testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-key' },
          fetch: async (_url, settings) => {
            try {
              const { name, args } = await select(JSON.parse(settings.body));
              return Response.json({ id: 'writing-response', model: modelId, object: 'chat.completion', created: 1,
                choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
                  tool_calls: [{ id: callId(name), type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
                usage: { prompt_tokens: 100, completion_tokens: 30 } });
            } catch (error) { failures.push(error); throw error; }
          } } });
  return { session, requests, payloads, workPayloads, verify() { assert.deepEqual(failures, []); } };
}
