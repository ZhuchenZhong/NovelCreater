import { createLiteraryCanonAccess } from '../dist/agent/canon-tools.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { resolve, join, sep } from 'node:path';
import { getCurrentTools } from '@earendil-works/pi-ai';
import { PiLiteraryProvider, PiLiteraryError } from '../dist/agent/pi-literary-provider.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { NovelStore } from '../dist/core/store.js';
import { hashPolicy, hashText } from '../dist/core/domain.js';
import { DEFAULT_POLICY } from '../dist/core/types.js';
import { assistant, call, calls, done, results, deferred, fixtureModel, scriptedStream } from './helpers/pi-stream.mjs';
import { extensionCalls, extensionFixture, material } from './helpers/extensions-fixture.mjs';

// Fixtures only control model messages. These tests run the installed Pi Agent,
// production literary adapter and (where stated) the real SQLite chapter worker.
// They provide no evidence about real model quality, account access or model cost.
const initialText = '钟原把铜印交给许宁。【夹具待修复】';
const revisedText = '钟原把铜印交给许宁。许宁核对封条，将铜印收入袖中。';
const signal = () => new AbortController().signal;
const errorCode = expected => error => error instanceof PiLiteraryError && error.code === expected;

function literaryContext() {
  const policy = structuredClone(DEFAULT_POLICY);
  return {
    project: { id: 'novel-one', title: '雾岸', genres: ['悬疑'], brief: '围绕铜印的原创故事。',
      canonRevision: 0, acceptedChapterCount: 0, policy, policyHash: hashPolicy(policy) },
    canon: { revision: 0, entries: [] }, chapter: 1, previousChapters: [],
  };
}

function candidate(context, text = revisedText) {
  return { id: 'candidate-one', projectId: context.project.id, jobId: 'job-one', chapter: context.chapter,
    parentId: null, attempt: 0, text, textHash: hashText(text), baseCanonRevision: context.canon.revision,
    policyHash: context.project.policyHash, createdAt: 1 };
}

const source = c => ({ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text });
const provider = (stream, options = {}) => new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn, ...options });

function readPayload(context) {
  const result = results(context).at(-1);
  assert.ok(result, 'A real tool result from the Pi loop must reach the next model request');
  assert.equal(result.toolName, 'read_context');
  assert.equal(result.isError, false);
  return JSON.parse(result.content[0].text);
}

test('Pi source review accepts exact distant canon evidence and rejects altered offsets or foreign revisions', async () => {
  const ctx = literaryContext(); ctx.chapter = 4; ctx.project.canonRevision = ctx.canon.revision = 3; ctx.project.acceptedChapterCount = 3;
  ctx.import = { sourceId: 'source-book', sourceOrder: 4, title: '第四章', allowRewrite: false };
  const span = { revisionId: 'accepted-first', start: 4, end: 8, quote: '铜印丢失' };
  ctx.canon.entries = [{ id: 'seal', layer: 'fact', subject: '铜印', value: '丢失', evidence: [span] }];
  const observation = evidence => ({ status: 'fail', summary: 'Source fixture: distant contradiction.', issues: [{ code: 'SEAL_CONTRADICTION', severity: 'critical', message: '已审前缀与当前稿件矛盾。', evidence: [evidence] }] });
  const stream = scriptedStream([
    calls(call('read', 'read_context', {})),
    transcript => { assert.deepEqual(readPayload(transcript).context.canon.entries[0].evidence, [span]); return calls(call('shifted', 'submit_review', observation({ ...span, start: 5, end: 9 }))); },
    transcript => { assert.equal(results(transcript).at(-1).isError, true); return calls(call('foreign', 'submit_review', observation({ ...span, revisionId: 'foreign-novel' }))); },
    transcript => { assert.equal(results(transcript).at(-1).isError, true); return calls(call('exact', 'submit_review', observation(span))); },
  ]);
  assert.deepEqual(await provider(stream).review(ctx, candidate(ctx), 'continuity', signal()), observation(span)); stream.verify();
});

