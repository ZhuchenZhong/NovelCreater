import test from 'node:test';
import assert from 'node:assert/strict';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { createCreationMaterial } from '../dist/creation/domain.js';
import { context, direction } from './helpers/creation-fixtures.mjs';
import { calls, call, results, fixtureModel, scriptedStream } from './helpers/pi-stream.mjs';

const signal = () => new AbortController().signal;
const size = value => [...JSON.stringify(value)].length;
function extensions(length) {
  let reads = 0;
  const catalog = { fixtureOnly: 'No MCP server or model is contacted.', schema: 'x'.repeat(length) };
  return { catalog, get reads() { return reads; }, access: {
    catalog() { reads++; return structuredClone(catalog); },
    execute() { assert.fail('No extension execution is needed for this budget test'); },
  } };
}
function copilot(script, extensionAccess) {
  let requests = 0, authorizations = 0, reservations = 0;
  const provider = new CopilotLiteraryProvider({ experimental: true, modelId: 'gpt-4.1', accountId: 'fixture-only', timeoutMs: 10_000,
    extensions: extensionAccess,
    authorization: { async useAccessToken(_id, operation, caller) { authorizations++; return operation('synthetic-account-token', caller); } },
    hooks: { async beforeRequest() { return `fixture-${++reservations}`; }, async afterRequest() {} },
    testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-byok-fixture' },
      fetch: async (_url, init) => script(JSON.parse(init.body), requests++) },
  });
  return { provider, get requests() { return requests; }, get authorizations() { return authorizations; }, get reservations() { return reservations; } };
}
function completion(name, args) {
  return Response.json({ id: 'budget-fixture', object: 'chat.completion', created: 1, model: 'gpt-4.1',
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'budget-call', type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } });
}
function samples() {
  const ctx = context('direction'), small = direction(), large = direction();
  // The larger alternative is valid source material, but the full next read,
  // including the same pinned catalog, must still fit before it is submitted.
  for (const key of ['concept', 'appeal', 'tradeoff']) large.content.alternatives[1][key] = 'x'.repeat(1600);
  return { ctx, small, large };
}
function nextPacket(ctx, submission, catalog) {
  return { operation: 'design', context: { ...ctx, creation: { ...ctx.creation, stage: 'foundation',
    materials: [createCreationMaterial(submission, ctx)] } }, extensions: catalog };
}

test('Pi reports final catalog input overflow distinctly before sending any model request', async () => {
  const extension = extensions(120_000); let requests = 0;
  const provider = new PiLiteraryProvider({ model: fixtureModel, extensions: extension.access,
    streamFn() { requests++; assert.fail('Oversized package must fail before inference'); } });
  await assert.rejects(provider.design(context('direction'), signal()), { code: 'INPUT_LIMIT' });
  assert.equal(requests, 0); assert.equal(extension.reads, 1);
});

test('Copilot reports final catalog input overflow before account access, runtime startup or model admission', async () => {
  const extension = extensions(120_000), f = copilot(() => assert.fail('No request permitted'), extension.access);
  await assert.rejects(f.provider.design(context('direction'), signal()), { code: 'CONTEXT_LIMIT' });
  await f.provider.drain(); assert.equal(f.requests, 0); assert.equal(f.authorizations, 0); assert.equal(f.reservations, 0); assert.equal(extension.reads, 1);
});

test('Pi rejects a successor design plus catalog within submit_design and accepts a shorter correction in the same operation', async () => {
  const { ctx, small, large } = samples(), extension = extensions(117_000);
  assert.ok(size({ operation: 'design', context: ctx, extensions: extension.catalog }) < 120_000);
  assert.ok(size(nextPacket(ctx, large, extension.catalog)) > 120_000);
  assert.ok(size(nextPacket(ctx, small, extension.catalog)) < 120_000);
  const stream = scriptedStream([
    calls(call('read', 'read_context', {})),
    transcript => { assert.deepEqual(JSON.parse(results(transcript).at(-1).content[0].text).extensions, extension.catalog); return calls(call('large', 'submit_design', large)); },
    transcript => {
      const rejection = results(transcript).at(-1);
      assert.equal(rejection.isError, true); assert.match(rejection.content[0].text, /CREATION_BUDGET_EXCEEDED/);
      return calls(call('small', 'submit_design', small));
    },
  ]);
  const provider = new PiLiteraryProvider({ model: fixtureModel, extensions: extension.access, streamFn: stream.streamFn });
  assert.deepEqual(await provider.design(ctx, signal()), small); assert.equal(extension.reads, 1); stream.verify();
});

test('native Copilot retains the same catalog when rejecting and repairing a successor design package', async () => {
  const { ctx, small, large } = samples(), extension = extensions(117_000);
  assert.ok(size(nextPacket(ctx, large, extension.catalog)) > 120_000);
  assert.ok(size(nextPacket(ctx, small, extension.catalog)) < 120_000);
  const f = copilot((body, index) => {
    if (index === 0) return completion('read_context', {});
    if (index === 1) {
      assert.deepEqual(JSON.parse(body.messages.findLast(message => message.role === 'tool').content).extensions, extension.catalog);
      return completion('submit_design', large);
    }
    assert.equal(index, 2); assert.match(body.messages.findLast(message => message.role === 'tool').content, /CREATION_BUDGET_EXCEEDED/);
    return completion('submit_design', small);
  }, extension.access);
  assert.deepEqual(await f.provider.design(ctx, signal()), small); await f.provider.drain();
  assert.equal(f.requests, 3); assert.equal(extension.reads, 1);
});
