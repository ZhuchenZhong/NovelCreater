import assert from 'node:assert/strict';
import test from 'node:test';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { createLiteraryCanonAccess } from '../dist/agent/canon-tools.js';
import { actorChapterOne, actorMaterial, actorPlanNodes, actorSeedDelta, actorValues } from './helpers/actor-identity-fixture.mjs';
import { envelope, target } from './helpers/network-agent-fixture.mjs';
import { calls, call, results, fixtureModel, scriptedStream } from './helpers/pi-stream.mjs';

test('real Pi and Worker plan eight free slots, accept new identities, read the courier on the next turn, prepare chapter two and preserve chapter one', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '两次签名', brief: '原创中文连续章节身份机制夹具，无真实模型或文学评分。', genres: ['悬疑'] });
  const job = store.createJob(project.id, 2, { inceptionMode: 'legacy' });
  const pass = proposedDelta => ({ status: 'pass', issues: [], summary: '确定性协议报告。', ...(proposedDelta ? { proposedDelta } : {}) });
  const payload = transcript => JSON.parse(results(transcript).find(r => r.toolName === 'read_context').content[0].text);
  const operation = submit => [calls(call('context', 'read_context', {})), transcript => submit(payload(transcript))];
  let recovery, oldPlan, firstAccepted, firstContext, courier, secondInput, preparationCalls = 0;
  const stream = scriptedStream([
    ...operation(p => {
      assert.equal(p.context.retrieval.recipeVersion, 'canon-read-v5');
      return calls(call('initial-plan', 'submit_plan', { nodes: actorPlanNodes(), links: [] }));
    }),
    ...operation(() => calls(call('chapter-one', 'submit_text', { text: actorChapterOne }))),
    ...operation(() => calls(call('continuity-one', 'submit_review', pass()))),
    ...operation(p => calls(call('state-one', 'submit_review', pass(actorSeedDelta(p.candidate))))),
    ...operation(p => {
      assert.equal(p.operation, 'replan'); preparationCalls++; recovery = p.context;
      assert.equal(recovery.recovery.reason, 'scene-preparation-required');
      assert.deepEqual(recovery.recovery.missingTimeSceneIds, []);
      assert.equal(recovery.recovery.identitySceneIds.length, 1);
      assert.deepEqual(recovery.recovery.identitySlots[0].actorIds, ['courier-slot']);
      oldPlan = store.getActivePlan(project.id); firstAccepted = store.getAcceptedChapter(project.id, 1);
      firstContext = store.getCandidateContext(project.id, firstAccepted.candidateId);
      return calls(call('identify-courier', 'search_network', { query: '浮槎', kinds: ['entity'] }));
    }),
    transcript => {
      const observed = results(transcript).find(r => r.toolName === 'search_network'); assert.ok(observed);
      const page = JSON.parse(observed.content[0].text); assert.equal(page.network.items.length, 1);
      courier = page.network.items[0].record;
      assert.equal(courier.content.name, '沈澄'); assert.ok(courier.content.description.startsWith('邮差，'));
      assert.equal(courier.version, 1); assert.equal(courier.candidateId, firstAccepted.candidateId);
      const answer = structuredClone(recovery.replanning.current);
      answer.scenes[0].actors[0].identity = { kind: 'entity', target: target(courier) };
      return calls(call('bind-courier', 'submit_replan', answer));
    },
    ...operation(p => {
      secondInput = p.context; assert.equal(secondInput.chapter, 2);
      assert.ok(secondInput.narrative.text.includes(actorValues.courier));
      for (const secret of [actorValues.doctor, actorValues.ambiguous, '浮槎']) assert.equal(JSON.stringify(secondInput).includes(secret), false, secret);
      assert.deepEqual(secondInput.previousChapters, []);
      return calls(call('chapter-two', 'submit_text', { text: actorMaterial.courierScene }));
    }),
    ...operation(() => calls(call('continuity-two', 'submit_review', pass()))),
    ...operation(() => calls(call('state-two', 'submit_review', pass(envelope())))),
  ]);
  const worker = new ChapterWorker(store, lease => new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn, memory: createLiteraryCanonAccess(store, lease) }));
  const result = await worker.run(project.id, job.id, { leaseMs: 10000, heartbeatMs: 100, providerTimeoutMs: 5000 });
  stream.verify(); assert.equal(result.status, 'completed'); assert.equal(result.completedChapters, 2); assert.equal(preparationCalls, 1);
  assert.equal(store.countTemporalPlanRecoveryAttempts(project.id, job.id, 2), 1);
  assert.deepEqual(store.getPlan(project.id, oldPlan.revision), oldPlan);
  assert.deepEqual(store.getAcceptedChapter(project.id, 1), firstAccepted);
  assert.deepEqual(store.getCandidateContext(project.id, firstAccepted.candidateId), firstContext);
  const plan = store.getActivePlan(project.id), chapterTwo = plan.nodes.find(n => n.kind === 'chapter' && n.chapter === 2);
  const sceneTwo = plan.nodes.find(n => n.kind === 'scene' && n.parentId === chapterTwo.id);
  assert.deepEqual(sceneTwo.actors[0].identity, { kind: 'entity', target: target(courier) });
  for (const node of oldPlan.nodes.filter(n => n.id !== sceneTwo.id)) assert.deepEqual(plan.nodes.find(n => n.id === node.id), node);
  const archive = store.exportProjectBackup(project.id); store.inspectProjectBackup(archive);
  const restored = new NovelStore(':memory:'); t.after(() => restored.close()); restored.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(restored.getActivePlan(project.id), plan);
  assert.deepEqual(restored.getCandidateContext(project.id, firstAccepted.candidateId), firstContext);
});