test('actual Pi consumes all four extension replies on later turns without terminal submission', async () => {
  const extensions = extensionFixture();
  const stream = scriptedStream([
    transcript => {
      assert.deepEqual(getCurrentTools(transcript.messages).map(tool => tool.name).sort(), ['read_context', 'submit_text', ...extensionCalls.map(item => item.name)].sort());
      return calls(call('context', 'read_context', {}));
    },
    ...extensionCalls.map((item, index) => transcript => {
      if (index === 0) assert.equal(readPayload(transcript).extensions.skills[0].description, 'EXTENSION_CATALOG_CANARY');
      else assert.ok(results(transcript).at(-1).content[0].text.includes(material(extensionCalls[index - 1].name)));
      return calls(call(`extension-${index}`, item.name, item.args));
    }),
    transcript => {
      assert.ok(results(transcript).at(-1).content[0].text.includes(material('read_research_result')));
      return calls(call('submit', 'submit_text', { text: revisedText }));
    },
  ]);
  assert.equal(await provider(stream, { extensions }).draft(literaryContext(), signal()), revisedText);
  stream.verify();
  assert.deepEqual(extensions.executed.map(item => item.name), extensionCalls.map(item => item.name));
  assert.equal(new Set(extensions.executed.map(item => item.operation.operationId)).size, 1);
  assert.ok(extensions.executed.every(item => item.operation.chapter === 1 && item.operation.operation === 'draft'));
});

test('Pi extension requires read_context to have reached an earlier model request', async () => {
  const extensions = extensionFixture();
  const stream = scriptedStream([
    calls(call('before-context', 'read_skill', extensionCalls[0].args)),
    transcript => {
      assert.equal(results(transcript).at(-1).isError, true); assert.equal(extensions.executed.length, 0);
      return calls(call('context', 'read_context', {}), call('same-turn', 'read_skill', extensionCalls[0].args));
    },
    transcript => {
      assert.equal(results(transcript).at(-1).isError, true); assert.equal(extensions.executed.length, 0);
      return calls(call('informed', 'read_skill', extensionCalls[0].args));
    },
    transcript => {
      assert.ok(results(transcript).at(-1).content[0].text.includes(material('read_skill')));
      return calls(call('submit', 'submit_text', { text: revisedText }));
    },
  ]);
  assert.equal(await provider(stream, { extensions }).draft(literaryContext(), signal()), revisedText);
  assert.equal(extensions.executed.length, 1); stream.verify();
});

test('Pi accumulated extension transcript is capped before buying another model turn', async () => {
  const extensions = extensionFixture(() => ({ text: '料'.repeat(60_000) }));
  const stream = scriptedStream([calls(call('context', 'read_context', {})), calls(call('research', 'call_research', extensionCalls[2].args))]);
  await assert.rejects(provider(stream, { extensions, maxInputChars: 50_000 }).draft(literaryContext(), signal()), errorCode('INPUT_LIMIT'));
  assert.equal(extensions.executed.length, 1); stream.verify();
});

test('Pi cancellation rejects an ignored late extension result before any further model turn', async () => {
  const entered = deferred(), release = deferred(), stop = new AbortController();
  let toolSignal;
  const extensions = extensionFixture(async (_name, active) => { toolSignal = active; entered.resolve(); await release.promise; return { text: 'LATE_EXTENSION_MUST_NOT_REACH_MODEL' }; });
  const stream = scriptedStream([calls(call('context', 'read_context', {})), calls(call('research', 'call_research', extensionCalls[2].args))]);
  const running = provider(stream, { extensions }).draft(literaryContext(), stop.signal);
  const rejected = assert.rejects(running, errorCode('ABORTED'));
  await entered.promise; stop.abort(); await rejected; assert.equal(toolSignal.aborted, true);
  release.resolve(); await new Promise(resolve => setImmediate(resolve)); stream.verify();
});

