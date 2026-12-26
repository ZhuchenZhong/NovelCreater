import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { DomainError } from '../dist/core/validation.js';
import { hashText } from '../dist/core/domain.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { ChatGptConnectionStore } from '../dist/app/chatgpt-connections.js';
import { CopilotConnectionStore } from '../dist/app/copilot-connections.js';
import { startWorkbench } from '../dist/app/server.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { workSubmission } from './helpers/book-repair-work-fixture.mjs';
import { candidateSubmission, plannerResponder, seedMaterialManuscript, impactResponder } from './helpers/material-update-http-fixture.mjs';

function assertPublic(value) {
  const walk = item => {
    if (item === null || typeof item !== 'object') return;
    for (const [key, child] of Object.entries(item)) {
      assert(!['input', 'raw', 'rawBase64', 'ticket', 'token', 'binding', 'leaseToken', 'token_hash'].includes(key), `private field ${key}`); walk(child);
    }
  };
  walk(value); const serialized = JSON.stringify(value);
  assert(!serialized.includes('MATERIAL_ORIGINAL_PRIVATE')); assert(!serialized.includes('AUTHOR_SECRET_'));
}

test('HTTP material update drives five candidate calls and the empty-book planner through publication, replay and automatic billing', { timeout: 300000 }, async t => {
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:', { vault: {
    async protect(value) { return `synthetic:${value}`; }, async unprotect(value) { return value.slice('synthetic:'.length); },
  } });
  const actual = [], errors = [], planning = plannerResponder();
  const remote = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')), users = body.messages.filter(message => message.role === 'user');
      assert.equal(users.length, 1); const text = typeof users[0].content === 'string' ? users[0].content : users[0].content.find(part => part.type === 'text').text;
      const { operation, scope } = JSON.parse(text); assert(['material-update', 'material-application-plan'].includes(operation));
      assert.deepEqual(body.tools.map(tool => tool.function.name), [scope.toolName]);
      const submission = operation === 'material-update' ? candidateSubmission(scope) : planning(scope);
      actual.push({ operation, scope, submission });
      t.diagnostic(`request ${actual.length}: ${operation}/${scope.input.stage ?? scope.phase}/${submission.action ?? submission.stage ?? submission.disposition}`);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = { id: `material-http-${actual.length}`, object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
      const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
      emit({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `http-call-${actual.length}`,
        type: 'function', function: { name: scope.toolName, arguments: JSON.stringify(submission) } }] }, finish_reason: null }] });
      emit({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 30 } });
      response.end('data: [DONE]\n\n');
    } catch (error) { errors.push(error); if (!response.headersSent) response.writeHead(500); response.end('fixture rejected request'); }
  })(); });
  await new Promise(resolve => remote.listen(0, '127.0.0.1', resolve));
  const app = await startWorkbench({ store, connections, port: 0 });
  t.after(async () => { await app.close(); remote.closeAllConnections(); await new Promise(resolve => remote.close(resolve)); connections.close(); store.close(); });
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  const response = (path, options = {}) => fetch(app.url + '/api' + path, { ...options, headers: { 'X-Novel-Session': token, ...options.headers } });
  const api = async (path, method = 'GET', value) => {
    const result = await response(path, { method, ...(value === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) }) });
    return { status: result.status, value: await result.json() };
  };
  const connection = await api('/connections', 'POST', { displayName: '本地 HTTP 机制验证', profile: { protocol: 'openai-completions',
    baseUrl: `http://127.0.0.1:${remote.address().port}/v1`, modelId: 'fixture-model' }, apiKey: 'synthetic-fixture-key' });
  assert.equal(connection.status, 200, JSON.stringify(connection.value));
  const project = store.createProject({ title: '空书材料入口', genres: ['关系'], brief: '医生与邮差核对两封来信。' });
  const other = store.createProject({ title: '另一部小说', genres: ['现实'], brief: '隔离入口。' });
  const job = store.createJob(project.id, 1), lease = store.claimJob(project.id, job.id, 300000);
  for (let i = 0; i < 4; i++) {
    const prior = store.getJobCreation(project.id, job.id).state;
    const state = store.beginCreationAttempt(lease, { revision: prior.revision, hash: prior.hash }).state;
    store.submitCreation(lease, { revision: state.revision, hash: state.hash }, creationSubmission(store.getCreationContext(project.id, job.id)));
  }
  assert.equal(store.getJobCreation(project.id, job.id).state.status, 'ready'); store.cancelJob(project.id, job.id);
  assert.equal(store.getActivePlan(project.id), null); assert.deepEqual(store.listAccepted(project.id), []);
  const base = `/projects/${project.id}`, uploads = new URLSearchParams({ filename: '作者要求.md', format: 'md', encoding: 'utf-8' });
  const inspected = await response(`${base}/materials/inspect?${uploads}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream',
    'X-Novel-Inspection': randomUUID() }, body: Buffer.from('医生不能失忆。MATERIAL_ORIGINAL_PRIVATE') });
  assert.equal(inspected.status, 200); const inspection = await inspected.json();
  const saved = await api(`${base}/materials/save`, 'POST', { inspectionId: inspection.inspectionId, metadata: {
    title: '医生记忆', sourceNote: '作者输入', purpose: 'requirement', selected: true, hidden: false } });
  assert.equal(saved.status, 201, JSON.stringify(saved.value)); const material = saved.value.material;
  const input = { requestId: 'http-stable-full-workflow', changes: [{ kind: 'add', source: { materialId: material.materialId, version: material.version, hash: material.hash } }],
    intent: '保留医生的记忆。', scope: { kind: 'future-only' }, connectionId: connection.value.connection.id,
    budget: { maxRequests: 12, maxTotalTokens: 1800, unknownUsagePolicy: 'stop' } };
  const route = `${base}/material-updates`, started = await api(route, 'POST', input);
  assert.equal(started.status, 200, JSON.stringify(started.value)); assertPublic(started.value);
  const taskId = started.value.task.id, detailRoute = `${route}/${taskId}`;
  const originalInput = store.getMaterialUpdateTask(project.id, taskId).input;
  assert.equal((await fetch(app.url + '/api' + detailRoute)).status, 403);
  const foreign = await api(`/projects/${other.id}/material-updates/${taskId}`); assert(foreign.status >= 400);
  const crossChange = await api(`/projects/${other.id}/material-updates`, 'POST', input); assert(crossChange.status >= 400);
  await app.materialApplicationRunner.wait(taskId);
  if (errors.length) throw errors[0];
  const done = await api(detailRoute); assert.equal(done.status, 200, JSON.stringify(done.value)); assertPublic(done.value);
  assert.equal(done.value.active, false); assert.equal(done.value.application?.status, 'applied', JSON.stringify(done.value));
  assert(done.value.application.publication); assert.equal(done.value.application.phase, 'applied');
  assert.equal(actual.filter(item => item.operation === 'material-update').length, 5);
  const planner = actual.filter(item => item.operation === 'material-application-plan');
  assert.deepEqual(planner.map(item => [item.scope.input.stage, item.submission.action]), [
    ['sources', 'acknowledge'], ['sources', 'acknowledge'], ['edit', 'operations'], ['edit', 'prepare'],
    ['coverage', 'cover'], ['finish', 'finish'],
  ]);
  // V3 batches three mandatory documents into two actual HTTP requests.
  const originals = new Map();
  for (const { scope: { input: batch } } of planner.slice(0, 2)) {
    assert.equal(batch.version, 'material-application-plan-input-v3');
    assert(batch.pages.length > 0);
    for (const page of batch.pages) {
      const doc = originals.get(page.label) ?? { hash: page.hash, total: page.total, text: '' };
      assert.equal(page.hash, doc.hash); assert.equal(page.total, doc.total);
      assert.equal(page.start, [...doc.text].length); doc.text += page.text;
      assert.equal(page.end, [...doc.text].length);
      originals.set(page.label, doc);
    }
  }
  assert.deepEqual([...originals.keys()], ['作者原始变更请求与允许范围', '完整新候选设计', '原完整设计']);
  const [request, candidateDesign, originalDesign] = [...originals.values()].map(({ text, hash, total }) => {
    assert.equal([...text].length, total); assert.equal(hashText(text), hash); return JSON.parse(text);
  });
  assert.equal(request.intent, input.intent); assert.notDeepEqual(candidateDesign, originalDesign);
  const plan = store.getActivePlan(project.id); assert(plan); assert.equal(plan.creationRef.taskId, taskId);
  assert.notDeepEqual(plan.creationRef, originalInput.parent, 'Publication replaces the official design basis before the HTTP replay');
  assert.equal(done.value.task.current, false, 'The original frozen candidate input is historical after publication');
  assert.deepEqual(store.listAccepted(project.id), []);
  assert.deepEqual(done.value.application.usage, { totalRequests: 11, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 1320, knownOutputTokens: 330 });
  const ledger = store.listBillingRequests({ creationUpdateTaskId: taskId, limit: 25 });
  assert.equal(ledger.summary.totalRequests, 11); assert.equal(new Set(ledger.rows.map(row => row.id)).size, 11);
  assert(ledger.rows.every(row => row.status === 'succeeded' && row.usage.status === 'known' && row.usage.inputTokens === 120 && row.usage.outputTokens === 30));
  assert(ledger.rows.every(row => row.cost.status === 'unknown' && row.cost.amount === null), 'Unquoted loopback usage must not invent a monetary amount');
  for (const row of ledger.rows) {
    const bill = store.getBillingRequest(row.id);
    assert.deepEqual(bill.outcome, { status: 'succeeded', usage: { status: 'known', inputTokens: 120, outputTokens: 30,
      cachedInputTokens: null, reasoningTokens: null }, errorCode: null },
      'Pi transport settles the actual streamed usage without the fixture reporting accounting separately');
  }
  const listed = await api(route + '?limit=1'); assert.equal(listed.status, 200); assertPublic(listed.value);
  assert.equal(listed.value.total, 1); assert.equal(listed.value.items[0].task.id, taskId);
  const repeated = await api(route, 'POST', input); assert.equal(repeated.status, 200, JSON.stringify(repeated.value));
  assert.equal(repeated.value.task.id, taskId); assert.equal(repeated.value.application.id, done.value.application.id); assert.equal(repeated.value.active, false);
  assert.deepEqual(store.getMaterialUpdateTask(project.id, taskId).input, originalInput, 'Replay keeps the original frozen input instead of preparing a new basis');
  const conflict = await api(route, 'POST', { ...input, intent: '改成另一种要求。' });
  assert(conflict.status >= 400); assert.equal(conflict.value.error.code, 'MATERIAL_UPDATE_REQUEST_CONFLICT');
  const stale = await api(detailRoute + '/pause', 'POST', { expected: started.value.expectation });
  assert(stale.status >= 400); assert.equal(stale.value.error.code, 'MATERIAL_WORKFLOW_OWNER_CHANGED');
  const foreignControl = await api(`/projects/${other.id}/material-updates/${taskId}/resume`, 'POST', { expected: done.value.expectation });
  assert(foreignControl.status >= 400);
  assert.equal(actual.length, 11); assert.deepEqual(store.listBillingRequests({ creationUpdateTaskId: taskId, limit: 25 }), ledger);
  assert.equal(store.getMaterialApplication(project.id, done.value.application.id).status, 'applied');
  t.diagnostic(JSON.stringify({ candidateRequests: 5, plannerRequests: 6, totalRequests: actual.length, inputTokens: 1320,
    outputTokens: 330, publication: true, replayAddedRequests: 0, manuscriptChapters: 0 }));
});

test('HTTP existing manuscript material update restores its original UUID and publishes only the revised suffix', {
  timeout: 1800000,
  skip: process.env.NOVEL_MATERIAL_REWRITE_HTTP !== '1' && 'Opt in with NOVEL_MATERIAL_REWRITE_HTTP=1: this preserves a full paid local HTTP history and may take many minutes.',
}, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'NovelCreater-material-rewrite-http-')), cleanup = [], startedAt = Date.now();
  const actual = [], failures = [], planning = plannerResponder(), impact = impactResponder(), fixture = new FixtureProvider();
  const rewritten = '第二封信送到时，医生完整记得昨晚的经过。她逐一说出两次投递的日期，请邮差对照签收簿。';
  let applicationId, writerId, taskId, projectId, phase = 'seed';
  const record = value => writeFileSync(join(directory, 'progress.json'), JSON.stringify({ directory, phase, calls: actual.length,
    elapsedMs: Date.now() - startedAt, projectId, taskId, applicationId, writerId, ...value }, null, 2));
  t.diagnostic(`Retained actual HTTP evidence: ${directory}`); record({});
  const remote = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')), toolNames = body.tools.map(tool => tool.function.name);
      const user = body.messages.findLast(message => message.role === 'user');
      const text = typeof user.content === 'string' ? user.content : user.content.find(part => part.type === 'text').text;
      let name, submission, label;
      if (toolNames.some(value => value.startsWith('submit_material_'))) {
        const payload = JSON.parse(text); label = `${payload.operation}/${payload.scope.input.stage ?? payload.scope.phase}`;
        assert(['material-update', 'material-application-plan'].includes(payload.operation));
        name = payload.scope.toolName;
        submission = payload.operation === 'material-update' ? candidateSubmission(payload.scope, { small: true }) : planning(payload.scope);
      } else if (toolNames.some(value => value.startsWith('submit_book_'))) {
        const input = JSON.parse(text.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
        if (['book-repair-work-scope-v1', 'book-repair-work-scope-v2'].includes(input.scope?.version)) {
          assert.equal(input.scope.parent.version, 'material-application-repair-v2');
          assert.equal(input.scope.parent.applicationId, applicationId); assert.equal(input.scope.jobId, writerId);
          assert.equal(input.scope.chapter, 2); name = 'submit_book_repair_work'; label = `writer/${input.scope.stage}`;
          submission = workSubmission(input, input.scope.stage === 'apply' && input.scope.scratch.text !== rewritten
            ? { status: 'changed', revisedText: rewritten } : {});
        } else { ({ name, submission } = impact(input)); label = `impact/${input.scope?.purpose ?? input.scope?.phase ?? input.view}`; }
      } else {
        const result = body.messages.findLast(message => message.role === 'tool');
        if (!result) { name = 'read_context'; submission = {}; label = 'writer/read-context'; }
        else {
          const payload = JSON.parse(typeof result.content === 'string' ? result.content : result.content.map(part => part.text).join(''));
          if (payload.version === 'structure-source-page-v1') {
            assert.equal(payload.revisionId, secondBefore.id); assert.equal(payload.textHash, secondBefore.textHash);
            assert.equal(payload.start, 0); assert.equal(payload.nextStart, null); assert.equal(payload.text, secondBefore.text);
            name = 'submit_text'; submission = { text: rewritten }; label = 'writer/read-source';
          } else {
            assert.equal(payload.context.bookRepair.version, 'material-application-repair-v2'); label = `writer/${payload.operation}`;
            if (payload.operation === 'replan') { name = 'submit_replan'; submission = await fixture.replan(payload.context, new AbortController().signal); }
            else if (payload.operation === 'draft') {
              const { sources } = payload.context.revision.output;
              assert.equal(sources.length, 1); assert.equal(sources[0].revisionId, secondBefore.id);
              assert.equal(sources[0].start, 0); assert.equal(sources[0].end, [...secondBefore.text].length);
              name = 'read_structure_source'; submission = { revisionId: secondBefore.id, start: 0, limit: 4000 };
            }
            else if (payload.operation === 'revise') { name = 'submit_text'; submission = { text: rewritten }; }
            else {
              assert.equal(payload.operation, 'review'); name = 'submit_review'; submission = { status: 'pass', issues: [],
                summary: '受控本机 HTTP 修订流程验证，不代表文学质量。', ...(payload.kind === 'state' ? {
                  proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) };
            }
          }
        }
      }
      assert(toolNames.includes(name));
      actual.push({ label, name, submission });
      appendFileSync(join(directory, 'wire.ndjson'), JSON.stringify({ ordinal: actual.length, label, body, submission }) + '\n');
      record({ last: label });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = { id: `material-rewrite-${actual.length}`, object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0,
        id: `rewrite-call-${actual.length}`, type: 'function', function: { name, arguments: JSON.stringify(submission) } }] }, finish_reason: null }] })}\n\n`);
      response.end(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 120, completion_tokens: 30 } })}\n\ndata: [DONE]\n\n`);
    } catch (error) { failures.push({ message: error.message, stack: error.stack }); record({ failures });
      if (!response.headersSent) response.writeHead(500); response.end('Local controlled provider rejected request'); }
  })(); });
  await new Promise(resolve => remote.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => { remote.closeAllConnections(); await new Promise(resolve => remote.close(resolve)); });
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    record({ closed: true, failures });
  });
  const open = async name => {
    const store = new NovelStore(join(directory, `${name}.sqlite`));
    const connections = new ConnectionStore(join(directory, `${name}-connections.sqlite`), { vault: {
      async protect(value) { return `synthetic:${value}`; }, async unprotect(value) { return value.slice('synthetic:'.length); },
    } });
    const app = await startWorkbench({ store, connections, port: 0 }); let closed = false;
    cleanup.push(async () => { if (!closed) { await app.close(); connections.close(); store.close(); closed = true; } });
    const token = (await (await fetch(app.url + '/api/session')).json()).token;
    const response = (path, options = {}) => fetch(app.url + '/api' + path, { ...options, headers: { 'X-Novel-Session': token, ...options.headers } });
    const api = async (path, method = 'GET', value) => {
      const result = await response(path, { method, ...(value === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) }) });
      return { status: result.status, value: await result.json() };
    };
    return { store, connections, app, api, response, close: async () => { if (!closed) { await app.close(); connections.close(); store.close(); closed = true; } } };
  };
  const profile = { protocol: 'openai-completions', baseUrl: `http://127.0.0.1:${remote.address().port}/v1`, modelId: 'fixture-model' };
  const original = await open('original');
  const connectionResult = await original.api('/connections', 'POST', { displayName: '材料修订原始 UUID', profile, apiKey: 'synthetic-material-rewrite-key' });
  assert.equal(connectionResult.status, 200, JSON.stringify(connectionResult.value)); const connection = connectionResult.value.connection;
  assert.match(connection.id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
  const seed = seedMaterialManuscript(original.store); projectId = seed.project.id;
  const official = store => ({ design: store.getCurrentApprovedCreationDesign(projectId), plan: store.getActivePlan(projectId),
    canon: store.getCanon(projectId), chapters: store.listAccepted(projectId) });
  const before = official(original.store); assert.equal(before.chapters.length, 2); assert(before.design);
  const secondBefore = original.store.getCandidate(projectId, before.chapters[1].candidateId);
  assert.equal(original.store.listBillingRequests().summary.totalRequests, 0, 'The manually accepted baseline claims no model request');
  writeFileSync(join(directory, 'initial-manuscript.json'), original.store.exportProjectBackup(projectId), { flag: 'wx' });
  const base = `/projects/${projectId}`, upload = await original.response(`${base}/materials/inspect?${new URLSearchParams({ filename: '医生记忆.md', format: 'md', encoding: 'utf-8' })}`,
    { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Novel-Inspection': randomUUID() }, body: Buffer.from('医生不能失忆，第二章必须准确说出两次投递的经过。') });
  assert.equal(upload.status, 200); const inspection = await upload.json();
  const saved = await original.api(`${base}/materials/save`, 'POST', { inspectionId: inspection.inspectionId,
    metadata: { title: '医生完整记忆', sourceNote: '作者新要求', purpose: 'requirement', selected: true, hidden: false } });
  assert.equal(saved.status, 201, JSON.stringify(saved.value)); const material = saved.value.material;
  const input = { requestId: 'existing-manuscript-http', changes: [{ kind: 'add', source: { materialId: material.materialId, version: material.version, hash: material.hash } }],
    intent: '只从第二章起修订，保留医生完整记忆。', scope: { kind: 'rewrite-from', chapter: 2 }, connectionId: connection.id,
    budget: { maxRequests: 200, unknownUsagePolicy: 'stop' } };
  // This is a test scheduler barrier, not an HTTP pause. The real parent catch
  // performs the durable pause after adoption and before any writer purchase.
  original.app.runner.resume = (pid, jid) => {
    assert.equal(pid, projectId); writerId = jid;
    throw new DomainError('CONTROLLED_MATERIAL_WRITER_HANDOFF', 'Stop at the actual private writer handoff.');
  };
  phase = 'candidate-impact-planner'; record({});
  const route = `${base}/material-updates`, started = await original.api(route, 'POST', input);
  assert.equal(started.status, 200, JSON.stringify(started.value)); taskId = started.value.task.id;
  const detailRoute = `${route}/${taskId}`;
  await original.app.materialApplicationRunner.wait(taskId);
  const paused = await original.api(detailRoute); applicationId = paused.value.application?.id;
  writeFileSync(join(directory, 'handoff-state.json'), JSON.stringify(paused, null, 2));
  writeFileSync(join(directory, 'handoff.json'), original.store.exportProjectBackup(projectId), { flag: 'wx' });
  assert.deepEqual(failures, []); assert.equal(paused.value.application?.phase, 'writing', JSON.stringify(paused.value));
  assert.equal(paused.value.application.status, 'paused'); assert.equal(paused.value.application.reason, 'CONTROLLED_MATERIAL_WRITER_HANDOFF');
  assert.equal(paused.value.application.step.childId, writerId); assert.equal(paused.value.application.publication, null);
  assert.deepEqual(official(original.store), before); assert.equal(actual.filter(row => row.label.startsWith('writer/')).length, 0);
  assert.equal(actual.filter(row => row.label.startsWith('material-update/')).length, 5);
  const checkpoint = original.store.getMaterialApplicationPlanProgress(projectId, applicationId).checkpoint;
  assert.equal(checkpoint.status, 'prepared');
  const adopted = original.store.getMaterialApplicationAdoption(projectId, applicationId).adoption;
  const originalArchive = JSON.parse(original.store.exportProjectBackup(projectId));
  const fixedTables = ['billing_requests', 'billing_observations', 'material_update_requests', 'material_update_work', 'book_review_requests',
    'book_review_received_outputs', 'book_review_deliveries', 'material_application_plan_requests', 'material_application_plan_work'];
  const beforeRestoreCalls = actual.length; record({ beforeRestoreCalls });
  const portable = JSON.stringify(originalArchive); await original.close();

  phase = 'restore-connection'; const restored = await open('restored');
  const inspected = await restored.response('/backups/inspect', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Novel-Inspection': randomUUID() }, body: portable });
  assert.equal(inspected.status, 200, await inspected.clone().text()); const preview = await inspected.json();
  const imported = await restored.api('/backups/import', 'POST', { inspectionId: preview.inspectionId, mode: 'import' });
  assert.equal(imported.status, 200, JSON.stringify(imported.value));
  const importedArchive = JSON.parse(restored.store.exportProjectBackup(projectId));
  for (const table of fixedTables) assert.deepEqual(importedArchive.rows[table], originalArchive.rows[table], table);
  assert.deepEqual(official(restored.store), before); assert.deepEqual(restored.store.getMaterialApplicationAdoption(projectId, applicationId).adoption, adopted);
  const oldResume = await restored.api(detailRoute + '/resume', 'POST', { expected: paused.value.expectation });
  assert.equal(oldResume.value.error.code, 'MATERIAL_WORKFLOW_OWNER_CHANGED');
  const localSource = await restored.api('/connections', 'POST', { displayName: '显式选定的新本机配置', profile, apiKey: 'synthetic-restored-material-key' });
  assert.equal(localSource.status, 200); assert.notEqual(localSource.value.connection.id, connection.id);
  const recovery = await restored.api(detailRoute + '/connection'); assert.equal(recovery.value.missing, true);
  assert.equal(recovery.value.connectionId, connection.id); assert.equal(recovery.value.identity, 'partial');
  const connectionSaved = await restored.api(detailRoute + '/connection', 'POST', { expected: recovery.value.expectation,
    sourceConnectionId: localSource.value.connection.id, sourceVersion: localSource.value.connection.revision, acknowledgeUnverifiedIdentity: true });
  assert.equal(connectionSaved.status, 200, JSON.stringify(connectionSaved.value));
  assert.equal(restored.connections.get(connection.id).profile.modelId, profile.modelId);
  const ready = await restored.api(detailRoute); assert.equal(ready.value.active, false); assert.equal(ready.value.application.status, 'paused');
  assert.deepEqual(ready.value.task.budget, input.budget); assert.deepEqual(ready.value.application.usage, paused.value.application.usage);
  assert.equal(actual.length, beforeRestoreCalls); assert.equal(restored.store.getJobRecovery(projectId, writerId).needsConfiguration, true);
  writeFileSync(join(directory, 'restored-before-writer.json'), restored.store.exportProjectBackup(projectId), { flag: 'wx' });

  phase = 'restored-writer'; record({});
  const resumed = await restored.api(detailRoute + '/resume', 'POST', { expected: ready.value.expectation });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.value)); await restored.app.materialApplicationRunner.wait(taskId);
  const done = await restored.api(detailRoute);
  writeFileSync(join(directory, 'final-state.json'), JSON.stringify(done, null, 2));
  writeFileSync(join(directory, 'final.json'), restored.store.exportProjectBackup(projectId), { flag: 'wx' });
  assert.deepEqual(failures, []); assert.equal(done.value.application?.status, 'applied', JSON.stringify(done.value));
  assert(done.value.application.publication); assert.equal(done.value.active, false);
  const after = official(restored.store); assert.deepEqual(after.chapters[0], before.chapters[0]); assert.equal(after.chapters.length, 2);
  assert.equal(restored.store.getCandidate(projectId, after.chapters[1].candidateId).text, rewritten);
  assert.notEqual(after.chapters[1].candidateId, before.chapters[1].candidateId); assert.equal(after.plan.creationRef.taskId, taskId);
  assert.equal(after.design.ref.taskId, taskId); assert.equal(restored.store.getJobCreation(projectId, seed.job.id).design.hash, seed.design.ref.hash);
  assert(actual.slice(beforeRestoreCalls).every(row => row.label.startsWith('writer/')), 'Restoration must not repurchase candidate, impact or plan');
  assert.equal(actual.filter(row => row.label === 'writer/read-source').length, 1);
  assert(actual.some(row => row.label === 'writer/apply')); assert(actual.some(row => row.label === 'writer/verify'));
  const ledger = restored.store.listBillingRequests({ projectId, creationUpdateTaskId: taskId, limit: 50 });
  assert.equal(ledger.summary.totalRequests, actual.length); assert.equal(done.value.application.usage.totalRequests, actual.length);
  assert.equal(done.value.application.usage.knownInputTokens, actual.length * 120); assert.equal(done.value.application.usage.knownOutputTokens, actual.length * 30);
  const finalArchive = JSON.parse(restored.store.exportProjectBackup(projectId));
  assert(finalArchive.rows.billing_requests.every(row => JSON.parse(row.snapshot).connectionId === connection.id));
  assert(finalArchive.rows.billing_requests.every(row => JSON.parse(row.outcome).status === 'succeeded'));
  for (const table of fixedTables.filter(table => !['billing_requests', 'billing_observations'].includes(table))) assert.deepEqual(finalArchive.rows[table], originalArchive.rows[table], table);
  const replay = await restored.api(route, 'POST', input); assert.equal(replay.status, 200); assert.equal(replay.value.task.id, taskId);
  assert.equal(actual.length, ledger.summary.totalRequests); assert.equal(replay.value.active, false);
  phase = 'complete'; const result = { directory, projectId, taskId, applicationId, writerId, originalConnectionId: connection.id,
    totalRequests: actual.length, beforeRestoreRequests: beforeRestoreCalls, afterRestoreRequests: actual.length - beforeRestoreCalls,
    stages: Object.fromEntries(Object.entries(Object.groupBy(actual, row => row.label)).map(([label, rows]) => [label, rows.length])),
    inputTokens: actual.length * 120, outputTokens: actual.length * 30, elapsedMs: Date.now() - startedAt,
    baseline: 'Two chapters manually accepted through real Store APIs after normal four-stage design; no model calls claimed for baseline.',
    handoff: 'Test-only scheduler barrier before real JobRunner dispatch; production parent catch pauses.', externalModels: 0 };
  writeFileSync(join(directory, 'result.json'), JSON.stringify(result, null, 2), { flag: 'wx' }); record(result); t.diagnostic(JSON.stringify(result));
});

