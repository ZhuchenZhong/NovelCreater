import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { bookSourceImageFixture } from './book-source-image-fixture.mjs';
import { completionResponse } from './book-completion-fixture.mjs';
import { sourceSubmission } from './book-source-review-fixture.mjs';
import { assessment } from './book-issue-review-fixture.mjs';
import { workSubmission } from './book-repair-work-fixture.mjs';
import { BookCompletionRunner } from '../../dist/app/book-completion-runner.js';
import { BookReviewRunner } from '../../dist/app/book-review-runner.js';
import { JobRunner } from '../../dist/app/job-runner.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';

export const visualRequirement = '正文中她的衣领必须采用参考图的蓝色；人物身份不由图片认定。';
export const visualOldText = '她穿着红色衣领的外套，在渡口将旧信交还弟弟，当面说明迟到是为了救助伤者。弟弟收下信，两人登船离开。';
export const visualNewText = visualOldText.replace('红色衣领', '蓝色衣领');

function pictures(value, output = []) {
  if (Array.isArray(value)) for (const child of value) pictures(child, output);
  else if (value && typeof value === 'object') {
    if (value.type === 'image_url') output.push(typeof value.image_url === 'string' ? value.image_url : value.image_url.url);
    else if (value.type === 'input_image') output.push(value.image_url);
    else for (const child of Object.values(value)) pictures(child, output);
  }
  return output;
}
function scopedInput(body) {
  for (const item of body.input ?? body.messages ?? []) {
    if (item.role !== 'user') continue;
    const value = typeof item.content === 'string' ? item.content : item.content?.find(part => ['text', 'input_text'].includes(part.type))?.text;
    let input; try { input = JSON.parse(value?.replace(/^<current_datetime>[^<]+<\/current_datetime>\n+/u, '') ?? ''); } catch { continue; }
    if (input?.scope || input?.unitId) return input;
  }
  return null;
}
export function visualReviewResponse(input) {
  const scope = input.scope;
  if (scope?.version === 'book-source-review-scope-v2' && scope.visualRequirement) {
    const value = sourceSubmission(input), requirement = scope.visualRequirement;
    value.status = 'assessed'; value.summary = '参考图呈蓝色，作者明确要求正文衣领采用该配色；正文是否遵循仍由后续独立议题核查。';
    if (scope.purpose === 'source-part') {
      const grant = scope.grants.find(item => item.id.startsWith(`visual-description-${requirement.hash}-`)); assert(grant);
      value.candidates = [{ title: '衣领配色应符合图片要求', question: '正文中的衣领配色是否符合作者指定的参考图？',
        rationale: '作者明确指定参考图的配色，应独立核对实际图片及正文，不能从整理摘要推断满足。', criterion: 'narrative',
        evidence: [{ grantId: grant.id, start: grant.start, end: grant.end, quote: grant.text }] }];
    }
    if (scope.purpose === 'source-classify') value.classification = 'issues-linked';
    return { toolName: 'submit_book_synthesis', submission: value };
  }
  if (scope?.version === 'book-issue-review-scope-v2') {
    if (scope.phase !== 'decision') return { toolName: 'submit_book_issue_review', submission: assessment(input) };
    if (scope.visualRequirement) {
      const grant = scope.grants.find(item => item.kind === 'prose' && item.text.includes('衣领'));
      const common = { version: 'book-issue-review-v2', scopeId: input.scopeId, scopeHash: input.scopeHash };
      if (!grant) return { toolName: 'submit_book_issue_review', submission: { ...common, action: 'search', query: { query: '衣领' } } };
      assert(scope.evidenceResult);
      const matches = grant.text.includes('蓝色衣领'); assert(matches || grant.text.includes('红色衣领'));
      const { scopeId, resultId, resultHash } = scope.evidenceResult;
      return { toolName: 'submit_book_issue_review', submission: { ...common, action: 'assess', disposition: matches ? 'resolved' : 'open',
        rationale: matches ? '当前正式正文明确写蓝色衣领，与本次实际图片的配色相符。' : '当前正式正文写红色衣领，与本次实际图片的蓝色配色冲突。',
        evidence: [{ scopeId, resultId, resultHash, grantId: grant.id, start: grant.start, end: grant.end, quote: grant.text }],
        visualAssessment: { requirementHash: scope.visualRequirement.hash, observation: '本次收到的参考图呈蓝色块面；只检查作者指定的衣领配色，不推断人物身份。', relation: matches ? 'matches' : 'conflicts' } } };
    }
    return { toolName: 'submit_book_issue_review', submission: assessment(input, { disposition: 'resolved', rationale: '受控夹具依据实际提供的文字处理非视觉议题，不认证文学质量。' }) };
  }
  return completionResponse(input, { action: 'revision', createConcern: false,
    changePlanningSubmission(value) { for (const action of value.actions) { action.instruction = '依照这项作者明确的图片要求，把红色衣领改为与原图相符的蓝色衣领，保留其余剧情。'; action.criteria = ['正文衣领配色与确切图片版本相符。']; } },
    changeSubmission(value) { if (value.repairPlan) { value.repairPlan.instruction = '按逐项图片要求及其独立正文核查修订；发布后重新独立看图核查正式新稿。'; value.repairPlan.reason = '当前正式稿与作者的明确视觉要求冲突。'; } },
  });
}
function emit(response, body, name, submission) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = value => response.write(`data: ${JSON.stringify(value)}\n\n`), args = JSON.stringify(submission);
  if (body.input) {
    const item = { id: 'fc-visual', call_id: 'call-visual', type: 'function_call', name, arguments: '', status: 'in_progress' };
    send({ type: 'response.created', response: { id: 'visual-response', status: 'in_progress', output: [] } });
    send({ type: 'response.output_item.added', output_index: 0, item });
    send({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args });
    send({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args });
    const final = { ...item, arguments: args, status: 'completed' };
    send({ type: 'response.output_item.done', output_index: 0, item: final });
    send({ type: 'response.completed', response: { id: 'visual-response', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 40 } } }); response.end();
  } else {
    const base = { id: 'visual-response', object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
    send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-visual', type: 'function', function: { name, arguments: args } }] }, finish_reason: null }] });
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } }); response.end('data: [DONE]\n\n');
  }
}