test('Pi fatal host extension error ends the operation before another submission turn', async () => {
  const extensions = extensionFixture(() => { throw new Error('PRIVATE_HOST_DIAGNOSTIC_CANARY'); });
  const stream = scriptedStream([calls(call('context', 'read_context', {})), calls(call('research', 'call_research', extensionCalls[2].args))]);
  await assert.rejects(provider(stream, { extensions }).draft(literaryContext(), signal()), error => error.code === 'PROVIDER_ERROR' && !error.message.includes('PRIVATE_HOST'));
  assert.equal(extensions.executed.length, 1); stream.verify();
});

test('Pi ordinary extension tool error remains recoverable material', async () => {
  const extensions = extensionFixture(() => ({ text: 'RESEARCH_UNAVAILABLE_CANARY', isError: true }));
  const stream = scriptedStream([
    calls(call('context', 'read_context', {})), calls(call('research', 'call_research', extensionCalls[2].args)),
    transcript => { const result = results(transcript).at(-1); assert.equal(result.isError, true); assert.match(result.content[0].text, /RESEARCH_UNAVAILABLE_CANARY/); return calls(call('submit', 'submit_text', { text: revisedText })); },
  ]);
  assert.equal(await provider(stream, { extensions }).draft(literaryContext(), signal()), revisedText); stream.verify();
});

function operationSteps(operation, submit, checkPayload = () => {}, withCanon = false) {
  return [
    context => {
      assert.equal(results(context).length, 0, 'Each provider operation uses a fresh Pi transcript');
      const tools = getCurrentTools(context.messages);
      assert.deepEqual(tools.map(tool => tool.name).sort(), ['read_context', operation === 'review' ? 'submit_review' : 'submit_text', ...(withCanon ? ['search_canon', 'read_canon_source', ...(operation === 'review' ? ['search_network'] : [])] : [])].sort());
      for (const tool of tools) assert.equal(tool.parameters.additionalProperties, false);
      return calls(call(`read-${operation}`, 'read_context', {}));
    },
    context => {
      const payload = readPayload(context);
      assert.equal(payload.operation, operation);
      checkPayload(payload);
      return submit(payload);
    },
  ];
}

test('actual Pi read_context tool result drives submit_text; chat prose is not the manuscript', async () => {
  const context = literaryContext();
  const stream = scriptedStream(operationSteps('draft', () => calls(call('submit', 'submit_text', { text: revisedText })), payload => {
    assert.deepEqual(payload.context, context);
    assert.equal(Object.hasOwn(payload, 'candidate'), false);
  }));
  assert.equal(await provider(stream).draft(context, signal()), revisedText);
  stream.verify();
  assert.equal(stream.requests.length, 2, 'Successful submission ends the operation without a synthetic final model turn');
});

test('actual Pi review tool returns structured result while host context binds candidate and kind', async () => {
  const context = literaryContext(), c = candidate(context);
  const expected = { status: 'pass', issues: [], summary: '确定性状态检查夹具。', proposedDelta: {
    upsert: [{ id: 'seal-holder', layer: 'fact', subject: '铜印', value: '许宁持有', evidence: [source(c)] }], remove: [],
  } };
  const stream = scriptedStream(operationSteps('review', () => calls(call('review-result', 'submit_review', expected)), payload => {
    assert.deepEqual(payload.context, context);
    assert.deepEqual(payload.candidate, c);
    assert.equal(payload.kind, 'state');
    assert.equal(Object.hasOwn(payload, 'reports'), false);
  }));
  assert.deepEqual(await provider(stream).review(context, c, 'state', signal()), expected);
  stream.verify();
});