// Recovery tests reserve a real request and close it as never-dispatched. They
// create no model result, source-delivery proof or adoption authority.
function recoveryTask(store, connectionId, metadata) {
  const project = store.createProject({ title: '缺失连接恢复', genres: ['关系'], brief: '医生和邮差共同核对来信。' });
  const job = store.createJob(project.id, 1), lease = store.claimJob(project.id, job.id, 300000);
  for (let n = 0; n < 4; n++) {
    const prior = store.getJobCreation(project.id, job.id).state;
    const next = store.beginCreationAttempt(lease, { revision: prior.revision, hash: prior.hash }).state;
    store.submitCreation(lease, { revision: next.revision, hash: next.hash }, creationSubmission(store.getCreationContext(project.id, job.id)));
  }
  store.cancelJob(project.id, job.id);
  const material = store.saveMaterial(project.id, { filename: '补充.md', title: '记忆要求', sourceNote: '作者输入',
    format: 'md', encoding: 'utf-8', purpose: 'requirement', selected: true, hidden: false,
    rawBase64: Buffer.from('医生不能失忆。').toString('base64') });
  const input = store.prepareMaterialUpdateInput(project.id, { changes: [{ kind: 'add', source: {
    materialId: material.materialId, version: material.version, hash: material.hash } }], intent: '保留医生记忆。', scope: { kind: 'future-only' } });
  const task = store.createMaterialUpdateTask(project.id, { requestId: randomUUID(), input, connectionId,
    budget: { maxRequests: 9, maxTotalTokens: 2000, unknownUsagePolicy: 'stop' } });
  if (metadata) {
    const owner = store.claimMaterialUpdateTask(project.id, task.id, 300000), scope = store.prepareMaterialUpdateWork(owner);
    const { ticket } = store.beginMaterialUpdateRequest(owner, { scopeId: scope.id, metadata });
    store.settleMaterialUpdateRequest(ticket, { status: 'cancelled', errorCode: 'CANCELLED', usage: {
      status: 'known', inputTokens: 0, outputTokens: 0, cachedInputTokens: null, reasoningTokens: null } });
    store.closeMaterialUpdateRequest(ticket);
    store.pauseOwnedMaterialUpdateTask(owner, 'user-paused');
  } else store.pauseMaterialUpdateTask(project.id, task.id, 'user-paused');
  return { projectId: project.id, taskId: task.id, route: `/projects/${project.id}/material-updates/${task.id}/connection` };
}

