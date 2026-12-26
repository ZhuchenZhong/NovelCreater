import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { revisionPlanningContext, mergeChapterReplan } from '../dist/agent/literary-planning.js';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { call, calls, results, fixtureModel, scriptedStream, deferred } from './helpers/pi-stream.mjs';
import { writingTransport } from './helpers/writing-session-transport.mjs';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { DatabaseSync } from 'node:sqlite';
import { validateStructureDraftRepairSeed } from '../dist/book-closure/repair-work-history.js';
import { bookRepairWorkBaseStart } from '../dist/book-closure/repair-work-persistence.js';
import { hashText } from '../dist/core/domain.js';

const old = ['第一章。阿青把钥匙藏在书房。', '第二章。阿青离开码头。', '第三章。阿青在码头找到钥匙。'];
const edited = '第二章。阿青从码头回到书房。', fixed = '第三章。阿青在书房找到钥匙。';
const settings = { leaseMs: 1000, heartbeatMs: 10, providerTimeoutMs: 5000 };
const signal = () => new AbortController().signal;
const span = candidate => ({ revisionId: candidate.id, start: 0, end: [...candidate.text].length, quote: candidate.text });
function observer(_context, candidate, kind) {
  return { status: 'pass', issues: [], summary: '离线结构夹具，不评价文学质量。', ...(kind === 'state' ? { proposedDelta: {
    version: 3, state: { upsert: [{ id: `event-${candidate.chapter}`, layer: 'fact', subject: `章${candidate.chapter}`, value: candidate.text, evidence: [span(candidate)] }], remove: [] }, network: { operations: [] },
  } } : {}) };
}
function provider() {
  const fixture = new FixtureProvider();
  return { plan: (...args) => fixture.plan(...args), replan: (...args) => fixture.replan(...args),
    async draft(context) { return context.revision ? edited : old[context.chapter - 1]; }, async review(...args) { return observer(...args); },
    async revise() { return fixed; } };
}
async function setup(t, count = 3, seedProvider = provider()) {
  const root = resolve('.local/test-revision-worker'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'case-')), path = join(directory, 'novel.sqlite');
  const fixture = { store: new NovelStore(path), path, directory };
  t.after(() => { fixture.store.close(); rmSync(directory, { recursive: true, force: true }); });
  const project = fixture.store.createProject({ title: '旧章回放夹具', brief: '验证修订隔离，不检验真实模型文学质量。', genres: ['悬疑'] });
  const job = fixture.store.createJob(project.id, count, { inceptionMode: 'legacy' });
  const result = await new ChapterWorker(fixture.store, seedProvider).run(project.id, job.id, settings);
  assert.equal(result.status, 'completed', result.reason);
  return { ...fixture, holder: fixture, project, originals: fixture.store.listAccepted(project.id), plan: fixture.store.getActivePlan(project.id) };
}
function revise(store, project, originals, extra = {}) {
  return store.createRevisionJob(project.id, { chapter: 2, expectedCandidateId: originals[1].candidateId, instruction: '第二章让阿青返回书房，后续取钥匙的地点保持一致。', ...extra });
}