test('a premature valid submission is a tool error and can recover after reading context', async () => {
  for (const operation of ['draft', 'review']) {
    const context = literaryContext(), c = candidate(context);
    const value = operation === 'draft' ? { text: revisedText } : { status: 'pass', issues: [], summary: '确定性连续性检查。' };
    const submitName = operation === 'draft' ? 'submit_text' : 'submit_review';
    const stream = scriptedStream([
      calls(call('premature', submitName, value)),
      transcript => {
        const rejected = results(transcript).at(-1);
        assert.equal(rejected.toolName, submitName);
        assert.equal(rejected.isError, true);
        assert.match(rejected.content[0].text, /read_context/u);
        return calls(call('read-after-error', 'read_context', {}));
      },
      transcript => {
        assert.equal(readPayload(transcript).operation, operation);
        return calls(call('informed-submission', submitName, value));
      },
    ]);
    const adapter = provider(stream);
    const output = operation === 'draft' ? await adapter.draft(context, signal()) : await adapter.review(context, c, 'continuity', signal());
    assert.deepEqual(output, operation === 'draft' ? revisedText : value);
    stream.verify();
  }
});

test('first-turn read and submit in the same batch cannot pretend the model saw the tool result', async () => {
  const stream = scriptedStream([
    calls(call('read', 'read_context', {}), call('blind-submit', 'submit_text', { text: revisedText })),
    transcript => {
      const toolResults = results(transcript);
      assert.equal(toolResults.length, 2);
      assert.equal(toolResults[0].toolName, 'read_context');
      assert.equal(toolResults[0].isError, false);
      assert.equal(toolResults[1].toolName, 'submit_text');
      assert.equal(toolResults[1].isError, true);
      assert.match(toolResults[1].content[0].text, /read_context/u);
      return calls(call('informed-submit', 'submit_text', { text: revisedText }));
    },
  ]);
  assert.equal(await provider(stream).draft(literaryContext(), signal()), revisedText);
  stream.verify();
});

test('a later repeated read does not erase context the model already received', async () => {
  const stream = scriptedStream([
    calls(call('first-read', 'read_context', {})),
    transcript => {
      readPayload(transcript);
      return calls(call('repeat-read', 'read_context', {}), call('submit', 'submit_text', { text: revisedText }));
    },
  ]);
  assert.equal(await provider(stream).draft(literaryContext(), signal()), revisedText);
  stream.verify();
});

test('supplementary-plane Han characters and emoji survive strict text and evidence validation', async () => {
  const unicodeText = '𠮷宁把🗝️收进袖口，低声说：“走吧。”';
  assert.ok([...unicodeText].length < unicodeText.length);
  const context = literaryContext();
  const draftStream = scriptedStream(operationSteps('draft', () => calls(call('unicode-text', 'submit_text', { text: unicodeText }))));
  assert.equal(await provider(draftStream).draft(context, signal()), unicodeText);
  draftStream.verify();
  const c = candidate(context, unicodeText);
  const report = { status: 'pass', issues: [], summary: '保留𠮷字与🗝️原文。', proposedDelta: {
    upsert: [{ id: 'key-knowledge', layer: 'knowledge', holder: '𠮷 宁', subject: '🗝️', value: '知道钥匙在袖口。', evidence: [source(c)] }], remove: [],
  } };
  const reviewStream = scriptedStream(operationSteps('review', () => calls(call('unicode-evidence', 'submit_review', report))));
  assert.deepEqual(await provider(reviewStream).review(context, c, 'state', signal()), report);
  reviewStream.verify();
});

test('Pi model text alone cannot be mistaken for a submitted chapter or review', async () => {
  const context = literaryContext();
  for (const method of ['draft', 'review']) {
    const stream = scriptedStream([done(method === 'draft' ? revisedText : '{"status":"pass","issues":[]}')]);
    const adapter = provider(stream);
    const run = method === 'draft' ? adapter.draft(context, signal()) : adapter.review(context, candidate(context), 'continuity', signal());
    await assert.rejects(run, errorCode('NO_SUBMISSION'));
    stream.verify();
  }
});