/** Real local HTTP, production Pi transports/runners, durable parent budget.
 * Responses are scripted to prove execution/authority, never literary quality. */
export async function visualCompletionFixture(t, options = {}) {
  const evidenceDirectory = resolve(options.evidenceDirectory ?? '.local/visual-requirement-completion-evidence');
  mkdirSync(evidenceDirectory, { recursive: true });
  const connectionId = `visual-${randomUUID()}`, budget = { maxRequests: 600, unknownUsagePolicy: 'allow-with-request-cap' };
  const f = await bookSourceImageFixture(t, { requirement: visualRequirement, proseText: visualOldText,
    completion: { connectionId, budget, maxRepairRounds: 2 } });
  const retainOnAbort = () => {
    // Node's test timeout can run cleanup while the runner is still awaiting a
    // response. Retain the real prefix before those registered cleanups close it.
    try { writeFileSync(join(evidenceDirectory, 'interrupted-project.json'), f.store.exportProjectBackup(f.project.id)); }
    catch (error) { writeFileSync(join(evidenceDirectory, 'interrupted-save-error.txt'), String(error)); }
  };
  t.signal.addEventListener('abort', retainOnAbort, { once: true });
  const actual = [], failures = [], fixture = new FixtureProvider(), initial = f.store.listAccepted(f.project.id);
  const choose = async body => {
    const input = scopedInput(body), scope = input?.scope;
    if (input) {
      const repair = ['book-repair-work-scope-v1', 'book-repair-work-scope-v2'].includes(scope?.version);
      const image = repair || scope?.version === 'book-issue-review-scope-v2' ? scope.visualRequirement?.image
        : scope?.purpose === 'source-part' ? scope.visual : undefined;
      const received = pictures(body);
      if (image) {
        assert.equal(received.length, 1, 'each visual source, independent issue and repair operation receives its exact image');
        assert.deepEqual(Buffer.from(received[0].split(',')[1], 'base64'), Buffer.from(f.store.getMaterialImageBytes(f.project.id, image.source)));
        assert.deepEqual(image.source, { materialId: f.image.materialId, version: f.image.version, hash: f.image.hash });
      } else assert.deepEqual(received, []);
      let response;
      if (repair) {
        assert.deepEqual(f.store.listAccepted(f.project.id), initial, 'the old official manuscript remains until revision publication');
        const extra = scope.stage === 'apply' && scope.scratch.text !== visualNewText ? { status: 'changed', revisedText: visualNewText } : {};
        if (scope.stage === 'verify' && scope.visualRequirement) {
          assert.equal(scope.scratch.text, visualNewText);
          extra.visualAssessment = { requirementHash: scope.visualRequirement.hash, observation: '实际原图呈蓝色；候选稿明确写蓝色衣领。', relation: 'matches' };
        }
        response = { toolName: 'submit_book_repair_work', submission: workSubmission(input, extra) };
      } else response = visualReviewResponse(input);
      actual.push({ input, ...response, imageCount: received.length });
      if (scope?.visualRequirement && (repair || scope.version === 'book-issue-review-scope-v2')) {
        const filename = repair ? `repair-${scope.stage}` : `issue-${scope.phase}`;
        writeFileSync(join(evidenceDirectory, `${filename}.json`), JSON.stringify({ input, ...response, imageCount: received.length }));
        writeFileSync(join(evidenceDirectory, 'reference.png'), Buffer.from(f.store.getMaterialImageBytes(f.project.id, image.source)));
      }
      await options.beforeResponse?.({ f, input, response, actual });
      if (actual.length % 25 === 0) {
        // Retain the genuine paid/adopted prefix even if the test process later
        // times out. The current request is still pending, never made adopted.
        writeFileSync(join(evidenceDirectory, 'progress-project.json'), f.store.exportProjectBackup(f.project.id));
        writeFileSync(join(evidenceDirectory, 'actual-inputs.json'), JSON.stringify(actual));
        process.stdout.write(`# visual-completion ${actual.length} requests: ${scope?.purpose ?? scope?.stage ?? scope?.phase ?? input.view}\n`);
      }
      return response;
    }
    const result = body.input?.findLast(item => item.type === 'function_call_output') ?? body.messages?.findLast(item => item.role === 'tool');
    if (!result) return { toolName: 'read_context', submission: {} };
    const payload = JSON.parse(result.output ?? (typeof result.content === 'string' ? result.content : result.content.map(part => part.text).join('')));
    assert.equal(pictures(body).length, 0, 'general writing context does not inherit image history from scoped repair');
    if (payload.operation === 'replan') return { toolName: 'submit_replan', submission: await fixture.replan(payload.context, new AbortController().signal) };
    if (['draft', 'revise'].includes(payload.operation)) return { toolName: 'submit_text', submission: { text: visualNewText } };
    assert.equal(payload.operation, 'review');
    return { toolName: 'submit_review', submission: { status: 'pass', issues: [], summary: '受控夹具检查修订候选稿；视觉要求仍需独立逐项核验与正式稿复评。',
      ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) } };
  };
  const remote = createServer((request, response) => { void (async () => {
    try { const chunks = []; for await (const chunk of request) chunks.push(chunk); const body = JSON.parse(Buffer.concat(chunks).toString());
      const result = await choose(body); emit(response, body, result.toolName, result.submission);
    } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => remote.listen(0, '127.0.0.1', resolve));
  t.after(async () => { remote.closeAllConnections(); await new Promise(resolve => remote.close(resolve)); });
  const profile = { id: connectionId, protocol: 'openai-responses', modelId: 'fixture-model', imageInput: true, baseUrl: `http://127.0.0.1:${remote.address().port}/v1` };
  const connection = { id: connectionId, displayName: '图片要求实际本地闭环', revision: 1, profile };
  const connections = { get(id) { assert.equal(id, connectionId); return connection; }, async getResolved(id) { assert.equal(id, connectionId); return { connection, profile, apiKey: 'synthetic-visual-requirement-key' }; } };
  const reviews = new BookReviewRunner(f.store, connections), writing = new JobRunner(f.store, connections), runner = new BookCompletionRunner(f.store, writing, reviews);
  return { ...f, initial, budget, connectionId, connection, connections, runner, reviews, writing, actual, evidenceDirectory,
    verify() { assert.deepEqual(failures, []); }, async run() {
      try { runner.resume(f.project.id, f.completion.id); await runner.wait(f.completion.id); this.verify(); return f.refresh(); }
      finally {
        t.signal.removeEventListener('abort', retainOnAbort);
        writeFileSync(join(evidenceDirectory, 'terminal-project.json'), f.store.exportProjectBackup(f.project.id));
        writeFileSync(join(evidenceDirectory, 'actual-inputs.json'), JSON.stringify(actual));
        writeFileSync(join(evidenceDirectory, 'terminal.json'), JSON.stringify({ completion: f.refresh(), requests: actual.length, failures: failures.map(error => ({ name: error.name, message: error.message, code: error.code })) }));
      }
    } };
}