test('revision replays historical canon, replans each suffix chapter, rechecks old text and publishes the entire suffix together', async t => {
  const { store, project, originals, plan } = await setup(t);
  const job = revise(store, project, originals); const seen = [], checks = [], drafts = [], replans = [];
  const agent = provider(); const baseReplan = agent.replan;
  agent.replan = async (context, abort) => {
    replans.push(context.chapter); seen.push(structuredClone(context));
    assert.deepEqual(store.listAccepted(project.id), originals);
    assert.deepEqual(store.getActivePlan(project.id), plan);
    return baseReplan(context, abort);
  };
  agent.draft = async context => { drafts.push(context.chapter); assert.equal(context.revision.original.candidateId, originals[1].candidateId); return edited; };
  agent.review = async (context, candidate, kind) => {
    checks.push([candidate.chapter, candidate.attempt, kind, candidate.id]);
    assert.deepEqual(store.listAccepted(project.id), originals);
    assert.equal(context.previousChapters.some(chapter => chapter.chapter >= candidate.chapter), false);
    assert.equal(store.getRunAcceptedRevision(project.id, job.id, originals[1].candidateId), undefined);
    if (candidate.chapter === 3 && candidate.attempt === 0 && kind === 'continuity') return {
      status: 'fail', summary: '旧后续场景与新位置冲突。', issues: [{ code: 'LOCATION_CONFLICT', severity: 'critical', message: '应在书房找到钥匙。', evidence: [span(candidate)] }],
    };
    return observer(context, candidate, kind);
  };
  assert.equal((await new ChapterWorker(store, agent).run(project.id, job.id, settings)).status, 'completed');
  assert.deepEqual(replans, [2, 3]); assert.deepEqual(drafts, [2]);
  assert.deepEqual(seen[0].canon.entries.map(entry => entry.id), ['event-1']);
  assert.deepEqual(seen[1].canon.entries.map(entry => entry.id).sort(), ['event-1', 'event-2']);
  assert.equal(seen[1].canon.entries.find(entry => entry.id === 'event-2').value, edited);
  assert.equal(seen[1].revision.original.candidateId, originals[2].candidateId);
  const current = store.listAccepted(project.id);
  assert.equal(current[0].candidateId, originals[0].candidateId);
  assert.deepEqual(current.map(chapter => chapter.text), [old[0], edited, fixed]);
  assert.equal(store.getCandidate(project.id, current[1].candidateId).parentId, null);
  const third = store.getCandidate(project.id, current[2].candidateId);
  assert.equal(third.attempt, 1); assert.notEqual(third.parentId, originals[2].candidateId);
  assert.deepEqual(checks.map(([chapter, attempt, kind]) => [chapter, attempt, kind]), [[2, 0, 'continuity'], [2, 0, 'state'], [3, 0, 'continuity'], [3, 0, 'state'], [3, 1, 'continuity'], [3, 1, 'state']]);
  assert.ok(current[2].canonRevision > current[1].canonRevision);
  assert.equal(store.getCanon(project.id).entries.find(entry => entry.id === 'event-3').evidence[0].revisionId, current[2].candidateId);
  const finalPlan = store.getActivePlan(project.id);
  assert.deepEqual(finalPlan.links, plan.links); assert.deepEqual(finalPlan.nodes.map(({ id, parentId, order, kind }) => ({ id, parentId, order, kind })), plan.nodes.map(({ id, parentId, order, kind }) => ({ id, parentId, order, kind })));
});

test('unavailable suffix review survives reopening; saved replan and pass reports are not purchased twice', async t => {
  const fixture = await setup(t); let { store } = fixture; const { project, originals, holder, path } = fixture;
  const job = revise(store, project, originals, { replacementText: edited }); const agent = provider();
  let replans = 0, drafts = 0, unavailable = true; const checks = [];
  const base = agent.replan; agent.replan = async (...args) => { replans++; return base(...args); };
  agent.draft = async () => { drafts++; throw Error('A supplied replacement and suffix seed need no draft request'); };
  agent.review = async (...args) => {
    const [, candidate, kind] = args; checks.push([candidate.id, kind]);
    if (candidate.chapter === 3 && kind === 'state' && unavailable) return { status: 'unavailable', issues: [], summary: '离线模拟暂不可用' };
    return observer(...args);
  };
  const stopped = await new ChapterWorker(store, agent).run(project.id, job.id, settings);
  assert.equal(stopped.status, 'blocked'); assert.equal(stopped.completedChapters, 1);
  assert.deepEqual(store.listAccepted(project.id), originals); const candidate = stopped.candidateId;
  store.close(); store = holder.store = new NovelStore(path); unavailable = false; store.resumeJob(project.id, job.id);
  const result = await new ChapterWorker(store, agent).run(project.id, job.id, settings);
  assert.equal(result.status, 'completed'); assert.equal(replans, 2); assert.equal(drafts, 0);
  assert.equal(store.listAccepted(project.id)[2].candidateId, candidate);
  assert.equal(checks.filter(([id, kind]) => id === candidate && kind === 'continuity').length, 1);
  assert.equal(checks.filter(([id, kind]) => id === candidate && kind === 'state').length, 2);
});

test('old suffix source IDs cannot justify a new state delta, even alongside valid current-candidate evidence', async t => {
  const { store, project, originals } = await setup(t, 2), job = revise(store, project, originals);
  const agent = provider();
  agent.review = async (context, candidate, kind) => {
    const result = observer(context, candidate, kind);
    if (kind === 'state') result.proposedDelta.state.upsert[0].evidence.push({ revisionId: originals[1].candidateId, start: 0, end: [...old[1]].length, quote: old[1] });
    return result;
  };
  const result = await new ChapterWorker(store, agent).run(project.id, job.id, settings);
  assert.equal(result.status, 'blocked'); assert.equal(result.reason, 'required-check-unavailable');
  assert.equal(store.getChecks(project.id, result.candidateId).find(check => check.kind === 'state').summary, 'review-invalid-report');
  assert.deepEqual(store.listAccepted(project.id), originals);
});