test('strict raw tool validation rejects primitive coercion and authority fields before acceptance', async () => {
  for (const toolCall of [
    call('number-as-text', 'submit_text', { text: 123 }),
    call('foreign-project-read', 'read_context', { projectId: 'other-project' }),
    call('foreign-project-submit', 'submit_text', { text: revisedText, projectId: 'other-project' }),
    call('unknown-tool', 'shell', { command: 'not executed' }),
    call('wrong-operation-tool', 'submit_review', { status: 'pass', issues: [], summary: 'wrong operation' }),
  ]) {
    const stream = scriptedStream([calls(toolCall)]);
    await assert.rejects(provider(stream).draft(literaryContext(), signal()), errorCode('INVALID_INPUT'));
    stream.verify();
  }
});

test('a tool batch with duplicate submissions or a post-submission tool cannot return the first result', async () => {
  for (const batch of [
    calls(call('first', 'submit_text', { text: revisedText }), call('second', 'submit_text', { text: '另一个候选版本。' })),
    calls(call('first', 'submit_text', { text: revisedText }), call('after-submit', 'read_context', {})),
    calls(call('foreign', 'read_context', { projectId: 'other-project' }), call('apparently-valid', 'submit_text', { text: revisedText })),
  ]) {
    const stream = scriptedStream(operationSteps('draft', () => batch));
    await assert.rejects(provider(stream).draft(literaryContext(), signal()), errorCode('INVALID_INPUT'));
    stream.verify();
  }
});

test('nested review schema rejects hidden project authority and legacy deletion strings', async () => {
  const context = literaryContext(), c = candidate(context);
  for (const result of [
    { status: 'pass', issues: [], summary: 'forged', projectId: 'other-project' },
    { status: 'pass', issues: [], summary: 'old deletion', proposedDelta: { upsert: [], remove: ['seal-holder'] } },
    { status: 'pass', issues: [], summary: 'hidden nested authority', proposedDelta: {
      upsert: [{ id: 'seal-holder', layer: 'fact', subject: '铜印', value: '许宁持有', projectId: 'other-project', evidence: [source(c)] }], remove: [],
    } },
    { status: 'pass', issues: [{ code: 'X', severity: 'critical', message: 'invalid numeric offset', evidence: [{ ...source(c), start: '0' }] }], summary: 'coercion' },
  ]) {
    const stream = scriptedStream([calls(call('review', 'submit_review', result))]);
    await assert.rejects(provider(stream).review(context, c, 'state', signal()), errorCode('INVALID_INPUT'));
    stream.verify();
  }
});

test('actual Pi loop returns invalid state observations as tool errors and accepts a corrected report', async () => {
  const context = literaryContext();
  context.chapter = 2;
  context.project.canonRevision = 1;
  context.project.acceptedChapterCount = 1;
  context.canon.revision = 1;
  const previous = { projectId: context.project.id, chapter: 1, candidateId: 'accepted-one', canonRevision: 1,
    text: '铜印原先由钟原保管。', textHash: hashText('铜印原先由钟原保管。'), committedAt: 1 };
  context.previousChapters = [previous];
  const oldEvidence = { revisionId: previous.candidateId, start: 0, end: [...previous.text].length, quote: previous.text };
  context.canon.entries = [{ id: 'seal-holder', layer: 'fact', subject: '铜印', value: '钟原持有', evidence: [oldEvidence] }];
  const c = candidate(context);
  const updated = { id: 'seal-holder', layer: 'fact', subject: '铜印', value: '许宁持有', evidence: [source(c)] };
  const valid = { status: 'pass', issues: [], summary: '修正后的确定性观察。', proposedDelta: { upsert: [updated], remove: [] } };
  const cases = [
    ['UNKNOWN_CANON_ENTRY', { ...valid, proposedDelta: { upsert: [], remove: [{ id: 'unknown-entry', reason: '夹具尝试删除未知记录。', evidence: [source(c)] }] } }],
    ['CANON_IDENTITY_CONFLICT', { ...valid, proposedDelta: { upsert: [{ ...updated, subject: '另一个物件' }], remove: [] } }],
    ['INVALID_EVIDENCE', { ...valid, proposedDelta: { upsert: [{ ...updated, evidence: [{ ...source(c), quote: '假'.repeat([...c.text].length) }] }], remove: [] } }],
    ['DELTA_MISSING_CANDIDATE_EVIDENCE', { ...valid, proposedDelta: { upsert: [{ ...updated, evidence: [oldEvidence] }], remove: [] } }],
    ['MISSING_STATE_DELTA', { status: 'pass', issues: [], summary: '遗漏正史增量。' }],
  ];
  for (const [expectedCode, invalid] of cases) {
    const stream = scriptedStream([
      ...operationSteps('review', () => calls(call('invalid-observation', 'submit_review', invalid))),
      transcript => {
        const rejected = results(transcript).at(-1);
        assert.equal(rejected.isError, true);
        assert.ok(rejected.content[0].text.includes(expectedCode));
        return calls(call('corrected-observation', 'submit_review', valid));
      },
    ]);
    assert.deepEqual(await provider(stream).review(context, c, 'state', signal()), valid);
    stream.verify();
  }
  const removalReport = { ...valid, proposedDelta: { upsert: [], remove: [{
    id: 'seal-holder', reason: '当前章节给出有来源的状态终止。', evidence: [source(c)],
  }] } };
  const removalStream = scriptedStream(operationSteps('review', () => calls(call('sourced-removal', 'submit_review', removalReport))));
  assert.deepEqual(await provider(removalStream).review(context, c, 'state', signal()), removalReport);
  removalStream.verify();
});

