import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../../dist/core/store.js';
import { hashText } from '../../dist/core/domain.js';
import { stable } from '../../dist/canon/search.js';
import { creationContext } from '../../dist/creation/persistence.js';
import { creationSubmission } from './creation-fixtures.mjs';
import { makeAdaptivePlanningRequest } from '../../dist/narrative/planning-coverage-domain.js';
import { hashNarrativeValue } from '../../dist/narrative/planning.js';

const code = expected => error => error?.code === expected;
function fixture(t) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'planning-coverage-')), stores = [];
  const f = { directory, now: 20000, options: { scratchDirectory: directory } };
  f.open = (name, options = {}) => { const store = new NovelStore(join(directory, name), { now: () => f.now, ...options }); stores.push(store); return store; };
  f.store = f.open('source.sqlite'); f.project = f.store.createProject({ title: '渡口', brief: '规划持久化机制夹具。', genres: ['关系'] });
  f.job = f.store.createJob(f.project.id, 20); f.lease = f.store.claimJob(f.project.id, f.job.id);
  for (let i = 0; i < 4; i++) {
    const state = f.store.getJobCreation(f.project.id, f.job.id).state;
    const admitted = f.store.beginCreationAttempt(f.lease, { revision: state.revision, hash: state.hash }).state;
    f.store.submitCreation(f.lease, { revision: admitted.revision, hash: admitted.hash }, creationSubmission(creationContext(admitted, f.project)));
  }
  t.after(() => { for (const store of stores) store.close(); const child = relative(root, directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  return f;
}
function prepare(f, action = 'extend', count = 3) {
  const state = f.store.getPlanningCoverageState(f.lease), plan = f.store.getRunPlan(f.project.id, f.job.id);
  const request = makeAdaptivePlanningRequest(state, f.store.getRunCreativeDesign(f.project.id, f.job.id), plan);
  const scope = f.store.beginCanonReadScope(f.lease, { operation: 'plan', chapter: state.basis.chapter, canonRevision: state.basis.canonRevision,
    planRevision: state.basis.planRevision, policyHash: f.project.policyHash, seed: [], inputHash: hashText(JSON.stringify(request)), planningFrontier: 'future-tail-v1', planningRequestHash: hashNarrativeValue(request) });
  const nodes = [...plan?.nodes ?? []], links = [...plan?.links ?? []];
  if (!plan && action === 'extend') nodes.push({ id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '等待与关系。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '等船', intent: '允许缓慢。' });
  let sceneId;
  if (action === 'extend') for (let i = 0; i < count; i++) {
    const chapter = request.append.fromChapter + i, id = `chapter-${chapter}`; sceneId ??= `scene-${chapter}`;
    nodes.push({ id, kind: 'chapter', parentId: 'volume', order: chapter, title: `章${chapter}`, intent: '让关系变化。', chapter, targetCharacters: 2500 },
      { id: `scene-${chapter}`, kind: 'scene', parentId: id, order: 0, title: '等待', intent: '观察。', storyTime: chapter, actors: [], viewpoint: null, intendedChange: '愿意听完。', requiredMemoryIds: [] });
  }
  else if (plan) {
    const page = f.store.readCanon(f.lease, scope.id, { callId: 'read-tail', view: 'plan', chapterFrom: state.basis.chapter, limit: 16 });
    sceneId = page.plan.nodes.find(node => node.kind === 'scene')?.id;
  }
  const decision = { action, stopReason: action === 'needs-replan' ? 'needs-replan' : 'coverage-ready', rationale: '夹具只验证持久合同。',
    phases: sceneId ? request.requirements.phaseKeys.map(phaseKey => ({ phaseKey, coverage: 'partial', sceneIds: [sceneId], reason: '已安排场景。' })) : [],
    setups: request.requirements.setupKeys.map(setupKey => ({ setupKey, disposition: 'pending', sceneIds: [], reason: '等待正文依据。' })), observations: [],
    pending: action === 'needs-replan' ? request.requirements.phaseKeys.map(key => ({ key, reason: '需要重新设计。', reviewWhen: '重新评估后。' })) : [],
    review: { afterAcceptedCodePoints: 10000, minRemainingPlannedCodePoints: 1000, conditions: [] } };
  return { scope, input: { request, decision, ...(action === 'extend' ? { plan: { nodes, links } } : {}) } };
}
const save = (f, prepared) => f.store.savePlanningCoverage(f.lease, prepared.scope.id, prepared.input);
const archive = f => JSON.parse(f.store.exportProjectBackup(f.project.id));
const encode = value => { const { hash: _hash, ...body } = value; return JSON.stringify({ ...body, hash: hashText(stable(body)) }); };
function accept(f, text) {
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } });
  const p = f.store.getProject(f.project.id), candidate = f.store.saveCandidate(f.lease, { text, baseCanonRevision: p.canonRevision, policyHash: p.policyHash, contextId: context.id });
  for (const kind of p.policy.requiredChecks) f.store.recordCheck(f.lease, { projectId: p.id, candidateId: candidate.id, kind, status: 'pass', issues: [],
    textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash, summary: '机制夹具，不代表文学通过。',
    ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  return f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: `commit:${candidate.id}` }).chapter;
}


export { fixture, prepare, save, archive, encode, accept, code };