test('a late replan after cancel cannot replace the branch plan or mark the chapter planned', async t => {
  const { store, project, originals, plan } = await setup(t, 2), job = revise(store, project, originals);
  const started = deferred(), late = deferred(), agent = provider();
  agent.replan = async context => { started.resolve(context); return late.promise; };
  const running = new ChapterWorker(store, agent).run(project.id, job.id, settings);
  const context = await started.promise; store.cancelJob(project.id, job.id);
  assert.equal((await running).status, 'cancelled');
  late.resolve(await new FixtureProvider().replan(context, signal())); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(store.getActivePlan(project.id), plan); assert.deepEqual(store.listAccepted(project.id), originals);
  assert.equal(store.hasChapterReplan(project.id, job.id, 2), false);
});

test('revision without replan support blocks safely before drafting', async t => {
  const { store, project, originals } = await setup(t, 2), job = revise(store, project, originals), agent = provider();
  delete agent.replan; agent.draft = async () => { throw Error('Must not draft'); };
  const result = await new ChapterWorker(store, agent).run(project.id, job.id, settings);
  assert.equal(result.reason, 'replanner-unavailable'); assert.equal(result.candidateId, null); assert.deepEqual(store.listAccepted(project.id), originals);
});

test('completed replan is reusable after draft fails before any candidate exists', async t => {
  const { store, project, originals } = await setup(t, 2), job = revise(store, project, originals), agent = provider();
  let replans = 0, attempts = 0; const replan = agent.replan;
  agent.replan = async (...args) => { replans++; return replan(...args); };
  agent.draft = async () => { if (++attempts === 1) throw Error('offline'); return edited; };
  const blocked = await new ChapterWorker(store, agent).run(project.id, job.id, settings);
  assert.equal(blocked.reason, 'draft-provider-unavailable'); assert.equal(blocked.candidateId, null); assert.equal(store.hasChapterReplan(project.id, job.id, 2), true);
  store.resumeJob(project.id, job.id);
  assert.equal((await new ChapterWorker(store, agent).run(project.id, job.id, settings)).status, 'completed');
  assert.equal(replans, 1); assert.equal(attempts, 2);
});