test('model-turn and tool-call budgets end actual Pi loops without accepting partial work', async () => {
  const turnStream = scriptedStream([
    calls(call('read-1', 'read_context', {})),
    context => { readPayload(context); return calls(call('read-2', 'read_context', {})); },
  ]);
  await assert.rejects(provider(turnStream, { maxModelTurns: 2 }).draft(literaryContext(), signal()), errorCode('MODEL_TURN_LIMIT'));
  turnStream.verify();
  const toolStream = scriptedStream([calls(call('read-1', 'read_context', {}), call('read-2', 'read_context', {}))]);
  await assert.rejects(provider(toolStream, { maxToolCalls: 1 }).draft(literaryContext(), signal()), errorCode('TOOL_CALL_LIMIT'));
  toolStream.verify();
});

test('output budget rejects an otherwise valid submitted manuscript', async () => {
  const stream = scriptedStream([calls(call('oversized', 'submit_text', { text: '章'.repeat(101) }))]);
  await assert.rejects(provider(stream, { maxOutputChars: 100 }).draft(literaryContext(), signal()), errorCode('OUTPUT_LIMIT'));
  stream.verify();
});

test('abort is propagated to a live Pi stream and prevents submission', async () => {
  const started = deferred(), controller = new AbortController();
  let receivedSignal;
  const stream = scriptedStream([async (_context, options) => {
    receivedSignal = options.signal;
    started.resolve();
    if (!receivedSignal.aborted) await new Promise(resolve => receivedSignal.addEventListener('abort', resolve, { once: true }));
    return assistant([], 'aborted', 'Deterministic fixture cancellation');
  }]);
  const running = provider(stream).draft(literaryContext(), controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(running, errorCode('ABORTED'));
  assert.equal(receivedSignal.aborted, true);
  stream.verify();
  const neverStream = scriptedStream([]);
  await assert.rejects(provider(neverStream).draft(literaryContext(), controller.signal), errorCode('ABORTED'));
  neverStream.verify();
});

test('provider errors and unfinished response states cannot accept a tool submission or request another turn', async () => {
  const unavailable = scriptedStream([assistant([], 'error', 'Synthetic provider unavailable')]);
  await assert.rejects(provider(unavailable).draft(literaryContext(), signal()), errorCode('PROVIDER_ERROR'));
  unavailable.verify();
  for (const stopReason of ['length', 'deferred', 'pending']) {
    const unfinished = scriptedStream(operationSteps('draft', () => assistant([call('partial', 'submit_text', { text: revisedText })], stopReason)));
    await assert.rejects(provider(unfinished).draft(literaryContext(), signal()), errorCode('PROVIDER_ERROR'));
    unfinished.verify();
    assert.equal(unfinished.requests.length, 2);
  }
});

test('an explicit stream adapter is required; construction never falls back to ambient credentials', () => {
  assert.throws(() => new PiLiteraryProvider({ model: fixtureModel }), errorCode('INVALID_INPUT'));
});

const runRoot = resolve('.test-runs');
function sqliteFixture(t) {
  mkdirSync(runRoot, { recursive: true });
  const directory = mkdtempSync(join(runRoot, 'pi-provider-'));
  const filename = join(directory, 'novel.sqlite');
  const store = new NovelStore(filename);
  const project = store.createProject({ title: '雾岸', brief: '仅用于真实Pi控制流与存储集成的确定性夹具。', genres: ['悬疑'] });
  const job = store.createJob(project.id, 1, { planningMode: 'legacy' });
  store.createProject({ title: '另一个项目', brief: 'FOREIGN_PROJECT_CANARY_7A19', genres: ['科幻'] });
  t.after(() => {
    store.close();
    assert.ok(resolve(directory).startsWith(runRoot + sep));
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, project, job, filename };
}

test('real Pi + SQLite ChapterWorker drafts, checks, revises, rechecks and commits one coherent chapter', async t => {
  const { store, project, job, filename } = sqliteFixture(t);
  const observed = [];
  const inspect = payload => {
    assert.equal(payload.context.project.id, project.id);
    assert.equal(JSON.stringify(payload).includes('FOREIGN_PROJECT_CANARY_7A19'), false);
    assert.equal(store.listAccepted(project.id).length, 0, 'Candidates must stay unaccepted throughout draft, checks and revision');
    observed.push([payload.operation, payload.kind ?? null, payload.candidate?.attempt ?? null]);
  };
  const reviewSubmit = payload => {
    const c = payload.candidate;
    const failing = payload.kind === 'continuity' && c.attempt === 0;
    return calls(call('submit-review', 'submit_review', {
      status: failing ? 'fail' : 'pass', summary: '确定性夹具判定，不是真实文学评价。',
      issues: failing ? [{ code: 'FIXTURE_MARKER', severity: 'major', message: '移除夹具待修复标记。', evidence: [source(c)] }] : [],
      ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: {
        upsert: [{ id: 'seal-holder', layer: 'fact', subject: '铜印', value: '许宁持有', evidence: [source(c)] }], remove: [],
      }, network: { operations: [] } } } : {}),
    }));
  };
  const stream = scriptedStream([
    ...operationSteps('draft', () => calls(call('initial', 'submit_text', { text: initialText })), inspect, true),
    ...operationSteps('review', reviewSubmit, inspect, true),
    ...operationSteps('review', reviewSubmit, inspect, true),
    ...operationSteps('revise', payload => {
      assert.equal(payload.candidate.text, initialText);
      assert.equal(payload.reports.length, 2);
      assert.equal(payload.reports.find(report => report.kind === 'continuity').status, 'fail');
      return calls(call('revision', 'submit_text', { text: revisedText }));
    }, inspect, true),
    ...operationSteps('review', reviewSubmit, inspect, true),
    ...operationSteps('review', reviewSubmit, inspect, true),
  ]);
  const result = await new ChapterWorker(store, lease => provider(stream, { memory: createLiteraryCanonAccess(store, lease) })).run(project.id, job.id, { leaseMs: 5000, heartbeatMs: 50, providerTimeoutMs: 3000 });
  stream.verify();
  assert.equal(result.status, 'completed');
  assert.deepEqual(observed, [['draft', null, null], ['review', 'continuity', 0], ['review', 'state', 0], ['revise', null, 0], ['review', 'continuity', 1], ['review', 'state', 1]]);
  const [accepted] = store.listAccepted(project.id);
  assert.equal(accepted.text, revisedText);
  const saved = store.getCandidate(project.id, accepted.candidateId);
  assert.equal(saved.attempt, 1);
  assert.equal(store.getCandidate(project.id, saved.parentId).text, initialText);
  assert.equal(store.getChecks(project.id, saved.parentId).find(report => report.kind === 'continuity').status, 'fail');
  assert.equal(store.getChecks(project.id, saved.id).every(report => report.status === 'pass'), true);
  assert.deepEqual(store.getCanon(project.id), { revision: 1, entries: [{
    id: 'seal-holder', layer: 'fact', subject: '铜印', value: '许宁持有', evidence: [source(saved)],
  }] });
  assert.equal(store.getEvents(project.id, job.id).filter(event => event.type === 'chapter.committed').length, 1);
  store.close();
  const reopened = new NovelStore(filename);
  try {
    assert.equal(reopened.getJob(project.id, job.id).status, 'completed');
    assert.deepEqual(reopened.listAccepted(project.id), [accepted]);
    assert.equal(reopened.getCanon(project.id).entries[0].evidence[0].revisionId, accepted.candidateId);
  } finally { reopened.close(); }
});

