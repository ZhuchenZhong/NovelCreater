import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { DomainError } from '../dist/core/domain.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { workSubmission } from './helpers/book-repair-work-fixture.mjs';
import { candidateSubmission, seedMaterialManuscript, impactResponder } from './helpers/material-update-http-fixture.mjs';

// Every node/source/hash below is learned from actual paid planner pages. The
// response generator selects a scenario; it never writes task or proof rows.
function structureResponder(mode) {
  const documents = new Map(), catalogs = new Map(); let output, originals;
  return scope => {
    const input = scope.input;
    assert(['material-application-plan-input-v2', 'material-application-plan-input-v3'].includes(input.version));
    const pages = input.version === 'material-application-plan-input-v3' ? input.pages : input.page ? [input.page] : [];
    assert(Array.isArray(pages));
    const submit = (action, more = {}) => ({ version: 'material-application-plan-submission-v2', scopeHash: scope.hash,
      action, notes: '受控结构流程验证：完整读取材料和旧稿后合并或删除，不声称文学质量。', ...more });
    const read = query => submit('read', { query });
    for (const page of pages) {
      const item = documents.get(page.id) ?? { points: [], value: null, category: page.category };
      assert.equal(page.start, item.points.length); item.points.push(...page.text);
      assert.equal(item.points.length, page.end); assert(page.end <= page.total);
      if (page.end === page.total) item.value = JSON.parse(item.points.join(''));
      documents.set(page.id, item);
    }
    if (['sources', 'deletion-sources'].includes(input.stage)) return submit('acknowledge');
    const partial = pages.find(page => page.end < page.total);
    if (partial) return read({ kind: 'document', id: partial.id, start: partial.end });
    if (input.catalog?.query.category) {
      const name = input.catalog.query.category, old = catalogs.get(name) ?? { ids: new Set(), complete: false, next: 0 };
      for (const item of input.catalog.items) old.ids.add(item.id);
      old.next = input.catalog.nextOffset; old.complete = old.next === null; catalogs.set(name, old);
    }
    const ensure = category => {
      const catalog = catalogs.get(category);
      if (!catalog?.complete) return read({ kind: 'catalog', category, offset: catalog?.next ?? 0 });
      const unread = [...catalog.ids].find(id => !documents.get(id)?.value);
      return unread ? read({ kind: 'document', id: unread, start: documents.get(unread)?.points.length ?? 0 }) : null;
    };
    if (input.stage === 'edit') {
      for (const category of ['plan-node', 'plan-link', 'manuscript']) { const next = ensure(category); if (next) return next; }
      const values = category => [...catalogs.get(category).ids].map(id => documents.get(id).value);
      const nodes = values('plan-node'), links = values('plan-link'); originals = values('manuscript').sort((a, b) => a.chapter - b.chapter);
      assert.equal(input.structure.startChapter, 1); assert.equal(originals.length, 2);
      if (!input.progress.operations) {
        const removed = new Set(nodes.filter(node => ['chapter', 'scene'].includes(node.kind) && (mode === 'zero' || node.chapter === 2 || node.parentId === 'chapter-2')).map(node => node.id));
        const scene = nodes.find(node => node.id === 'scene-1');
        return submit('operations', { patch: {
          upsertNodes: mode === 'zero' ? [] : [{ node: { ...scene, intent: '把两封信的经过合并为一次完整核对，医生保留全部记忆。' }, expectedHash: hash(scene) }],
          removeNodes: nodes.filter(node => removed.has(node.id)).map(node => ({ id: node.id, expectedHash: hash(node) })),
          addLinks: [], removeLinks: links.filter(link => removed.has(link.from) || removed.has(link.to)).map(link => ({ link, expectedHash: hash(link) })),
        } });
      }
      if (mode === 'zero') {
        if (input.progress.deleted < originals.length) return submit('delete-source', { candidateId: originals[input.progress.deleted].candidateId });
      } else if (!input.progress.outputs) {
        output = { chapter: 1, nodeId: nodes.find(node => node.kind === 'chapter' && node.chapter === 1).id, seed: 'draft',
          sources: originals.map(item => ({ revisionId: item.candidateId, textHash: item.textHash, start: 0, end: [...item.text].length })) };
        return submit('map-output', { output });
      }
      return submit('prepare');
    }
    if (input.stage === 'coverage') return submit('cover', { item: { chapter: input.required.chapter, documentHash: input.required.hash,
      disposition: mode === 'zero' || input.required.chapter === 2 ? 'remove' : 'revise', rationale: '核对完整前后章纲与来源映射。' } });
    if (input.stage === 'targets') {
      if (mode === 'zero') return submit('target', { item: { targetHash: input.required.hash, scopeEffect: 'deleted-source',
        chapters: [], outputs: [], deletedSourceIds: originals.map(item => item.candidateId), rationale: '待独立删除核验确认原目标与保留内容，不以删除自动视为完成。' } });
      const next = ensure('draft-chapter'); if (next) return next;
      return submit('target', { item: { targetHash: input.required.hash, scopeEffect: 'rewrite-required', chapters: [1],
        outputs: [{ chapter: output.chapter, nodeId: output.nodeId, outputHash: hash(output) }], deletedSourceIds: [],
        rationale: '将旧稿问题落实到合并后的第一章，并逐页应用和核验。' } });
    }
    if (input.stage === 'deletion-verification') return submit('verify-deletion', { item: { verificationId: input.required.verificationId,
      documentHash: input.required.hash, status: 'supported', rationale: '受控机制夹具核对完整删除清单、原始目标与空保留前缀；不代表实际编辑判断。' } });
    assert.equal(input.stage, 'finish'); return submit('finish');
  };
}