test('cancel after one staged chapter discards the suffix without partial publication or accepting a late review', async t => {
  const { store, project, originals, plan } = await setup(t), job = revise(store, project, originals), agent = provider();
  const started = deferred(), late = deferred();
  agent.review = async (...args) => { if (args[1].chapter === 3) { started.resolve(); return late.promise; } return observer(...args); };
  const running = new ChapterWorker(store, agent).run(project.id, job.id, settings);
  await started.promise; assert.equal(store.getJob(project.id, job.id).completedChapters, 1);
  assert.deepEqual(store.listAccepted(project.id), originals); store.cancelJob(project.id, job.id);
  assert.equal((await running).status, 'cancelled'); late.resolve({ status: 'pass', issues: [], summary: 'late' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(store.listAccepted(project.id), originals); assert.deepEqual(store.getActivePlan(project.id), plan);
  assert.equal(store.getJob(project.id, job.id).revision.status, 'discarded');
});

test('downstream repair is bounded and cannot publish a passing target while a later chapter still fails', async t => {
  const { store, project, originals } = await setup(t), job = revise(store, project, originals), agent = provider();
  agent.review = async (...args) => args[1].chapter === 3 && args[2] === 'continuity' ? { status: 'fail', issues: [], summary: '离线模拟不可修复冲突' } : observer(...args);
  const result = await new ChapterWorker(store, agent).run(project.id, job.id, settings);
  assert.equal(result.reason, 'revision-limit-reached'); assert.equal(result.completedChapters, 1);
  assert.equal(store.getCandidate(project.id, result.candidateId).attempt, project.policy.maxRevisions);
  assert.deepEqual(store.listAccepted(project.id), originals);
});

test('worker preserves the official-basis conflict reason if policy changes while replan is running', async t => {
  const { store, project, originals } = await setup(t, 2), job = revise(store, project, originals), agent = provider(), base = agent.replan;
  agent.replan = async (...args) => { store.updatePolicy(project.id, { ...project.policy, version: 'new-version' }); return base(...args); };
  assert.equal((await new ChapterWorker(store, agent).run(project.id, job.id, settings)).reason, 'revision-basis-changed');
  assert.deepEqual(store.listAccepted(project.id), originals);
});

test('worker explains when a revised flashback plan requires restarting from an earlier chapter', async t => {
  const seed = provider(), plan = seed.plan;
  seed.plan = async (...args) => {
    const result = await plan(...args);
    result.nodes.find(node => node.id === 'fixture-scene-2').storyTime = 0;
    result.links.push({ from: 'fixture-scene-2', to: 'fixture-scene-1', relation: 'causes' });
    return result;
  };
  // Explicitly reconfirm the current unbound decision without rewriting the
  // future scene already read by chapter one. The v5 receipt is still required.
  const replan = seed.replan;
  let preparations = 0;
  seed.replan = async (context, abort) => {
    if (!context.revision) {
      assert.equal(context.retrieval.recipeVersion, 'canon-read-v5');
      assert.equal(context.recovery.reason, 'scene-preparation-required');
      preparations++;
      return structuredClone(context.replanning.current);
    }
    return replan(context, abort);
  };
  const { store, project, originals } = await setup(t, 2, seed), job = revise(store, project, originals);
  assert.equal(preparations, 1);
  const result = await new ChapterWorker(store, provider()).run(project.id, job.id, settings);
  assert.equal(result.reason, 'revision-prefix-affected'); assert.deepEqual(store.listAccepted(project.id), originals);
});

test('replan memory cannot silently omit a required visible dependency to meet the input budget', async t => {
  const { store, project, originals } = await setup(t, 2), job = revise(store, project, originals), snapshot = store.getRunSnapshot(project.id, job.id);
  const plan = store.getRunPlan(project.id, job.id), chapter = plan.nodes.find(node => node.kind === 'chapter' && node.chapter === 2);
  plan.nodes.find(node => node.kind === 'scene' && node.parentId === chapter.id).requiredMemoryIds = ['large-required'];
  const canon = { revision: snapshot.canon.revision, entries: [{ id: 'large-required', layer: 'fact', subject: '必要约束', value: '长'.repeat(12000), evidence: [] }] };
  assert.throws(() => revisionPlanningContext(snapshot.project, canon, snapshot.accepted, 2, plan, snapshot.revision), error => error.code === 'REPLANNING_CONTEXT_OVER_BUDGET');
});

test('host replan merge rejects missing, duplicate, foreign and new scenes and keeps topology unchanged', async t => {
  const { store, project, originals } = await setup(t, 2), job = revise(store, project, originals), snapshot = store.getRunSnapshot(project.id, job.id);
  const plan = store.getRunPlan(project.id, job.id), input = revisionPlanningContext(snapshot.project, snapshot.canon, snapshot.accepted, 2, plan, snapshot.revision);
  const good = await new FixtureProvider().replan(input, signal());
  for (const mutate of [result => result.scenes.splice(0), result => result.scenes.push(result.scenes[0]), result => result.scenes[0].id = 'foreign', result => result.chapter.id = 'foreign', result => result.scenes[0].requiredMemoryIds.push('future-hidden'), result => result.scenes[0].parentId = 'foreign']) {
    const result = structuredClone(good); mutate(result); assert.throws(() => mergeChapterReplan(input, result, plan));
  }
  const merged = mergeChapterReplan(input, good, plan);
  assert.equal(merged.nodes.length, plan.nodes.length); assert.deepEqual(merged.links, plan.links);
  assert.deepEqual(merged.nodes.filter(node => node.kind === 'chapter' && node.chapter !== 2), plan.nodes.filter(node => node.kind === 'chapter' && node.chapter !== 2));
});

test('real Pi replan reads revision material and can correct missing scenes before one valid submission', async t => {
  const { store, project, originals } = await setup(t, 2), job = revise(store, project, originals), snapshot = store.getRunSnapshot(project.id, job.id);
  const input = revisionPlanningContext(snapshot.project, snapshot.canon, snapshot.accepted, 2, store.getRunPlan(project.id, job.id), snapshot.revision);
  const good = await new FixtureProvider().replan(input, signal()), wrong = structuredClone(good); wrong.scenes[0].id = 'foreign';
  const stream = scriptedStream([
    calls(call('read', 'read_context', {})),
    context => { const payload = JSON.parse(results(context)[0].content[0].text); assert.equal(payload.operation, 'replan'); assert.deepEqual(payload.context.revision, snapshot.revision); return calls(call('wrong', 'submit_replan', wrong)); },
    context => { assert.equal(results(context).at(-1).isError, true); return calls(call('fixed', 'submit_replan', good)); },
  ]);
  const literary = new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn });
  assert.deepEqual(await literary.replan(input, signal()), good); stream.verify();
});