async function recoveryWorkbench(t, options = {}) {
  const secret = new Map(); let externalCalls = 0;
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:', { vault: {
    async protect(value, scope) { const id = randomUUID(); secret.set(id, { value, scope }); return id; },
    async unprotect(id, scope) { assert.equal(secret.get(id)?.scope, scope); return secret.get(id).value; },
  } });
  const forbidden = async () => { externalCalls++; throw Error('Recovery cannot call a model or account'); };
  const chatgpt = new ChatGptConnectionStore(':memory:'), copilot = new CopilotConnectionStore(':memory:');
  const app = await startWorkbench({ store, connections, port: 0, ...(options.subscriptions ? {
    chatgpt: { host: { connections: chatgpt, close: async () => {} }, createSession: forbidden,
      createBookReviewSession: forbidden, createMaterialUpdateSession: forbidden, createMaterialApplicationPlanSession: forbidden },
    copilot: { host: { connections: copilot, close: async () => {}, drain: async () => {} }, createSession: forbidden,
      createBookReviewSession: forbidden, createMaterialUpdateSession: forbidden, createMaterialApplicationPlanSession: forbidden },
  } : {}) });
  t.after(async () => { await app.close(); chatgpt.close(); copilot.close(); connections.close(); store.close(); });
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(app.url + '/api' + path, { method, headers: { 'X-Novel-Session': token,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, value: await response.json() };
  };
  const history = task => ({ task: store.getMaterialUpdateTask(task.projectId, task.taskId),
    requests: store.listMaterialUpdateRequests(task.projectId, task.taskId), billing: store.listBillingRequests({ creationUpdateTaskId: task.taskId }) });
  return { store, connections, chatgpt, copilot, app, api, history, externalCalls: () => externalCalls };
}