test('material v2 merges chapters through a paid recoverable draft seed and separately verifies zero-output publication', {
  timeout: 2400000,
  skip: process.env.NOVEL_MATERIAL_STRUCTURE_HTTP !== '1' && 'Opt in with NOVEL_MATERIAL_STRUCTURE_HTTP=1 for the retained real local HTTP impact/planning/writing chain.',
}, async t => {
  const root = resolve('.local/test-data'); mkdirSync(root, { recursive: true });
  // This continuation is only for a retained real failed run. Its domain rows
  // and paid requests are copied unchanged; it never relabels old v1 evidence.
  const resumedDirectory = process.env.NOVEL_MATERIAL_STRUCTURE_RESUME;
  const resumeMerged = process.env.NOVEL_MATERIAL_STRUCTURE_RESUME_MERGED === '1';
  assert(!resumeMerged || resumedDirectory, 'A published checkpoint continuation requires its retained evidence directory.');
  const directory = resumedDirectory ? resolve(resumedDirectory) : mkdtempSync(join(root, 'material-structure-'));
  const retained = resumedDirectory ? JSON.parse(readFileSync(join(directory, 'progress.json'), 'utf8')) : null;
  const actual = [], errors = [], cleanup = [], fixture = new FixtureProvider(); let retainedCalls = 0, activeDatabase;
  const impact = impactResponder(), draftText = '医生把两封信放在一起，完整说出了两次投递的经过。', finalText = draftText + '邮差逐项核对签收簿，承认第二封信耽搁了一夜。';
  let mode = 'merge', planning = structureResponder(mode), draftContext, taskId, projectId, applicationId, draftCalls = 0, retainedDraftCalls = 0;
  const progress = more => writeFileSync(join(directory, 'progress.json'), JSON.stringify({ projectId, taskId, applicationId, mode,
    calls: retainedCalls + actual.length, newCalls: actual.length, activeDatabase, ...more }, null, 2));
  t.diagnostic(`Retained controlled HTTP evidence: ${directory}`);
  const remote = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()), names = body.tools.map(tool => tool.function.name);
      const user = body.messages.findLast(message => message.role === 'user'), text = typeof user.content === 'string' ? user.content : user.content.find(part => part.type === 'text').text;
      let name, submission, label;
      if (names.some(value => value.startsWith('submit_material_'))) {
        const payload = JSON.parse(text); name = payload.scope.toolName; label = `${payload.operation}/${payload.scope.input.stage ?? payload.scope.phase}`;
        submission = payload.operation === 'material-update' ? candidateSubmission(payload.scope, { small: true }) : planning(payload.scope);
      } else if (names.some(value => value.startsWith('submit_book_'))) {
        const input = JSON.parse(text.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
        if (['book-repair-work-scope-v1', 'book-repair-work-scope-v2'].includes(input.scope?.version)) {
          assert.equal(input.scope.parent.version, 'material-application-repair-v2'); assert.equal(input.scope.chapter, 1);
          name = 'submit_book_repair_work'; label = `writer/${input.scope.stage}`;
          submission = workSubmission(input, input.scope.stage === 'apply' && input.scope.scratch.text !== finalText ? { status: 'changed', revisedText: finalText } : {});
        } else { ({ name, submission } = impact(input)); label = `impact/${input.scope?.purpose ?? input.scope?.phase ?? input.view}`; }
      } else {
        const last = body.messages.findLast(message => message.role === 'tool');
        if (!last) { name = 'read_context'; submission = {}; label = 'writer/read-context'; }
        else {
          const payload = JSON.parse(typeof last.content === 'string' ? last.content : last.content.map(part => part.text).join(''));
          if (payload.version === 'structure-source-page-v1') {
            const index = draftContext.revision.output.sources.findIndex(item => item.revisionId === payload.revisionId);
            const next = payload.nextStart !== null ? { revisionId: payload.revisionId, start: payload.nextStart }
              : draftContext.revision.output.sources[index + 1] && { revisionId: draftContext.revision.output.sources[index + 1].revisionId, start: draftContext.revision.output.sources[index + 1].start };
            name = next ? 'read_structure_source' : 'submit_text'; submission = next ? { ...next, limit: 4000 } : { text: draftText }; label = 'writer/source';
          } else {
            assert.equal(payload.context.bookRepair.version, 'material-application-repair-v2'); label = `writer/${payload.operation}`;
            if (payload.operation === 'replan') { name = 'submit_replan'; submission = await fixture.replan(payload.context, new AbortController().signal); }
            else if (payload.operation === 'draft') { draftCalls++; draftContext = payload.context; const source = draftContext.revision.output.sources[0];
              name = 'read_structure_source'; submission = { revisionId: source.revisionId, start: source.start, limit: 4000 }; }
            else { assert.equal(payload.operation, 'review'); name = 'submit_review'; submission = { status: 'pass', issues: [], summary: '受控结构流程夹具。',
              ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) }; }
          }
        }
      }
      assert(names.includes(name)); actual.push({ mode, label, name, submission }); progress({ last: label });
      const base = { id: `material-structure-${actual.length}`, object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-${actual.length}`,
        type: 'function', function: { name, arguments: JSON.stringify(submission) } }] }, finish_reason: null }] })}\n\n`);
      response.end(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 30 } })}\n\ndata: [DONE]\n\n`);
    } catch (error) { errors.push({ message: error.message, stack: error.stack }); progress({ errors }); if (!response.headersSent) response.writeHead(500); response.end('fixture rejected'); }
  })(); });
  await new Promise(resolve => remote.listen(0, '127.0.0.1', resolve));
  const connections = new ConnectionStore(':memory:', { vault: { async protect(value) { return `fixture:${value}`; }, async unprotect(value) { return value.slice(8); } } });
  let connection = await connections.upsert({ displayName: '本地结构材料验证', profile: { protocol: 'openai-completions', baseUrl: `http://127.0.0.1:${remote.address().port}/v1`, modelId: 'fixture-model' }, apiKey: 'synthetic-key' });
  t.after(async () => { for (const close of cleanup.reverse()) await close(); remote.closeAllConnections(); await new Promise(resolve => remote.close(resolve)); connections.close(); progress({ closed: true, errors }); });
  const open = async name => {
    const store = new NovelStore(join(directory, `${name}.sqlite`));
    if (process.env.NOVEL_MATERIAL_STRUCTURE_TRACE === '1') {
      for (const method of ['claimJob', 'getJob', 'getRunSnapshot', 'getBookRepairWritingContext', 'recoverStructureDraftRepair', 'getJobCreation',
        'getRunCreativeDesign', 'getRunPlan', 'hasChapterReplan', 'getBookWritingContext', 'getNetworkRevisionSourceForLease',
        'beginCanonReadScope', 'getCanonReadManifest', 'saveRevisionChapterPlan', 'compileChapterContext', 'prepareStructureWriting',
        'adoptStructureDraftRepair', 'prepareNextBookRepairWork', 'saveBookRepairWork', 'materializeBookRepairWork', 'setPhase', 'heartbeat',
        'inspectProjectBackup', 'restoreProjectBackup', 'exportProjectBackup', 'getLatestBookRepairWork']) {
        if (typeof store[method] !== 'function') continue;
        const call = store[method].bind(store);
        store[method] = (...args) => { const startedAt = Date.now();
          appendFileSync(join(directory, `${name}-calls.jsonl`), JSON.stringify({ method, event: 'begin', startedAt }) + '\n');
          let code = null; try { return call(...args); } catch (error) { code = error.code ?? error.name; throw error; }
          finally { appendFileSync(join(directory, `${name}-calls.jsonl`), JSON.stringify({ method, event: 'end', startedAt, elapsedMs: Date.now() - startedAt, code }) + '\n'); }
        };
      }
    }
    const app = await startWorkbench({ store, connections, port: 0 }); let closed = false;
    const close = async () => { if (!closed) { await app.close(); store.close(); closed = true; } }; cleanup.push(close);
    const token = (await (await fetch(app.url + '/api/session')).json()).token;
    const api = async (path, method = 'GET', value) => { const response = await fetch(app.url + '/api' + path, { method,
      headers: { 'X-Novel-Session': token, ...(value === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
      const result = await response.json(); assert.equal(response.status, 200, JSON.stringify(result)); return result; };
    return { store, app, api, close };
  };
  let impactArchive, impactCalls, state, before, detail, writerId, pass, restored, mergedArchive;
  const continuationSuffix = resumeMerged ? `-${Date.now()}` : '';
  if (resumeMerged) {
    // Continue only from the actually published archive, never manufacture a
    // completed writer or replay its already purchased draft/apply requests.
    mergedArchive = readFileSync(join(directory, 'merged.json'), 'utf8');
    const saved = JSON.parse(mergedArchive), seedArchive = JSON.parse(readFileSync(join(directory, 'paid-seed-v3.json'), 'utf8'));
    ({ projectId, taskId, applicationId } = retained); assert.equal(saved.projectId, projectId);
    activeDatabase = `published-continuation${continuationSuffix}`; restored = await open(activeDatabase);
    restored.store.restoreProjectBackup(mergedArchive, { mode: 'import' });
    detail = `/projects/${projectId}/material-updates/${taskId}`;
    state = await restored.api(detail); assert.equal(state.application.status, 'applied');
    assert.equal(saved.rows.structure_revision_writers.length, 1); writerId = saved.rows.structure_revision_writers[0].job_id;
    const chapters = restored.store.listAccepted(projectId); assert.equal(chapters.length, 1); assert.equal(chapters[0].text, finalText);
    const candidate = restored.store.getCandidate(projectId, chapters[0].candidateId); assert.equal(candidate.attempt, 0); assert.equal(candidate.parentId, null);
    pass = restored.store.getLatestBookRepairWork(projectId, writerId, 1, 'apply');
    assert.equal(pass.start.version, 'book-repair-work-start-v3'); assert.equal(pass.start.chapter.revisionPass, 0);
    assert.equal(pass.start.chapter.sourceCandidateId, null); assert.equal(pass.start.initialScratch.text, draftText);
    const savedSeed = seedArchive.rows.book_repair_work_passes.find(row => row.id === pass.id);
    assert(savedSeed); assert.deepEqual(saved.rows.book_repair_work_passes.find(row => row.id === pass.id), savedSeed);
    const drafts = saved.rows.received_model_submissions.filter(row => row.job_id === writerId && JSON.parse(row.binding).operation === 'draft');
    assert.equal(drafts.length, 1); assert.equal(drafts[0].request_id, pass.start.structureDraft.requestId);
    assert.deepEqual(JSON.parse(drafts[0].payload).map(row => ({ toolName: row.toolName, payload: row.payload })), [{ toolName: 'submit_text', payload: { text: draftText } }]);
    assert.equal(saved.rows.structure_revision_publications.length, 1);
    const publication = JSON.parse(saved.rows.structure_revision_publications[0].payload);
    assert.equal(publication.writerJobId, writerId); assert.equal(publication.chapterCount, 1);
    assert.deepEqual(publication.outputs.map(output => output.candidateId), [candidate.id]);
    assert.equal(publication.manifestHash, pass.start.parent.structure.manifestHash);
    for (const stage of ['apply', 'verify']) assert(saved.rows.book_repair_work_results.some(row => JSON.parse(row.payload).stage === stage));
    retainedCalls = restored.store.listBillingRequests({ creationUpdateTaskId: taskId, limit: 1 }).summary.totalRequests;
    assert.equal(retainedCalls, saved.rows.billing_requests.length); retainedDraftCalls = 1;
    const bills = JSON.parse(restored.store.exportProjectBackup(projectId)).rows.billing_requests;
    assert.deepEqual(bills, saved.rows.billing_requests);
    for (const bill of seedArchive.rows.billing_requests) assert.deepEqual(bills.find(row => row.request_id === bill.request_id), bill);
    impactArchive = readFileSync(join(directory, 'impact-v2.json'), 'utf8'); impactCalls = JSON.parse(impactArchive).rows.billing_requests.length;
    assert.equal(actual.length, 0); assert.equal(draftCalls, 0); progress({ resumedPublishedCheckpoint: true });
  } else {
  activeDatabase = resumedDirectory ? `continued-${Date.now()}` : 'original';
  if (resumedDirectory) copyFileSync(join(directory, process.env.NOVEL_MATERIAL_STRUCTURE_RESUME_DB ?? 'original.sqlite'), join(directory, `${activeDatabase}.sqlite`));
  const original = await open(activeDatabase);
  if (retained) {
    ({ projectId, taskId, applicationId } = retained);
    const application = original.store.getMaterialApplication(projectId, applicationId);
    assert.equal(application.header.version, 'material-application-header-v2');
    const connectionRoute = `/projects/${projectId}/material-updates/${taskId}/connection`;
    const recovery = await original.api(connectionRoute); assert.equal(recovery.missing, true);
    const recoveredConnection = await original.api(connectionRoute, 'POST', { expected: recovery.expectation,
      sourceConnectionId: connection.id, sourceVersion: connection.revision, acknowledgeUnverifiedIdentity: true });
    assert.equal(recoveredConnection.missing, false);
    connection = connections.get(application.header.parent.connectionId);
    retainedCalls = original.store.listBillingRequests({ creationUpdateTaskId: taskId, limit: 1 }).summary.totalRequests;
    impactArchive = readFileSync(join(directory, 'impact-v2.json'), 'utf8'); impactCalls = JSON.parse(impactArchive).rows.billing_requests.length;
    before = original.store.listAccepted(projectId); progress({ resumedPaidCheckpoint: true });
  } else {
  const seed = seedMaterialManuscript(original.store); projectId = seed.project.id;
  before = original.store.listAccepted(projectId); const material = original.store.saveMaterial(projectId, { filename: '结构要求.md', title: '记忆与章位',
    sourceNote: '受控作者输入', format: 'md', encoding: 'utf-8', purpose: 'requirement', selected: true, hidden: false,
    rawBase64: Buffer.from('医生保留记忆。允许将两章合并，也允许核验后删除本轮全部旧稿并重新开始。').toString('base64') });
  const input = { requestId: 'material-structure-pilot', changes: [{ kind: 'add', source: { materialId: material.materialId, version: material.version, hash: material.hash } }],
    intent: '从第一章起调整章节结构，完整核对材料与原始影响目标。', scope: { kind: 'rewrite-from', chapter: 1 }, connectionId: connection.id,
    budget: { maxRequests: 300, maxTotalTokens: 100000, unknownUsagePolicy: 'stop' } };
  const claim = original.store.claimMaterialApplicationPlan.bind(original.store); let impactBarrier = false;
  original.store.claimMaterialApplicationPlan = () => { impactBarrier = true; throw new DomainError('CONTROLLED_BEFORE_STRUCTURE_PLAN', 'Preserve a real v2 sealed impact before planning.'); };
  const route = `/projects/${projectId}/material-updates`, started = await original.api(route, 'POST', input); taskId = started.task.id;
  const detail = `${route}/${taskId}`; await original.app.materialApplicationRunner.wait(taskId);
  state = await original.api(detail); applicationId = state.application?.id;
  assert.deepEqual(errors, []); assert(impactBarrier); assert.equal(state.application.phase, 'planning'); assert.equal(state.application.status, 'paused');
  assert.equal(original.store.getMaterialApplication(projectId, applicationId).header.version, 'material-application-header-v2');
  impactArchive = original.store.exportProjectBackup(projectId); impactCalls = actual.length;
  writeFileSync(join(directory, 'impact-v2.json'), impactArchive); original.store.claimMaterialApplicationPlan = claim;
  }
  detail = `/projects/${projectId}/material-updates/${taskId}`;
  if (retained) state = await original.api(detail);

  const adopt = original.store.adoptStructureDraftRepair.bind(original.store); let adoptionInterrupted = false;
  original.store.adoptStructureDraftRepair = (...args) => { if (!adoptionInterrupted) { adoptionInterrupted = true; throw new Error('Controlled after paid draft and before seed adoption.'); } return adopt(...args); };
  await original.api(detail + '/resume', 'POST', { expected: state.expectation }); await original.app.materialApplicationRunner.wait(taskId); state = await original.api(detail);
  assert.deepEqual(errors, []); assert(adoptionInterrupted, JSON.stringify(state)); assert.equal(draftCalls, 1); assert.equal(state.application.status, 'paused');
  writerId = state.application.step.childId; assert.equal(original.store.getJob(projectId, writerId).candidateId, null);
  assert.deepEqual(original.store.listAccepted(projectId), before); assert.equal(actual.filter(row => row.label === 'writer/apply').length, 0);
  const prepare = original.store.prepareNextBookRepairWork.bind(original.store); let seedBarrier = false;
  original.store.prepareNextBookRepairWork = (...args) => { const value = prepare(...args); if (!seedBarrier && value?.scope.stage === 'apply') {
    seedBarrier = true; throw new Error('Controlled after durable seed and before apply purchase.'); } return value; };
  const beforeRecovery = actual.length;
  await original.api(detail + '/resume', 'POST', { expected: state.expectation }); await original.app.materialApplicationRunner.wait(taskId); state = await original.api(detail);
  assert(seedBarrier, JSON.stringify(state)); assert.equal(actual.length, beforeRecovery); assert.equal(draftCalls, 1);
  pass = original.store.getLatestBookRepairWork(projectId, writerId, 1, 'apply'); assert.equal(pass.start.version, 'book-repair-work-start-v3');
  assert.equal(pass.start.chapter.revisionPass, 0); assert.equal(pass.start.chapter.sourceCandidateId, null); assert.equal(pass.start.initialScratch.text, draftText);
  assert.equal(original.store.getJob(projectId, writerId).candidateId, null);
  const seedArchive = original.store.exportProjectBackup(projectId); writeFileSync(join(directory, 'paid-seed-v3.json'), seedArchive);
  const bills = JSON.parse(seedArchive).rows.billing_requests; await original.close();
  restored = await open('restored'); restored.store.restoreProjectBackup(seedArchive, { mode: 'import' });
  const importedPass = restored.store.getLatestBookRepairWork(projectId, writerId, 1, 'apply'); assert.deepEqual(importedPass, pass);
  assert.deepEqual(JSON.parse(restored.store.exportProjectBackup(projectId)).rows.billing_requests, bills);
  state = await restored.api(detail); await restored.api(detail + '/resume', 'POST', { expected: state.expectation }); await restored.app.materialApplicationRunner.wait(taskId);
  state = await restored.api(detail); assert.deepEqual(errors, []); assert.equal(state.application.status, 'applied', JSON.stringify(state));
  assert.equal(draftCalls, 1); const chapters = restored.store.listAccepted(projectId); assert.equal(chapters.length, 1); assert.equal(chapters[0].text, finalText);
  const candidate = restored.store.getCandidate(projectId, chapters[0].candidateId); assert.equal(candidate.attempt, 0); assert.equal(candidate.parentId, null);
  assert(actual.some(row => row.label === 'writer/apply')); assert(actual.some(row => row.label === 'writer/verify'));
  mergedArchive = restored.store.exportProjectBackup(projectId); writeFileSync(join(directory, 'merged.json'), mergedArchive);
  }
  assert.doesNotThrow(() => restored.store.inspectProjectBackup(mergedArchive));
  const merged = JSON.parse(mergedArchive); assert.equal(merged.rows.structure_writing_adoptions.filter(row => row.job_id === writerId).length, 0);
  assert.equal(merged.schema, 57);
  const { hash: _archiveHash, ...downgraded } = structuredClone(merged); downgraded.schema = 53;
  assert.throws(() => restored.store.inspectProjectBackup(JSON.stringify({ ...downgraded, hash: hash(downgraded) })), { code: 'INVALID_BACKUP' });
  const { hash: _orphanHash, ...withoutAdoption } = structuredClone(merged);
  assert(withoutAdoption.rows.structure_revision_preparations.some(row => JSON.parse(row.payload).version === 'structure-revision-preparation-v4'));
  withoutAdoption.rows.material_application_adoptions = [];
  assert.throws(() => restored.store.inspectProjectBackup(JSON.stringify({ ...withoutAdoption, hash: hash(withoutAdoption) })), { code: 'INVALID_BACKUP' });
  assert.equal(merged.rows.book_repair_work_materializations.filter(row => row.job_id === writerId).length, 1);
  assert.equal(restored.store.listBillingRequests({ creationUpdateTaskId: taskId, limit: 50 }).summary.totalRequests, retainedCalls + actual.length);
  const mergedCalls = retainedCalls + actual.length, mergeInvocationCalls = actual.length; await restored.close();

  // A retained paid/adoption anchor outlives replacement with the earlier
  // planning snapshot. History remains exportable but cannot authorize buying
  // or applying a replacement structural plan under the same parent.
  const rollback = await open(`rollback${continuationSuffix}`); rollback.store.restoreProjectBackup(mergedArchive, { mode: 'import' });
  rollback.store.restoreProjectBackup(impactArchive, { mode: 'replace', expectedProjectFingerprint: rollback.store.getRestoration(projectId).fingerprint });
  const displaced = rollback.store.getMaterialApplication(projectId, applicationId); assert.equal(displaced.historyComplete, false);
  assert.throws(() => rollback.store.resumeMaterialApplication(projectId, applicationId), { code: 'MATERIAL_APPLICATION_HISTORY_MISSING' });
  assert.throws(() => rollback.store.claimMaterialApplicationPlan(projectId, applicationId));
  assert.throws(() => rollback.store.applyMaterialApplication(projectId, applicationId, { fence: displaced.fence, restorationGeneration: displaced.restorationGeneration }));
  const orphanArchive = rollback.store.exportProjectBackup(projectId), orphan = JSON.parse(orphanArchive);
  assert.deepEqual(orphan.rows.material_application_adoptions, merged.rows.material_application_adoptions);
  assert.deepEqual(orphan.rows.billing_requests, merged.rows.billing_requests);
  writeFileSync(join(directory, 'retained-rollback.json'), orphanArchive); assert.doesNotThrow(() => rollback.store.inspectProjectBackup(orphanArchive));
  const orphanImport = await open(`orphan-import${continuationSuffix}`); orphanImport.store.restoreProjectBackup(orphanArchive, { mode: 'import' });
  assert.equal(orphanImport.store.getMaterialApplication(projectId, applicationId).historyComplete, false);
  assert.doesNotThrow(() => orphanImport.store.inspectProjectBackup(orphanImport.store.exportProjectBackup(projectId)));
  assert.equal(actual.length, mergeInvocationCalls); await orphanImport.close(); await rollback.close();

  mode = 'zero'; planning = structureResponder(mode); const zero = await open(`zero${continuationSuffix}`); zero.store.restoreProjectBackup(impactArchive, { mode: 'import' });
  if (resumeMerged) {
    const connectionRoute = `/projects/${projectId}/material-updates/${taskId}/connection`;
    const recovery = await zero.api(connectionRoute); assert.equal(recovery.missing, true);
    const recovered = await zero.api(connectionRoute, 'POST', { expected: recovery.expectation,
      sourceConnectionId: connection.id, sourceVersion: connection.revision, acknowledgeUnverifiedIdentity: true });
    assert.equal(recovered.missing, false);
  }
  state = await zero.api(detail); await zero.api(detail + '/resume', 'POST', { expected: state.expectation }); await zero.app.materialApplicationRunner.wait(taskId);
  state = await zero.api(detail); assert.deepEqual(errors, []); assert.equal(state.application.status, 'applied', JSON.stringify(state));
  assert.deepEqual(zero.store.listAccepted(projectId), []); assert.equal(zero.store.listJobs(projectId).filter(job => job.kind === 'revision').length, 0);
  assert(actual.slice(mergeInvocationCalls).every(row => row.label.startsWith('material-application-plan/')));
  assert(actual.slice(mergeInvocationCalls).some(row => row.label.endsWith('/deletion-verification')));
  const checkpoint = zero.store.getMaterialApplicationPlanProgress(projectId, applicationId).checkpoint;
  assert.equal(checkpoint.structure.manifest.outputs.length, 0); assert.equal(checkpoint.structure.manifest.proposal.deletedSourceIds.length, 2);
  assert(checkpoint.deletionVerifications.some(item => item.verificationId === 'manifest' && item.status === 'supported'));
  const zeroArchive = zero.store.exportProjectBackup(projectId); writeFileSync(join(directory, 'zero.json'), zeroArchive); assert.doesNotThrow(() => zero.store.inspectProjectBackup(zeroArchive));
  assert.equal(zero.store.listBillingRequests({ creationUpdateTaskId: taskId, limit: 50 }).summary.totalRequests, impactCalls + actual.length - mergeInvocationCalls);
  const result = { projectId, taskId, applicationId, writerId, impactCalls, mergedCalls, zeroAdditionalCalls: actual.length - mergeInvocationCalls,
    retainedCalls, activeDatabase,
    draftCalls: draftCalls + retainedDraftCalls, currentInvocationDraftCalls: draftCalls, resumedPublishedCheckpoint: resumeMerged,
    mergeChapterCount: 1, zeroChapterCount: 0, retainedSeedPass: pass.id, externalModels: 0, qualityAssessment: false };
  writeFileSync(join(directory, 'result.json'), JSON.stringify(result, null, 2)); t.diagnostic(JSON.stringify(result));
});