function structuralWriter(store, project, originals, seed) {
  const plan = store.getActivePlan(project.id), from = 2;
  const preparation = store.createStructureRevision(project.id, { version: 'structure-revision-preparation-v2', startChapter: from,
    instruction: '按旧稿素材重新叙述第二章，保持第一章前缀。' });
  let offset = 0;
  do { const page = store.listStructureRevisionDocuments(project.id, preparation.id, {offset,limit:50});
    for (const doc of page.items) { let start=0; do { start=store.readStructureRevisionDocument(project.id,preparation.id,{documentId:doc.id,offset:start,limit:8000}).nextOffset; } while(start!==null); }
    offset=page.nextOffset;
  } while(offset!==null);
  const originalChapter=plan.nodes.find(node=>node.kind==='chapter'&&node.chapter===2);
  const removed=new Set(plan.nodes.filter(node=>node.id===originalChapter.id||node.parentId===originalChapter.id).map(node=>node.id));
  const chapter={...originalChapter,id:'structural-output',order:originalChapter.order};
  const scene={...plan.nodes.find(node=>node.kind==='scene'&&node.parentId===originalChapter.id),id:'structural-scene',parentId:chapter.id};
  const manifest=store.sealStructureRevision(project.id,preparation.id,{version:'structure-revision-proposal-v1',basisHash:preparation.basisHash,startChapter:from,
    patches:[{upsertNodes:[chapter,scene].map(node=>({node,expectedHash:null})),removeNodes:plan.nodes.filter(node=>removed.has(node.id)).map(node=>({id:node.id,expectedHash:hashNarrativeValue(node)})),addLinks:[],removeLinks:plan.links.filter(link=>removed.has(link.from)||removed.has(link.to)).map(link=>({link,expectedHash:hashNarrativeValue(link)}))}],
    outputs:[{chapter:2,nodeId:chapter.id,seed,sources:[{revisionId:originals[1].candidateId,textHash:originals[1].textHash,start:0,end:[...originals[1].text].length}]}],deletedSourceIds:[]});
  return store.startStructureRevisionWriter(project.id,preparation.id,manifest.hash).binding.jobId;
}