test('HTTP missing material connection recovery restores only the original API ID and preserves global billing and task budgets', { timeout: 60000 }, async t => {
  const f = await recoveryWorkbench(t), targetId = randomUUID();
  const profile = { protocol: 'openai-completions', baseUrl: 'https://api.example.invalid/v1', modelId: 'fixture-model' };
  const source = await f.connections.upsert({ displayName: '明确选定的本机连接', profile, apiKey: 'synthetic-recovery-only' });
  const metadata = revision => ({ connectionId: targetId, modelId: profile.modelId, protocol: profile.protocol,
    billing: { source: 'custom-api', mode: 'api', displayName: '旧连接', revision } });
  const task = recoveryTask(f.store, targetId, metadata(1)), globalRevision = Date.now() + 60000;
  const other = recoveryTask(f.store, targetId, metadata(globalRevision));
  const before = f.history(task), otherBefore = f.history(other), read = await f.api(task.route);
  assert.equal(read.status, 200); assert.equal(read.value.missing, true); assert.equal(read.value.identity, 'partial');
  assert.equal(read.value.latest.revision, 1, 'The task-specific latest request differs from the global revision floor');
  const body = { expected: read.value.expectation, sourceConnectionId: source.id, sourceVersion: source.revision, acknowledgeUnverifiedIdentity: true };
  const rejected = async (value, expected) => { const result = await f.api(task.route, 'POST', value); assert(result.status >= 400); assert.equal(result.value.error.code, expected); };
  await rejected({ ...body, acknowledgeUnverifiedIdentity: false }, 'INVALID_INPUT');
  await rejected({ ...body, targetConnectionId: randomUUID() }, 'INVALID_INPUT');
  await rejected({ ...body, budget: { maxRequests: 99, unknownUsagePolicy: 'allow-with-request-cap' } }, 'INVALID_INPUT');
  await rejected({ ...body, sourceVersion: source.revision + 1 }, 'CONNECTION_CONFLICT');
  await rejected({ ...body, expected: { ...body.expected, task: { ...body.expected.task, fence: body.expected.task.fence + 1 } } }, 'MATERIAL_WORKFLOW_OWNER_CHANGED');
  const wrong = await f.connections.upsert({ displayName: '不同模型', profile: { ...profile, modelId: 'another-model' }, apiKey: 'synthetic-only-wrong' });
  await rejected({ ...body, sourceConnectionId: wrong.id, sourceVersion: wrong.revision }, 'MATERIAL_CONNECTION_MISMATCH');
  const saved = await f.api(task.route, 'POST', body);
  assert.equal(saved.status, 200, JSON.stringify(saved.value)); assert.equal(saved.value.missing, false); assert.equal(saved.value.reason, 'present');
  const restored = f.connections.get(targetId); assert(restored.revision > globalRevision);
  assert.equal((await f.connections.getResolved(targetId)).apiKey, 'synthetic-recovery-only');
  assert.deepEqual(f.connections.get(source.id), source);
  assert.deepEqual(f.history(task), before); assert.deepEqual(f.history(other), otherBefore);
  assert.equal(f.app.materialApplicationRunner.isActive(task.taskId), false, 'Saving a connection never resumes the task');
  await rejected(body, 'MATERIAL_CONNECTION_NOT_RESTORABLE');
  f.connections.delete(targetId); f.store.setProjectArchived(task.projectId, true);
  const archived = await f.api(task.route); assert.equal(archived.value.reason, 'archived');
  await rejected({ ...body, expected: archived.value.expectation }, 'MATERIAL_CONNECTION_NOT_RESTORABLE');
  f.store.setProjectArchived(task.projectId, false); f.store.cancelMaterialUpdateTask(task.projectId, task.taskId);
  const cancelled = await f.api(task.route); assert.equal(cancelled.value.reason, 'terminal');
  await rejected({ ...body, expected: cancelled.value.expectation }, 'MATERIAL_CONNECTION_NOT_RESTORABLE');
  assert.throws(() => f.connections.get(targetId), { code: 'CONNECTION_NOT_FOUND' });
  assert.equal(f.externalCalls(), 0);
});

