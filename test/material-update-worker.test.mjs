import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { createApiMaterialUpdateSession } from '../dist/agent/material-update-session.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';

function submission(scope) {
  if (scope.phase === 'intake') {
    const input = scope.input;
    const sourceUses = input.scope.segments.map(segment => ({ scopeId: input.scopeId, source: segment.source,
      textHash: segment.textHash, start: segment.start, end: segment.start + 1, quote: [...segment.text][0], path: '/summary' }));
    return { version: 'material-update-intake-submission-v1', scopeId: input.scopeId, disposition: 'use',
      summary: '保留医生不得失忆的作者要求。', reason: '从实际完整材料窗口提取。',
      facts: [{ key: 'memory', text: '医生保留记忆。', authority: 'requirement' }], conflicts: [],
      sourceUses: [...sourceUses, { ...sourceUses[0], path: '/facts/0/text' }] };
  }
  const binding = scope.input.binding, value = creationSubmission({ creation: binding });
  const path = value.stage === 'direction' ? '/content/selectionReason' : value.stage === 'foundation' ? '/content/characters/0/role'
    : value.stage === 'architecture' ? '/content/book/throughline' : '/content/summary';
  value.sourceUses = binding.sources.guides.map(guide => ({ intake: guide.ref, path, rationale: '依据已经完整读取的作者材料。' }));
  return value;
}