// Checks only the paid-seed proof helper against an actual closed draft. This
// does not manufacture a material parent, a persisted pass or an adoption.
function assertStructuralRepairSeedProof(path, scopeId) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    const scope = JSON.parse(db.prepare('SELECT payload FROM structure_writing_scopes WHERE id=?').get(scopeId).payload);
    const request = db.prepare(`SELECT d.request_id FROM structure_writing_deliveries d JOIN received_model_submissions r ON r.request_id=d.request_id
      WHERE d.scope_id=? AND json_extract(r.payload,'$[0].toolName')='submit_text'`).get(scopeId);
    const narrative = JSON.parse(db.prepare('SELECT payload FROM narrative_contexts WHERE id=?').get(scope.input.context.narrative.contextId).payload);
    const job = db.prepare('SELECT start_chapter,target_chapters FROM jobs WHERE id=?').get(scope.jobId);
    const plan = JSON.parse(db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(scope.projectId, narrative.planRevision).payload);
    const entries = JSON.parse(db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(scope.projectId, narrative.canonRevision).entries);
    const proof = { version: 'book-repair-work-start-v3', stage: 'apply', currentCandidateId: null,
      chapter: { projectId: scope.projectId, jobId: scope.jobId, chapter: scope.chapter,
        authorizedRange: { startChapter: job.start_chapter, endChapter: job.start_chapter + job.target_chapters - 1 },
        baseCanonRevision: narrative.canonRevision, canonHash: hashNarrativeValue({ revision: narrative.canonRevision, entries }),
        policyHash: narrative.policyHash, planRevision: narrative.planRevision, planHash: hashNarrativeValue(plan),
        contextId: narrative.id, contextHash: hashNarrativeValue(narrative), revisionPass: 0, sourceCandidateId: null },
      initialScratch: { text: edited, textHash: hashText(edited) },
      structureDraft: { requestId: request.request_id, scopeId, scopeHash: scope.hash } };
    assert.equal(validateStructureDraftRepairSeed(db, proof, true).text, edited);
    assert.deepEqual(validateStructureDraftRepairSeed(db, proof, false), validateStructureDraftRepairSeed(db, proof, true));
    const { structureDraft: _receipt, version: _version, ...base } = proof;
    assert.deepEqual(bookRepairWorkBaseStart(proof), { version: 'book-repair-work-start-v1', ...base });
    for (const mutate of [value => value.structureDraft.scopeHash = '0'.repeat(64), value => value.structureDraft.scopeId = 'different-scope',
      value => value.structureDraft.requestId = 'different-paid-request', value => value.structureDraft.extra = 'not-authority',
      value => value.initialScratch = { text: '改写后的文本不能冒充模型原件。', textHash: hashText('改写后的文本不能冒充模型原件。') },
      value => value.chapter.contextId = 'different-context', value => value.chapter.revisionPass = 1,
      value => value.chapter.sourceCandidateId = 'unapplied-candidate', value => value.version = 'book-repair-work-start-v1']) {
      const changed = structuredClone(proof); mutate(changed); assert.throws(() => validateStructureDraftRepairSeed(db, changed, false));
    }
    db.exec('ROLLBACK');
  } finally { db.close(); }
}
for (const source of ['api','chatgpt','copilot']) test(source+': structural draft reads bounded actual old-source pages; paid adoption survives a failed local adoption',async t=>{
  const seedProvider=provider(), long='旧稿𠮷。'.repeat(1100);
  seedProvider.draft=async context=>context.chapter===2?long:old[0];
  seedProvider.review=async(_context,_candidate,kind)=>({status:'pass',issues:[],summary:'结构运行时本地夹具。',...(kind==='state'?{proposedDelta:{version:3,state:{upsert:[],remove:[]},network:{operations:[]}}}:{})});
  const {store,project,originals,path,directory}=await setup(t,2,seedProvider);
  const jobId=structuralWriter(store,project,originals,'draft');
  store.setModelBudget(project.id,jobId,{maxRequests:80,unknownUsagePolicy:'stop'});
  const beforeScope=source==='api'?store.exportProjectBackup(project.id):null;
  let draftContext, draftCalls=0, pages=0, pendingArchive;
  const fixture=new FixtureProvider();
  const transport=await writingTransport(t,source,store,async payload=>{
    if(payload.version==='structure-source-page-v1'){
      pages++; assert.equal(payload.scopeId,draftContext.structureSource.id); assert.ok([...payload.text].length<=4000);
      assert.equal(payload.text,[...long].slice(payload.start,payload.end).join(''));
      return payload.nextStart===null?{name:'submit_text',args:{text:edited}}:{name:'read_structure_source',args:{revisionId:payload.revisionId,start:payload.nextStart,limit:4000}};
    }
    assert.equal(payload.context.revision.version,'structure-revision-run-v1');
    assert.equal('original' in payload.context.revision,false); assert.ok(payload.context.structureSource);
    if(payload.operation==='replan') return {name:'submit_replan',args:await fixture.replan(payload.context,signal())};
    if(payload.operation==='draft'){
      draftCalls++;draftContext=payload.context;
      assert.ok(store.getProjectCapacityReservations(project.id).cost.tableRows.structure_writing_deliveries>=1,'reserve the exact wire before dispatch');
      if(source==='api')pendingArchive=store.exportProjectBackup(project.id);
      const mapping=payload.context.revision.output.sources[0];return {name:'read_structure_source',args:{revisionId:mapping.revisionId,start:mapping.start,limit:4000}};
    }
    if(payload.operation==='review')return {name:'submit_review',args:await seedProvider.review(payload.context,payload.candidate,payload.kind)};
    throw Error('Unexpected structural operation '+payload.operation);
  },{uniqueCallIds:true});
  const originalAdopt=store.adoptStructureDraft.bind(store);let failAdoption=source==='api',seedProofChecked=source!=='api',seedProofFailure;
  store.adoptStructureDraft=(...args)=>{if(failAdoption){try{assertStructuralRepairSeedProof(path,args[1]);}catch(error){seedProofFailure=error;throw error;}seedProofChecked=true;failAdoption=false;throw Error('local adoption interrupted after paid receipt');}return originalAdopt(...args);};
  let result=await transport.session.worker.run(project.id,jobId,{...settings,leaseMs:30000,heartbeatMs:500,providerTimeoutMs:30000});
  if(source==='api'){
    assert.equal(result.status,'blocked',result.reason);assert.equal(result.candidateId,null);
    assert.equal(seedProofChecked,true,seedProofFailure?.stack??'the paid seed proof assertions must finish before the intentional interruption');
    assert.equal(draftCalls,1);assert.deepEqual(store.listAccepted(project.id),originals);
    store.resumeJob(project.id,jobId);
    result=await transport.session.worker.run(project.id,jobId,{...settings,leaseMs:30000,heartbeatMs:500,providerTimeoutMs:30000});
  }
  await transport.session.drain();transport.verify();assert.equal(result.status,'completed',result.reason);
  assert.equal(draftCalls,1);assert.equal(pages,2);assert.equal(store.listAccepted(project.id)[1].text,edited);
  assert.equal(store.listAccepted(project.id)[0].candidateId,originals[0].candidateId);
  const db=new DatabaseSync(path,{readOnly:true});try{
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM structure_writing_adoptions WHERE job_id=?').get(jobId).n,1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM structure_writing_reads WHERE job_id=?').get(jobId).n,2);
    const adopted=db.prepare('SELECT request_id FROM structure_writing_adoptions WHERE job_id=?').get(jobId).request_id;
    assert.ok(db.prepare('SELECT payload FROM received_model_submissions WHERE request_id=?').get(adopted),'paid raw survives adoption');
    const final=JSON.parse(db.prepare('SELECT payload FROM structure_writing_deliveries WHERE request_id=?').get(adopted).payload);
    assert.equal(final.contextSeen,true);assert.equal(final.readIds.length,2);
  }finally{db.close();}
  const reserved=store.getProjectCapacityReservations(project.id);assert.equal(reserved.openOutputChannels,0);assert.equal(reserved.openModelChannels,0);
  if(source==='api')for(const archive of [beforeScope,pendingArchive]){
    assert.equal(typeof archive,'string');
    const usageBefore=store.getModelUsage(project.id,jobId);
    const replaced=store.restoreProjectBackup(archive,{mode:'replace',expectedProjectFingerprint:store.getRestoration(project.id).fingerprint});
    assert.ok(replaced.restorePointId);
    assert.deepEqual(store.getModelUsage(project.id,jobId),usageBefore,'rollback preserves independent paid request/token totals');
    store.configureRestoredJob(project.id,jobId,{expectedFence:store.getJob(project.id,jobId).fence,connectionId:'writing-api',mcpBindings:[]});
    store.resumeJob(project.id,jobId);
    const callsBefore=transport.requests.length;
    const blocked=await transport.session.worker.run(project.id,jobId,{...settings,leaseMs:30000,heartbeatMs:500,providerTimeoutMs:30000});
    assert.equal(blocked.status,'blocked');assert.equal(blocked.reason,'structure-writing-recovery-required');assert.equal(transport.requests.length,callsBefore,'rollback cannot repurchase an independently recorded paid draft');
    assert.deepEqual(store.getModelUsage(project.id,jobId),usageBefore);
    store.restoreProjectPoint(project.id,replaced.restorePointId,{expectedProjectFingerprint:store.getRestoration(project.id).fingerprint});
    const recovered=JSON.parse(store.exportProjectBackup(project.id));
    assert.equal(recovered.rows.structure_writing_adoptions.length,1);
    const paid=recovered.rows.structure_writing_adoptions[0].request_id;
    assert.ok(recovered.rows.received_model_submissions.some(row=>row.request_id===paid),'automatic restore point retains the paid original');
    assert.ok(recovered.rows.structure_writing_deliveries.some(row=>row.request_id===paid));
    assert.equal(store.listAccepted(project.id)[1].text,edited);
  }
  if(source==='api'){
    const full=JSON.parse(store.exportProjectBackup(project.id));
    for(const edit of [archive=>{archive.rows.structure_writing_scopes[0].owner_token='forged-live-owner';},
      archive=>{archive.rows.structure_writing_deliveries=archive.rows.structure_writing_deliveries.filter(row=>row.request_id!==archive.rows.structure_writing_adoptions[0].request_id);},
      archive=>{archive.rows.structure_writing_reads.shift();}]){
      const archive=structuredClone(full);edit(archive);const {hash:_hash,...body}=archive;
      assert.throws(()=>store.inspectProjectBackup(JSON.stringify({...body,hash:hashNarrativeValue(body)})),{code:'INVALID_BACKUP'});
    }
    const imported=new NovelStore(join(directory,'structural-import.sqlite'));
    try{
      imported.restoreProjectBackup(JSON.stringify(full),{mode:'import'});
      assert.equal(imported.listAccepted(project.id)[1].text,edited);
      assert.equal(imported.getProjectCapacityReservations(project.id).openOutputChannels,0);
      const archive=JSON.parse(imported.exportProjectBackup(project.id));
      assert.equal(archive.rows.structure_writing_adoptions.length,1);
      assert.equal(archive.rows.structure_writing_reads.length,2);
    }finally{imported.close();}
  }
});