test('HTTP missing material connection recovery accepts actual ChatGPT and Copilot routing evidence without granting account consent', { timeout: 60000 }, async t => {
  const f = await recoveryWorkbench(t, { subscriptions: true });
  for (const kind of ['chatgpt', 'copilot']) {
    const preferences = f[kind], targetId = `${kind}-${randomUUID()}`;
    const source = preferences.upsert({ displayName: `本机 ${kind}`, modelId: 'fixture-model', ...(kind === 'chatgpt'
      ? { registrationId: 'oaiapp_recovery_fixture', imageInput: true } : { accountId: `copilot-${'a'.repeat(32)}` }) });
    const task = recoveryTask(f.store, targetId, { connectionId: targetId, modelId: source.profile.modelId,
      protocol: kind === 'chatgpt' ? 'openai-responses' : 'copilot-sdk',
      billing: { source: kind, mode: 'subscription', displayName: '历史订阅连接', revision: 1 } });
    const before = f.history(task), read = await f.api(task.route);
    assert.equal(read.status, 200); assert.equal(read.value.kind, kind); assert.equal(read.value.identity, 'partial');
    assert.equal(read.value.latest.protocol, kind === 'chatgpt' ? 'openai-responses' : 'copilot-sdk');
    const saved = await f.api(task.route, 'POST', { expected: read.value.expectation, sourceConnectionId: source.id,
      sourceVersion: source.updatedAt, acknowledgeUnverifiedIdentity: true });
    assert.equal(saved.status, 200, JSON.stringify(saved.value)); assert.equal(saved.value.reason, 'present');
    const restored = preferences.get(targetId); assert.deepEqual(restored.profile, { ...source.profile, id: targetId });
    assert(restored.updatedAt > source.updatedAt); assert.deepEqual(preferences.get(source.id), source);
    assert.equal(kind === 'chatgpt' ? preferences.needsWelcome(source.profile.registrationId) : preferences.needsConsent(source.profile.accountId), true);
    assert.deepEqual(f.history(task), before); assert.equal(f.app.materialApplicationRunner.isActive(task.taskId), false);
  }
  assert.equal(f.externalCalls(), 0);
});