test('real Store worker reuses paid Pi HTTP output after pause and completes five billed stages without activating the candidate',
  { timeout: 45000 }, async t => {
    const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, 'material-update-worker-')), sessions = [], captures = [], errors = [];
    const store = new NovelStore(join(dir, 'project.sqlite'));
    let server;
    t.after(async () => {
      await Promise.allSettled(sessions.map(session => session.drain()));
      if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
      store.close();
      const child = relative(root, dir); assert(child && !child.startsWith('..') && !isAbsolute(child));
      rmSync(dir, { recursive: true, force: true });
    });
    const project = store.createProject({ title: '后台材料更新', genres: ['关系'], brief: '围绕渡口的两封信发展人物关系。' });
    const job = store.createJob(project.id, 1), lease = store.claimJob(project.id, job.id, 300000);
    for (let index = 0; index < 4; index++) {
      const before = store.getJobCreation(project.id, job.id).state;
      const state = store.beginCreationAttempt(lease, { revision: before.revision, hash: before.hash }).state;
      store.submitCreation(lease, { revision: state.revision, hash: state.hash }, creationSubmission(store.getCreationContext(project.id, job.id)));
    }
    store.cancelJob(project.id, job.id);
    const material = store.saveMaterial(project.id, { filename: '补充设定.md', title: '新增人物要求', sourceNote: '作者输入',
      format: 'md', encoding: 'utf-8', purpose: 'requirement', selected: true, hidden: false,
      rawBase64: Buffer.from('渡口医生不能失忆。𠮷仍记得交错的两封信。').toString('base64') });
    const input = store.prepareMaterialUpdateInput(project.id, {
      changes: [{ kind: 'add', source: { materialId: material.materialId, version: material.version, hash: material.hash } }],
      intent: '采用补充要求，保留已经通过的叙事方向。', scope: { kind: 'future-only' } });
    const connectionId = 'material-update-local-api';
    const task = store.createMaterialUpdateTask(project.id, { requestId: 'worker-actual-pi', input, connectionId,
      budget: { maxRequests: 5, unknownUsagePolicy: 'stop' } });
    const formal = () => ({ creation: store.getProjectCreation(project.id), canon: store.getCanon(project.id),
      manuscript: store.listAccepted(project.id), plan: store.getActivePlan(project.id), jobs: store.listJobs(project.id) });
    const before = formal();
    server = createServer(async (request, response) => {
      try {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const users = body.messages.filter(message => message.role === 'user'); assert.equal(users.length, 1);
        const text = typeof users[0].content === 'string' ? users[0].content : users[0].content.find(block => block.type === 'text').text;
        const { operation, scope } = JSON.parse(text); assert.equal(operation, 'material-update');
        assert.deepEqual(body.tools.map(tool => tool.function.name), [scope.toolName]);
        assert.equal(scope.taskId, task.id); assert.equal(scope.inputHash, input.inputHash);
        const value = submission(scope); captures.push({ scope, value });
        // Pause only after the real final HTTP body has been delivered. Its paid
        // successful response must survive, but the old lease cannot adopt it.
        if (captures.length === 1) store.pauseMaterialUpdateTask(project.id, task.id, 'fixture-pause-after-delivery');
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const base = { id: `worker-${captures.length}`, object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
        const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
        emit({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `worker-call-${captures.length}`,
          type: 'function', function: { name: scope.toolName, arguments: JSON.stringify(value) } }] }, finish_reason: null }] });
        emit({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 30 } });
        response.end('data: [DONE]\n\n');
      } catch (error) { errors.push(error); response.writeHead(500); response.end('fixture rejected request'); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const profile = { id: connectionId, protocol: 'openai-completions', modelId: 'fixture-model',
      baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
    const open = () => {
      const session = createApiMaterialUpdateSession(store, profile, 'local-fixture-key',
        { displayName: '本机协议夹具', connectionRevision: 1, timeoutMs: 15000 });
      sessions.push(session); return session;
    };
    const first = open(), paused = await first.worker.run(project.id, task.id, AbortSignal.timeout(15000));
    await first.drain();
    assert.deepEqual(errors, []); assert.equal(paused.task.status, 'paused'); assert.equal(captures.length, 1);
    assert.equal(paused.progress.completedWork, 0); assert.equal(paused.progress.usage.totalRequests, 1);
    const paid = store.listMaterialUpdateRequests(project.id, task.id).items[0], paidBill = store.getBillingRequest(paid.id);
    assert.equal(paid.outcome.status, 'succeeded'); assert.ok(paid.delivery);
    const paidRaw = store.getReceivedMaterialUpdateOutput(project.id, paid.id);
    assert.deepEqual(JSON.parse(paidRaw.raw.toolCalls[0].arguments), captures[0].value);
    assert.equal(store.getMaterialUpdateHistory(project.id, task.id)[0].result, null);
    assert.equal(paidBill.status, 'succeeded'); assert.deepEqual(formal(), before);

    // Reuse the actual closed HTTP result before trying to inspect the catalog
    // or decrypt a key for the next, genuinely unpurchased scope.
    let catalogReads = 0, credentialReads = 0;
    const offline = createApiMaterialUpdateSession(store, profile, async () => {
      credentialReads++; throw Object.assign(new Error('Synthetic unavailable secret'), { code: 'SECRET_UNAVAILABLE' });
    }, { displayName: '本机协议夹具', connectionRevision: 1, timeoutMs: 15000,
      async prepareRequest() {
        catalogReads++;
        assert.equal(store.getMaterialUpdateHistory(project.id, task.id)[0].result?.requestId, paid.id,
          'The saved result must be adopted before new-request eligibility is checked');
        throw Object.assign(new Error('Synthetic unavailable catalog'), { code: 'CAT_UNAVAILABLE' });
      } });
    sessions.push(offline);
    store.resumeMaterialUpdateTask(project.id, task.id);
    const recovered = await offline.worker.run(project.id, task.id, AbortSignal.timeout(15000)); await offline.drain();
    assert.equal(recovered.task.status, 'paused'); assert.equal(recovered.task.reason, 'CAT_UNAVAILABLE');
    assert.equal(recovered.progress.completedWork, 1); assert.equal(recovered.progress.usage.totalRequests, 1);
    assert.equal(catalogReads, 1); assert.equal(credentialReads, 0); assert.equal(captures.length, 1);
    assert.equal(store.listMaterialUpdateRequests(project.id, task.id).total, 1);
    assert.deepEqual(store.listMaterialUpdateRequests(project.id, task.id).items[0], paid);
    assert.deepEqual(store.getReceivedMaterialUpdateOutput(project.id, paid.id), paidRaw);
    assert.deepEqual(store.getBillingRequest(paid.id), paidBill); assert.deepEqual(formal(), before);

    store.resumeMaterialUpdateTask(project.id, task.id);
    const next = open(), completed = await next.worker.run(project.id, task.id, AbortSignal.timeout(20000));
    await next.drain();
    assert.deepEqual(errors, []); assert.equal(completed.task.status, 'ready'); assert.ok(completed.progress.candidate);
    assert.deepEqual(captures.map(capture => capture.scope.phase), ['intake', 'direction', 'foundation', 'architecture', 'review']);
    assert.equal(completed.progress.completedWork, 5);
    assert.deepEqual(completed.progress.usage, { totalRequests: 5, pendingRequests: 0, unknownRequests: 0,
      knownInputTokens: 600, knownOutputTokens: 150 });
    const history = store.getMaterialUpdateHistory(project.id, task.id), requests = store.listMaterialUpdateRequests(project.id, task.id);
    assert.equal(history[0].result.requestId, paid.id); assert.deepEqual(store.getBillingRequest(paid.id), paidBill);
    assert.equal(requests.total, 5); assert.equal(requests.items.length, 5);
    for (const work of history) {
      const request = requests.items.find(item => item.id === work.result.requestId), bill = store.getBillingRequest(request.id);
      assert.ok(request.delivery); assert.equal(request.outcome.status, 'succeeded');
      const raw = store.getReceivedMaterialUpdateOutput(project.id, request.id);
      assert.deepEqual(JSON.parse(raw.raw.toolCalls[0].arguments), work.result.submission);
      assert.equal(bill.snapshot.version, 'billing-request-v9'); assert.equal(bill.snapshot.subject.kind, 'creation-update');
      assert.equal(bill.snapshot.subject.taskId, task.id); assert.equal(bill.snapshot.subject.scopeId, work.scope.id);
      assert.equal(bill.snapshot.subject.stage, work.scope.phase); assert.equal(bill.cost.amount, null);
      assert.equal(bill.usage.inputTokens, 120); assert.equal(bill.usage.outputTokens, 30);
      assert.deepEqual(bill.outcome.usage, request.outcome.usage);
      // This custom API supplies terminal usage, but no separately reported
      // OpenRouter money/generation observation. Do not invent one.
      assert.equal(bill.observationCount, 0); assert.equal(bill.cost.status, 'unknown');
    }
    assert.deepEqual(formal(), before);
    t.diagnostic('5 actual loopback Pi HTTP calls; five Store-adopted stages; 600 input/150 output tokens observed automatically; 5 V9 bills; first paid result reused before an unavailable catalog check, with zero credential reads or extra calls; formal design/prose/jobs unchanged. No external account or model-quality validation.');
  });
