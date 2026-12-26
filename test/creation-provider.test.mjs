import test from 'node:test';
import assert from 'node:assert/strict';
import { getCurrentTools } from '@earendil-works/pi-ai';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { createCreationMaterial } from '../dist/creation/domain.js';
import { creationSubmission, context } from './helpers/creation-fixtures.mjs';
import { call, calls, fixtureModel, scriptedStream, results } from './helpers/pi-stream.mjs';

test('real Pi tool loop designs each stage using only the current schema and host-provided materials', async () => {
  const materials = [];
  for (const stage of ['direction', 'foundation', 'architecture', 'review']) {
    const ctx = context(stage, materials);
    const submission = creationSubmission(ctx);
    const stream = scriptedStream([
      transcript => {
        const tools = getCurrentTools(transcript.messages);
        assert.deepEqual(tools.map(tool => tool.name).sort(), ['read_context', 'submit_design']);
        assert.equal(tools.find(tool => tool.name === 'submit_design').parameters.properties.stage.const, stage);
        assert.ok(!JSON.stringify(tools).includes('submit_text'));
        return calls(call('read', 'read_context', {}));
      },
      transcript => {
        const provided = JSON.parse(results(transcript).at(-1).content[0].text);
        assert.equal(provided.operation, 'design');
        assert.deepEqual(provided.context, ctx);
        assert.match(JSON.stringify(transcript.messages.filter(message => message.role === 'system')), /不是已发生事实/);
        return calls(call('submit', 'submit_design', submission));
      },
    ]);
    const provider = new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn,
      memory: { bind() { assert.fail('Design must not open a canon read scope'); } } });
    assert.deepEqual(await provider.design(ctx, new AbortController().signal), submission);
    stream.verify();
    if (stage !== 'review') materials.push(createCreationMaterial(submission, ctx));
  }
});

test('Pi cannot submit design before reading it or in the same turn', async () => {
  const ctx = context('direction'), good = creationSubmission(ctx);
  const stream = scriptedStream([
    calls(call('premature', 'submit_design', good)),
    calls(call('read', 'read_context', {}), call('too-soon', 'submit_design', good)),
    transcript => {
      assert.ok(results(transcript).filter(result => result.isError).length >= 2);
      return calls(call('final', 'submit_design', good));
    },
  ]);
  const provider = new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn });
  assert.deepEqual(await provider.design(ctx, new AbortController().signal), good);
  stream.verify();
});

test('Pi rejects forged stage or host hash before tool execution', async () => {
  const ctx = context('direction'), good = creationSubmission(ctx);
  for (const bad of [{ ...good, inputHash: 'f'.repeat(64) }, { ...good, stage: 'foundation' }]) {
    const stream = scriptedStream([calls(call('read', 'read_context', {})), calls(call('bad', 'submit_design', bad))]);
    const provider = new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn });
    await assert.rejects(provider.design(ctx, new AbortController().signal), { code: 'INVALID_INPUT' });
    stream.verify();
  }
});
