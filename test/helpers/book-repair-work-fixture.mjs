import assert from 'node:assert/strict';
import { ChapterWorker } from '../../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { buildBookRepairWorkPacket } from '../../dist/agent/book-repair-work-wire.js';
import { completionFixture } from './book-completion-fixture.mjs';
import { metadata, outcome } from './book-review-execution-fixture.mjs';

export function workSubmission(input, overrides = {}) {
  const common = { version: 'book-repair-work-v1', scopeId: input.scopeId, scopeHash: input.scopeHash,
    stage: input.scope.stage, summary: '受控持久化夹具逐页处理当前目标，不代表实际文学质量。' };
  return { ...common, ...(input.scope.stage === 'apply' ? { status: 'unchanged' }
    : { status: 'satisfied', currentCandidateId: input.scope.currentCandidateId, textHash: input.scope.scratch.textHash, findings: [] }), ...overrides };
}

/** Uses the actual parent review/planner and ChapterWorker to prepare its first
 * repair scope. No candidate, work plan, execution proof or DB row is invented. */
export async function createWorkFixture(t, options = {}) {
  const { multiPage = true, ...completionOptions } = options;
  const f = await completionFixture(t, { ...completionOptions, action: completionOptions.action ?? 'revision',
    changeSubmission(value, input) {
      if (multiPage && input.scope.purpose === 'book-final') value.concerns[0].detail = `保留分页要求：${'\n'.repeat(3950)}当前章应完整说明人物如何承担旧信的后果。`;
      completionOptions.changeSubmission?.(value, input);
    } });
  assert.equal(f.repair.version, 'book-completion-repair-v2'); assert(f.child);
  f.workMetadata = { connectionId: completionOptions.connectionId ?? metadata.connectionId, modelId: 'fixture-model', protocol: 'openai-completions' };
  const stop = new AbortController();
  const worker = new ChapterWorker(f.store, lease => {
    f.lease = lease; const provider = new FixtureProvider();
    provider.repairWork = async input => {
      f.firstInput = input; stop.abort(new Error('Controlled interruption before the first repair request.')); throw stop.signal.reason;
    }; return provider;
  });
  const paused = await worker.run(f.project.id, f.child.id, { signal: stop.signal });
  assert.equal(paused.status, 'paused', paused.reason); assert(f.firstInput);
  f.store.resumeJob(f.project.id, f.child.id); f.lease = f.store.claimJob(f.project.id, f.child.id);
  f.pass = f.store.getLatestBookRepairWork(f.project.id, f.child.id, f.firstInput.scope.chapter, 'apply'); assert(f.pass);
  f.input = f.store.prepareNextBookRepairWork(f.lease, f.pass.id); assert.deepEqual(f.input, f.firstInput);
  return f;
}

/** Retains exact terminal raw before settlement. Set settle/close to false to
 * exercise late accounting; this helper never adopts the submitted work. */
export function receiveWork(f, input, options = {}) {
  const submission = options.submission ?? workSubmission(input, options.overrides);
  const request = f.store.beginBookRepairWorkRequest(f.lease, { scopeId: input.scopeId, metadata: options.metadata ?? f.workMetadata });
  const packet = buildBookRepairWorkPacket(input);
  const responses = (options.metadata ?? f.workMetadata).protocol === 'openai-responses';
  const protocol = responses ? 'openai-responses' : 'openai-completions';
  const user = { role: 'user', content: packet.text };
  if (options.delivery !== false) f.store.recordBookRepairWorkDelivery(f.lease, request.id,
    { protocol, body: JSON.stringify(responses ? { input: [user] } : { messages: [user] }) });
  const raw = options.raw ?? { protocol, terminal: responses ? 'completed' : 'tool_calls', text: '',
    toolCalls: [{ id: 'repair-work-fixture-call', name: 'submit_book_repair_work', arguments: `\n${JSON.stringify(submission)}\n` }] };
  if (options.raw !== false) f.store.recordBookRepairWorkRaw(f.lease, request.id, raw);
  if (options.settle !== false) {
    f.store.finishModelRequest(f.lease, request.id, options.outcome ?? outcome);
    if (options.close !== false) {
      f.store.closeModelRequestAccounting(f.lease, request.id); f.store.closeBookRepairWorkOutput(f.lease, request.id);
    }
  }
  return { requestId: request.id, submission, raw, packet };
}

/** Continue through the real ChapterWorker, using controlled terminal work
 * outputs over real Store request/delivery/raw/billing/adoption operations. */
export async function runControlledWriter(f, options = {}) {
  const job = f.store.getJob(f.project.id, f.child.id);
  if (job.status === 'running') f.store.pauseJob(f.project.id, f.child.id, 'Controlled worker handoff.');
  if (['paused', 'blocked'].includes(f.store.getJob(f.project.id, f.child.id).status)) f.store.resumeJob(f.project.id, f.child.id);
  const sent = [];
  const worker = new ChapterWorker(f.store, lease => {
    f.lease = lease; const provider = new FixtureProvider();
    provider.repairWork = async input => {
      options.before?.(input);
      const current = receiveWork(f, input, { overrides: options.overrides?.(input) }); sent.push({ input, ...current }); return current;
    }; return provider;
  });
  const result = await worker.run(f.project.id, f.child.id, options.workerOptions); return { result, sent };
}
