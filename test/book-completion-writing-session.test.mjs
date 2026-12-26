import assert from 'node:assert/strict';
import test from 'node:test';
import { completionFixture } from './helpers/book-completion-fixture.mjs';
import { writingTransport } from './helpers/writing-session-transport.mjs';
import { findingsFor } from './helpers/book-review-synthesis-fixture.mjs';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { hashText } from '../dist/core/domain.js';
import { workSubmission } from './helpers/book-repair-work-fixture.mjs';

const draft = '𠮷她在登船前把旧信读了一遍，却仍未告诉弟弟。';
const revised = '𠮷她把旧信念给弟弟听，承认自己早已知道父亲离开的原因。弟弟接过信，她才踏上渡板。';
for (const source of ['api', 'chatgpt', 'copilot']) for (const action of ['append', 'revision']) {
  test(`${source} ${action} receives compact adopted repair authority plus actual target pages and preserves exact submission bindings`, { timeout: 120000 }, async t => {
    const connectionId = `${source === 'api' ? 'writing' : source}-repair`, f = await completionFixture(t, {
      action, connectionId, verdict: action === 'append' ? 'needs-writing' : 'needs-revision',
      makeFindings: input => findingsFor({ binding: { input } }),
    });
    assert(f.child); assert.equal(f.repair.version, 'book-completion-repair-v2');
    assert(f.repair.targets.issueCount > 0); assert(f.repair.targets.concernCount > 0);
    assert.equal(f.repair.source.taskId, f.reviewId); assert.equal(f.repair.source.basisHash, f.task.basis.basisHash);
    const oldAccepted = f.store.listAccepted(f.project.id), oldUsage = f.refresh().usage.totalRequests;
    const fixture = new FixtureProvider(), operations = [];
    const remote = await writingTransport(t, source, f.store, async payload => {
      const { context, operation, candidate, kind } = payload;
      assert.deepEqual(context.bookRepair, f.repair, 'Every ordinary operation receives the fixed descriptor of the complete adopted targets and plans');
      assert(!JSON.stringify(context).includes('leaseToken'));
      if (action === 'revision') assert.deepEqual(f.store.listAccepted(f.project.id), oldAccepted, 'Revision remains isolated until every new check is accepted');
      operations.push(operation);
      if (operation === 'plan') return { name: 'submit_plan', args: await fixture.plan(context, new AbortController().signal) };
      if (operation === 'replan') return { name: 'submit_replan', args: await fixture.replan(context, new AbortController().signal) };
      if (operation === 'draft') return { name: 'submit_text', args: { text: draft } };
      if (operation === 'revise') return { name: 'submit_text', args: { text: revised } };
      assert.equal(operation, 'review');
      const failing = candidate.attempt === 0 && kind === 'continuity';
      return { name: 'submit_review', args: { status: failing ? 'fail' : 'pass',
        issues: failing ? [{ code: 'REPAIR_NOT_MET', severity: 'critical', message: '仍未实际交代与弟弟之间的后果。',
          evidence: [{ revisionId: candidate.id, start: 0, end: [...candidate.text].length, quote: candidate.text }] }] : [],
        summary: '受控修订机制复核，不证明文学质量。', ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) } };
    }, { connectionId, repairWork(input) {
      assert.deepEqual(input.scope.parent, f.repair);
      if (input.scope.stage === 'verify') assert.equal(input.scope.scratch.text, revised);
      return workSubmission(input, input.scope.stage === 'apply' && input.scope.revisionPass === 0 && input.scope.scratch.text !== draft
        ? { status: 'changed', revisedText: draft } : {});
    } });
    const result = await remote.session.worker.run(f.project.id, f.child.id); await remote.session.drain(); remote.verify();
    assert.equal(result.status, 'completed', result.reason); assert.equal(result.kind, action);
    assert(operations.includes(action === 'append' ? 'plan' : 'replan'));
    for (const operation of ['review', 'revise', ...(action === 'append' ? ['draft'] : [])]) assert(operations.includes(operation), `${operation} must execute`);
    const apply = remote.workPayloads.filter(input => input.scope.stage === 'apply');
    const verify = remote.workPayloads.filter(input => input.scope.stage === 'verify');
    assert.equal(apply.length, f.repair.targets.count * 2, 'Failed ordinary check requires a second complete application pass');
    assert.equal(verify.length, f.repair.targets.count, 'Every target must be verified against the final candidate');
    const accepted = f.store.listAccepted(f.project.id);
    assert.equal(accepted.at(-1).text, revised);
    assert.equal(accepted.length, action === 'append' ? oldAccepted.length + 1 : oldAccepted.length);
    if (action === 'revision') assert.equal(result.revision.status, 'published');
    const receipts = f.store.listReceivedModelSubmissions(f.project.id, { jobId: f.child.id, limit: 100 }).items;
    assert.equal(receipts.length, remote.payloads.length);
    for (const payload of remote.payloads) {
      // Transport-only catalogs are not part of the immutable submission input.
      const bound = { operation: payload.operation, context: payload.context,
        ...(payload.candidate ? { candidate: payload.candidate } : {}), ...(payload.kind ? { kind: payload.kind } : {}), ...(payload.reports ? { reports: payload.reports } : {}) };
      const hash = hashText(JSON.stringify(bound)); assert(receipts.some(receipt => receipt.contextHash === hash));
      const without = structuredClone(bound); delete without.context.bookRepair;
      assert.notEqual(hashText(JSON.stringify(without)), hash, 'Repair requirements are committed by the raw submission binding');
    }
    assert.equal(f.store.getModelUsage(f.project.id, f.child.id).totalRequests, remote.requests.length);
    assert.equal(f.refresh().usage.totalRequests, oldUsage + remote.requests.length, 'Parent budget retains all earlier review and writing requests');
    assert.deepEqual(f.store.getJobRepairContext(f.project.id, f.child.id), f.repair);
    assert.equal(f.refresh().status, 'running', 'Writing completion alone cannot approve the new manuscript');
  });
}