test('failed Pi submission blocks SQLite worker with no accepted text or canonical mutation', async t => {
  const { store, project, job } = sqliteFixture(t);
  const stream = scriptedStream([calls(call('foreign', 'submit_text', { text: revisedText, projectId: 'other-project' }))]);
  const result = await new ChapterWorker(store, lease => provider(stream, { memory: createLiteraryCanonAccess(store, lease) })).run(project.id, job.id);
  stream.verify();
  assert.equal(result.status, 'blocked');
  assert.equal(result.candidateId, null);
  assert.deepEqual(store.listAccepted(project.id), []);
  assert.deepEqual(store.getCanon(project.id), { revision: 0, entries: [] });
});

test('Pi returns a full bound snapshot only once per operation and omits unrelated repair contracts', async t => {
  const input = literaryContext();
  input.project.brief = '远处的雾散了。'.repeat(1200);
  const stream = scriptedStream([
    calls(call('first', 'read_context', {})),
    transcript => {
      assert.equal(readPayload(transcript).context.project.brief, input.project.brief);
      return calls(call('second', 'read_context', {}));
    },
    transcript => {
      const [first, second] = results(transcript).map(r => r.content[0].text);
      t.diagnostic('Bound result characters ' + [...first].length + ', repeated read characters ' + [...second].length);
      assert.ok([...first].length > 8000);
      assert.ok([...second].length < 40);
      assert.ok(!JSON.stringify(transcript.messages).includes('如有bookRepair'));
      return calls(call('text', 'submit_text', { text: revisedText }));
    },
  ]);
  assert.equal(await provider(stream).draft(input, signal()), revisedText);
  stream.verify();
});

test('a noncooperative Pi stream cannot persist its late submission after the worker is aborted', async t => {
  const { store, project, job } = sqliteFixture(t);
  const entered = deferred(), release = deferred(), controller = new AbortController();
  let receivedSignal;
  const stream = scriptedStream([
    calls(call('read-before-abort', 'read_context', {})),
    async (transcript, options) => {
      readPayload(transcript);
      receivedSignal = options.signal;
      entered.resolve();
      await release.promise; // Deliberately ignores cancellation, unlike a compliant transport.
      return calls(call('late-submit', 'submit_text', { text: revisedText }));
    },
  ]);
  const running = new ChapterWorker(store, lease => provider(stream, { memory: createLiteraryCanonAccess(store, lease) })).run(project.id, job.id, {
    signal: controller.signal, leaseMs: 5000, heartbeatMs: 50, providerTimeoutMs: 3000,
  });
  await entered.promise;
  controller.abort();
  assert.equal((await running).status, 'paused');
  assert.equal(receivedSignal.aborted, true);
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  stream.verify();
  assert.equal(store.getJob(project.id, job.id).candidateId, null);
  assert.deepEqual(store.listAccepted(project.id), []);
  assert.deepEqual(store.getCanon(project.id), { revision: 0, entries: [] });
});