test('structural reuse seeds one exact original through the real worker without purchasing a draft',async t=>{
  const {store,project,originals}=await setup(t,2),jobId=structuralWriter(store,project,originals,'reuse');
  const fixture=new FixtureProvider();let drafted=0;
  const transport=await writingTransport(t,'api',store,async payload=>{
    assert.equal(payload.context.revision.version,'structure-revision-run-v1');
    assert.equal('original' in payload.context.revision,false);
    if(payload.operation==='replan')return {name:'submit_replan',args:await fixture.replan(payload.context,signal())};
    if(payload.operation==='draft'){drafted++;throw Error('Reuse must be host-seeded');}
    if(payload.operation==='review')return {name:'submit_review',args:observer(payload.context,payload.candidate,payload.kind)};
    throw Error('Unexpected operation');
  });
  const result=await transport.session.worker.run(project.id,jobId,{...settings,leaseMs:30000,heartbeatMs:500,providerTimeoutMs:30000});
  await transport.session.drain();transport.verify();assert.equal(result.status,'completed',result.reason);assert.equal(drafted,0);
  assert.equal(store.listAccepted(project.id)[1].text,originals[1].text);
  assert.notEqual(store.listAccepted(project.id)[1].candidateId,originals[1].candidateId);
});

test('structural paid submit capture failure retains accounting and blocks a fresh draft purchase',async t=>{
  const {store,project,originals,path}=await setup(t,2),jobId=structuralWriter(store,project,originals,'draft');
  const fixture=new FixtureProvider();let draftContext;
  const choose=async payload=>{
    if(payload.version==='structure-source-page-v1')return {name:'submit_text',args:{text:edited}};
    if(payload.operation==='replan')return {name:'submit_replan',args:await fixture.replan(payload.context,signal())};
    if(payload.operation==='draft'){draftContext=payload.context;const mapping=draftContext.revision.output.sources[0];return {name:'read_structure_source',args:{revisionId:mapping.revisionId,start:mapping.start,limit:4000}};}
    throw Error('No review may run without a captured draft');
  };
  const transport=await writingTransport(t,'api',store,choose,{uniqueCallIds:true});
  const capture=store.recordReceivedModelSubmission.bind(store);let refused=false;
  store.recordReceivedModelSubmission=(lease,id,calls)=>{if(calls.some(call=>call.toolName==='submit_text')){refused=true;throw Error('injected before durable raw write');}return capture(lease,id,calls);};
  const options={...settings,leaseMs:30000,heartbeatMs:500,providerTimeoutMs:30000};
  const failed=await transport.session.worker.run(project.id,jobId,options);assert.equal(failed.status,'blocked');assert.equal(failed.candidateId,null);assert.equal(refused,true);
  await assert.rejects(transport.session.drain(),{code:'SESSION_DRAIN_FAILED'});transport.verify();
  const paid=store.getModelUsage(project.id,jobId);assert.ok(paid.totalRequests>0);assert.ok(paid.knownInputTokens>0);
  assert.equal(store.getProjectCapacityReservations(project.id).openOutputChannels,1);
  store.recordReceivedModelSubmission=capture;store.resumeJob(project.id,jobId);
  const second=await writingTransport(t,'api',store,()=>{throw Error('Never repurchase the unresolved paid draft');});
  const blocked=await second.session.worker.run(project.id,jobId,options);await second.session.drain();second.verify();
  assert.equal(blocked.status,'blocked');assert.equal(blocked.reason,'structure-writing-recovery-required');assert.equal(blocked.candidateId,null);assert.equal(second.requests.length,0);
  assert.deepEqual(store.getModelUsage(project.id,jobId),paid);assert.deepEqual(store.listAccepted(project.id),originals);
  const db=new DatabaseSync(path,{readOnly:true});try{
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM structure_writing_adoptions WHERE job_id=?').get(jobId).n,0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM received_model_submissions WHERE job_id=? AND json_extract(binding,'$.operation')='draft'").get(jobId).n,0);
  }finally{db.close();}
});
